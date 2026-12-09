import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { canUpdate, fetchIssueGraph, FetchOptions, GraphData, updateIssueGraph } from './github';
import { SessionWatcher } from './sessionWatcher';
import { sessionViews } from './sessions';

export interface RepoTarget {
  owner: string;
  repo: string;
}

type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh'; full?: boolean }
  | { type: 'openUrl'; url: string }
  | { type: 'copy'; text: string }
  | { type: 'pins'; pins: number[] }
  | { type: 'webviewError'; message: string }
  | { type: 'log'; message: string };

/** One webview panel per repository. */
export class IssueGraphPanel {
  static readonly viewType = 'issueGraph.panel';
  private static readonly panels = new Map<string, IssueGraphPanel>();
  private static active: IssueGraphPanel | undefined;
  /** Coding-agent sessions to show and follow; set on activation. */
  static sessions: SessionWatcher | undefined;
  static log: vscode.LogOutputChannel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private loading: AbortController | undefined;
  private data: GraphData | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private lastSync = 0;
  private lastSessionSummary = '';

  static show(context: vscode.ExtensionContext, target: RepoTarget) {
    const key = keyOf(target);
    const existing = IssueGraphPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      IssueGraphPanel.viewType,
      `Issues: ${target.owner}/${target.repo}`,
      vscode.ViewColumn.Active,
      IssueGraphPanel.webviewOptions(context),
    );
    new IssueGraphPanel(context, panel, target);
  }

  static revive(context: vscode.ExtensionContext, panel: vscode.WebviewPanel, target: RepoTarget) {
    panel.webview.options = IssueGraphPanel.webviewOptions(context);
    new IssueGraphPanel(context, panel, target);
  }

  /** `full` re-fetches every item; otherwise only items updated since the last sync are fetched. */
  static refreshActive(full = false) {
    if (IssueGraphPanel.active) {
      IssueGraphPanel.active.sync(full ? 'full' : 'update', 'user');
    } else {
      vscode.window.showInformationMessage('Open an issue graph first.');
    }
  }

  private static webviewOptions(context: vscode.ExtensionContext): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    };
  }

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly panel: vscode.WebviewPanel,
    private readonly target: RepoTarget,
  ) {
    IssueGraphPanel.panels.set(keyOf(target), this);
    IssueGraphPanel.active = this;
    panel.webview.html = this.html();

    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.onDidChangeViewState(e => {
      if (e.webviewPanel.active) IssueGraphPanel.active = this;
      // Catch up straight away when a hidden graph comes back after missing a poll.
      const interval = this.pollIntervalMs();
      if (e.webviewPanel.visible && interval && Date.now() - this.lastSync > interval) this.sync('update', 'background');
    }, null, this.disposables);
    panel.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m), null, this.disposables);
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('issueGraph.pollIntervalSeconds')) this.schedulePolling();
    }, null, this.disposables);
    IssueGraphPanel.sessions?.onDidChange(() => this.postSessions(), null, this.disposables);
    this.schedulePolling();
  }

  private pollIntervalMs(): number {
    const secs = vscode.workspace.getConfiguration('issueGraph').get<number>('pollIntervalSeconds', 60);
    return secs > 0 ? Math.max(15, secs) * 1000 : 0;
  }

  private schedulePolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    const interval = this.pollIntervalMs();
    if (!interval) return;
    // Hidden panels skip polls and catch up when shown again.
    this.pollTimer = setInterval(() => {
      if (this.panel.visible) this.sync('update', 'background');
    }, interval);
  }

  private async onMessage(m: FromWebview) {
    switch (m.type) {
      case 'ready': {
        // Show the cached graph immediately, then fetch fresh data in the background.
        const cached = this.context.globalState.get<GraphData>(this.cacheKey());
        if (cached) {
          this.data = cached;
          this.post({ type: 'data', data: cached, cached: true });
        }
        this.postSessions();
        this.sync('update', 'open');
        break;
      }
      case 'refresh':
        this.sync(m.full ? 'full' : 'update', 'user');
        break;
      case 'openUrl':
        if (/^https:\/\//.test(m.url)) vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case 'webviewError':
        IssueGraphPanel.log?.error(`[${keyOf(this.target)}] view error: ${m.message}`);
        vscode.window.showErrorMessage(`Issue graph view error: ${m.message}`);
        break;
      case 'log':
        IssueGraphPanel.log?.info(`[${keyOf(this.target)}] ${m.message}`);
        break;
      case 'pins':
        await this.context.globalState.update(this.pinsKey(), m.pins);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage(`Copied ${m.text}`, 2000);
        break;
    }
  }

  /**
   * Sync with GitHub. An `update` fetches only items changed since the last sync, and falls back to a
   * full fetch when there is nothing compatible to update. `background` syncs (polls) never prompt for
   * sign-in, don't interrupt a sync already running, and report failures quietly.
   */
  private async sync(mode: 'full' | 'update', trigger: 'user' | 'open' | 'background') {
    const background = trigger === 'background';
    if (background && this.loading) return;
    this.loading?.abort();
    const ctrl = new AbortController();
    this.loading = ctrl;
    try {
      await this.doSync(mode, trigger, ctrl);
    } finally {
      if (this.loading === ctrl) this.loading = undefined;
    }
  }

  private async doSync(mode: 'full' | 'update', trigger: 'user' | 'open' | 'background', ctrl: AbortController) {
    const background = trigger === 'background';
    const cfg = vscode.workspace.getConfiguration('issueGraph');
    const host = cfg.get<string>('githubHost', 'github.com');
    const isDotCom = host === 'github.com';

    if (!background) this.post({ type: 'loading', message: 'Signing in to GitHub…' });
    let token: string;
    try {
      const session = await vscode.authentication.getSession(
        isDotCom ? 'github' : 'github-enterprise',
        ['repo'],
        background ? { silent: true } : { createIfNone: true },
      );
      if (!session) return; // background poll before the user has signed in
      token = session.accessToken;
    } catch (e) {
      if (!background) this.post({ type: 'error', message: `GitHub sign-in is required to load issues. (${(e as Error).message})` });
      return;
    }

    const opts: FetchOptions = {
      owner: this.target.owner,
      repo: this.target.repo,
      token,
      maxItems: cfg.get<number>('maxItems', 600),
      includePullRequests: cfg.get<boolean>('includePullRequests', true),
      onlyOpen: cfg.get<string>('states', 'all') === 'open',
      apiUrl: isDotCom ? undefined : `https://${host}/api/graphql`,
      signal: ctrl.signal,
      onProgress: background ? undefined : message => this.post({ type: 'loading', message }),
    };

    try {
      const prev = this.data;
      if (mode === 'update' && canUpdate(prev, opts)) {
        if (!background) this.post({ type: 'loading', message: 'Checking for updates…' });
        const { data, changed } = await updateIssueGraph(prev, opts);
        if (ctrl.signal.aborted) return;
        await this.store(data);
        if (changed) {
          this.post({ type: 'data', data, cached: false, updated: changed });
          this.postSessions(); // a session's issue may have moved under another epic, or just appeared
        } else this.post({ type: 'synced', at: data.fetchedAt });
        if (trigger === 'user') {
          vscode.window.setStatusBarMessage(changed ? `Issue graph: ${changed} item${changed === 1 ? '' : 's'} updated` : 'Issue graph is up to date', 3000);
        }
      } else {
        const data = await fetchIssueGraph(opts);
        if (ctrl.signal.aborted) return;
        await this.store(data);
        this.post({ type: 'data', data, cached: false });
        this.postSessions();
        if (trigger === 'user') vscode.window.setStatusBarMessage(`Issue graph reloaded (${data.nodes.length} items)`, 3000);
      }
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (background) this.post({ type: 'syncError', message: (e as Error).message });
      else this.post({ type: 'error', message: (e as Error).message });
    }
  }

  private async store(data: GraphData) {
    this.data = data;
    this.lastSync = Date.now();
    await this.context.globalState.update(this.cacheKey(), data);
  }

  /** Tells the webview which sessions work on this repo, what each names, and which one is active. */
  private postSessions() {
    const sessions = IssueGraphPanel.sessions?.sessions ?? [];
    const views = sessionViews(sessions, keyOf(this.target), this.data, IssueGraphPanel.sessions?.tab);
    const active = views.find(v => v.active);
    const summary = !this.data
      ? 'graph not loaded yet'
      : active
        ? `active session "${active.label}" → ${active.focus ? `#${active.focus}` : 'nothing it names is loaded in this graph'}`
        : 'the active session is on another repository, or none has been prompted';
    if (summary !== this.lastSessionSummary) IssueGraphPanel.log?.info(`[${keyOf(this.target)}] ${views.length} session(s) here; ${summary}`);
    this.lastSessionSummary = summary;
    this.post({ type: 'sessions', sessions: views });
  }

  private post(msg: unknown) {
    this.panel.webview.postMessage(msg);
  }

  private pinsKey() {
    return `issueGraph.pins:${keyOf(this.target)}`;
  }

  private cacheKey() {
    return `issueGraph.cache:${keyOf(this.target)}`;
  }

  private html(): string {
    const webview = this.panel.webview;
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', f));
    const nonce = randomBytes(16).toString('hex');
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const init = JSON.stringify({
      owner: this.target.owner,
      repo: this.target.repo,
      version: this.context.extension.packageJSON.version,
      pins: this.context.globalState.get<number[]>(this.pinsKey(), []),
    });

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${media('main.css')}" />
  <title>Issue Graph</title>
</head>
<body>
  <header class="toolbar">
    <div class="group segmented" role="group" aria-label="View">
      <button id="viewPinned" title="Pinned items and what they link to">📌 Pinned</button>
      <button id="viewAll" title="The whole graph">All</button>
    </div>
    <div class="group">
      <button id="back" class="secondary" title="Back to the previous view (Alt+←, or the mouse back button)" disabled>← Back</button>
      <input id="search" type="search" placeholder="Search #, title, label, @user…" spellcheck="false" />
      <select id="labelFilter" title="Filter by label"><option value="">All labels</option></select>
    </div>
    <div class="group toggles">
      <label title="Show closed / merged items"><input type="checkbox" id="showClosed" /> Closed</label>
      <select id="prs" title="Which pull requests to show">
        <option value="open">PRs on open issues</option>
        <option value="all">All PRs</option>
        <option value="none">No PRs</option>
      </select>
      <label title="Show items with no relationships"><input type="checkbox" id="showIsolated" /> Unlinked</label>
    </div>
    <div class="group toggles">
      <label title="When you select an item, show only it and its linked items"><input type="checkbox" id="isolate" /> Focus selection</label>
      <select id="depth" title="How far out from the selected item to show">
        <option value="1">1 hop</option>
        <option value="2">2 hops</option>
        <option value="3">3 hops</option>
      </select>
      <label title="Hide item titles; hover an item to see its title (Q)"><input type="checkbox" id="quiet" /> Quiet</label>
      <label title="Focus the epic of the coding-agent session you last prompted, whenever that changes"><input type="checkbox" id="follow" /> Follow session</label>
    </div>
    <div class="group toggles edges">
      <label class="edge-subissue"><input type="checkbox" data-edge="subissue" checked /> Sub-issue</label>
      <label class="edge-blocks"><input type="checkbox" data-edge="blocks" checked /> Blocks</label>
      <label class="edge-closes"><input type="checkbox" data-edge="closes" checked /> Closes</label>
      <label class="edge-mentions"><input type="checkbox" data-edge="mentions" checked /> Mentions</label>
    </div>
    <div class="group">
      <select id="layout" title="Layout">
        <option value="breadthfirst">Hierarchy</option>
        <option value="cose">Force-directed</option>
        <option value="concentric">Concentric</option>
        <option value="grid">Grid</option>
      </select>
      <button id="fit" title="Fit to view">Fit</button>
      <button id="refresh" title="Fetch items changed since the last sync (Shift+click reloads everything)">Refresh</button>
    </div>
  </header>
  <div id="status" class="status"></div>
  <main>
    <div id="cy"></div>
    <div id="focusBar" class="focusbar hidden"><span class="what"></span><button id="showAll" class="secondary">Show full graph <kbd>Esc</kbd></button></div>
    <aside id="details" class="hidden"></aside>
  </main>
  <footer id="legend">
    <span><i class="dot open"></i>Open</span>
    <span><i class="dot completed"></i>Closed (done)</span>
    <span><i class="dot not_planned"></i>Not planned</span>
    <span><i class="dot merged"></i>Merged</span>
    <span><i class="dot draft"></i>Draft</span>
    <span><i class="shape issue"></i>Issue</span>
    <span><i class="shape pr"></i>Pull request</span>
    <span id="counts"></span>
  </footer>
  <script nonce="${nonce}">window.__INIT__ = ${init};</script>
  <script nonce="${nonce}" src="${media('cytoscape.min.js')}"></script>
  <script nonce="${nonce}" src="${media('main.js')}"></script>
</body>
</html>`;
  }

  private dispose() {
    this.loading?.abort();
    if (this.pollTimer) clearInterval(this.pollTimer);
    IssueGraphPanel.panels.delete(keyOf(this.target));
    if (IssueGraphPanel.active === this) IssueGraphPanel.active = undefined;
    this.disposables.forEach(d => d.dispose());
  }
}

function keyOf(t: RepoTarget) {
  return `${t.owner}/${t.repo}`.toLowerCase();
}
