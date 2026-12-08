---
name: rex-agents
description: Delegate tasks across Claude Code, Codex, Pi, and Antigravity inside Rex. Use for cross-model reviews, persistent worker sessions, isolated git worktree writers, and remote Rex hosts.
---

# Rex agents

Use the `rex-agents` MCP tools (`rex_delegate`, `rex_worker_send`, and `rex_worker_control`) to spawn, steer, inspect, and close interactive `claude`, `codex`, `pi`, and `agy` workers inside Rex.

## Native subagents or `rex_delegate`

Use native subagents for fast, read-only, same-model lookups that finish under 30 seconds.

Use `rex_delegate` when the task needs one of these capabilities:

- Cross-model work, such as asking Codex to review changes from Claude or Antigravity, or the reverse.
- Long tasks that the user wants to watch or steer in Rex.
- Parallel writers that need isolated git worktrees.
- Execution on a configured remote Rex host.

## Ephemeral and persistent workers

Leave `lifecycle` at its default value of `"ephemeral"` for single-turn tasks. An ephemeral worker returns its result and closes its drawer when that drawer is unfocused.

Set `lifecycle: "persistent"` for multi-turn workflows that need follow-up turns. Give each persistent worker a short role name such as `backend`, `frontend`, or `reviewer`.

Send follow-up prompts to an active persistent worker with `rex_worker_send`. Close the worker with `rex_worker_control(operation="close")` when the workflow finishes.

Use `rex_worker_control` with `list`, `wait`, `inspect`, `cancel`, `close`, or `layout` to manage running workers.

## Safety rules

- Pass `worktree: true` whenever two write workers target the same git repository.
- Pass `access: "read"` or `access: "inspect"` for reviews, research, and audits.
- Respect the user's configured models and local CLI subscriptions.

## Quiet layout by default

Leave `layout` and `visible` unset unless the user asks for splits, tabs, or immediate visibility. Workers default to a minimized `"drawer"` layout that does not reflow the parent terminal when it opens or closes.

Pass `layout: "split"`, `layout: "tab"`, or `visible: true` only when the user requests that layout or visibility.

## Remote Rex hosts

To run a worker on a remote Rex host, list available targets with `rex_worker_control(operation="hosts")`. Then pass `host`, such as `"ws"`, to `rex_delegate`.
