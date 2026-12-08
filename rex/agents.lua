local DRAWER_BOUNDS = { 0.54, 0.04, 0.44, 0.92 }
local WATCHER_LABEL = "rex-agents-watcher"

local function resolve_repo_dir()
  if debug and debug.getinfo then
    local info = debug.getinfo(1, "S")
    local path = (info and info.source or ""):gsub("^@", "")
    local dir = path:match("^(.*)/rex/agents%.lua$")
    if dir then return dir end
  end
  return nil
end

local REPO_DIR = resolve_repo_dir()

local function resolve_cli_bin()
  local override = os.getenv("REX_AGENTS_BIN")
  if override and override ~= "" then return override end
  if REPO_DIR then
    local candidate = REPO_DIR .. "/bin/rex-agents.mjs"
    local fh = io.open(candidate, "r")
    if fh then
      fh:close()
      return candidate
    end
  end
  return "rex-agents"
end

local function resolve_watcher_script()
  local override = os.getenv("REX_AGENTS_WATCHER")
  if override and override ~= "" then return override end
  if REPO_DIR then
    local candidate = REPO_DIR .. "/rex/watcher.lua"
    local fh = io.open(candidate, "r")
    if fh then
      fh:close()
      return candidate
    end
  end
  local home = os.getenv("HOME")
  if home and home ~= "" then
    return home .. "/Code/rex-agents/rex/watcher.lua"
  end
  return nil
end

local CLI_BIN = resolve_cli_bin()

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
  local result, err = rex.exec(argv, { timeout = timeout or 15 })
  if not result then return nil, tostring(err) end
  if result.timed_out then return nil, "rex-agents timed out" end
  if not result.ok then
    local detail = (result.stderr or ""):gsub("%s+$", "")
    if detail == "" then detail = "rex-agents exited " .. tostring(result.code) end
    return nil, detail
  end
  return result.stdout or "", nil
end

local function list_workers(opts)
  local args = { "list", "--json" }
  if opts and opts.all then args[#args + 1] = "--all" end
  if opts and opts.session_id and opts.session_id ~= "" then
    args[#args + 1] = "--session"
    args[#args + 1] = opts.session_id
  end
  local out, err = run_cli(args, 10)
  if not out then return nil, err end
  local ok, decoded = pcall(rex.json.decode, out)
  if not ok or type(decoded) ~= "table" then return nil, "invalid JSON from rex-agents list" end
  return decoded, nil
end

local function is_terminal_status(status)
  return status == "completed" or status == "failed" or status == "cancelled" or status == "taken_over"
end

local function pick_id(choice)
  if type(choice) == "string" then return choice end
  if type(choice) == "table" then
    if type(choice.id) == "string" then return choice.id end
    if type(choice.ids) == "table" and type(choice.ids[1]) == "string" then return choice.ids[1] end
    if type(choice[1]) == "string" then return choice[1] end
  end
  return nil
end

local function active_context(ctx)
  local session_id = (ctx and ctx.session_id) or rex.session_id
  local block_id = (ctx and ctx.block_id) or rex.block_id
  if not session_id then
    local listed = rex.call("session.list", {})
    if listed and type(listed.sessions) == "table" and listed.sessions[1] then
      session_id = listed.sessions[1].session_id
    end
  end
  local view = session_id and rex.call("session.view", { session_id = session_id }) or nil
  local active_win = nil
  if view and type(view.windows) == "table" then
    for _, win in ipairs(view.windows) do
      if block_id then
        for _, layer in ipairs(win.layers or {}) do
          for _, block in ipairs(layer.blocks or {}) do
            if block.block_id == block_id then
              active_win = win
              break
            end
          end
          if active_win then break end
        end
      end
      if active_win then break end
    end
    if not active_win then
      for _, win in ipairs(view.windows) do
        if win.window_id == view.active_window_id then
          active_win = win
          break
        end
      end
    end
    if not active_win then active_win = view.windows[1] end
  end
  if not block_id and active_win then block_id = active_win.focused_block_id end
  return session_id, view, active_win, block_id
end

local function locate_block_in_view(view, block_id)
  if not view or not block_id then return nil, nil end
  for _, win in ipairs(view.windows or {}) do
    for _, layer in ipairs(win.layers or {}) do
      for _, block in ipairs(layer.blocks or {}) do
        if block.block_id == block_id then return win, layer end
      end
    end
  end
  return nil, nil
end

local function focus_block_smart(session_id, block_id, fallback_window_id)
  if not session_id then return false end
  local view = rex.call("session.view", { session_id = session_id })
  local win, layer = locate_block_in_view(view, block_id)
  local window_id = (win and win.window_id) or fallback_window_id

  if layer and layer.kind == "floating" and layer.state == "minimized" then
    rex.call("session.set_layer_state", {
      session_id = session_id,
      layer_id = layer.layer_id,
      state = "normal",
      focus = true,
    })
  end
  if block_id then
    rex.session.focus_block{ session_id = session_id, block_id = block_id }
  end
  if window_id then
    rex.client.queue("session.select", { session_id = session_id, window_id = window_id })
  end
  return true
end

local function find_worker_by_block(block_id, session_id)
  if not block_id then return nil, "no focused block" end
  local workers, err = list_workers({ all = true, session_id = session_id })
  if not workers then return nil, err end
  for _, w in ipairs(workers) do
    if type(w.rex) == "table" and w.rex.blockId == block_id then return w, nil end
  end
  return nil, nil
end

local function toggle_drawer(ctx)
  local session_id, view, win, focused_block_id = active_context(ctx)
  if not session_id or not win then return { status = "no_session" } end

  local focused_visible, visible_layer, minimized_layer = nil, nil, nil
  for _, layer in ipairs(win.layers or {}) do
    if layer.kind == "floating" and layer.blocks and #layer.blocks > 0 then
      if layer.state == "minimized" then
        minimized_layer = layer
      else
        visible_layer = layer
        for _, b in ipairs(layer.blocks) do
          if b.block_id == focused_block_id then
            focused_visible = layer
            break
          end
        end
      end
    end
  end

  local layer_to_minimize = focused_visible or visible_layer
  if layer_to_minimize then
    local ok, err = rex.call("session.set_layer_state", {
      session_id = session_id,
      layer_id = layer_to_minimize.layer_id,
      state = "minimized",
    })
    if not ok then error("Toggle drawer: " .. tostring(err), 0) end
    return { status = "minimized", layerId = layer_to_minimize.layer_id }
  end

  if minimized_layer then
    local ok, err = rex.call("session.set_layer_state", {
      session_id = session_id,
      layer_id = minimized_layer.layer_id,
      state = "normal",
      focus = true,
    })
    if not ok then error("Toggle drawer: " .. tostring(err), 0) end
    return { status = "restored", layerId = minimized_layer.layer_id }
  end

  local workers = list_workers({ session_id = session_id }) or {}
  local candidate = nil
  for _, w in ipairs(workers) do
    if not is_terminal_status(w.status) and type(w.rex) == "table" and w.rex.blockId then
      if w.parentWindowId == win.window_id or w.rex.windowId == win.window_id then
        candidate = w
        break
      end
      if not candidate then candidate = w end
    end
  end
  if not candidate then return { status = "no_drawer" } end

  local target_win, target_layer = locate_block_in_view(view, candidate.rex.blockId)
  if target_win and target_win.window_id == win.window_id and target_layer and target_layer.kind ~= "floating" then
    local floated = rex.call("session.float_block", {
      session_id = session_id,
      block_id = candidate.rex.blockId,
      bounds = DRAWER_BOUNDS,
    })
    if floated and floated.layer_id then
      rex.call("session.set_layer_state", {
        session_id = session_id,
        layer_id = floated.layer_id,
        state = "normal",
        focus = true,
      })
      return { status = "floated", workerId = candidate.id, layerId = floated.layer_id }
    end
  end

  focus_block_smart(candidate.rex.sessionId or session_id, candidate.rex.blockId, candidate.rex.windowId)
  return { status = "focused", workerId = candidate.id, blockId = candidate.rex.blockId }
end

local function worker_subtitle(w)
  local parts = { w.status or "unknown", w.layout or "drawer" }
  local branch = (type(w.worktree) == "table" and w.worktree.branch)
    or (type(w.continuedWorktree) == "table" and w.continuedWorktree.branch)
  if branch and branch ~= "" then parts[#parts + 1] = branch end
  return table.concat(parts, " · ")
end

local function agents_picker(ctx)
  if not (rex.ui and rex.ui.pick) then
    error("rex_agents_picker requires Rex UI picker support (rex.ui.pick)", 0)
  end

  local session_id = (ctx and ctx.session_id) or rex.session_id
  local workers, err = list_workers({ all = true, session_id = session_id })
  if not workers then error("List workers failed: " .. tostring(err), 0) end
  if #workers == 0 then return { status = "empty", message = "No Rex agent workers found" } end

  local by_id, items = {}, {}
  for _, w in ipairs(workers) do
    by_id[w.id] = w
    items[#items + 1] = {
      id = w.id,
      title = string.format("%s [%s]", w.name or w.id, w.agent or "agent"),
      subtitle = worker_subtitle(w),
      icon = "terminal",
      detail = (type(w.waiting) == "table" and ("waiting: " .. (w.waiting.kind or "input"))) or w.lifecycle,
    }
  end

  local chosen = pick_id(rex.ui.pick({ title = "Rex Agents", items = items }))
  if not chosen or not by_id[chosen] then return { status = "cancelled" } end
  local worker = by_id[chosen]

  local action = pick_id(rex.ui.pick({
    title = string.format("%s [%s]", worker.name or worker.id, worker.agent or "agent"),
    items = {
      { id = "drawer", title = "Focus / Open in Drawer", icon = "terminal" },
      { id = "split", title = "Dock as Split", icon = "code" },
      { id = "tab", title = "Move to Tab", icon = "folder" },
      { id = "takeover", title = "Take Over", icon = "person" },
      { id = "cancel", title = "Cancel", icon = "clock" },
      { id = "close", title = "Close", icon = "gear" },
    },
  }))
  if not action then return { status = "cancelled" } end

  if action == "drawer" then
    if type(worker.rex) == "table" and worker.layout == "drawer" and worker.rex.blockId then
      focus_block_smart(worker.rex.sessionId or session_id, worker.rex.blockId, worker.rex.windowId)
      return { status = "focused", workerId = worker.id }
    end
    local _, cli_err = run_cli({ "layout", worker.id, "drawer", "--focus" })
    if cli_err then error(cli_err, 0) end
    return { status = "drawer", workerId = worker.id }
  elseif action == "split" or action == "tab" then
    local _, cli_err = run_cli({ "layout", worker.id, action, "--focus" })
    if cli_err then error(cli_err, 0) end
    return { status = action, workerId = worker.id }
  elseif action == "takeover" then
    local _, cli_err = run_cli({ "takeover", worker.id })
    if cli_err then error(cli_err, 0) end
    return { status = "taken_over", workerId = worker.id }
  elseif action == "cancel" then
    local _, cli_err = run_cli({ "cancel", worker.id })
    if cli_err then error(cli_err, 0) end
    return { status = "cancelled_worker", workerId = worker.id }
  elseif action == "close" then
    local _, cli_err = run_cli({ "close", worker.id })
    if cli_err then error(cli_err, 0) end
    return { status = "closed", workerId = worker.id }
  end
  return { status = "cancelled" }
end

local NEXT_LAYOUT = {
  drawer = "split",
  split = "tab",
  tab = "drawer",
}

local function cycle_layout(ctx)
  local session_id, _, _, block_id = active_context(ctx)
  local worker, err = find_worker_by_block(block_id, session_id)
  if err then error(err, 0) end
  if not worker then return { status = "not_a_worker" } end

  local next_layout = NEXT_LAYOUT[worker.layout] or "drawer"
  local _, cli_err = run_cli({ "layout", worker.id, next_layout, "--focus" })
  if cli_err then error(cli_err, 0) end
  return { status = "changed", workerId = worker.id, layout = next_layout }
end

local function takeover_focused(ctx)
  local session_id, _, _, block_id = active_context(ctx)
  if not block_id then return { status = "no_block" } end
  local worker = find_worker_by_block(block_id, session_id)
  local target = (worker and worker.id) or block_id
  local out, cli_err = run_cli({ "takeover", target })
  if cli_err then error(cli_err, 0) end
  return { status = "taken_over", target = target, message = (out or ""):gsub("%s+$", "") }
end

local function jump_parent(ctx)
  local session_id, _, _, block_id = active_context(ctx)
  local worker, err = find_worker_by_block(block_id, session_id)
  if err then error(err, 0) end
  if not worker then return { status = "not_a_worker" } end

  local target_session = worker.parentSessionId or (type(worker.rex) == "table" and worker.rex.sessionId) or session_id
  local target_window = worker.parentWindowId
  local target_block = worker.parentBlockId
  if not target_session or (not target_block and not target_window) then
    return { status = "no_parent" }
  end

  focus_block_smart(target_session, target_block, target_window)
  return {
    status = "selected",
    sessionId = target_session,
    windowId = target_window,
    blockId = target_block,
  }
end

local function collect_blocks(session_id)
  local blocks, first_windowed = {}, nil
  local view = rex.call("session.view", { session_id = session_id })
  if view and type(view.windows) == "table" then
    for _, win in ipairs(view.windows) do
      for _, layer in ipairs(win.layers or {}) do
        for _, block in ipairs(layer.blocks or {}) do
          if block.block_id and not first_windowed then first_windowed = block.block_id end
          if block.creator_name == "com.superlogical.terminal" and block.block_id then
            blocks[#blocks + 1] = {
              session_id = session_id,
              window_id = win.window_id,
              block_id = block.block_id,
              layer_id = layer.layer_id,
              layer_kind = layer.kind,
              layer_state = layer.state,
            }
          end
        end
      end
    end
  end
  local listed = rex.call("session.list_blocks", { session_id = session_id })
  if listed and type(listed.blocks) == "table" then
    local seen = {}
    for _, b in ipairs(blocks) do seen[b.block_id] = true end
    for _, block in ipairs(listed.blocks) do
      if block.creator_name == "com.superlogical.terminal" and block.block_id and not seen[block.block_id] then
        blocks[#blocks + 1] = {
          session_id = session_id,
          window_id = block.window_id,
          block_id = block.block_id,
        }
      end
    end
  end
  return blocks, first_windowed
end

local function civil_days(y, m, d)
  if m <= 2 then
    y = y - 1
    m = m + 12
  end
  local era = math.floor(y / 400)
  local yoe = y - era * 400
  local doy = math.floor((153 * (m - 3) + 2) / 5) + d - 1
  local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
end

local function parse_rfc3339(ts)
  if type(ts) ~= "string" then return nil, nil end
  local y, mo, d, h, mi, s, frac, tz =
    ts:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)[Tt ](%d%d):(%d%d):(%d%d)(%.?%d*)(.*)$")
  if not y then return nil, nil end
  local offset_sec = 0
  if tz ~= "Z" and tz ~= "z" and tz ~= "" then
    local sign, oh, om = tz:match("^([+-])(%d%d):?(%d%d)$")
    if not sign then return nil, nil end
    offset_sec = (tonumber(oh) * 60 + tonumber(om)) * 60
    if sign == "-" then offset_sec = -offset_sec end
  end
  local days = civil_days(tonumber(y), tonumber(mo), tonumber(d))
  local secs = days * 86400 + tonumber(h) * 3600 + tonumber(mi) * 60 + tonumber(s) - offset_sec
  local ns_str = (frac:sub(2) .. "000000000"):sub(1, 9)
  return secs, tonumber(ns_str) or 0
end

local function ts_less(a, b)
  local sa, nsa = parse_rfc3339(a)
  local sb, nsb = parse_rfc3339(b)
  if sa and sb then
    if sa ~= sb then return sa < sb end
    return nsa < nsb
  end
  return a < b
end

local function oldest_blocked_ts(session_id, block_id)
  local status = rex.call("block.method", {
    session_id = session_id,
    block_id = block_id,
    method = "program_status",
    args = {},
  })
  if not status or type(status.records) ~= "table" then return nil end
  local oldest = nil
  for _, rec in ipairs(status.records) do
    if rec.state == "blocked" and type(rec.updated_at) == "string" then
      if not oldest or ts_less(rec.updated_at, oldest) then oldest = rec.updated_at end
    end
  end
  return oldest
end

local function anchor_for_session(session_id, preferred, fallback)
  if preferred then
    local resolved = rex.call("target.resolve", { kinds = { "block" }, queries = { preferred } })
    local first = resolved and resolved.results and resolved.results[1]
    if first and first.status == "resolved" and first.target and first.target.session_id == session_id then
      return preferred
    end
  end
  return fallback
end

local function next_waiting(ctx)
  local preferred = (ctx and ctx.block_id) or (rex.args and rex.args.anchor)
  local listed, err = rex.call("session.list", {})
  if not listed then return { status = "error", error = tostring(err) } end

  local candidates, session_anchors = {}, {}
  for _, s in ipairs(listed.sessions or {}) do
    local blocks, first_windowed = collect_blocks(s.session_id)
    session_anchors[s.session_id] = first_windowed
    for _, b in ipairs(blocks) do
      local since = oldest_blocked_ts(b.session_id, b.block_id)
      if since then
        b.since = since
        candidates[#candidates + 1] = b
      end
    end
  end
  table.sort(candidates, function(a, b)
    if ts_less(a.since, b.since) then return true end
    if ts_less(b.since, a.since) then return false end
    return a.block_id < b.block_id
  end)
  if #candidates == 0 then return { status = "no_waiting" } end

  local ordered = candidates
  if preferred and #candidates > 1 then
    for idx, c in ipairs(candidates) do
      if c.block_id == preferred then
        ordered = {}
        for offset = 1, #candidates do
          local pos = ((idx + offset - 1) % #candidates) + 1
          ordered[#ordered + 1] = candidates[pos]
        end
        break
      end
    end
  end

  local ok, attach_err = rex.call("session.attach_all", { event_scope = "session" })
  if not ok then return { status = "error", error = tostring(attach_err) } end

  for _, target in ipairs(ordered) do
    local win = target.window_id
    if not win then
      local anchor = anchor_for_session(target.session_id, preferred, session_anchors[target.session_id])
      if anchor then
        local moved = rex.call("session.move_block", {
          session_id = target.session_id,
          block_id = target.block_id,
          anchor_block_id = anchor,
        })
        if moved then
          local resolved = rex.call("target.resolve", { kinds = { "block" }, queries = { target.block_id } })
          local first = resolved and resolved.results and resolved.results[1]
          win = first and first.target and first.target.window_id or nil
        end
      end
    end
    if win then
      if target.layer_id and target.layer_kind == "floating" and target.layer_state == "minimized" then
        rex.call("session.set_layer_state", {
          session_id = target.session_id,
          layer_id = target.layer_id,
          state = "normal",
          focus = true,
        })
      end
      rex.session.focus_block{ session_id = target.session_id, block_id = target.block_id }
      rex.client.queue("session.select", { session_id = target.session_id, window_id = win })
      return {
        status = "selected",
        sessionId = target.session_id,
        windowId = win,
        blockId = target.block_id,
      }
    end
  end
  return { status = "no_waiting" }
end

local function spawn_worker(ctx)
  if not (rex.ui and rex.ui.pick and rex.ui.input) then
    error("rex_agents_spawn requires Rex UI support (rex.ui.pick / rex.ui.input)", 0)
  end

  local session_id, _, _, block_id = active_context(ctx)
  local agent = pick_id(rex.ui.pick({
    title = "Spawn Rex Agent",
    items = {
      { id = "claude", title = "Claude Code", subtitle = "claude", icon = "terminal" },
      { id = "codex", title = "Codex CLI", subtitle = "codex", icon = "terminal" },
      { id = "agy", title = "Antigravity", subtitle = "agy", icon = "terminal" },
      { id = "pi", title = "Pi", subtitle = "pi", icon = "terminal" },
    },
  }))
  if not agent then return { status = "cancelled" } end

  local mode = pick_id(rex.ui.pick({
    title = "Worker Mode (" .. agent .. ")",
    items = {
      { id = "persistent", title = "Persistent (stay warm for follow-ups)", icon = "terminal" },
      { id = "ephemeral", title = "Ephemeral (one turn, auto-close)", icon = "clock" },
      { id = "worktree", title = "Persistent + Git Worktree", icon = "folder" },
    },
  }))
  if not mode then return { status = "cancelled" } end

  local prompt = rex.ui.input({
    title = "Task for " .. agent,
    placeholder = "Describe the task…",
    confirm = "Spawn",
  })
  if not prompt or prompt:gsub("%s+", "") == "" then return { status = "cancelled" } end

  local cwd = nil
  if session_id and block_id then
    local pwd_res = rex.call("block.method", {
      session_id = session_id,
      block_id = block_id,
      method = "pwd",
      args = {},
    })
    if type(pwd_res) == "table" and type(pwd_res.pwd) == "string" and pwd_res.pwd ~= "" then
      cwd = pwd_res.pwd
    end
  end

  local args = { "run", agent, "--bg" }
  if mode == "persistent" or mode == "worktree" then args[#args + 1] = "--persistent" end
  if mode == "worktree" then args[#args + 1] = "--worktree" end
  if cwd then
    args[#args + 1] = "--cwd"
    args[#args + 1] = cwd
  end
  args[#args + 1] = "--"
  args[#args + 1] = prompt

  local out, cli_err = run_cli(args, 20)
  if cli_err then error(cli_err, 0) end
  return { status = "spawned", agent = agent, message = (out or ""):gsub("%s+$", "") }
end

local function toggle_watcher(ctx)
  local listed, list_err = rex.call("session.list", {})
  if not listed then error("Toggle watcher: " .. tostring(list_err), 0) end
  local sessions = listed.sessions or {}
  if #sessions == 0 then return { status = "no_session" } end

  local closed_id = nil
  for _, s in ipairs(sessions) do
    local bl = rex.call("session.list_blocks", { session_id = s.session_id })
    for _, blk in ipairs((bl and bl.blocks) or {}) do
      if blk.label == WATCHER_LABEL and blk.block_id then
        local ok, close_err = rex.call("block.close", {
          session_id = s.session_id,
          block_id = blk.block_id,
        })
        if not ok then error("Stop watcher: " .. tostring(close_err), 0) end
        if not closed_id then closed_id = blk.block_id end
      end
    end
  end
  if closed_id then
    return { status = "stopped", blockId = closed_id }
  end

  local watcher_path = resolve_watcher_script()
  local fh = watcher_path and io.open(watcher_path, "r") or nil
  if not fh then
    error("Watcher script not found: " .. tostring(watcher_path), 0)
  end
  fh:close()

  local session_id = (ctx and ctx.session_id) or rex.session_id or sessions[1].session_id
  local block_opts = {
    command = { "rex", "do", watcher_path, "--all" },
    exit = { on_completion = true },
  }

  local created = rex.call("session.new_block", {
    session_id = session_id,
    flavor = "com.superlogical.terminal.shell",
    label = WATCHER_LABEL,
    options = block_opts,
  })
  if created and created.block_id then
    return { status = "started", blockId = created.block_id, sessionId = session_id }
  end

  local win, win_err = rex.call("session.new_window", {
    session_id = session_id,
    focus = false,
    window_label = WATCHER_LABEL,
    layout = {
      block = {
        flavor = "com.superlogical.terminal.shell",
        label = WATCHER_LABEL,
        options = block_opts,
      },
    },
  })
  local block_id = win and win.block_ids and win.block_ids[1] or nil
  if not block_id then
    error("Start watcher: " .. tostring(win_err or "failed to create watcher block"), 0)
  end

  pcall(rex.call, "session.detach_block", { session_id = session_id, block_id = block_id })
  pcall(rex.call, "session.set_block_label", {
    session_id = session_id,
    block_id = block_id,
    label = WATCHER_LABEL,
  })
  return { status = "started", blockId = block_id, sessionId = session_id }
end

rex.action{
  name = "rex_agents_spawn",
  title = "Spawn Rex Agent…",
  description = "Pick an agent (claude, codex, agy, pi) and launch it in a minimized drawer",
  category = "Agents",
  keywords = "rex agents spawn new claude codex agy pi",
  run = spawn_worker,
}

rex.action{
  name = "rex_agents_toggle_drawer",
  title = "Toggle Agent Drawer",
  description = "Minimize or restore the floating agent drawer in the current window",
  category = "Agents",
  keywords = "rex agents drawer toggle float",
  run = toggle_drawer,
}

rex.action{
  name = "rex_agents_picker",
  title = "Rex Agents Picker",
  description = "Pick an agent worker and focus, move, take over, cancel, or close it",
  category = "Agents",
  keywords = "rex agents picker workers list",
  run = agents_picker,
}

rex.action{
  name = "rex_agents_cycle_layout",
  title = "Cycle Worker Layout",
  description = "Cycle the focused worker between drawer, split, and tab layouts",
  category = "Agents",
  keywords = "rex agents layout drawer split tab cycle",
  run = cycle_layout,
}

rex.action{
  name = "rex_agents_takeover",
  title = "Take Over Worker",
  description = "Claim the focused managed worker pane for manual interaction",
  category = "Agents",
  keywords = "rex agents takeover manual claim",
  run = takeover_focused,
}

rex.action{
  name = "rex_agents_jump_parent",
  title = "Jump to Parent Agent",
  description = "Jump from a worker pane back to its parent agent pane",
  category = "Agents",
  keywords = "rex agents parent back jump",
  run = jump_parent,
}

rex.action{
  name = "rex_agents_next_waiting",
  title = "Next Waiting Agent",
  description = "Jump to the oldest blocked terminal across all Rex sessions, expanding minimized drawers",
  category = "Agents",
  keywords = "rex agents waiting blocked next",
  run = next_waiting,
}

rex.action{
  name = "rex_agents_watcher",
  title = "Toggle Live Agent Watcher",
  description = "Start or stop the detached Rex event watcher for live status labels and notifications",
  category = "Agents",
  keywords = "rex agents watcher live status notifications toggle",
  run = toggle_watcher,
}
