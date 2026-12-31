# rex-agents

`rex-agents` is a CLI, agent skill, optional stdio MCP server, and Rex Lua toolkit for [Rex](https://www.superlogical.com/rex). It lets Claude Code, Codex, Pi, Antigravity, OpenCode, and GitHub Copilot CLI spawn, steer, and coordinate each other as real interactive sessions inside Rex. Every worker uses your local CLI authentication and subscriptions.

## How it works

A parent agent delegates work through a local Rex server in five steps:

1. The parent runs a `rex-agents` CLI command, or calls an optional MCP tool in a sandboxed client.
2. `rex-agents` launches `claude`, `codex`, `pi`, `agy`, `opencode`, or `copilot` as an interactive CLI inside Rex. By default, the worker opens in a minimized floating drawer attached to the parent window so the parent terminal does not reflow.
   Each local worker gets its own drawer, even when other drawers are open. With the bindings below, press `Ctrl+Shift+G`, then `]` or `[` to cycle. Opening a drawer through the extension minimizes other agent drawers in that window, leaving unrelated floats alone. Use `--layout tab` for a separate tab. Remote workers and launches without a parent window use tabs.
3. While the worker runs, you can open the drawer with one key and type into the session. You can also switch the pane between a drawer, a split, and a tab, or take over ownership.
4. When the turn finishes, the child `Stop` hook or the Pi reporter extension writes an atomic turn result file to disk.
5. The parent receives the structured answer and a `git diff --stat` summary. Unfocused ephemeral drawers close automatically. If your cursor is inside an ephemeral worker pane when it finishes, the pane relabels to `✓ <name> [<agent>]` and stays open.

## Core workflows

- **Ephemeral cross-model delegation.** Run a single turn in another model for code review, debugging, or research. `rex-agents` returns the final answer and `git diff --stat`, then closes the pane when it is unfocused.
- **Persistent workers.** Pass `--persistent` on the CLI, or `lifecycle: "persistent"` in MCP, to keep a worker warm and idle between turns. Send follow-up prompts with `rex-agents send` or `rex_worker_send`. `rex-agents` delivers follow-ups through `codex queue` for Codex workers and bracketed paste for other CLIs. If the pane exited, `rex-agents` resumes the session automatically.
- **Parallel git worktree writers.** Pass `--worktree` on the CLI, or `worktree: true` in MCP, to isolate each writer at `<repo>.worktrees/<name>-<id>` on branch `rex-agent/<name>-<id>`. `rex-agents` removes clean empty worktrees automatically on close. Worktrees with commits or uncommitted changes stay on disk with a `git diff --stat` summary.
- **Remote Rex hosts.** Offload workers to any host configured in `rex hosts`. Pass `--host <label>` on the CLI or `host` in `rex_delegate`. List available hosts with `rex-agents hosts` or `rex_worker_control`.

## Requirements and setup

### Requirements

Verify these prerequisites before setup:

- Node.js 26 or later
- A local Rex server verified with `rex whoami --json`
- One or more of `claude`, `codex`, `pi`, `agy`, `opencode`, or `copilot` on `PATH`
- `git`, required only when you use `--worktree` or `worktree: true`

### Setup

1. Install the `rex-agents` CLI on `PATH`.

   From npm:

   ```sh
   npm install -g rex-agents
   ```

   Or from a local clone:

   ```sh
   pnpm install
   pnpm add -g link:.
   ```

   Verify the install with `rex-agents --version`.

2. Install the global completion hooks in `~/.codex/hooks.json` (Codex), `~/.gemini/config/hooks.json` (Antigravity), `~/.copilot/hooks/rex-agents.json` (Copilot CLI), and `~/.config/opencode/plugins/rex-agents.js` (OpenCode v2):

   ```sh
   rex-agents setup --apply
   ```

   This command is idempotent. Every hook and plugin exits immediately unless `REX_AGENT_RUN_ID` is set in the environment. Claude Code uses an inline `--settings` hook and Pi loads `src/pi-reporter.ts` with `-e`, so neither needs global hook edits. If your project is not trusted in Codex yet, run `/hooks` in an interactive Codex session and approve the `Stop` hook. Run `rex-agents setup` at any time to print the setup guide for your machine.

3. Install the bundled skill:

   ```sh
   npx skills add mattpjohnston/rex-agents
   ```

   The repository root also ships `plugin.json` and `.mcp.json` for plugin-aware agent clients.

4. Add the Rex Lua actions, direct chords, `agents` one-shot key mode, and guarded session resume trust rules to `~/.config/rex/init.lua`. Run `rex-agents setup` to print the exact `dofile` path for your clone or global install:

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
   rex.bind("agents/]", "rex_agents_next_drawer")
   rex.bind("agents/[", "rex_agents_previous_drawer")
   rex.bind("agents/a", "rex_agents_picker")
   rex.bind("agents/s", "rex_agents_spawn")
   rex.bind("agents/l", "rex_agents_cycle_layout")
   rex.bind("agents/t", "rex_agents_takeover")
   rex.bind("agents/b", "rex_agents_jump_parent")
   rex.bind("agents/n", "rex_agents_next_waiting")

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

5. Optional: add `rex-agents` (or your local clone path) to `packages` in `~/.pi/agent/settings.json`. The bundled Pi watcher registers no tools. It shows active and waiting workers above the input, batches background results, and skips turns collected by CLI or MCP wait. Press `Ctrl+O` to expand the full report. Startup, resume and reload append pending results without waking the model. Each background turn belongs to the first Pi conversation that sees it in that pane, so `/new` does not replay it.

6. Register the optional stdio MCP server fallback.

   Skip this step when your parent agents run `rex-agents` directly from bash. Enable the MCP fallback when a client runs bash inside a sandbox that blocks access to Rex or `~/.local/state/rex-agents`, or when a plugin install does not place `rex-agents` on `PATH`.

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

## Native drawer clicks

Rex's native restore controls bypass Lua shortcuts. For these controls, run **one** event listener per local server: `node src/drawer-guard.ts --all` from this checkout. It listens for view changes, not a polling interval. It recognizes both rex-agents workers and Pi-only subagent runs. It skips unrelated terminals, mixed layers and taken-over workers. Use the same state directory overrides as the parent if using non-default locations. Without the listener, extension shortcuts still manage their own drawers.

On Linux with Rex managed by `rex.service`, use the included user unit (adjust `WorkingDirectory` if your checkout isn't at `~/Code/rex-agents`):

```sh
install -Dm644 rex/rex-agents-drawers.service ~/.config/systemd/user/rex-agents-drawers.service
systemctl --user daemon-reload
systemctl --user enable --now rex-agents-drawers.service
```

Stop and disable it with `systemctl --user disable --now rex-agents-drawers.service`. To test the native restore path in a disposable session, run `node scripts/check-drawers.mjs`.

## Using rex-agents

### CLI commands and prompt input

Run `rex-agents --help` for the command summary, or `rex-agents <command> --help` for flags on a specific subcommand.

Both `rex-agents run` and `rex-agents send` accept prompt text in four ways:

- Inline positional arguments for short prompts.
- Piped stdin with a single-quoted heredoc `<<'EOF'` for multi-line prompts or prompts that contain quotes, backticks, or `$` variables.
- `--file <path>` to read a UTF-8 prompt file, or `--file -` to read stdin explicitly.
- `--stdin` to force reading from stdin.

Run an ephemeral cross-model review with a single-quoted heredoc:

```sh
rex-agents run codex --name review --access inspect <<'EOF'
Review the current diff for race conditions without editing files.
Check `$HOME` path handling and backtick quoting.
EOF
```

Run a review from a prompt file:

```sh
rex-agents run claude --name audit --access inspect --file /tmp/review-prompt.md
```

Start a persistent worker in an isolated git worktree and send a follow-up prompt:

```sh
rex-agents run claude --name backend --persistent --worktree --bg "Implement the webhook handler"
rex-agents send backend <<'EOF'
Add unit tests for signature verification and invalid timestamps.
EOF
```

Switch a live worker between layouts, inspect its state and screen tail, and close it:

```sh
rex-agents layout backend split --focus
rex-agents inspect backend
rex-agents close backend
```

List configured remote Rex hosts and spawn a background worker on a remote host:

```sh
rex-agents hosts
rex-agents run codex --host ws --name remote-build --bg "Run the full test suite"
```

### Worker access

Use `--access inspect` for reviews and investigations. Ask the worker to report findings without changing files. Use `write` (the default) for implementation and reserve `read` for explicitly restricted tasks. MCP uses the same `access` values. A new run with `--continue` inherits the previous role unless you specify another.

| Harness     | `read`                                                                                                     | `inspect` by default           | `write` by default | Local YOLO for `inspect` and `write` |
| ----------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------ | ------------------------------------ |
| Claude Code | Plan without Bash, Edit, Write or NotebookEdit (`dontAsk` with `Read,Grep,Glob` locally under `localYolo`) | No Edit, Write or NotebookEdit | Native defaults    | Bypass permissions                   |
| Codex       | Read-only sandbox, never ask                                                                               | Read-only sandbox, never ask   | Native defaults    | Bypass approvals and sandbox         |
| Pi          | Only read, grep, find and ls, with MCP off                                                                 | No edit or write tools         | Native defaults    | Native tools                         |
| Antigravity | Plan                                                                                                       | Plan                           | Accept edits       | Accept edits and skip permissions    |
| OpenCode    | Plan                                                                                                       | Plan                           | Build              | Build with native permissions        |
| Copilot     | Plan without shell or write                                                                                | No write tool, all paths       | Allow all          | Allow all                            |

Set `"localYolo": true` in the user config only on a trusted machine. Local inspectors and writers can then execute commands and modify files with the user's privileges. Explicit local Claude `read` workers keep `Bash`, `Edit`, `Write`, and `NotebookEdit` disabled and switch from `plan` to `dontAsk` with `--allowed-tools Read,Grep,Glob` so reads outside the working directory do not stall on prompts while unapproved tools (including all MCP tools) stay denied; tools explicitly pre-allowed in Claude's own settings can still run. Other explicit `read` and remote launches keep their usual policies. Pi and OpenCode rely on native settings for approvals. OpenCode's `mini` interface requires a native allow policy for unattended use. Harness policies, extensions and mandatory confirmations can still apply.

Access labels are not a portable isolation boundary. Shell tools can write files, and Plan mode varies by harness. The concurrent writer check uses the requested role. Use `write` and separate worktrees for parallel changes.

Run `rex-agents inspect <worker>` to see the requested role and the policy, flags and tool restrictions recorded at launch (`worker.launchPolicy` in JSON). A reported permission mode comes from the last available turn hook. Live mode changes and tools added by extensions may differ. Older workers show an unknown launch policy. Changing the config affects new launches and relaunches. Sending to a live worker keeps its existing policy.

### Rex keybindings

`rex/agents.lua` registers these Rex actions. Trigger them with direct chords or press `ctrl+shift+g` then a single key in the `agents` one-shot mode.

| Action                       | Direct chord   | One-shot key | Behavior                                                                                                            |
| ---------------------------- | -------------- | ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `rex_agents_toggle_drawer`   | `ctrl+shift+d` | `agents/d`   | Hide the visible agent drawer or restore the most recently raised one. With no drawers, float a local tiled worker. |
| `rex_agents_next_drawer`     |                | `agents/]`   | Show the next drawer in creation order, wrapping within this window.                                                |
| `rex_agents_previous_drawer` |                | `agents/[`   | Show the previous drawer in creation order.                                                                         |
| `rex_agents_picker`          | `ctrl+shift+a` | `agents/a`   | Open the Rex picker to focus, move, take over, cancel, or close any worker.                                         |
| `rex_agents_spawn`           | None           | `agents/s`   | Pick an agent, lifecycle mode, and prompt to start a worker in a minimized drawer.                                  |
| `rex_agents_cycle_layout`    | `ctrl+shift+l` | `agents/l`   | Cycle the focused worker between `drawer`, `split`, and `tab` layouts.                                              |
| `rex_agents_takeover`        | `ctrl+shift+t` | `agents/t`   | Claim the focused worker pane for manual interaction so hooks and auto-close stop acting on it.                     |
| `rex_agents_jump_parent`     | `ctrl+shift+b` | `agents/b`   | Focus the parent agent pane from a worker pane.                                                                     |
| `rex_agents_next_waiting`    | `ctrl+shift+n` | `agents/n`   | Focus the oldest blocked terminal across all Rex sessions and expand minimized drawers.                             |

### Optional MCP tools

When you start the optional stdio MCP server with `rex-agents mcp` or `.mcp.json`, it exposes three tools:

| Tool                 | Purpose                                                                                          | Parameters                                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rex_delegate`       | Spawn an interactive `claude`, `codex`, `pi`, `agy`, `opencode`, or `copilot` worker inside Rex. | `agent`, `task`, `name`, `lifecycle` (`ephemeral` or `persistent`), `access` (`write`, `inspect`, or `read`), `layout` (`drawer`, `split`, or `tab`), `visible`, `worktree`, `background`, `keepOpen`, `model`, `effort`, `continueFrom`, `cwd`, `timeoutSeconds`, `host` |
| `rex_worker_send`    | Send a follow-up prompt to a warm persistent worker.                                             | `worker`, `message`, `wait`, `timeoutSeconds`                                                                                                                                                                                                                             |
| `rex_worker_control` | Manage workers or list configured remote Rex hosts.                                              | `operation` (`list`, `wait`, `inspect`, `cancel`, `close`, `layout`, or `hosts`), `worker`, `workers`, `layout`, `focus`, `lines`, `timeoutSeconds`, `includeTerminal`                                                                                                    |

## Configuration and state

Create `~/.config/rex-agents/config.json` to override default runtime settings. Override the config file path with `REX_AGENTS_CONFIG` or `XDG_CONFIG_HOME`.

```json
{
  "maxConcurrent": 6,
  "maxDepth": 2,
  "defaultLayout": "drawer",
  "localYolo": false,
  "piNotifications": "compact",
  "piAutoWake": true,
  "suppressDoneNotifications": true,
  "startMinimized": true,
  "keepOpen": false,
  "keepWorkersForDays": 30
}
```

| Field                       | Default     | Effect                                                                                                                                                                    |
| --------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxConcurrent`             | `6`         | Maximum active workers allowed at once, from `1` to `20`.                                                                                                                 |
| `maxDepth`                  | `2`         | Maximum nesting depth for recursive delegation, from `1` to `5`.                                                                                                          |
| `defaultLayout`             | `"drawer"`  | Default pane layout (`drawer`, `split`, or `tab`).                                                                                                                        |
| `localYolo`                 | `false`     | Request unrestricted tools and unattended permissions for local `inspect` and `write` workers, and `dontAsk` (allowing `Read,Grep,Glob`) for local Claude `read` workers. |
| `piNotifications`           | `"compact"` | `"full"` expands reports. `"silent"` hides successful batches. Failures stay visible; model content is unchanged.                                                         |
| `piAutoWake`                | `true`      | Set to `false` to append results without requesting another model turn.                                                                                                   |
| `suppressDoneNotifications` | `true`      | Rewrite worker OSC 7501 `done` status to `idle`/`clear` and drop OSC 777/9 desktop notifications while keeping `blocked` and `error` visible.                             |
| `startMinimized`            | `true`      | Open new floating drawers minimized unless `visible` is true.                                                                                                             |
| `keepOpen`                  | `false`     | Keep ephemeral worker panes open after completion.                                                                                                                        |
| `keepWorkersForDays`        | `30`        | Retention window in days for finished worker metadata, from `1` to `365`.                                                                                                 |

Runtime state lives in `~/.local/state/rex-agents/`. Override that directory with `REX_AGENTS_STATE_DIR` or `XDG_STATE_HOME`.

- `workers/<id>/worker.json` stores the worker record and Rex pane location.
- `workers/<id>/turn.json` tracks the active turn sequence and prompt path.
- `workers/<id>/turns/<seq>-result.json` stores each turn result through an atomic temporary file and hard link.

## Verification

Run the full check suite from the repository root:

```sh
./scripts/check.sh
```

For a quick subset while editing, run `./scripts/test-fast`. The full script runs six checks:

- TypeScript typechecks with `pnpm -s typecheck`
- Lint checks with `pnpm -s lint`
- Format checks with `pnpm -s fmt:check`
- Vitest tests with `pnpm -s test`
- A second Vitest run with a minimal `PATH` that excludes `rex` and all agent CLIs
- A smoke test that packs the CLI with `npm pack` and checks the unpacked entry point’s version
