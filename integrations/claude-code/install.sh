#!/usr/bin/env bash
# Sets up the Claude Code side of GitHub Issue Graph's session following on this machine, and builds and
# installs the extension. Run it from a clone of the repository:
#
#   integrations/claude-code/install.sh [--no-extension]
#
# Safe to re-run: it replaces its own hook entries in ~/.claude/settings.json rather than adding more,
# and backs the file up first.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$here/../.." && pwd)
claude="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
hook="$claude/hooks/issue-graph.sh"
settings="$claude/settings.json"
with_extension=1
[ "${1:-}" = "--no-extension" ] && with_extension=''

say() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }

# --- prerequisites
missing=''
for cmd in bash jq flock git gh; do command -v "$cmd" >/dev/null || missing="$missing $cmd"; done
if [ -n "$missing" ]; then
  echo "Missing:$missing. Install them and run this again." >&2
  exit 1
fi
gh auth status >/dev/null 2>&1 || warn "gh isn't signed in, so the hook can't read branches' PRs. Run: gh auth login"

# --- hook script and /epic skill
say "Installing the hook script to $hook"
install -d "$claude/hooks" "$claude/skills/epic"
install -m 755 "$here/issue-graph.sh" "$hook"
say "Installing the /epic skill"
install -m 644 "$here/skills/epic/SKILL.md" "$claude/skills/epic/SKILL.md"

# --- hooks in settings.json
[ -f "$settings" ] || echo '{}' >"$settings"
jq empty "$settings" 2>/dev/null || { echo "$settings isn't valid JSON; fix it and run this again." >&2; exit 1; }
backup="$settings.bak.$(date +%Y%m%d-%H%M%S)"
cp "$settings" "$backup"
say "Adding the hooks to $settings (backup: $backup)"
tmp=$(mktemp)
jq --arg h "$hook" '
  # Drop entries this script added before, then any groups that leaves empty.
  def strip: map(.hooks |= map(select((.command // "") | endswith("issue-graph.sh") | not))) | map(select(.hooks | length > 0));
  def add($event; $group): .hooks[$event] = (((.hooks[$event] // []) | strip) + [$group]);
  .hooks = (.hooks // {})
  | add("SessionStart"; {hooks: [{type: "command", command: $h, async: true, timeout: 30}]})
  | add("UserPromptSubmit"; {hooks: [{type: "command", command: $h, timeout: 5}]})
  | add("PostToolUse"; {matcher: "Bash|Edit|Write|NotebookEdit|EnterWorktree|ExitWorktree",
                         hooks: [{type: "command", command: $h, async: true, timeout: 30}]})
  | add("SessionEnd"; {hooks: [{type: "command", command: $h, timeout: 5}]})' "$settings" >"$tmp"
mv "$tmp" "$settings"

# --- extension
if [ -n "$with_extension" ]; then
  if ! command -v npm >/dev/null; then
    warn "npm isn't installed, so the extension wasn't built. Install Node.js and run this again, or pass --no-extension."
  else
    say "Building the extension"
    (cd "$repo_root" && npm ci --silent && npm run --silent compile && npx --yes @vscode/vsce package --no-dependencies >/dev/null)
    vsix=$(ls -t "$repo_root"/github-issue-graph-*.vsix | head -1)
    if command -v code >/dev/null && code --install-extension "$vsix" --force >/dev/null 2>&1; then
      say "Installed $(basename "$vsix"). Reload the VS Code window to use it."
    else
      warn "Couldn't install it from this shell. In VS Code, run 'Extensions: Install from VSIX…' and pick $vsix"
    fi
  fi
fi

say "Done."
echo "Running Claude sessions pick the hooks up on their next prompt. In a session, /epic <N> points the graph at an epic."
