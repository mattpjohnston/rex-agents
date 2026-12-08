local function resolve_cli_bin()
  local override = os.getenv("REX_AGENTS_BIN")
  if override and override ~= "" then return override end
  if debug and debug.getinfo then
    local info = debug.getinfo(1, "S")
    local path = (info and info.source or ""):gsub("^@", "")
    local dir = path:match("^(.*)/rex/watcher%.lua$")
    if dir then
      local candidate = dir .. "/bin/rex-agents.mjs"
      local fh = io.open(candidate, "r")
      if fh then
        fh:close()
        return candidate
      end
    end
  end
  return "rex-agents"
end

local CLI_BIN = resolve_cli_bin()

local HAS_OSASCRIPT = (function()
  local fh = io.open("/usr/bin/osascript", "r")
  if fh then
    fh:close()
    return true
  end
  return false
end)()

local STATE_PRIORITY = {
  blocked = 5,
  failed = 4,
  error = 4,
  working = 3,
  done = 2,
  idle = 1,
}

local workers_by_block = {}
local last_state = {}
local unknown_checked_at = {}
local refresh_timer = nil

local function run_cli(args, timeout)
  local argv = {}
  if CLI_BIN:match("%.m?js$") or CLI_BIN:match("%.ts$") then
    argv[1] = "/usr/bin/env"
    argv[2] = "node"
    argv[3] = CLI_BIN
  else
    argv[1] = CLI_BIN
  end
  for _, arg in ipairs(args) do
    argv[#argv + 1] = tostring(arg)
  end
  local result, err = rex.exec(argv, { timeout = timeout or 10 })
  if not result or result.timed_out or not result.ok then
    return nil, err or (result and result.stderr) or "rex-agents failed"
  end
  return result.stdout or "", nil
end

local function refresh_workers()
  local out = run_cli({ "list", "--json" }, 10)
  if not out then return false end
  local ok, decoded = pcall(rex.json.decode, out)
  if not ok or type(decoded) ~= "table" then return false end

  local next_map = {}
  for _, w in ipairs(decoded) do
    if type(w) == "table" and type(w.rex) == "table" and type(w.rex.blockId) == "string" and w.rex.blockId ~= "" then
      next_map[w.rex.blockId] = {
        id = w.id,
        name = w.name or w.id,
        agent = w.agent or "agent",
        lifecycle = w.lifecycle or "ephemeral",
        status = w.status or "working",
      }
      unknown_checked_at[w.rex.blockId] = nil
    end
  end
  workers_by_block = next_map
  return true
end

local function schedule_refresh()
  if refresh_timer and refresh_timer.cancel then
    pcall(function() refresh_timer:cancel() end)
  end
  refresh_timer = rex.after(0.3, function()
    refresh_timer = nil
    refresh_workers()
  end)
end

local function applescript_quote(text)
  local cleaned = tostring(text or ""):gsub("[%c]+", " "):gsub("\\", "\\\\"):gsub('"', '\\"')
  return '"' .. cleaned .. '"'
end

local function notify_macos(title, body)
  if not HAS_OSASCRIPT then return end
  local script = "display notification " .. applescript_quote(body) .. " with title " .. applescript_quote(title)
  pcall(rex.exec, { "/usr/bin/osascript", "-e", script }, { timeout = 3 })
end

local function derive_status(records)
  if type(records) ~= "table" or #records == 0 then return nil, nil end
  local best_prio = 0
  local best_state = nil
  local best_rec = nil
  for _, rec in ipairs(records) do
    if type(rec) == "table" then
      local state = STATE_PRIORITY[rec.state] and rec.state or "idle"
      local prio = STATE_PRIORITY[state]
      local better_msg = prio == best_prio
        and best_rec ~= nil
        and (type(best_rec.msg) ~= "string" or best_rec.msg == "")
        and type(rec.msg) == "string"
        and rec.msg ~= ""
      if prio > best_prio or better_msg then
        best_prio = prio
        best_state = state
        best_rec = rec
      end
    end
  end
  return best_state, best_rec
end

local function canonical_state(state)
  if state == "error" then return "failed" end
  return state
end

local function state_prefix(state, worker)
  if state == "blocked" then return "⚠" end
  if state == "failed" then return "✗" end
  if state == "working" then return "⏳" end
  if state == "done" then return "✓" end
  if worker.lifecycle == "persistent" then return "↳" end
  return "✓"
end

local function inspect_block_view(session_id, block_id)
  local ok, view = pcall(rex.call, "session.view", { session_id = session_id })
  if not ok or type(view) ~= "table" then return nil, false, false end
  for _, win in ipairs(view.windows or {}) do
    local total = 0
    local found_layer = nil
    for _, layer in ipairs(win.layers or {}) do
      for _, blk in ipairs(layer.blocks or {}) do
        total = total + 1
        if blk.block_id == block_id then
          found_layer = layer
        end
      end
    end
    if found_layer then
      local is_sole = (total == 1)
      local is_focused_visible = (view.active_window_id == win.window_id)
        and (win.focused_block_id == block_id)
        and (found_layer.state ~= "minimized")
        and (not win.zoomed_block_id or win.zoomed_block_id == block_id)
      return win.window_id, is_sole, is_focused_visible
    end
  end
  return nil, false, false
end

local function handle_program_status(ctx, ev)
  local session_id = (ctx and ctx.session_id) or (ev and ev.session_id)
  local block_id = (ctx and ctx.block_id) or (ev and ev.block_id)
  if not session_id or not block_id then return end

  local worker = workers_by_block[block_id]
  if not worker then
    local now = os.time()
    local last_check = unknown_checked_at[block_id] or 0
    if now - last_check < 5 then return end
    refresh_workers()
    worker = workers_by_block[block_id]
    if not worker then
      unknown_checked_at[block_id] = now
      return
    end
  end

  local ok, status = pcall(rex.call, "block.method", {
    session_id = session_id,
    block_id = block_id,
    method = "program_status",
    args = {},
  })
  if not ok or type(status) ~= "table" then return end

  local raw_state, best_rec = derive_status(status.records)
  if not raw_state then return end

  local state = canonical_state(raw_state)
  local prefix = state_prefix(state, worker)
  local label = prefix .. " " .. worker.name .. " [" .. worker.agent .. "]"

  local prev = last_state[block_id]
  local prev_state = prev and prev.state or nil
  local prev_label = prev and prev.label or nil
  if state == prev_state and label == prev_label then return end

  local window_id, is_sole, is_focused_visible = inspect_block_view(session_id, block_id)

  if label ~= prev_label then
    pcall(rex.call, "session.set_block_label", {
      session_id = session_id,
      block_id = block_id,
      label = label,
    })
    if is_sole and window_id then
      pcall(rex.call, "session.set_window_label", {
        session_id = session_id,
        window_id = window_id,
        label = label,
      })
    end
  end

  last_state[block_id] = { state = state, label = label }

  if state ~= prev_state and not is_focused_visible then
    if state == "blocked" then
      local detail = (best_rec and type(best_rec.msg) == "string" and best_rec.msg ~= "" and best_rec.msg)
        or (best_rec and type(best_rec.kind) == "string" and best_rec.kind ~= "" and best_rec.kind)
        or (best_rec and type(best_rec.title) == "string" and best_rec.title ~= "" and best_rec.title)
        or "waiting for input"
      notify_macos(
        "Rex Agent Waiting",
        string.format("%s [%s]: %s (Ctrl+Shift+N)", worker.name, worker.agent, detail)
      )
    elseif state == "failed" then
      notify_macos(
        "Rex Agent Failed",
        string.format("%s [%s] failed", worker.name, worker.agent)
      )
    elseif state == "done" and (prev_state == "working" or prev_state == "blocked") then
      notify_macos(
        "Rex Agent Done",
        string.format("%s [%s] finished", worker.name, worker.agent)
      )
    end
  end
end

rex.on("terminal.program_status_changed", handle_program_status)

rex.on("block_created", function(ctx, ev)
  local bid = (ev and ev.block_id) or (ctx and ctx.block_id)
  if bid then unknown_checked_at[bid] = nil end
  schedule_refresh()
end)

rex.on("window_created", function()
  schedule_refresh()
end)

rex.on("block_closed", function(ctx, ev)
  local bid = (ev and ev.block_id) or (ctx and ctx.block_id)
  if not bid then return end
  workers_by_block[bid] = nil
  last_state[bid] = nil
  unknown_checked_at[bid] = nil
end)

refresh_workers()
