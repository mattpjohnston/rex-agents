# rex-agents

`rex-agents` is a CLI, stdio MCP server, and Rex Lua toolkit for [Rex](https://www.superlogical.com/rex). It lets Claude Code, Codex, Pi, and Antigravity spawn, message, and coordinate each other as real interactive sessions inside Rex. Every worker uses your local CLI authentication and subscriptions.

## How it works

A parent agent delegates work through a local Rex server in five steps:

1. The parent calls an MCP tool or a `rex-agents` CLI command.
2. `rex-agents` launches `claude`, `codex`, `pi`, or `agy` as an interactive CLI inside Rex. By default, the worker opens in a minimized floating drawer attached to the parent window so the parent terminal does not reflow.
3. While the worker runs, you can open the drawer with one key and type into the session. You can also switch the pane between a drawer, a split, and a tab, or take over ownership.
4. When the turn finishes, the child `Stop` hook or the Pi reporter extension writes an atomic turn result file to disk.
5. The parent receives the structured answer and a `git diff --stat` summary. Unfocused ephemeral drawers close automatically. If your cursor is inside an ephemeral worker pane when it finishes, the pane relabels to `✓ <name> [<agent>]` and stays open.

## Core workflows

- **Ephemeral cross-model delegation.** Run a single turn in another model for code review, debugging, or research. `rex-agents` returns the final answer and `git diff --stat`, then closes the pane when it is unfocused.
- **Persistent chief-of-staff workers.** Pass `--persistent` or `lifecycle: "persistent"` to keep a worker warm and idle between turns. Send follow-up prompts with `send` or `rex_worker_send`. `rex-agents` delivers follow-ups through `codex queue` for Codex workers and bracketed paste for other CLIs. If the pane exited, `rex-agents` resumes the session automatically. When a background worker finishes a turn, it posts a summary to its parent inbox and wakes a parent Codex session with `codex queue`.
- **Parallel git worktree writers.** Pass `--worktree` or `worktree: true` to isolate each writer at `<repo>.worktrees/<name>-<id>` on branch `rex-agent/<name>-<id>`. `rex-agents` removes clean empty worktrees automatically on close. Worktrees with commits or uncommitted changes stay on disk with a `git diff --stat` summary.
- **Peer messaging.** Send notes between named workers, `coordinator`, and `all` through a file-backed mailbox. Each reader tracks its own read cursor with `message send`, `message inbox`, or `rex_message`.
- **Remote Rex hosts.** Offload workers to any host configured in `rex hosts`. Pass `--host <label>` on the CLI or `host` in `rex_delegate`. List available hosts with `rex-agents hosts` or `rex_worker_control`.

## Requirements and setup

### Requirements

Verify these prerequisites before setup:

- Node.js 26 or later
- A local Rex server verified with `rex whoami --json`
- One or more of `claude`, `codex`, `pi`, or `agy` on `PATH`
- `git`, required only when you use `--worktree` or `worktree: true`

### Setup

Run these commands from the `rex-agents` repository root. Replace `/path/to/rex-agents` with your clone path.

1. Install dependencies:

   ```sh
   pnpm install
   ```

2. Install the global `Stop` hooks in `~/.codex/hooks.json` for Codex and `~/.gemini/config/hooks.json` for Antigravity:

   ```sh
   node bin/rex-agents.mjs setup --apply
   ```

   This command is idempotent. Both hooks exit immediately with status `0` unless `REX_AGENT_RUN_ID` is set in the environment. Claude Code uses an inline `--settings` hook and Pi loads `src/pi-reporter.ts` with `-e`, so neither needs global hook edits. If your project is not trusted in Codex yet, run `/hooks` in an interactive Codex session and approve the `Stop` hook. Run `node bin/rex-agents.mjs setup` at any time to print the setup guide for your machine.

3. Register the stdio MCP server in each parent CLI you use:

   ```sh
   claude mcp add --scope user rex-agents -- node /path/to/rex-agents/bin/rex-agents.mjs mcp
   codex mcp add rex-agents -- node /path/to/rex-agents/bin/rex-agents.mjs mcp
   agy mcp add rex-agents node /path/to/rex-agents/bin/rex-agents.mjs mcp
   ```

   For Pi, add the server entry to `~/.pi/agent/mcp.json`:

   ```json
   {
     "mcpServers": {
       "rex-agents": {
         "command": "node",
         "args": ["/path/to/rex-agents/bin/rex-agents.mjs", "mcp"]
       }
     }
   }
   ```

4. Add the Rex Lua actions, direct chords, `agents` one-shot key mode, and guarded session resume trust rules to `~/.config/rex/init.lua`:

   ```lua
   dofile("/path/to/rex-agents/rex/agents.lua")

   rex.bind("ctrl+shift+d", "rex_agents_toggle_drawer")
   rex.bind("ctrl+shift+a", "rex_agents_picker")
   rex.bind("ctrl+shift+l", "rex_agents_cycle_layout")
   rex.bind("ctrl+shift+t", "rex_agents_takeover")
   rex.bind("ctrl+shift+b", "rex_agents_jump_parent")
   rex.bind("ctrl+shift+n", "rex_agents_next_waiting")

   rex.bind("ctrl+shift+g", "client.mode.enter", { name = "agents", once = true })
   rex.bind("agents/d", "rex_agents_toggle_drawer")
   rex.bind("agents/a", "rex_agents_picker")
   rex.bind("agents/s", "rex_agents_spawn")
   rex.bind("agents/l", "rex_agents_cycle_layout")
   rex.bind("agents/t", "rex_agents_takeover")
   rex.bind("agents/b", "rex_agents_jump_parent")
   rex.bind("agents/n", "rex_agents_next_waiting")
   rex.bind("agents/w", "rex_agents_watcher")

   if type(rex.set) == "function" then
     local trusted_dirs = { "~/Code", "~/repos" }
     rex.set("resume.trust.claude.dir", trusted_dirs)
     rex.set("resume.trust.codex.dir", trusted_dirs)
     rex.set("resume.trust.pi.dir", trusted_dirs)
     rex.set("resume.trust.opencode.dir", trusted_dirs)
     if rex.match and rex.match.uuid then
       rex.set("resume.trust.antigravity", {
         command = { { "agy", "antigravity" }, { "-r", "--resume", "--conversation" }, rex.match.uuid },
         dir = trusted_dirs,
       })
     end
   end
   ```

   The `if type(rex.set) == "function"` guard keeps `init.lua` safe on older Rex versions and turns on automatic session resume in Rex 1.0.2 and later. Reload Rex after saving:

   ```sh
   rex config reload
   ```

5. Start the optional live event watcher when you want real-time OSC 7501 status labels and macOS notifications. Press `ctrl+shift+g` then `w` to run `rex_agents_watcher` and toggle `rex/watcher.lua` in a detached Rex block with no extra tab. You can also run the watcher directly in a terminal:

   ```sh
   rex do /path/to/rex-agents/rex/watcher.lua --all
   ```

   `rex/watcher.lua` subscribes to Rex `terminal.program_status_changed` events and does not poll. It updates managed worker block labels and single-block window labels with one of five prefixes. It uses `⚠` when blocked, `✗` when failed, `⏳` when working, `✓` when done, and `↳` when a persistent worker is idle. When an unfocused or minimized worker blocks, fails, or finishes, the watcher sends a macOS notification through `osascript`.

## Using rex-agents

### Rex keybindings

`rex/agents.lua` registers eight Rex actions. Trigger them with direct chords or press `ctrl+shift+g` then a single key in the `agents` one-shot mode.

| Action                     | Direct chord   | One-shot key | Behavior                                                                                                    |
| -------------------------- | -------------- | ------------ | ----------------------------------------------------------------------------------------------------------- |
| `rex_agents_toggle_drawer` | `ctrl+shift+d` | `agents/d`   | Minimize or restore the floating drawer in the current window, or float a local tiled worker into a drawer. |
| `rex_agents_picker`        | `ctrl+shift+a` | `agents/a`   | Open the Rex picker to focus, move, take over, cancel, or close any worker.                                 |
| `rex_agents_spawn`         | None           | `agents/s`   | Pick an agent, lifecycle mode, and prompt to start a worker in a minimized drawer.                          |
| `rex_agents_cycle_layout`  | `ctrl+shift+l` | `agents/l`   | Cycle the focused worker between `drawer`, `split`, and `tab` layouts.                                      |
| `rex_agents_takeover`      | `ctrl+shift+t` | `agents/t`   | Claim the focused worker pane for manual interaction so hooks and auto-close stop acting on it.             |
| `rex_agents_jump_parent`   | `ctrl+shift+b` | `agents/b`   | Focus the parent agent pane from a worker pane.                                                             |
| `rex_agents_next_waiting`  | `ctrl+shift+n` | `agents/n`   | Focus the oldest blocked terminal across all Rex sessions and expand minimized drawers.                     |
| `rex_agents_watcher`       | None           | `agents/w`   | Start or stop the detached `rex/watcher.lua` live event watcher.                                            |

### MCP tools

Start the stdio MCP server with `node bin/rex-agents.mjs mcp`. It exposes four tools:

| Tool                 | Purpose                                                                   | Parameters                                                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rex_delegate`       | Spawn an interactive `claude`, `codex`, `pi`, or `agy` worker inside Rex. | `agent`, `task`, `name`, `lifecycle` (`ephemeral` or `persistent`), `access` (`write`, `inspect`, or `read`), `layout` (`drawer`, `split`, or `tab`), `visible`, `worktree`, `background`, `keepOpen`, `model`, `effort`, `continueFrom`, `cwd`, `timeoutSeconds`, `host`, `notifyParent` |
| `rex_worker_send`    | Send a follow-up prompt to a warm persistent worker.                      | `worker`, `message`, `wait`, `timeoutSeconds`                                                                                                                                                                                                                                             |
| `rex_worker_control` | Manage workers or list configured remote Rex hosts.                       | `operation` (`list`, `wait`, `inspect`, `cancel`, `close`, `layout`, or `hosts`), `worker`, `workers`, `layout`, `focus`, `lines`, `timeoutSeconds`, `includeTerminal`                                                                                                                    |
| `rex_message`        | Send a peer message or read your agent inbox.                             | `operation` (`send` or `inbox`), `to`, `body`, `from`, `markRead`, `includeAll`                                                                                                                                                                                                           |

### CLI examples

Run an ephemeral cross-model review in a minimized floating drawer:

```sh
node bin/rex-agents.mjs run codex --name review --access read "Review the current diff for race conditions"
```

Start a persistent worker in an isolated git worktree and send a follow-up prompt:

```sh
node bin/rex-agents.mjs run claude --name backend --persistent --worktree --bg "Implement the webhook handler"
node bin/rex-agents.mjs send backend "Add unit tests for signature verification"
```

Switch a live worker between layouts, inspect its state and screen tail, and close it:

```sh
node bin/rex-agents.mjs layout backend split --focus
node bin/rex-agents.mjs inspect backend
node bin/rex-agents.mjs close backend
```

List configured remote Rex hosts and spawn a background worker on a remote host:

```sh
node bin/rex-agents.mjs hosts
node bin/rex-agents.mjs run codex --host ws --name remote-build --bg "Run the full test suite"
```

Exchange peer messages between workers and the coordinator:

```sh
node bin/rex-agents.mjs message send backend --from chief "Rebase onto main before finishing"
node bin/rex-agents.mjs message inbox --reader backend
```

## Configuration and state

Create `~/.config/rex-agents/config.json` to override default runtime settings. Override the config file path with `REX_AGENTS_CONFIG` or `XDG_CONFIG_HOME`.

```json
{
  "maxConcurrent": 6,
  "maxDepth": 2,
  "defaultLayout": "drawer",
  "startMinimized": true,
  "keepOpen": false,
  "keepWorkersForDays": 30,
  "autoNotifyParent": true
}
```

| Field                | Default    | Effect                                                                                                                                                       |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxConcurrent`      | `6`        | Maximum active workers allowed at once, from `1` to `20`.                                                                                                    |
| `maxDepth`           | `2`        | Maximum nesting depth for recursive delegation, from `1` to `5`.                                                                                             |
| `defaultLayout`      | `"drawer"` | Default pane layout (`drawer`, `split`, or `tab`).                                                                                                           |
| `startMinimized`     | `true`     | Open new floating drawers minimized unless `visible` is true.                                                                                                |
| `keepOpen`           | `false`    | Keep ephemeral worker panes open after completion.                                                                                                           |
| `keepWorkersForDays` | `30`       | Retention window in days for finished worker metadata, from `1` to `365`.                                                                                    |
| `autoNotifyParent`   | `true`     | Post turn summaries to the parent inbox and wake parent Codex sessions with `codex queue` unless overridden per worker with `notifyParent` or `--no-notify`. |

Runtime state lives in `~/.local/state/rex-agents/`. Override that directory with `REX_AGENTS_STATE_DIR` or `XDG_STATE_HOME`.

- `workers/<id>/worker.json` stores the worker record and Rex pane location.
- `workers/<id>/turn.json` tracks the active turn sequence and prompt path.
- `workers/<id>/turns/<seq>-result.json` stores each turn result through an atomic temporary file and hard link.
- `messages/` stores one JSON file per peer message.
- `cursors/` stores per-reader inbox cursors.

## Verification

Run the full check suite from the repository root:

```sh
./scripts/check.sh
```

The script runs five checks:

- TypeScript typechecks with `pnpm -s typecheck`
- Lint checks with `pnpm -s lint`
- Format checks with `pnpm -s fmt:check`
- Vitest tests with `pnpm -s test`
- A second Vitest run with a minimal `PATH` that excludes `rex` and all agent CLIs
