---
name: rex-agents
description: Delegate tasks across Claude Code, Codex, Pi, Antigravity, OpenCode, and Copilot CLI inside Rex. Use for cross-model reviews, persistent worker sessions, isolated git worktree writers, and remote Rex hosts.
---

# Rex agents

Use the `rex-agents` CLI to spawn, steer, inspect, and close interactive `claude`, `codex`, `pi`, `agy`, `opencode`, and `copilot` workers inside Rex. Run `rex-agents <command> --help` to check command flags.

## CLI first and MCP fallback

Use the `rex-agents` CLI commands `run`, `send`, `list`, `wait`, `inspect`, `cancel`, `close`, `layout`, and `hosts` whenever `rex-agents` is on `PATH` and bash can reach Rex.

Pass multi-line prompts or prompts with code, quotes, backticks, or `$` variables through a single-quoted heredoc `<<'EOF'` or `--file <path>`. A single-quoted heredoc prevents shell variable expansion and quote breakage.

```sh
rex-agents run codex --name review --access inspect <<'EOF'
Review the current diff for race conditions without editing files.
Check `$HOME` path handling and backtick quoting.
EOF

rex-agents send backend <<'EOF'
Add unit tests for signature verification.
EOF

rex-agents run claude --name audit --access inspect --file /tmp/prompt.md
```

Fall back to the `rex-agents` MCP tools `rex_delegate`, `rex_worker_send`, and `rex_worker_control` when `rex-agents` is not on `PATH`, or when the shell sandbox blocks access to Rex or `~/.local/state/rex-agents`.

## Native subagents or `rex-agents`

Use native subagents for fast, read-only, same-model lookups that finish under 30 seconds.

Use `rex-agents` when the task needs one of these capabilities:

- Cross-model work, such as when you ask Codex to review changes from Claude or Antigravity, or the reverse.
- Long tasks that the user wants to watch or steer in Rex.
- Parallel writers that need isolated git worktrees.
- Execution on a configured remote Rex host.

## Ephemeral and persistent workers

Omit `--persistent` for single-turn tasks. An ephemeral worker returns its result and closes its drawer when that drawer is unfocused.

Pass `--persistent` for multi-turn workflows that need follow-up turns. In MCP, set `lifecycle: "persistent"`. Give each persistent worker a short role name such as `backend`, `frontend`, or `reviewer` with `--name <name>`.

Send follow-up prompts to an active persistent worker with `rex-agents send <worker>`, or `rex_worker_send` in MCP. Close the worker with `rex-agents close <worker>`, or `rex_worker_control` with `operation: "close"`, when the workflow finishes.

Manage active workers with `rex-agents list`, `rex-agents wait`, `rex-agents inspect`, `rex-agents cancel`, `rex-agents close`, and `rex-agents layout`.

For parallel writers or long tasks that may exceed a shell tool timeout, pass `--bg` to `rex-agents run` or `rex-agents send`, then collect results with `rex-agents wait <worker...>`.

## Safety rules

- Pass `--worktree` on the CLI, or `worktree: true` in MCP, whenever two write workers target the same git repository.
- Use `--access inspect` (MCP `access: "inspect"`) for reviews, research, and audits. Tell the worker to report findings without changing files. Use `write` for implementation.
- Reserve `--access read` for explicitly restricted tasks. It disables the shell in Claude, Pi and Copilot, uses a read-only sandbox in Codex, and selects Plan in Antigravity and OpenCode.
- When `localYolo` is enabled, local `inspect` and `write` workers both have full tools. An inspector can modify files. Local Claude `read` workers stay restricted (`dontAsk` with `Read,Grep,Glob` allowed and `Edit,Write,NotebookEdit,Bash` disabled) so reads outside the working directory do not prompt while unapproved tools stay denied. Use `rex-agents inspect <worker>` to see the launch permissions, shell and tool restrictions.
- Respect the user's configured models and local CLI subscriptions.

## Quiet layout by default

Omit `--layout` and `--visible` unless the user asks for splits, tabs, or immediate visibility. Workers default to a minimized drawer layout that does not reflow the parent terminal when it opens or closes.

Pass `--layout split`, `--layout tab`, or `--visible` only when the user requests that layout or visibility. In MCP, pass `layout` or `visible` under the same rule.

## Remote Rex hosts

To run a worker on a remote Rex host, list available targets with `rex-agents hosts`, or `rex_worker_control` with `operation: "hosts"`. Then pass `--host <label>`, such as `--host ws`, to `rex-agents run`, or pass `host` to `rex_delegate`.
