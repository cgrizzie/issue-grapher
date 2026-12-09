# Claude Code integration

`issue-graph.sh` keeps a [session file](../../README.md#session-files) for each Claude Code session, so the graph shows what each session is working on and follows the one you last prompted.

## What it records

The session's issues, strongest evidence first:

1. The epic set with `/epic <N>` (an issue number or URL). `/epic off` clears it, and `/epic` alone shows it. The hook answers `/epic` itself, so no model turn runs.
2. The issues that the PR for the session's worktree branch closes.
3. Numbers in that branch's name, such as `fix/7012-retry` or `chore/6242-doe`.
4. That PR itself.
5. `#N` and issue or PR URLs for the same repository in your prompts. The first 10 are kept.
6. Bare 4–6 digit numbers in prompts, such as "merge 9554", unless they're part of a path, version, time or date. They go in `loose`, which the extension uses only when nothing above gives an item, and only for open items, because a bare number may be a port or a count.

The hook also records the session's title (the one Claude Code shows on its tab), so switching to a session's tab makes the graph follow it. Prompts Claude Code sends by itself, such as "Continue from where you left off." on resume and task notifications, don't count as you working in the session. When a session ends, its file is marked ended rather than removed, so a reloaded window's resumed sessions keep their epic and issues; ended files nobody resumes go after a day.

The worktree is the one the session works in. That's its `cwd` when that is a linked worktree, otherwise the linked worktree it last edited a file in, `cd`'d into or ran `git -C` against. The main checkout never counts, because every session working there shares its branch. The hook asks GitHub about the PR when the worktree changes, after `gh pr create`, and on a prompt at most every 15 minutes.

## Install

Needs `bash`, `jq`, `flock`, `git` and an authenticated `gh`. Building the extension also needs Node.js.

```bash
gh repo clone cgrizzie/issue-grapher ~/src/issue-grapher
~/src/issue-grapher/integrations/claude-code/install.sh
```

The script installs `issue-graph.sh` into `~/.claude/hooks/` and the `/epic` skill into `~/.claude/skills/`. It then adds the hooks below to `~/.claude/settings.json`, after backing the file up, and builds and installs the extension. Pass `--no-extension` to skip the extension. Running it again replaces its own hook entries rather than adding more.

The hooks it adds:

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/issue-graph.sh", "async": true, "timeout": 30 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/issue-graph.sh", "timeout": 5 }] }],
    "PostToolUse": [{
      "matcher": "Bash|Edit|Write|NotebookEdit|EnterWorktree|ExitWorktree",
      "hooks": [{ "type": "command", "command": "~/.claude/hooks/issue-graph.sh", "async": true, "timeout": 30 }]
    }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "~/.claude/hooks/issue-graph.sh", "timeout": 5 }] }]
  }
}
```

`UserPromptSubmit` runs synchronously so it can answer `/epic`. It takes about 25 ms. The others run in the background.

The `/epic` skill is a fallback for clients where the hook doesn't see the command before it expands.

Sessions that started before the hooks were installed appear once you next prompt them. Set `ISSUE_GRAPH_SESSIONS_DIR` to write somewhere other than `~/.claude/issue-graph/sessions`, and set `issueGraph.sessions.folder` to match.
