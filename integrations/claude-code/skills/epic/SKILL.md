---
name: epic
description: Point the GitHub Issue Graph VS Code panel at the epic this session is working on. `/epic <issue number or URL>` sets it, `/epic off` clears it, `/epic` shows it.
argument-hint: "<N | issue URL | off>"
disable-model-invocation: true
allowed-tools: Bash(~/.claude/hooks/issue-graph.sh set-epic *)
---

The issue-graph UserPromptSubmit hook normally handles `/epic` before it reaches you. It didn't this time, so do it here.

Run exactly this, then reply with its output line and nothing else:

```bash
~/.claude/hooks/issue-graph.sh set-epic ${CLAUDE_SESSION_ID} "$ARGUMENTS"
```
