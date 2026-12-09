# GitHub Issue Graph for VS Code

See how your GitHub issues and pull requests connect, without leaving the editor.

![A busy repository in the force-directed layout, with titles hidden (Quiet mode)](media/screenshot-overview.png)

## Build & install

```bash
npm install
npm run compile          # copies cytoscape into media/ and compiles TypeScript
npx vsce package --no-dependencies
code --install-extension github-issue-graph-0.4.4.vsix
```

`npm test` runs the data-layer tests (`src/test/`) against a fake GitHub endpoint.

For development, open this folder in VS Code and press **F5** to launch an Extension Development Host.

## What it shows

| Link | Drawn as | Where it comes from |
|---|---|---|
| **Sub-issue** | solid blue arrow, parent → child | GitHub sub-issues (`parent` / `subIssues`) |
| **Blocks** | solid red line with a ⊣ end, blocker → blocked | GitHub issue dependencies (`blockedBy`) |
| **Closes** | dashed purple arrow, PR → issue | `closingIssuesReferences`, linked PRs, "Fixes #12" |
| **Mentions** | dotted grey arrow | `#12`, `owner/repo#12` or issue URLs in bodies, plus cross-reference timeline events |

When two items are linked in more than one way, only the strongest link is drawn (sub-issue > blocks > closes > mentions).

Node colour shows state: green = open, purple = closed as done or merged, grey = draft or not planned, red = closed PR. Issues are circles with an issue icon. Pull requests are diamonds with a branch icon, and their titles start with "PR". The icons hide when zoomed far out, but the shapes stay distinct. Bigger nodes have more links.

## Usage

1. Open a folder whose git remote points at GitHub. Run **GitHub Issue Graph: Open Issue Graph** from the Command Palette.
   - The repo comes from your `upstream` remote, then `origin`. If no remote is found, you're asked for `owner/repo`.
   - To pick any repo, run **Open Issue Graph for Repository…**.
2. The first time, VS Code asks you to sign in to GitHub using its built-in GitHub account. No personal access token is needed.
3. Explore the graph:
   - **Click** a node to focus on it: the graph narrows to that item and its direct links. Items pointing at it (parent, blocked by, closed by, mentioned by) come before it; items it points at (sub-issues, blocks, closes, mentions) come after it. In a wide panel that's left to right, in a tall one top to bottom, whichever lets the items be drawn bigger, and long levels fold so each item's own links stay together. The view fits what's shown and refits when the panel is resized. Click any neighbour, or a link in the details panel, to walk the graph. Use the **1 / 2 / 3 hops** selector to widen the view, and **Esc** (or *Show full graph*) to return to exactly where you were.
   - Turn off **Focus selection** to keep the whole graph visible instead. Clicking then centres the node and dims everything outside its direct links.
   - The **details** pane sits on the right of a wide panel and along the bottom of a tall one, where the item's links flow into columns. The **⤓ / ⇥** button in its corner moves it, and that choice is remembered.
   - **Pin** the handful of issues or PRs you're actively working on: select one and click **📌 Pin** in the details panel, or press **P**. Pinned items get a gold halo and a 📌, always show whatever the filters say, and are saved per repository. While anything is pinned, the graph opens in the **📌 Pinned** view, showing just the pinned items and what they link to directly. Click **All** (next to it, at the left of the toolbar) for the whole graph, and **📌 Pinned** to come back.
   - **Back** (the toolbar button, **Alt+←**, or the mouse back button) returns to the view before your last click: the previously selected item, or the full graph at the zoom and position you left it.
   - **Double-click** a node to open it on GitHub.
   - **Hover** a node to highlight its neighbours.
   - **Quiet** (toolbar, or press **Q**) hides item titles so the shape of the graph stands out. Hover an item to see its title; the selected and focused items keep theirs.
   - **Search** matches `#123`, words in titles, label names, or `@user` (author or assignee). Press Enter to zoom to the matches and Esc to clear.
   - The **label filter** shows the issues with that label plus their direct neighbours, dimmed, for context.
   - The **PR filter** shows *PRs on open issues* by default: only pull requests linked to at least one open issue, through a link type that's switched on. Switch it to *All PRs* or *No PRs*.
   - The **toggles** show or hide closed items, unlinked items, and each link type. By default, closed items are shown and *Mentions* links are hidden, since those are the noisiest.
   - **Layouts:** Hierarchy (the default: epics → sub-issues → PRs, left to right), Force-directed (clusters), Concentric (most-linked items in the middle), Grid. In Hierarchy, pull requests always sit to the right of (below) the issues they link to: each PR goes one level past the deepest issue it links to, and an issue linked only through a PR starts its own tree beside that PR's tree, rather than hanging off the PR. Each connected group is kept together, and the groups are packed into columns that fit the panel's shape.

The Hierarchy layout, with epics, their sub-issues, and the PRs that close them:

![Hierarchy layout](media/screenshot-hierarchy.png)

Clicking an item focuses on it, with its details alongside:

![An issue in focus, with its parent, blocker and closing PR, and the details panel](media/screenshot-details.png)

With items pinned, the graph opens on just those items and what they link to:

![The Pinned view: three pinned items and their links](media/screenshot-pinned.png)

## Following coding-agent sessions

If you run coding agents such as Claude Code on the repository, the graph can show what each session is working on and follow the one you're talking to:

- Items a session is working on get a 🤖, and the details panel lists the sessions under **Sessions**.
- With **Follow session** on (the default), the graph focuses the epic of the session you last sent a prompt to or switched to, whenever that changes. Switching to a session's editor tab counts when the tab's label matches the session's `title`; Claude Code's tabs are recognised. Prompting the same session again doesn't move the graph, so browsing isn't undone. Turn it off to keep the graph still. The footer shows which session the graph is following. If the graph is hidden when the session changes, it follows as soon as it's visible again.
- **GitHub Issue Graph: Show Log** shows each change to the sessions and each follow decision, including why the graph didn't move.

The epic is the session's explicit epic if it set one. Otherwise it's the nearest epic that most of the session's issues belong to: an issue with sub-issues of its own is its own epic, and any other issue's epic is its parent. A PR counts as the issue it closes. The graph doesn't climb further, so a session stays on its own epic rather than an umbrella over many; the focused view shows the umbrella beside it.

### Session files

Sessions announce themselves by writing one JSON file per session into `issueGraph.sessions.folder` (default `~/.claude/issue-graph/sessions`). The extension only reads them. It ignores files it can't parse and sessions that haven't updated for `issueGraph.sessions.maxAgeHours`.

```json
{
  "v": 1,
  "sessionId": "5a1c…",
  "repo": "owner/repo",
  "label": "fix/7012-retry-backoff",
  "epic": 6900,
  "issues": [7012, 7040],
  "lastPromptAt": "2026-12-07T18:52:35Z",
  "updatedAt": "2026-12-07T18:52:35Z"
}
```

| Field | |
|---|---|
| `sessionId`, `repo` | Required. `repo` is `owner/repo`; only graphs of that repository show the session. |
| `label` | Shown in the graph when there's no `title`, such as the branch name. |
| `title` | The session's title as its editor tab shows it. Switching to that tab makes the session the active one. |
| `endedAt` | Set when the session ends; the graph ignores it until it's resumed and this is removed. |
| `epic` | The epic the session was told it's on. Wins over `issues`. |
| `issues` | Issues and PRs the session is working on, strongest evidence first. |
| `loose` | Weaker evidence that may not be items at all, such as bare numbers in prompts. Used only when `epic` and `issues` give nothing, and only open items count. |
| `lastPromptAt` | When the person last prompted the session. The most recent one, across all repositories, is the session the graph follows. |
| `updatedAt` | When the file last changed. |

Write the file atomically (write a temporary file, then rename it). When the session ends, set `endedAt` (or delete the file); keeping the file lets a resumed session pick up where it was.

### Claude Code

A hook script for Claude Code that keeps these files up to date is in [`integrations/claude-code/`](integrations/claude-code/). It reads a session's issues from its worktree's branch and that branch's PR, and from `#N` mentions in prompts. `/epic <N>` sets the epic explicitly.

## Staying up to date

An open graph checks GitHub every minute (`issueGraph.pollIntervalSeconds`) and fetches only the issues and PRs updated since the newest one it already has. Changed items update in place. New items appear next to something they link to, and the view, including a focused one, stays where it is. The footer shows when the graph last synced, or "sync failed" (hover for the reason). Hidden panels skip polls and catch up as soon as they're shown again.

**Refresh** fetches the same way. **Shift+click Refresh**, or run **GitHub Issue Graph: Reload All Items**, to fetch everything again. That's the only way to drop items that were deleted or moved to another repository, and it re-lays out the graph. Changing a setting that affects what's fetched (`maxItems`, `includePullRequests`, `states`, `githubHost`) also triggers a full reload.

The last result is cached per repository, so reopening a graph is instant, and only what changed since is fetched. Panels reopen automatically after a VS Code restart.

## Which items are loaded

The graph loads up to `issueGraph.maxItems` issues and as many pull requests: open items first, most recently updated first, then the most recently updated closed ones if there's room.

It also loads the items outside that window that open items depend on: an open issue's parent, sub-issues, blockers and closing PRs, and the issues an open PR closes. So an epic shows its closed sub-issues even when closed issues didn't fit. Links between closed items (a merged PR and the closed issue it fixed) don't pull anything in. Numbers GitHub can't find, such as deleted or transferred issues, are remembered and not looked up again.

## Settings

| Setting | Default | |
|---|---|---|
| `issueGraph.maxItems` | `600` | Most issues to load: open ones first (most recently updated first), then, if there's room, the most recently updated closed ones. Pull requests have their own limit of the same size, chosen the same way. Items outside this window that open items depend on are loaded as well (see below). |
| `issueGraph.includePullRequests` | `true` | Load PRs as nodes. |
| `issueGraph.states` | `all` | `open` fetches only open items (faster on big repos). |
| `issueGraph.pollIntervalSeconds` | `60` | How often to check for changed items (minimum 15). `0` turns polling off. |
| `issueGraph.sessions.enabled` | `true` | Show and follow coding-agent sessions. |
| `issueGraph.sessions.folder` | `~/.claude/issue-graph/sessions` | Where sessions write their files. |
| `issueGraph.sessions.maxAgeHours` | `72` | Ignore sessions whose file hasn't changed for this long. |
| `issueGraph.githubHost` | `github.com` | Set to a GitHub Enterprise Server host. This uses the `github-enterprise` sign-in. |

GitHub Enterprise Server versions without sub-issues or dependencies are detected automatically. Those link types are skipped and a note appears in the status line.

## How it works

- `src/github.ts` makes paginated GitHub GraphQL calls (issues and PRs), parses references, and builds a de-duplicated graph. It keeps the links each item asserts, so an update can replace an item's links without refetching the rest. It doesn't depend on `vscode`, so it can be unit-tested with plain Node.
- `src/sessions.ts` reads session files and works out which items each session names and which epic to follow. Like `github.ts`, it doesn't depend on `vscode`. `src/sessionWatcher.ts` watches the folder and tells every open graph.
- `src/panel.ts` manages one webview per repo: sign-in, caching, a strict CSP, and messaging.
- `media/main.js` is the webview UI, built on [Cytoscape.js](https://js.cytoscape.org/). It loads locally, so no CDN is needed.

Only links between items inside the same repository are drawn. References to other repos are ignored.
