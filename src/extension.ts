import * as vscode from 'vscode';
import { parseRepoSpec } from './github';
import { IssueGraphPanel, RepoTarget } from './panel';
import { SessionWatcher } from './sessionWatcher';

export function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('Issue Graph', { log: true });
  IssueGraphPanel.log = log;
  IssueGraphPanel.sessions = new SessionWatcher(log);
  context.subscriptions.push(
    log,
    IssueGraphPanel.sessions,
    vscode.commands.registerCommand('issueGraph.showLog', () => log.show()),
    vscode.commands.registerCommand('issueGraph.open', async () => {
      const target = (await detectWorkspaceRepo()) ?? (await promptForRepo());
      if (target) IssueGraphPanel.show(context, target);
    }),
    vscode.commands.registerCommand('issueGraph.openForRepo', async (spec?: string) => {
      const target = typeof spec === 'string' ? toTarget(spec) : await promptForRepo(await detectWorkspaceRepo());
      if (target) IssueGraphPanel.show(context, target);
    }),
    vscode.commands.registerCommand('issueGraph.refresh', () => IssueGraphPanel.refreshActive()),
    vscode.commands.registerCommand('issueGraph.reloadAll', () => IssueGraphPanel.refreshActive(true)),
    vscode.window.registerWebviewPanelSerializer(IssueGraphPanel.viewType, {
      async deserializeWebviewPanel(panel, state: { owner?: string; repo?: string } | undefined) {
        if (state?.owner && state?.repo) {
          IssueGraphPanel.revive(context, panel, { owner: state.owner, repo: state.repo });
        } else {
          panel.dispose();
        }
      },
    }),
  );
}

export function deactivate() {}

function host(): string {
  return vscode.workspace.getConfiguration('issueGraph').get<string>('githubHost', 'github.com');
}

function toTarget(spec: string): RepoTarget | undefined {
  const parsed = parseRepoSpec(spec);
  if (!parsed) {
    vscode.window.showErrorMessage(`"${spec}" doesn't look like owner/repo or a GitHub URL.`);
  }
  return parsed;
}

async function promptForRepo(initial?: RepoTarget): Promise<RepoTarget | undefined> {
  const value = await vscode.window.showInputBox({
    title: 'GitHub Issue Graph',
    prompt: 'Repository to visualise (owner/repo or URL)',
    placeHolder: 'microsoft/vscode',
    value: initial ? `${initial.owner}/${initial.repo}` : undefined,
    validateInput: v => (parseRepoSpec(v) ? undefined : 'Enter owner/repo or a GitHub URL'),
  });
  return value ? toTarget(value) : undefined;
}

/**
 * Finds a GitHub remote for the open workspace using the built-in Git extension.
 * Prefers `upstream` (where issues usually live for forks), then `origin`, then anything on the host.
 * If several repositories are open, asks which one.
 */
async function detectWorkspaceRepo(): Promise<RepoTarget | undefined> {
  const gitExt = vscode.extensions.getExtension<any>('vscode.git');
  if (!gitExt) return undefined;
  try {
    const api = (gitExt.isActive ? gitExt.exports : await gitExt.activate()).getAPI(1);
    const h = host().toLowerCase();
    const found = new Map<string, RepoTarget>();
    for (const repo of api.repositories as any[]) {
      const remotes: { name: string; fetchUrl?: string; pushUrl?: string }[] = repo.state.remotes;
      const ranked = [...remotes].sort((a, b) => rank(a.name) - rank(b.name));
      for (const r of ranked) {
        const url = r.fetchUrl ?? r.pushUrl;
        if (!url || !url.toLowerCase().includes(h)) continue;
        const t = parseRepoSpec(url);
        if (t) {
          found.set(`${t.owner}/${t.repo}`, t);
          break;
        }
      }
    }
    if (found.size <= 1) return [...found.values()][0];
    const pick = await vscode.window.showQuickPick([...found.keys()], { title: 'Which repository?' });
    return pick ? found.get(pick) : undefined;
  } catch {
    return undefined;
  }
}

function rank(remote: string): number {
  return remote === 'upstream' ? 0 : remote === 'origin' ? 1 : 2;
}
