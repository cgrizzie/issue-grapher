import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { activeSession, loadSessions, SessionFile } from './sessions';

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

  constructor(private readonly log: vscode.LogOutputChannel) {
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
    const active = activeSession(next);
    this.log.info(
      `Sessions: ${next.length} live; active: ${active ? describe(active) : 'none (no session has been prompted)'}`,
    );
    for (const s of next) if (s !== active) this.log.debug(`  ${describe(s)}`);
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

function describe(s: SessionFile): string {
  const parts = [`"${s.label ?? s.sessionId.slice(0, 8)}" on ${s.repo}`];
  if (s.epic) parts.push(`epic #${s.epic}`);
  if (s.issues?.length) parts.push(`issues ${s.issues.map(n => '#' + n).join(' ')}`);
  if (s.loose?.length) parts.push(`loose ${s.loose.join(' ')}`);
  if (s.lastPromptAt) parts.push(`prompted ${s.lastPromptAt}`);
  return parts.join(', ');
}
