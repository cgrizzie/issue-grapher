import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { activeSession, displayName, loadSessions, SessionFile, sessionForTab, TabFocus } from './sessions';

/**
 * Watches the sessions folder (see `SessionFile`) and fires whenever the set of live sessions may have
 * changed. One instance serves every graph panel.
 */
export class SessionWatcher implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SessionFile[]>();
  readonly onDidChange = this.emitter.event;
  private watcher: fs.FSWatcher | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners: vscode.Disposable[] = [];
  /** Tab labels already reported as matching no session, so each is logged once. */
  private readonly unmatchedTabs = new Set<string>();
  sessions: SessionFile[] = [];
  private lastLogKey = '';
  /** The session whose tab the person switched to last. */
  tab: TabFocus | undefined;

  constructor(private readonly log: vscode.LogOutputChannel) {
    this.listeners.push(
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('issueGraph.sessions')) this.start();
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => this.onTabs()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.onTabs()),
    );
    this.start();
  }

  /**
   * Switching to a coding-agent session's editor tab makes that session the active one, as prompting it
   * would. Agent tabs are webviews whose view type names the agent (Claude Code's contains "claude"); the
   * tab's label is matched to the session's title.
   */
  private onTabs() {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!tab || !(tab.input instanceof vscode.TabInputWebview) || !/claude/i.test(tab.input.viewType)) return;
    const s = sessionForTab(tab.label, this.sessions);
    if (!s) {
      if (!this.unmatchedTabs.has(tab.label)) {
        this.unmatchedTabs.add(tab.label);
        this.log.info(`Tabs: "${tab.label}" (${tab.input.viewType}) matches no session's title`);
      }
      return;
    }
    const before = activeSession(this.sessions, this.tab);
    this.tab = { sessionId: s.sessionId, at: Date.now() };
    if (before?.sessionId === s.sessionId) return;
    this.log.info(`Tabs: switched to "${tab.label}"; active: ${describe(s)}`);
    this.lastLogKey = '';
    this.emitter.fire(this.sessions);
  }

  private config() {
    const cfg = vscode.workspace.getConfiguration('issueGraph.sessions');
    const raw = cfg.get<string>('folder', '~/.claude/issue-graph/sessions');
    const dir = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
    return { enabled: cfg.get<boolean>('enabled', true), dir, maxAgeMs: cfg.get<number>('maxAgeHours', 72) * 3600_000 };
  }

  private start() {
    this.stop();
    const { enabled, dir } = this.config();
    if (!enabled) {
      this.log.info('Sessions: off (issueGraph.sessions.enabled)');
      this.publish([]);
      return;
    }
    this.log.info(`Sessions: reading ${dir}`);
    this.watch(dir);
    // Also re-read now and then, to expire sessions that went quiet and to cover a failed watch.
    this.timer = setInterval(() => this.schedule(), 30_000);
    this.schedule();
  }

  /** Watch the folder for changes. On failure the periodic re-read still picks them up, and the next one retries. */
  private watch(dir: string) {
    if (this.watcher) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, () => this.schedule());
      this.watcher.on('error', e => {
        this.log.warn(`Sessions: watching ${dir} failed (${e.message}); re-reading every 30 seconds until it can watch again`);
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch (e) {
      this.log.warn(`Sessions: can't watch ${dir} (${(e as Error).message}); re-reading every 30 seconds instead`);
    }
  }

  private schedule() {
    if (this.debounce) clearTimeout(this.debounce);
    // Hooks write with a rename, which arrives as several events in quick succession.
    this.debounce = setTimeout(() => this.reload(), 150);
  }

  private async reload() {
    const { enabled, dir, maxAgeMs } = this.config();
    if (!enabled) return;
    this.watch(dir);
    this.publish(await loadSessions(dir, Date.now(), maxAgeMs));
  }

  private publish(next: SessionFile[]) {
    if (JSON.stringify(next) === JSON.stringify(this.sessions)) return;
    this.sessions = next;
    const active = activeSession(next, this.tab);
    const line = `Sessions: ${next.length} live; active: ${active ? describe(active) : 'none (no session has been prompted)'}`;
    // Every tool call in any session touches its file, so only a change to which session is active, or to
    // what it names, is worth an info line; the rest is debug.
    const key = JSON.stringify([next.length, active && [active.sessionId, active.epic, active.issues, active.loose]]);
    if (key !== this.lastLogKey) this.log.info(line);
    else this.log.debug(line);
    this.lastLogKey = key;
    for (const s of next) if (s !== active) this.log.trace(`  ${describe(s)}`);
    this.emitter.fire(next);
  }

  private stop() {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  dispose() {
    this.stop();
    if (this.debounce) clearTimeout(this.debounce);
    this.listeners.forEach(l => l.dispose());
    this.emitter.dispose();
  }
}

function describe(s: SessionFile): string {
  const parts = [`"${displayName(s)}" on ${s.repo}`];
  if (s.epic) parts.push(`epic #${s.epic}`);
  if (s.issues?.length) parts.push(`issues ${s.issues.map(n => '#' + n).join(' ')}`);
  if (s.loose?.length) parts.push(`loose ${s.loose.join(' ')}`);
  if (s.lastPromptAt) parts.push(`prompted ${s.lastPromptAt}`);
  return parts.join(', ');
}
