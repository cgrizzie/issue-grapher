# GitHub Issue Graph for VS Code

See how your GitHub issues and pull requests connect, without leaving the editor.

![Hierarchy view](media/screenshot-hierarchy.png)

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
   - **Click** a node to focus on it: the graph narrows to that item and its direct links, centred on it. Items pointing at it (parent, blocked by, closed by, mentioned by) are on the left; items it points at (sub-issues, blocks, closes, mentions) are on the right. Click any neighbour, or a link in the details panel, to walk the graph. Use the **1 / 2 / 3 hops** selector to widen the view, and **Esc** (or *Show full graph*) to return to exactly where you were.
   - Turn off **Focus selection** to keep the whole graph visible instead. Clicking then centres the node and dims everything outside its direct links.
   - **Double-click** a node to open it on GitHub.
   - **Hover** a node to highlight its neighbours.
   - **Search** matches `#123`, words in titles, label names, or `@user` (author or assignee). Press Enter to zoom to the matches and Esc to clear.
   - The **label filter** shows the issues with that label plus their direct neighbours, dimmed, for context.
   - The **toggles** show or hide closed items, PRs, unlinked items, and each link type. By default, closed items are shown and *Mentions* links are hidden, since those are the noisiest.
   - **Layouts:** Hierarchy (the default: epics → sub-issues → PRs, left to right), Force-directed (clusters), Concentric (most-linked items in the middle), Grid.

The last result is cached per repository, so reopening a graph is instant while fresh data loads in the background. Panels reopen automatically after a VS Code restart.

## Settings

| Setting | Default | |
|---|---|---|
| `issueGraph.maxItems` | `400` | Most issues to load, newest-updated first. Pull requests have their own limit of the same size. |
| `issueGraph.includePullRequests` | `true` | Load PRs as nodes. |
| `issueGraph.states` | `all` | `open` fetches only open items (faster on big repos). |
| `issueGraph.githubHost` | `github.com` | Set to a GitHub Enterprise Server host. This uses the `github-enterprise` sign-in. |

GitHub Enterprise Server versions without sub-issues or dependencies are detected automatically. Those link types are skipped and a note appears in the status line.

## Build & install

```bash
npm install
npm run compile          # copies cytoscape into media/ and compiles TypeScript
npx vsce package --no-dependencies
code --install-extension github-issue-graph-0.1.0.vsix
```

For development, open this folder in VS Code and press **F5** to launch an Extension Development Host.

## How it works

- `src/github.ts` makes paginated GitHub GraphQL calls (issues and PRs), parses references, and builds a de-duplicated graph. It doesn't depend on `vscode`, so it can be unit-tested with plain Node.
- `src/panel.ts` manages one webview per repo: sign-in, caching, a strict CSP, and messaging.
- `media/main.js` is the webview UI, built on [Cytoscape.js](https://js.cytoscape.org/). It loads locally, so no CDN is needed.

Only links between items inside the same repository are drawn. References to other repos are ignored.
