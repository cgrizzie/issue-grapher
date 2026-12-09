#!/usr/bin/env bash
# Tells the GitHub Issue Graph VS Code extension (cgrizzie/issue-grapher) what this Claude Code session
# is working on, by keeping one JSON file per session in $ISSUE_GRAPH_SESSIONS_DIR. The extension shows
# a 🤖 on those items and follows the epic of the session you last prompted.
#
# As a hook it reads the hook's JSON on stdin and acts on hook_event_name:
#   SessionStart      create the file; read the issues from the branch if cwd is a worktree
#   UserPromptSubmit  mark this the active session; note issues the prompt mentions;
#                     handle `/epic <N>|off` itself (blocked, so it costs no model turn).
#                     Prompts Claude Code sends by itself (resuming, task notifications) are ignored.
# Each event also refreshes the session's title, which the extension matches to its editor tab.
#   PostToolUse       when a tool touches a different worktree, or runs `gh pr create`, re-read the issues
#   SessionEnd        mark the file ended (resuming the session clears it; ended files go after a day)
# Run directly:
#   issue-graph.sh set-epic <session-id> <N|off>   (used by the /epic skill if the hook didn't catch it)
#   issue-graph.sh derive <session-id> <worktree>  (background re-read, spawned by this script)
#
# Where the issues come from, strongest first: the epic set with /epic; the issues the branch's PR closes;
# numbers in the branch name; the PR itself; #N or issue URLs in prompts. The extension goes from these to
# their nearest epic. Bare numbers in prompts ("merge 9554") go in `loose`, which the extension uses only
# when nothing stronger is known.
set -uo pipefail

DIR="${ISSUE_GRAPH_SESSIONS_DIR:-$HOME/.claude/issue-graph/sessions}"
STALE_SECONDS=900 # re-ask GitHub about the branch's PR at most this often per session
MAX_MENTIONS=10
mkdir -p "$DIR"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# The session's title as its tab shows it: the latest title entry in the transcript (renamed, else generated).
title_of() {
  [ -f "$1" ] || return 0
  tac "$1" 2>/dev/null | grep -m1 -E '"type":"(custom-title|ai-title)"' | jq -r '.customTitle // .aiTitle // empty' 2>/dev/null
}

# owner/repo of the GitHub remote of a directory (upstream before origin), or nothing.
repo_of() {
  local url
  url=$(git -C "$1" remote get-url upstream 2>/dev/null || git -C "$1" remote get-url origin 2>/dev/null) || return 0
  [[ $url =~ github\.com[:/]([^/]+)/([^/]+)$ ]] || return 0
  printf '%s/%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]%.git}"
}

# The root of the linked worktree a path is in (walking up past paths that don't exist yet), or nothing.
# The main checkout doesn't count: its branch is shared by every session working there.
worktree_of() {
  local p=$1 top gd cd
  while [ -n "$p" ] && [ ! -e "$p" ]; do p=$(dirname "$p"); done
  [ -d "$p" ] || p=$(dirname "$p")
  top=$(git -C "$p" rev-parse --show-toplevel 2>/dev/null) || return 0
  gd=$(git -C "$top" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  cd=$(git -C "$top" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 0
  [ "$gd" != "$cd" ] && printf '%s' "$top"
}

# apply <session-id> <jq filter> [jq args...]: read-modify-write the session file under a lock, atomically.
# After the filter, it stamps v, sessionId and updatedAt, and recomputes `issues` from `derived` + `mentioned`.
apply() {
  local sid=$1 filter=$2 file="$DIR/$1.json"
  shift 2
  (
    flock -w 5 9 || exit 0
    cur=$(cat "$file" 2>/dev/null) || cur='{}'
    [ -n "$cur" ] || cur='{}'
    jq --arg sid "$sid" --arg now "$(now)" "$@" "
      def uniq: reduce .[] as \$n ([]; if any(.[]; . == \$n) then . else . + [\$n] end);
      $filter
      | .v = 1 | .sessionId = \$sid | .updatedAt = \$now
      | .issues = (((.derived // []) + (.mentioned // [])) | uniq | .[:20])
      | if .loose then .loose -= .issues else . end" \
      <<<"$cur" >"$file.tmp.$$" && mv "$file.tmp.$$" "$file"
  ) 9>"$DIR/.$sid.lock"
}

# Read the worktree's branch and its PR, and record the issues they name.
derive() {
  local sid=$1 wt=$2 branch repo nums pr_json
  branch=$(git -C "$wt" branch --show-current 2>/dev/null) || return 0
  repo=$(repo_of "$wt")
  [ -n "$branch" ] && [ -n "$repo" ] || return 0
  # Numbers in the branch name, such as fix/7012-foo or 6242-doe.
  nums=$(grep -oE '(^|[/_-])[0-9]{2,6}([/_-]|$)' <<<"$branch" | tr -dc '0-9\n' | jq -Rn '[inputs | select(length > 0) | tonumber]')
  pr_json=$(gh pr view "$branch" --repo "$repo" --json number,closingIssuesReferences 2>/dev/null) || pr_json='{}'
  apply "$sid" '
    .repo = $repo | .worktree = $wt | .branch = $branch | .label = $branch | .derivedAt = $now
    | .derived = ([($pr.closingIssuesReferences // [])[].number] + $nums + ([$pr.number // empty]))' \
    --arg repo "$repo" --arg wt "$wt" --arg branch "$branch" --argjson nums "${nums:-[]}" --argjson pr "$pr_json"
}

derive_in_background() {
  setsid nohup "$0" derive "$1" "$2" </dev/null >/dev/null 2>&1 &
}

set_epic() { # <session-id> <arg> <dir for the repo> -> prints what it did
  local sid=$1 arg=$2 dir=$3 file="$DIR/$1.json" repo
  repo=$(jq -r '.repo // empty' "$file" 2>/dev/null)
  [ -n "$repo" ] || repo=$(repo_of "$dir")
  if [ -z "$repo" ]; then
    echo "Issue graph: this session isn't in a GitHub repository, so there's no epic to follow."
    return
  fi
  arg=${arg//[[:space:]]/}
  [[ $arg =~ /issues/([0-9]+) ]] && arg=${BASH_REMATCH[1]}
  arg=${arg#\#}
  case "$arg" in
    off | clear | none)
      apply "$sid" '.repo = $repo | .epic = null' --arg repo "$repo"
      echo "Issue graph: cleared this session's epic; the graph works it out from the branch and prompts again."
      ;;
    '' )
      local cur
      cur=$(jq -r '.epic // empty' "$file" 2>/dev/null)
      if [ -n "$cur" ]; then echo "Issue graph: this session follows epic #$cur. \`/epic off\` clears it."
      else echo "Issue graph: no epic set; the graph works it out from the branch and prompts. \`/epic <N>\` sets one."; fi
      ;;
    *[!0-9]*)
      echo "Issue graph: \`/epic\` takes an issue number, an issue URL, or \`off\`."
      ;;
    *)
      apply "$sid" '.repo = $repo | .epic = ($n | tonumber) | .lastPromptAt = $now' --arg repo "$repo" --arg n "$arg"
      echo "Issue graph: this session now follows epic #$arg in $repo."
      ;;
  esac
}

case "${1:-}" in
  derive) derive "$2" "$3"; exit 0 ;;
  set-epic) set_epic "$2" "${3:-}" "$PWD"; exit 0 ;;
esac

payload=$(cat)
field() { jq -r "$1 // empty" <<<"$payload"; }
sid=$(field .session_id)
[ -n "$sid" ] || exit 0
event=$(field .hook_event_name)
cwd=$(field .cwd)
file="$DIR/$sid.json"
title=$(title_of "$(field .transcript_path)")

case "$event" in
  SessionStart)
    repo=$(repo_of "$cwd")
    [ -n "$repo" ] || exit 0
    # Ended sessions that nobody resumed within a day.
    find "$DIR" -maxdepth 1 -name '*.json' -mtime +0 -exec grep -l '"endedAt"' {} + 2>/dev/null | while read -r old; do
      rm -f "$old" "$DIR/.$(basename "$old" .json).lock"
    done
    apply "$sid" 'del(.endedAt) | .repo = (.repo // $repo) | .cwd = $cwd | .title = (if $title == "" then .title else $title end)' \
      --arg repo "$repo" --arg cwd "$cwd" --arg title "$title"
    wt=$(worktree_of "$cwd")
    [ -n "$wt" ] && derive "$sid" "$wt"
    ;;

  UserPromptSubmit)
    prompt=$(field .prompt)
    if [[ $prompt =~ ^[[:space:]]*/epic([[:space:]]+(.*))?[[:space:]]*$ ]]; then
      msg=$(set_epic "$sid" "${BASH_REMATCH[2]:-}" "$cwd")
      jq -n --arg msg "$msg" '{decision: "block", reason: $msg,
        hookSpecificOutput: {hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true}}'
      exit 0
    fi
    # Prompts Claude Code sends by itself aren't the person working in this session.
    case "$prompt" in
      "Continue from where you left off." | "<"*) exit 0 ;;
    esac
    repo=$(jq -r '.repo // empty' "$file" 2>/dev/null)
    [ -n "$repo" ] || repo=$(repo_of "$cwd")
    [ -n "$repo" ] || exit 0
    # #123, and issue/PR URLs in this repository. Skip &#123; entities and the like.
    mentions=$( { grep -oE '(^|[^&[:alnum:]/])#[0-9]{2,6}\b' <<<"$prompt" | tr -dc '0-9\n'
      grep -oiE "github\.com/$repo/(issues|pull)/[0-9]+" <<<"$prompt" | grep -oE '[0-9]+$'; } \
      | jq -Rn '[inputs | select(length > 0) | tonumber]')
    # Bare numbers ("merge 9554"): weaker, since they may be ports, counts or years. 4-6 digits that stand
    # alone, not part of a path, version, time, URL or #mention.
    loose=$(grep -oP '(?<![\w#&./:-])\d{4,6}(?![\w/:%-]|\.\d)' <<<"$prompt" | jq -Rn '[inputs | select(length > 0) | tonumber]')
    first_line=$(head -n1 <<<"$prompt" | cut -c1-48)
    apply "$sid" '
      del(.endedAt) | .repo = (.repo // $repo) | .lastPromptAt = $now
      | .title = (if $title == "" then .title else $title end)
      | .label = (.label // (if $first == "" then null else $first end))
      | .mentioned = (((.mentioned // []) + $m) | uniq | .[:$max])
      | .loose = (((.loose // []) + ($l - (.mentioned // []))) | uniq | .[:$max])' \
      --arg repo "$repo" --arg first "$first_line" --arg title "$title" --argjson m "${mentions:-[]}" --argjson l "${loose:-[]}" \
      --argjson max "$MAX_MENTIONS"
    # A PR may have been opened since we last looked.
    wt=$(jq -r '.worktree // empty' "$file")
    derived_at=$(jq -r '.derivedAt // "1970-01-01T00:00:00Z"' "$file")
    if [ -n "$wt" ] && [ $(($(date +%s) - $(date -d "$derived_at" +%s))) -gt $STALE_SECONDS ]; then
      derive_in_background "$sid" "$wt"
    fi
    ;;

  PostToolUse)
    [ -f "$file" ] || exit 0
    if [ -n "$title" ] && [ "$title" != "$(jq -r '.title // empty' "$file")" ]; then
      apply "$sid" '.title = $title' --arg title "$title"
    fi
    tool=$(field .tool_name)
    path=''
    force=''
    case "$tool" in
      Edit | Write | NotebookEdit) path=$(field '.tool_input.file_path // .tool_input.notebook_path') ;;
      EnterWorktree | ExitWorktree) path=$cwd ;;
      Bash)
        cmd=$(field .tool_input.command)
        [[ $cmd == *"gh pr create"* ]] && force=1
        if [[ $cmd =~ git[[:space:]]+-C[[:space:]]+[\"\']?([^[:space:]\"\']+) ]] || [[ $cmd =~ (^|[;&|][[:space:]]*)cd[[:space:]]+[\"\']?([^[:space:]\"\';&]+) ]]; then
          path=${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}
          [[ $path == /* ]] || path="$cwd/$path"
        else
          path=$cwd
        fi
        ;;
    esac
    [ -n "$path" ] || exit 0
    wt=$(worktree_of "$path")
    [ -n "$wt" ] || exit 0
    if [ -n "$force" ] || [ "$wt" != "$(jq -r '.worktree // empty' "$file")" ]; then
      derive "$sid" "$wt"
    fi
    ;;

  SessionEnd)
    # Keep what the session was on: a reload ends and resumes every session, and resuming clears this.
    [ -f "$file" ] && apply "$sid" '.endedAt = $now'
    ;;
esac
exit 0
