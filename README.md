# rex-agents

Cross-agent runtime for spawning, messaging, and orchestrating interactive CLI agents (`claude`, `codex`, `pi`, `agy`) inside [Rex](https://www.superlogical.com/rex).

Each worker runs as a real interactive CLI session in Rex, quiet by default in a minimized floating drawer attached to the parent window. You can peek into a worker with one key, steer it mid-turn, switch it live between a floating drawer, a right-hand split, and an adjacent tab, or take over ownership without losing the session.

## What it provides

- **One runtime across four CLIs:** `claude`, `codex`, `pi`, and `agy` launch with your existing local CLI auth and subscriptions.
- **Two lifecycles:**
  - `ephemeral` (default): run one turn, return the structured answer and `git diff --stat`, then close the pane if unfocused.
  - `persistent`: stay warm and idle in Rex for multi-turn chief-of-staff orchestration via `send` (uses `codex queue` where supported, bracketed paste into the live Rex block otherwise, and automatic resume fallback if the pane exited).
- **Quiet by default, switchable live:** New workers open in a minimized floating drawer (`layout: "drawer"`, `startMinimized: true`) bound to the parent window so opening or closing never reflows the parent terminal. Switch any live worker between `drawer`, `split`, and `tab` on the fly.
- **Focus-safe auto-close:** Unfocused ephemeral panes close when done. If you are currently focused in a worker pane when it finishes, it relabels to `✓ <name> [<agent>]` and stays open while still returning the result to the parent.
- **Git worktree isolation:** Pass `--worktree` / `worktree: true` to isolate parallel writers in `<repo>.worktrees/<name>-<id>` on branch `rex-agent/<name>-<id>`. Clean empty worktrees are removed automatically; dirty or committed worktrees stay with a `git diff --stat` summary.
- **Inter-agent messaging and parent wakeups:** File-backed per-message mailbox (`message send` / `message inbox` or MCP `rex_message`) with per-reader cursors. Background workers automatically post a completion summary to their parent inbox, and wake a parent Codex Chief natively via `codex queue`.
- **Remote Rex hosts:** Target any Rex host configured in `rex hosts` with `--host <label>` on the CLI or `host` in `rex_delegate`. List available hosts with `rex-agents hosts`.
- **Universal Rex cockpit and live watcher:** `rex/agents.lua` binds drawer toggle, fleet picker (`rex.ui.pick`), layout cycle, takeover, jump-to-parent, next-waiting (auto-expanding minimized drawers), and the detached live watcher (`rex/watcher.lua` via `rex_agents_watcher` / `agents/w`) for real-time OSC 7501 status labels and macOS notifications.

## Requirements

- Node.js 26+
- Local Rex server (`rex whoami --json`)
- One or more of `claude`, `codex`, `pi`, `agy` on `PATH`
- `git` (only needed for `worktree: true`)

## Setup

Print the setup guide for your machine:

```sh
node bin/rex-agents.mjs setup
```

Install the idempotent `Stop` hooks for Codex (`~/.codex/hooks.json`) and Antigravity (`~/.gemini/config/hooks.json`). Both hooks exit immediately unless `REX_AGENT_RUN_ID` is set in the environment. Claude Code uses an inline `--settings` hook and Pi loads `src/pi-reporter.ts` via `-e`, so neither needs global config edits.

```sh
node bin/rex-agents.mjs setup --apply
```

Register the stdio MCP server in whichever CLIs you use as parents:

```sh
claude mcp add --scope user rex-agents -- node /path/to/rex-agents/bin/rex-agents.mjs mcp
codex mcp add rex-agents -- node /path/to/rex-agents/bin/rex-agents.mjs mcp
agy mcp add rex-agents node /path/to/rex-agents/bin/rex-agents.mjs mcp
```

Load the Rex Lua controls in `~/.config/rex/init.lua` and run `rex config reload`:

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
```

### Live event watcher

`rex/watcher.lua` listens to Rex `terminal.program_status_changed` events (`--all`) without polling. It updates managed worker block and single-block window labels live (`⚠` blocked, `✗` failed, `⏳` working, `✓` done, `↳` idle persistent) and sends macOS notifications when an unfocused or minimized worker blocks, fails, or finishes.

Toggle it in a detached background block (no extra tab) with `agents/w` (`rex_agents_watcher`), or run it directly:

```sh
rex do /path/to/rex-agents/rex/watcher.lua --all
```

### Rex session resume

Add `resume.trust.*` rules to `~/.config/rex/init.lua` so Rex trusts resuming agent sessions automatically in your project directories:

```lua
local trusted_dirs = { "~/Code", "~/repos" }
rex.set("resume.trust.claude.dir", trusted_dirs)
rex.set("resume.trust.codex.dir", trusted_dirs)
rex.set("resume.trust.pi.dir", trusted_dirs)
rex.set("resume.trust.opencode.dir", trusted_dirs)
rex.set("resume.trust.antigravity", {
  command = { { "agy", "antigravity" }, { "-r", "--resume", "--conversation" }, rex.match.uuid },
  dir = trusted_dirs,
})
```

## MCP tools

| Tool                 | Purpose                                                                                                                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rex_delegate`       | Spawn an `ephemeral` or `persistent` worker (`claude`, `codex`, `pi`, `agy`) with optional `worktree`, `access` (`write` / `inspect` / `read`), `layout` (`drawer` / `split` / `tab`), `host`, `visible`, `background`, `model`, `effort`, and `continueFrom`. |
| `rex_worker_send`    | Send a follow-up prompt to a warm persistent worker.                                                                                                                                                                                                           |
| `rex_worker_control` | `list`, `wait`, `inspect`, `cancel`, `close`, or `layout` (`drawer` / `split` / `tab`).                                                                                                                                                                        |
| `rex_message`        | `send` a message to a named worker, `coordinator`, or `all`, or read your `inbox`.                                                                                                                                                                             |

## CLI usage

```sh
# Ephemeral cross-agent review in a minimized floating drawer
node bin/rex-agents.mjs run codex --name review --access read "Review the current diff for race conditions"

# Persistent worker in an isolated git worktree
node bin/rex-agents.mjs run claude --name backend --persistent --worktree --bg "Implement the webhook handler"
node bin/rex-agents.mjs send backend "Add unit tests for signature verification"

# Switch layout live, inspect, or close
node bin/rex-agents.mjs layout backend split --focus
node bin/rex-agents.mjs inspect backend
node bin/rex-agents.mjs close backend

# List configured Rex hosts and spawn a worker on a remote host
node bin/rex-agents.mjs hosts
node bin/rex-agents.mjs run codex --host ws --name remote-build --bg "Run the full test suite"

# Peer messages
node bin/rex-agents.mjs message send backend --from chief "Rebase onto main before finishing"
node bin/rex-agents.mjs message inbox --reader backend
```

## Configuration

Optional `~/.config/rex-agents/config.json`:

```json
{
  "maxConcurrent": 6,
  "maxDepth": 2,
  "defaultLayout": "drawer",
  "startMinimized": true,
  "keepOpen": false,
  "keepWorkersForDays": 30
}
```

State lives in `~/.local/state/rex-agents/` (override with `REX_AGENTS_STATE_DIR`). Each worker owns its own directory (`workers/<id>/`), each turn writes `turns/<seq>-result.json` atomically via temp file plus hard link, and each message writes its own file under `messages/`.

## Verification

```sh
pnpm install
./scripts/check.sh
```
