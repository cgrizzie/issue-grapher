import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { fetchIssueGraph, GraphData } from './github';

export interface RepoTarget {
  owner: string;
  repo: string;
}

type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'openUrl'; url: string }
  | { type: 'copy'; text: string }
  | { type: 'webviewError'; message: string };

/** One webview panel per repository. */
export class IssueGraphPanel {
  static readonly viewType = 'issueGraph.panel';
  private static readonly panels = new Map<string, IssueGraphPanel>();
  private static active: IssueGraphPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private loading: AbortController | undefined;
  private data: GraphData | undefined;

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

  static refreshActive() {
    if (IssueGraphPanel.active) {
      IssueGraphPanel.active.load(true);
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
    }, null, this.disposables);
    panel.webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(m), null, this.disposables);
  }

  private async onMessage(m: FromWebview) {
    switch (m.type) {
      case 'ready': {
        // Show the cached graph immediately, then fetch fresh data in the background.
        const cached = this.context.globalState.get<GraphData>(this.cacheKey());
        if (cached) this.post({ type: 'data', data: cached, cached: true });
        this.load(false);
        break;
      }
      case 'refresh':
        this.load(true);
        break;
      case 'openUrl':
        if (/^https:\/\//.test(m.url)) vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case 'webviewError':
        vscode.window.showErrorMessage(`Issue graph view error: ${m.message}`);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage(`Copied ${m.text}`, 2000);
        break;
    }
  }

  private async load(userInitiated: boolean) {
    this.loading?.abort();
    const ctrl = new AbortController();
    this.loading = ctrl;
    const cfg = vscode.workspace.getConfiguration('issueGraph');
    const host = cfg.get<string>('githubHost', 'github.com');
    const isDotCom = host === 'github.com';

    this.post({ type: 'loading', message: 'Signing in to GitHub…' });
    let token: string;
    try {
      const session = await vscode.authentication.getSession(isDotCom ? 'github' : 'github-enterprise', ['repo'], {
        createIfNone: true,
      });
      token = session.accessToken;
    } catch (e) {
      this.post({ type: 'error', message: `GitHub sign-in is required to load issues. (${(e as Error).message})` });
      return;
    }

    try {
      const data = await fetchIssueGraph({
        owner: this.target.owner,
        repo: this.target.repo,
        token,
        maxItems: cfg.get<number>('maxItems', 400),
        includePullRequests: cfg.get<boolean>('includePullRequests', true),
        onlyOpen: cfg.get<string>('states', 'all') === 'open',
        apiUrl: isDotCom ? undefined : `https://${host}/api/graphql`,
        signal: ctrl.signal,
        onProgress: message => this.post({ type: 'loading', message }),
      });
      if (ctrl.signal.aborted) return;
      this.data = data;
      await this.context.globalState.update(this.cacheKey(), data);
      this.post({ type: 'data', data, cached: false });
      if (userInitiated) vscode.window.setStatusBarMessage(`Issue graph refreshed (${data.nodes.length} items)`, 3000);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      this.post({ type: 'error', message: (e as Error).message });
    }
  }

  private post(msg: unknown) {
    this.panel.webview.postMessage(msg);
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
    <div class="group">
      <input id="search" type="search" placeholder="Search #, title, label, @user…" spellcheck="false" />
      <select id="labelFilter" title="Filter by label"><option value="">All labels</option></select>
    </div>
    <div class="group toggles">
      <label title="Show closed / merged items"><input type="checkbox" id="showClosed" /> Closed</label>
      <label title="Show pull requests"><input type="checkbox" id="showPRs" checked /> PRs</label>
      <label title="Show items with no relationships"><input type="checkbox" id="showIsolated" /> Unlinked</label>
    </div>
    <div class="group toggles">
      <label title="When you select an item, show only it and its linked items"><input type="checkbox" id="isolate" /> Focus selection</label>
      <select id="depth" title="How far out from the selected item to show">
        <option value="1">1 hop</option>
        <option value="2">2 hops</option>
        <option value="3">3 hops</option>
      </select>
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
      <button id="refresh" title="Reload from GitHub">Refresh</button>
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
    IssueGraphPanel.panels.delete(keyOf(this.target));
    if (IssueGraphPanel.active === this) IssueGraphPanel.active = undefined;
    this.disposables.forEach(d => d.dispose());
  }
}

function keyOf(t: RepoTarget) {
  return `${t.owner}/${t.repo}`.toLowerCase();
}
