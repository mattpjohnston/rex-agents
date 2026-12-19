import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { delimiter } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { isTakenOver, listWorkers } from "./store.ts";
import { isRecord, parseSchema, type RexLocation } from "./types.ts";

interface ProcessStatus {
  state: "live" | "exited" | "unknown";
  pid?: number;
  code?: number | null;
}

export interface ProgramStatusRecord {
  state: string;
  app?: string;
  kind?: string;
  msg?: string;
  updatedAt?: string;
}

export interface BlockEvent {
  sessionId: string;
  blockId: string;
  name: string;
  payload: unknown;
}

interface SessionViewBlock {
  blockId: string;
  label?: string;
  creatorName?: string;
}

interface SessionViewLayer {
  layerId: string;
  kind: string;
  state?: string;
  blocks: SessionViewBlock[];
}

export interface SessionViewWindow {
  windowId: string;
  label?: string;
  focusedBlockId?: string | null;
  layers: SessionViewLayer[];
}

export interface SessionView {
  sessionId: string;
  label?: string;
  activeWindowId: string | null;
  windows: SessionViewWindow[];
}

const RexEventSchema = Type.Object({
  type: Type.Literal("session_event"),
  payload: Type.Object({
    session_id: Type.String(),
    event: Type.Object({
      type: Type.Literal("block_event"),
      payload: Type.Object({
        block_id: Type.String(),
        name: Type.String(),
        payload: Type.Unknown(),
      }),
    }),
  }),
});

export const DRAWER_BOUNDS: readonly [number, number, number, number] = [0.54, 0.04, 0.44, 0.92];

function asObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error("Expected JSON object from Rex");
  }
  return value;
}

function rexBin(): string {
  return process.env.REX_AGENTS_REX ?? "rex";
}

export interface RexHostInfo {
  id: string;
  label: string;
  endpoints: string[];
}

function withHost(args: string[], host?: string | null): string[] {
  const clean = host?.trim();
  return clean ? ["-S", clean, ...args] : args;
}

async function rexCommand(
  args: string[],
  host?: string | null,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      rexBin(),
      withHost(args, host),
      { encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== "number")) {
          reject(error);
          return;
        }
        resolvePromise({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
      },
    );
  });
}

async function rexJson(args: string[], host?: string | null): Promise<Record<string, unknown>> {
  const reply = await rexCommand(args, host);
  if (reply.code !== 0) throw new Error(`Rex exit ${reply.code}: ${reply.stderr.trim()}`);
  return asObject(JSON.parse(reply.stdout));
}

async function rexApiCall(
  method: string,
  payload: Record<string, unknown>,
  host?: string | null,
): Promise<Record<string, unknown>> {
  return rexJson(["api", "call", method, JSON.stringify(payload)], host);
}

export async function listRexHosts(): Promise<RexHostInfo[]> {
  const reply = await rexJson(["hosts", "--json"]);
  if (!Array.isArray(reply.hosts)) return [];
  const out: RexHostInfo[] = [];
  for (const raw of reply.hosts) {
    const entry = asObject(raw);
    const host = isRecord(entry.host) ? entry.host : entry;
    const label = typeof host.label === "string" ? host.label : "";
    if (!label) continue;
    const id = typeof host.id === "string" ? host.id : label;
    const endpoints = Array.isArray(host.endpoints)
      ? host.endpoints.filter((e): e is string => typeof e === "string")
      : [];
    out.push({ id, label, endpoints });
  }
  return out;
}

export async function ensureRemoteSession(
  host: string,
  sessionLabel = "rex-agents",
): Promise<string> {
  const listed = await rexJson(["ls", "--json"], host);
  if (Array.isArray(listed.sessions)) {
    for (const raw of listed.sessions) {
      const entry = asObject(raw);
      if (entry.label === sessionLabel && typeof entry.session_id === "string") {
        return entry.session_id;
      }
    }
  }
  const created = await rexJson(["new", sessionLabel, "--json"], host);
  if (typeof created.session_id !== "string") {
    throw new Error(`Rex remote host "${host}" did not return a session_id`);
  }
  return created.session_id;
}

interface RexWhoami {
  sessionId: string;
  windowId: string | null;
  blockId: string | null;
}

export async function requireLocalRex(): Promise<RexWhoami> {
  const who = await rexJson(["whoami", "--json"]);
  if (typeof who.endpoint !== "string" || !who.endpoint.startsWith("unix:")) {
    throw new Error("rex-agents requires a local Rex server");
  }
  const sessionId =
    (typeof who.session_id === "string" && who.session_id.length > 0 ? who.session_id : null) ??
    (process.env.REX_SESSION?.trim() || null);
  if (!sessionId) {
    throw new Error("Not running inside a Rex session; start your agent inside Rex");
  }
  const blockId =
    (typeof who.block_id === "string" && who.block_id.length > 0 ? who.block_id : null) ??
    (process.env.REX_BLOCK?.trim() || null);
  let windowId =
    typeof who.window_id === "string" && who.window_id.length > 0 ? who.window_id : null;
  if (!windowId && blockId) {
    const loc = await locateBlock(blockId, sessionId).catch(() => null);
    windowId = loc?.windowId ?? null;
  }
  return { sessionId, windowId, blockId };
}

export async function sessionView(sessionId: string, host?: string | null): Promise<SessionView> {
  const raw = await rexApiCall("session.view", { session_id: sessionId }, host);
  const rawWindows = Array.isArray(raw.windows) ? raw.windows : [];
  const windows: SessionViewWindow[] = [];
  for (const w of rawWindows) {
    const wo = asObject(w);
    if (typeof wo.window_id !== "string") continue;
    const rawLayers = Array.isArray(wo.layers) ? wo.layers : [];
    const layers: SessionViewLayer[] = [];
    for (const l of rawLayers) {
      const lo = asObject(l);
      if (typeof lo.layer_id !== "string") continue;
      const rawBlocks = Array.isArray(lo.blocks) ? lo.blocks : [];
      const blocks: SessionViewBlock[] = [];
      for (const b of rawBlocks) {
        const bo = asObject(b);
        if (typeof bo.block_id !== "string") continue;
        blocks.push({
          blockId: bo.block_id,
          ...(typeof bo.label === "string" ? { label: bo.label } : {}),
          ...(typeof bo.creator_name === "string" ? { creatorName: bo.creator_name } : {}),
        });
      }
      layers.push({
        layerId: lo.layer_id,
        kind: typeof lo.kind === "string" ? lo.kind : "tiled",
        ...(typeof lo.state === "string" ? { state: lo.state } : {}),
        blocks,
      });
    }
    windows.push({
      windowId: wo.window_id,
      ...(typeof wo.label === "string" ? { label: wo.label } : {}),
      focusedBlockId: typeof wo.focused_block_id === "string" ? wo.focused_block_id : null,
      layers,
    });
  }
  return {
    sessionId,
    ...(typeof raw.label === "string" ? { label: raw.label } : {}),
    activeWindowId: typeof raw.active_window_id === "string" ? raw.active_window_id : null,
    windows,
  };
}

export async function locateBlock(
  blockId: string,
  sessionHint?: string,
  host?: string | null,
): Promise<RexLocation | null> {
  const trySession = async (sessionId: string): Promise<RexLocation | null> => {
    const view = await sessionView(sessionId, host).catch(() => null);
    if (view) {
      for (const win of view.windows) {
        for (const layer of win.layers) {
          if (layer.blocks.some((b) => b.blockId === blockId)) {
            return {
              sessionId,
              windowId: win.windowId,
              blockId,
              layerId: layer.layerId,
              ...(host ? { host } : {}),
            };
          }
        }
      }
    }
    const listed = await rexApiCall("session.list_blocks", { session_id: sessionId }, host).catch(
      () => null,
    );
    if (listed && Array.isArray(listed.blocks)) {
      for (const rawBlock of listed.blocks) {
        const block = asObject(rawBlock);
        if (block.block_id === blockId) {
          return {
            sessionId,
            windowId: typeof block.window_id === "string" ? block.window_id : null,
            blockId,
            layerId: null,
            ...(host ? { host } : {}),
          };
        }
      }
    }
    return null;
  };

  if (sessionHint) {
    const found = await trySession(sessionHint);
    if (found) return found;
  }
  const listed = await rexJson(["ls", "--json"], host);
  if (!Array.isArray(listed.sessions)) return null;
  for (const entry of listed.sessions) {
    const sessionId = asObject(entry).session_id;
    if (typeof sessionId !== "string" || sessionId === sessionHint) continue;
    const found = await trySession(sessionId);
    if (found) return found;
  }
  return null;
}

export async function isBlockFocused(location: RexLocation): Promise<boolean> {
  try {
    const view = await sessionView(location.sessionId, location.host);
    const active = view.windows.find((w) => w.windowId === view.activeWindowId);
    if (!active || active.focusedBlockId !== location.blockId) return false;
    const layer = active.layers.find((l) => l.blocks.some((b) => b.blockId === location.blockId));
    return layer?.state !== "minimized";
  } catch {
    return false;
  }
}

export async function terminalSize(
  location: RexLocation,
): Promise<{ cols: number; rows: number } | null> {
  try {
    const reply = await rexJson(
      ["block", "call", "-s", location.sessionId, "-b", location.blockId, "size"],
      location.host,
    );
    const cols = typeof reply.columns === "number" ? reply.columns : null;
    const rows = typeof reply.rows === "number" ? reply.rows : null;
    return cols && rows ? { cols, rows } : null;
  } catch {
    return null;
  }
}

function shellBlockNode(options: {
  label: string;
  cwd?: string;
  keepOpen: boolean;
  argv: string[];
  remote?: boolean;
}): Record<string, unknown> {
  return {
    block: {
      flavor: "com.superlogical.terminal.shell",
      label: options.label,
      options: {
        shell: "none",
        command: options.argv,
        ...(options.cwd && !options.remote ? { cwd: options.cwd } : {}),
        exit: { on_completion: !options.keepOpen },
        ...(!options.remote
          ? { path_prepend: (process.env.PATH ?? "").split(delimiter).filter(Boolean) }
          : {}),
      },
    },
  };
}

export async function openFloatingDrawer(options: {
  sessionId: string;
  windowId: string;
  label: string;
  cwd: string;
  keepOpen: boolean;
  argv: string[];
  minimized: boolean;
  bounds?: readonly [number, number, number, number];
  host?: string | null;
}): Promise<RexLocation> {
  const reply = await rexApiCall(
    "session.new_layer",
    {
      session_id: options.sessionId,
      window_id: options.windowId,
      bounds: [...(options.bounds ?? DRAWER_BOUNDS)],
      focus: false,
      layout: shellBlockNode({ ...options, remote: Boolean(options.host) }),
    },
    options.host,
  );
  const blockId = Array.isArray(reply.block_ids) ? reply.block_ids[0] : undefined;
  const layerId = typeof reply.layer_id === "string" ? reply.layer_id : null;
  if (typeof blockId !== "string" || !layerId) {
    throw new Error("Rex session.new_layer returned invalid block/layer IDs");
  }
  // The process is already live. Keep its location even if Rex rejects a UI change.
  if (options.minimized) {
    await minimizeDrawer(options.sessionId, layerId, options.host);
  }
  return {
    sessionId: options.sessionId,
    windowId: options.windowId,
    blockId,
    layerId,
    ...(options.host ? { host: options.host } : {}),
  };
}

async function minimizeDrawer(sessionId: string, layerId: string, host?: string | null) {
  try {
    await setLayerState(sessionId, layerId, "minimized", false, host);
  } catch (error) {
    process.stderr.write(`Could not minimize Rex drawer ${layerId}: ${String(error)}\n`);
  }
}

export async function minimizeSiblingDrawers(
  sessionId: string,
  target: string,
  host?: string | null,
  preferFrontmost = false,
) {
  try {
    const view = await sessionView(sessionId, host);
    const win = view.windows.find((w) => w.layers.some((l) => l.layerId === target));
    if (!win) return;
    const visible = win.layers.filter(
      (l) => l.kind === "floating" && l.state !== "minimized" && l.blocks.length === 1,
    );
    if (visible.length < 2 || !visible.some((l) => l.layerId === target)) return;
    const owned = new Set<string>();
    for (const worker of await listWorkers()) {
      if (worker.status === "taken_over" || worker.rex?.sessionId !== sessionId) continue;
      if (
        (worker.host || worker.rex.host || null) === (host || null) &&
        visible.some((layer) => layer.blocks[0]?.blockId === worker.rex?.blockId) &&
        !(await isTakenOver(worker.id))
      )
        owned.add(worker.rex.blockId);
    }
    const drawers = visible.filter((l) => l.blocks[0] && owned.has(l.blocks[0].blockId));
    // Concurrent visible launches must agree on the winner even if records were saved out of order.
    const keep = preferFrontmost ? drawers.at(-1)?.layerId : target;
    for (const layer of drawers) {
      if (layer.layerId !== keep) await minimizeDrawer(sessionId, layer.layerId, host);
    }
  } catch (error) {
    process.stderr.write(`Could not identify Rex sibling drawers: ${String(error)}\n`);
  }
}

export async function setLayerState(
  sessionId: string,
  layerId: string,
  state: "normal" | "minimized",
  focus = false,
  host?: string | null,
): Promise<void> {
  await rexApiCall(
    "session.set_layer_state",
    {
      session_id: sessionId,
      layer_id: layerId,
      state,
      ...(state === "normal" && focus ? { focus: true } : {}),
    },
    host,
  );
  if (state === "normal") await minimizeSiblingDrawers(sessionId, layerId, host);
}

export async function openSplitPane(options: {
  sessionId: string;
  anchorBlockId: string;
  direction?: "horizontal" | "vertical";
  side?: "before" | "after";
  ratio?: number;
  label: string;
  cwd: string;
  keepOpen: boolean;
  argv: string[];
  host?: string | null;
}): Promise<RexLocation> {
  const reply = await rexApiCall(
    "session.new_split",
    {
      session_id: options.sessionId,
      anchor_id: options.anchorBlockId,
      direction: options.direction ?? "horizontal",
      side: options.side ?? "after",
      ratio: options.ratio ?? 0.58,
      focus: false,
      layout: shellBlockNode({ ...options, remote: Boolean(options.host) }),
    },
    options.host,
  );
  const blockId = Array.isArray(reply.block_ids) ? reply.block_ids[0] : undefined;
  if (typeof blockId !== "string") throw new Error("Rex session.new_split returned no block ID");
  const located = await locateBlock(blockId, options.sessionId, options.host).catch(() => null);
  return (
    located ?? {
      sessionId: options.sessionId,
      windowId: null,
      blockId,
      layerId: null,
      ...(options.host ? { host: options.host } : {}),
    }
  );
}

export async function openAdjacentTab(options: {
  sessionId: string;
  afterWindowId?: string | null;
  label: string;
  cwd: string;
  keepOpen: boolean;
  argv: string[];
  host?: string | null;
}): Promise<RexLocation> {
  const reply = await rexApiCall(
    "session.new_window",
    {
      session_id: options.sessionId,
      window_label: options.label,
      focus: false,
      layout: shellBlockNode({ ...options, remote: Boolean(options.host) }),
    },
    options.host,
  );
  const blockId = Array.isArray(reply.block_ids) ? reply.block_ids[0] : undefined;
  const windowId = typeof reply.window_id === "string" ? reply.window_id : null;
  if (typeof blockId !== "string" || !windowId) {
    throw new Error("Rex session.new_window returned invalid IDs");
  }
  if (options.afterWindowId) {
    const view = await sessionView(options.sessionId, options.host).catch(() => null);
    if (view) {
      const parentIdx = view.windows.findIndex((w) => w.windowId === options.afterWindowId);
      const nextWin = parentIdx >= 0 ? view.windows[parentIdx + 1] : undefined;
      if (nextWin && nextWin.windowId !== windowId) {
        await rexApiCall(
          "session.move_window",
          {
            session_id: options.sessionId,
            window_id: windowId,
            before_window_id: nextWin.windowId,
          },
          options.host,
        ).catch(() => undefined);
      }
    }
  }
  const located = await locateBlock(blockId, options.sessionId, options.host).catch(() => null);
  return (
    located ?? {
      sessionId: options.sessionId,
      windowId,
      blockId,
      layerId: null,
      ...(options.host ? { host: options.host } : {}),
    }
  );
}

export async function floatBlock(
  sessionId: string,
  blockId: string,
  bounds: readonly [number, number, number, number] = DRAWER_BOUNDS,
  host?: string | null,
): Promise<string | null> {
  const reply = await rexApiCall(
    "session.float_block",
    {
      session_id: sessionId,
      block_id: blockId,
      bounds: [...bounds],
    },
    host,
  );
  return typeof reply.layer_id === "string" ? reply.layer_id : null;
}

export async function moveBlock(options: {
  sessionId: string;
  blockId: string;
  anchorBlockId: string;
  direction?: "horizontal" | "vertical";
  side?: "before" | "after";
  ratio?: number;
  host?: string | null;
}): Promise<void> {
  await rexApiCall(
    "session.move_block",
    {
      session_id: options.sessionId,
      block_id: options.blockId,
      anchor_block_id: options.anchorBlockId,
      direction: options.direction ?? "horizontal",
      side: options.side ?? "after",
      ratio: options.ratio ?? 0.58,
    },
    options.host,
  );
}

export async function swapBlocks(
  sessionId: string,
  blockId: string,
  otherBlockId: string,
  host?: string | null,
): Promise<void> {
  await rexApiCall(
    "session.swap_blocks",
    {
      session_id: sessionId,
      block_id: blockId,
      other_block_id: otherBlockId,
    },
    host,
  );
}

export async function setBlockLabel(
  sessionId: string,
  blockId: string,
  label: string,
  host?: string | null,
): Promise<void> {
  await rexApiCall(
    "session.set_block_label",
    {
      session_id: sessionId,
      block_id: blockId,
      label,
    },
    host,
  ).catch(() => undefined);
}

export async function setWindowLabel(
  sessionId: string,
  windowId: string,
  label: string,
  host?: string | null,
): Promise<void> {
  await rexApiCall(
    "session.set_window_label",
    {
      session_id: sessionId,
      window_id: windowId,
      label,
    },
    host,
  ).catch(() => undefined);
}

export async function closeBlock(location: RexLocation): Promise<void> {
  const reply = await rexCommand(
    ["block", "close", "-s", location.sessionId, location.blockId],
    location.host,
  );
  if (reply.code !== 0 && reply.code !== 3) {
    throw new Error(`Rex block close exit ${reply.code}: ${reply.stderr.trim()}`);
  }
}

export async function focusBlock(location: RexLocation): Promise<void> {
  const current = await locateBlock(location.blockId, location.sessionId, location.host);
  if (!current) throw new Error(`Rex block ${location.blockId} is closed`);
  if (current.layerId && current.windowId) {
    const view = await sessionView(current.sessionId, location.host).catch(() => null);
    const win = view?.windows.find((w) => w.windowId === current.windowId);
    const layer = win?.layers.find((l) => l.layerId === current.layerId);
    if (layer?.kind === "floating") {
      await setLayerState(current.sessionId, current.layerId, "normal", true, location.host);
    }
  }
  await rexApiCall(
    "session.focus_block",
    {
      session_id: current.sessionId,
      block_id: current.blockId,
    },
    location.host,
  );
  if (current.windowId) {
    await rexCommand(
      [
        "do",
        "session.select",
        `session_id=${current.sessionId}`,
        `window_id=${current.windowId}`,
        "--json",
      ],
      location.host,
    ).catch(() => undefined);
  }
}

export async function terminalWrite(location: RexLocation, data: string): Promise<void> {
  await rexJson(
    [
      "block",
      "call",
      "-s",
      location.sessionId,
      "-b",
      location.blockId,
      "write",
      JSON.stringify({ data }),
    ],
    location.host,
  );
}

async function inspectProcessAt(location: RexLocation): Promise<ProcessStatus> {
  try {
    const reply = await rexCommand(
      ["block", "call", "-s", location.sessionId, "-b", location.blockId, "process"],
      location.host,
    );
    if (reply.code !== 0) return { state: "unknown" };
    const data = asObject(JSON.parse(reply.stdout));
    if (isRecord(data.last_exit)) {
      const code = data.last_exit.exit_code;
      return { state: "exited", code: typeof code === "number" ? code : null };
    }
    if (isRecord(data.child)) {
      const pid = data.child.pid;
      if (typeof pid === "number") return { state: "live", pid };
    }
    return { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

export async function observeProcess(
  location: RexLocation,
): Promise<{ location: RexLocation | null; process: ProcessStatus }> {
  try {
    const current = await locateBlock(location.blockId, location.sessionId, location.host);
    if (!current) return { location: null, process: { state: "exited", code: null } };
    return { location: current, process: await inspectProcessAt(current) };
  } catch {
    return { location, process: { state: "unknown" } };
  }
}

export async function programStatus(location: RexLocation): Promise<ProgramStatusRecord[]> {
  try {
    const reply = await rexJson(
      ["block", "call", "-s", location.sessionId, "-b", location.blockId, "program_status"],
      location.host,
    );
    if (!Array.isArray(reply.records)) return [];
    const out: ProgramStatusRecord[] = [];
    for (const raw of reply.records) {
      const rec = asObject(raw);
      if (typeof rec.state !== "string") continue;
      out.push({
        state: rec.state,
        ...(typeof rec.app === "string" ? { app: rec.app } : {}),
        ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
        ...(typeof rec.msg === "string" ? { msg: rec.msg } : {}),
        ...(typeof rec.updated_at === "string" ? { updatedAt: rec.updated_at } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function screenTail(location: RexLocation, lines = 25): Promise<string | null> {
  try {
    const reply = await rexCommand(
      ["capture", "-s", location.sessionId, "-b", location.blockId, "--trim", "--unwrap"],
      location.host,
    );
    if (reply.code !== 0) return null;
    const text = reply.stdout.trimEnd().split("\n").slice(-lines).join("\n").trim();
    return text ? text.slice(-4000) : null;
  } catch {
    return null;
  }
}

function parseBlockEvent(raw: unknown): BlockEvent | null {
  try {
    const event = parseSchema(RexEventSchema, raw).payload;
    return {
      sessionId: event.session_id,
      blockId: event.event.payload.block_id,
      name: event.event.payload.name,
      payload: event.event.payload.payload,
    };
  } catch {
    return null;
  }
}

export class RexEvents {
  readonly changes = new EventEmitter();
  private child: ChildProcess | undefined;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly watched = new Set<string>();
  private readonly host: string | null;

  constructor(host?: string | null) {
    this.host = host?.trim() || null;
  }

  watch(blockId: string): void {
    this.watched.add(blockId);
    this.start();
  }

  unwatch(blockId: string): void {
    this.watched.delete(blockId);
    if (this.watched.size === 0) {
      clearTimeout(this.reconnect);
      this.child?.kill();
      this.child = undefined;
    }
  }

  private start(): void {
    if (this.child || this.stopped) return;
    const child = spawn(rexBin(), withHost(["events", "--all", "--json"], this.host), {
      stdio: ["ignore", "pipe", "ignore"],
    });
    this.child = child;
    if (!child.stdout) return;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (line.length > 1024 * 1024) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        return;
      }
      const event = parseBlockEvent(parsed);
      if (
        event &&
        this.watched.has(event.blockId) &&
        (event.name === "child_exited" || event.name === "program_status_changed")
      ) {
        this.changes.emit(event.blockId, event);
      }
    });
    child.on("error", () => undefined);
    child.once("close", () => {
      lines.close();
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.stopped && this.watched.size > 0) {
        this.reconnect = setTimeout(() => this.start(), 1000);
      }
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnect);
    this.child?.kill();
    this.child = undefined;
    this.watched.clear();
    this.changes.removeAllListeners();
  }
}
