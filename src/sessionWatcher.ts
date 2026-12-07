import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadSessions, SessionFile } from './sessions';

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
  private readonly configListener: vscode.Disposable;
  sessions: SessionFile[] = [];

  constructor() {
    this.configListener = vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('issueGraph.sessions')) this.start();
    });
    this.start();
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
      this.publish([]);
      return;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, () => this.schedule());
      this.watcher.on('error', () => this.stop());
    } catch {
      // Can't watch (permissions, odd filesystem): the periodic re-read below still picks changes up.
    }
    // Also re-read now and then, to expire sessions that went quiet and to cover a failed watch.
    this.timer = setInterval(() => this.schedule(), 30_000);
    this.schedule();
  }

  private schedule() {
    if (this.debounce) clearTimeout(this.debounce);
    // Hooks write with a rename, which arrives as several events in quick succession.
    this.debounce = setTimeout(() => this.reload(), 150);
  }

  private async reload() {
    const { dir, maxAgeMs } = this.config();
    this.publish(await loadSessions(dir, Date.now(), maxAgeMs));
  }

  private publish(next: SessionFile[]) {
    if (JSON.stringify(next) === JSON.stringify(this.sessions)) return;
    this.sessions = next;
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
    this.configListener.dispose();
    this.emitter.dispose();
  }
}
