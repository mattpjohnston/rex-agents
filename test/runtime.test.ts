import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeWorkerPaneIfUnfocused,
  openWorkerPane,
  switchWorkerLayout,
  workerPaneLabel,
} from "../src/layout.ts";
import { runMcpServer, type JsonRpcResponse } from "../src/mcp.ts";
import { listRexHosts } from "../src/rex.ts";
import {
  cancelWorker,
  changeWorkerLayout,
  closeWorker,
  delegateWorker,
  findWorker,
  inspectWorker,
  formatWorkerInspection,
  listSessionWorkers,
  sanitizeName,
  sendToWorker,
  takeoverWorker,
  waitForWorkers,
} from "../src/runtime.ts";
import { readTurnPointer, readWorker, writeWorker } from "../src/store.ts";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(stdout.trim());
    });
  });
}

async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test User"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await writeFile(join(dir, "README.md"), "repo\n", "utf8");
  await git(dir, ["add", "README.md"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
}

interface FakeRexState {
  sessionId: string;
  activeWindowId: string;
  parentWindowId: string;
  parentBlockId: string;
  terminalCols: number;
  terminalRows: number;
  nextId: number;
  windows: Array<{
    window_id: string;
    label: string;
    focused_block_id: string | null;
    layers: Array<{
      layer_id: string;
      kind: string;
      state: string;
      blocks: Array<{ block_id: string; label: string }>;
    }>;
  }>;
  blocks: Record<
    string,
    {
      pid: number | null;
      exitCode: number | null;
      capture: string;
      writes: string[];
      stdinFile: string | null;
      remote?: boolean;
    }
  >;
  calls: Array<{ method: string; payload: unknown; host?: string | null }>;
  hosts?: Array<{ id: string; label: string; endpoints: string[] }>;
  remoteSessions?: Record<string, Array<{ session_id: string; label: string }>>;
  remoteMode?: "osc-done" | "exit" | "hang";
  remoteCapture?: string;
  remoteProgramStatus?: Array<{ state: string; updated_at?: string; app?: string; msg?: string }>;
  failWrite?: boolean;
  whoamiFail?: boolean;
}

const FAKE_REX_SCRIPT = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const stateFile = process.env.FAKE_REX_STATE;
const tmpDir = process.env.FAKE_REX_TMP;
const rawArgs = process.argv.slice(2);
let host = null;
let args = rawArgs;
if (rawArgs[0] === "-S" && rawArgs.length >= 2) {
  host = rawArgs[1];
  args = rawArgs.slice(2);
}
appendFileSync(join(tmpDir, "invocations.jsonl"), JSON.stringify({ host, args }) + "\\n");

function load() {
  return JSON.parse(readFileSync(stateFile, "utf8"));
}
function save(s) {
  const tmp = stateFile + "." + process.pid + "." + Math.random().toString(16).slice(2) + ".tmp";
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, stateFile);
}
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function findBlock(s, blockId) {
  for (const w of s.windows) {
    for (const l of w.layers) {
      const idx = l.blocks.findIndex((b) => b.block_id === blockId);
      if (idx >= 0) return { win: w, layer: l, idx, block: l.blocks[idx] };
    }
  }
  return null;
}
function spawnBlockCommand(s, blockId, node) {
  if (host) {
    const mode = s.remoteMode || "osc-done";
    s.blocks[blockId] = {
      pid: mode === "exit" ? null : 999999,
      exitCode: mode === "exit" ? 0 : null,
      capture: s.remoteCapture || "remote screen output",
      writes: [],
      stdinFile: null,
      remote: true,
    };
    return;
  }
  const opts = node?.block?.options ?? {};
  const cmd = opts.command ?? [];
  const cwd = opts.cwd ?? process.cwd();
  const stdinFile = join(tmpDir, "stdin-" + blockId + ".log");
  const outFile = join(tmpDir, "out-" + blockId + ".log");
  const exitFile = join(tmpDir, "exit-" + blockId + ".json");
  writeFileSync(stdinFile, "");
  writeFileSync(outFile, "");
  let pid = null;
  if (cmd.length > 0 && cmd[0] !== "sleep") {
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        FAKE_REX_BLOCK_ID: blockId,
        FAKE_REX_STDIN_FILE: stdinFile,
        FAKE_REX_OUT_FILE: outFile,
        FAKE_REX_EXIT_FILE: exitFile,
      },
    });
    pid = child.pid ?? null;
    child.unref();
  } else if (cmd[0] === "sleep") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      cwd,
      detached: true,
      stdio: "ignore",
    });
    pid = child.pid ?? null;
    child.unref();
  }
  s.blocks[blockId] = {
    pid,
    exitCode: null,
    capture: "",
    writes: [],
    stdinFile,
  };
}

if (args[0] === "hosts") {
  const s = load();
  console.log(JSON.stringify({ hosts: s.hosts ?? [] }));
  process.exit(0);
}

if (args[0] === "whoami") {
  const s = load();
  if (s.whoamiFail) {
    console.error("Not inside Rex");
    process.exit(1);
  }
  console.log(JSON.stringify({
    endpoint: "unix:///tmp/fake-rex.sock",
    session_id: s.sessionId,
    window_id: s.parentWindowId,
    block_id: s.parentBlockId,
  }));
  process.exit(0);
}

if (args[0] === "ls") {
  const s = load();
  if (host) {
    const remoteList = (s.remoteSessions && s.remoteSessions[host]) || [];
    console.log(JSON.stringify({ sessions: remoteList }));
  } else {
    console.log(JSON.stringify({ sessions: [{ session_id: s.sessionId }] }));
  }
  process.exit(0);
}

if (args[0] === "new") {
  const label = args[1] || "session";
  const s = load();
  const sessionId = (host ? "sess-" + host.toLowerCase() + "-" : "sess-") + (++s.nextId);
  if (host) {
    if (!s.remoteSessions) s.remoteSessions = {};
    if (!s.remoteSessions[host]) s.remoteSessions[host] = [];
    s.remoteSessions[host].push({ session_id: sessionId, label });
  }
  save(s);
  console.log(JSON.stringify({ session_id: sessionId }));
  process.exit(0);
}

if (args[0] === "events") {
  if (host) {
    const s = load();
    if ((s.remoteMode || "osc-done") === "osc-done") {
      const remoteBlockIds = Object.entries(s.blocks)
        .filter(([, info]) => info.remote)
        .map(([id]) => id);
      const blockId = remoteBlockIds[remoteBlockIds.length - 1];
      const remoteSess = (s.remoteSessions && s.remoteSessions[host] && s.remoteSessions[host][0]?.session_id) || "sess-remote";
      if (blockId) {
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            type: "session_event",
            payload: {
              session_id: remoteSess,
              event: {
                type: "block_event",
                payload: { block_id: blockId, name: "program_status_changed", payload: { state: "working" } },
              },
            },
          }) + "\\n");
        }, 25);
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            type: "session_event",
            payload: {
              session_id: remoteSess,
              event: {
                type: "block_event",
                payload: { block_id: blockId, name: "program_status_changed", payload: { state: "done" } },
              },
            },
          }) + "\\n");
        }, 60);
      }
    }
  }
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}

if (args[0] === "capture") {
  const bIdx = args.indexOf("-b");
  const blockId = bIdx >= 0 ? args[bIdx + 1] : "";
  const s = load();
  const outFile = join(tmpDir, "out-" + blockId + ".log");
  const fromFile = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
  const text = fromFile || s.blocks[blockId]?.capture || "";
  process.stdout.write(text);
  process.exit(0);
}

if (args[0] === "do") {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}

if (args[0] === "block" && args[1] === "close") {
  const blockId = args[args.length - 1];
  const s = load();
  const info = s.blocks[blockId];
  if (!info?.remote && info?.pid && isAlive(info.pid)) {
    try { process.kill(-info.pid, "SIGTERM"); } catch {
      try { process.kill(info.pid, "SIGTERM"); } catch {}
    }
  }
  const found = findBlock(s, blockId);
  if (found) {
    found.layer.blocks.splice(found.idx, 1);
    if (found.layer.blocks.length === 0) {
      const lIdx = found.win.layers.indexOf(found.layer);
      if (lIdx >= 0 && found.layer.kind === "floating") found.win.layers.splice(lIdx, 1);
    }
    const total = found.win.layers.reduce((n, l) => n + l.blocks.length, 0);
    if (total === 0) {
      const wIdx = s.windows.indexOf(found.win);
      if (wIdx >= 0) s.windows.splice(wIdx, 1);
    }
    delete s.blocks[blockId];
    save(s);
    process.exit(0);
  }
  process.exit(3);
}

if (args[0] === "block" && args[1] === "call") {
  const bIdx = args.indexOf("-b");
  const blockId = bIdx >= 0 ? args[bIdx + 1] : "";
  const s = load();
  const positional = [];
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "-s" || args[i] === "-b" || args[i] === "-w") {
      i += 1;
      continue;
    }
    positional.push(args[i]);
  }
  const blockMethod = positional[0] ?? "process";
  const blockArg = positional[1] ? JSON.parse(positional[1]) : {};

  if (blockMethod === "size") {
    console.log(JSON.stringify({ columns: s.terminalCols, rows: s.terminalRows }));
    process.exit(0);
  }
  if (blockMethod === "write") {
    if (s.failWrite) {
      console.error("terminal write failed");
      process.exit(1);
    }
    const info = s.blocks[blockId];
    if (info) {
      info.writes.push(blockArg.data);
      if (info.stdinFile) appendFileSync(info.stdinFile, blockArg.data + "\\n");
    }
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }
  if (blockMethod === "program_status") {
    const records = host && Array.isArray(s.remoteProgramStatus) ? s.remoteProgramStatus : [];
    console.log(JSON.stringify({ records }));
    process.exit(0);
  }

  const info = s.blocks[blockId];
  if (!info) {
    console.log(JSON.stringify({ last_exit: { exit_code: 0 } }));
    process.exit(0);
  }
  if (info.remote) {
    if (info.exitCode !== null) {
      console.log(JSON.stringify({ last_exit: { exit_code: info.exitCode } }));
    } else {
      console.log(JSON.stringify({ child: { pid: info.pid } }));
    }
    process.exit(0);
  }
  const exitFile = join(tmpDir, "exit-" + blockId + ".json");
  if (existsSync(exitFile)) {
    const ex = JSON.parse(readFileSync(exitFile, "utf8"));
    console.log(JSON.stringify({ last_exit: { exit_code: ex.code } }));
    process.exit(0);
  }
  if (info.pid && isAlive(info.pid)) {
    console.log(JSON.stringify({ child: { pid: info.pid } }));
    process.exit(0);
  }
  console.log(JSON.stringify({ last_exit: { exit_code: info.exitCode ?? 0 } }));
  process.exit(0);
}

if (args[0] === "api" && args[1] === "call") {
  const method = args[2];
  const payload = JSON.parse(args[3] ?? "{}");
  const s = load();
  s.calls.push({ method, payload, host });

  if (method === "session.view") {
    save(s);
    console.log(JSON.stringify({
      session_id: payload.session_id || s.sessionId,
      active_window_id: s.activeWindowId,
      windows: s.windows,
    }));
    process.exit(0);
  }

  if (method === "session.new_layer") {
    const win = s.windows.find((w) => w.window_id === payload.window_id);
    const layerId = "layer-" + (++s.nextId);
    const blockId = "blk-" + (++s.nextId);
    win.layers.push({
      layer_id: layerId,
      kind: "floating",
      state: "normal",
      blocks: [{ block_id: blockId, label: payload.layout?.block?.label ?? "" }],
    });
    spawnBlockCommand(s, blockId, payload.layout);
    save(s);
    console.log(JSON.stringify({ layer_id: layerId, block_ids: [blockId] }));
    process.exit(0);
  }

  if (method === "session.set_layer_state") {
    for (const w of s.windows) {
      const l = w.layers.find((x) => x.layer_id === payload.layer_id);
      if (l) {
        l.state = payload.state;
        if (payload.focus && l.blocks[0]) {
          s.activeWindowId = w.window_id;
          w.focused_block_id = l.blocks[0].block_id;
        }
      }
    }
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  if (method === "session.new_split") {
    const anchor = findBlock(s, payload.anchor_id);
    const blockId = "blk-" + (++s.nextId);
    anchor.layer.blocks.push({ block_id: blockId, label: payload.layout?.block?.label ?? "" });
    spawnBlockCommand(s, blockId, payload.layout);
    save(s);
    console.log(JSON.stringify({ block_ids: [blockId] }));
    process.exit(0);
  }

  if (method === "session.new_window") {
    const windowId = "win-" + (++s.nextId);
    const layerId = "layer-" + (++s.nextId);
    const blockId = "blk-" + (++s.nextId);
    s.windows.push({
      window_id: windowId,
      label: payload.window_label ?? "",
      focused_block_id: null,
      layers: [{
        layer_id: layerId,
        kind: "tiled",
        state: "normal",
        blocks: [{ block_id: blockId, label: payload.layout?.block?.label ?? "" }],
      }],
    });
    spawnBlockCommand(s, blockId, payload.layout);
    save(s);
    console.log(JSON.stringify({ window_id: windowId, block_ids: [blockId] }));
    process.exit(0);
  }

  if (method === "session.move_window") {
    const idx = s.windows.findIndex((w) => w.window_id === payload.window_id);
    const beforeIdx = s.windows.findIndex((w) => w.window_id === payload.before_window_id);
    if (idx >= 0 && beforeIdx >= 0 && idx !== beforeIdx) {
      const [win] = s.windows.splice(idx, 1);
      const insertAt = s.windows.findIndex((w) => w.window_id === payload.before_window_id);
      s.windows.splice(insertAt, 0, win);
    }
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  if (method === "session.move_block") {
    const src = findBlock(s, payload.block_id);
    const dst = findBlock(s, payload.anchor_block_id);
    if (src && dst) {
      const [blk] = src.layer.blocks.splice(src.idx, 1);
      if (src.layer.blocks.length === 0 && src.layer.kind === "floating") {
        const lIdx = src.win.layers.indexOf(src.layer);
        if (lIdx >= 0) src.win.layers.splice(lIdx, 1);
      }
      dst.layer.blocks.push(blk);
    }
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  if (method === "session.float_block") {
    const src = findBlock(s, payload.block_id);
    const layerId = "layer-" + (++s.nextId);
    if (src) {
      const [blk] = src.layer.blocks.splice(src.idx, 1);
      src.win.layers.push({
        layer_id: layerId,
        kind: "floating",
        state: "normal",
        blocks: [blk],
      });
    }
    save(s);
    console.log(JSON.stringify({ layer_id: layerId }));
    process.exit(0);
  }

  if (method === "session.swap_blocks") {
    if (!payload.block_id || !payload.other_block_id) {
      console.error("missing properties: block_id / other_block_id");
      process.exit(1);
    }
    const a = findBlock(s, payload.block_id);
    const b = findBlock(s, payload.other_block_id);
    if (a && b) {
      const tmp = a.layer.blocks[a.idx];
      a.layer.blocks[a.idx] = b.layer.blocks[b.idx];
      b.layer.blocks[b.idx] = tmp;
    }
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  if (method === "session.set_block_label") {
    const found = findBlock(s, payload.block_id);
    if (found) found.block.label = payload.label;
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  if (method === "session.set_window_label") {
    const win = s.windows.find((w) => w.window_id === payload.window_id);
    if (win) win.label = payload.label;
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  if (method === "session.focus_block") {
    const found = findBlock(s, payload.block_id);
    if (found) {
      s.activeWindowId = found.win.window_id;
      found.win.focused_block_id = payload.block_id;
    }
    save(s);
    console.log(JSON.stringify({ ok: true }));
    process.exit(0);
  }

  save(s);
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}

process.exit(0);
`;

const FAKE_AGENT_SCRIPT = `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const stateDir = process.env.REX_AGENTS_STATE_DIR;
const workerId = process.env.REX_AGENT_RUN_ID;
const lifecycle = process.env.REX_AGENT_LIFECYCLE || "ephemeral";
const mode = process.env.FAKE_AGENT_MODE || "result";
const outFile = process.env.FAKE_REX_OUT_FILE;
const exitFile = process.env.FAKE_REX_EXIT_FILE;
const stdinFile = process.env.FAKE_REX_STDIN_FILE;
const queueLog = process.env.FAKE_AGENT_QUEUE_LOG;

if (args[0] === "queue") {
  if (queueLog) {
    writeFileSync(queueLog, JSON.stringify({ args }), "utf8");
  }
  const threadIdx = args.indexOf("--thread");
  const msgIdx = args.indexOf("--message");
  const threadId = threadIdx >= 0 ? args[threadIdx + 1] : null;
  const msg = msgIdx >= 0 ? args[msgIdx + 1] : "";
  const workersRoot = join(stateDir, "workers");
  if (existsSync(workersRoot)) {
    const { readdirSync } = await import("node:fs");
    for (const id of readdirSync(workersRoot)) {
      const recPath = join(workersRoot, id, "worker.json");
      if (!existsSync(recPath)) continue;
      const rec = JSON.parse(readFileSync(recPath, "utf8"));
      if (rec.sessionId === threadId) {
        const ptr = JSON.parse(readFileSync(join(workersRoot, id, "turn.json"), "utf8"));
        const resPath = join(workersRoot, id, "turns", ptr.seq + "-result.json");
        writeFileSync(resPath, JSON.stringify({
          version: 1,
          workerId: id,
          seq: ptr.seq,
          outcome: "completed",
          assistantText: "queued reply: " + msg,
          reason: null,
          sessionId: threadId,
          transcriptPath: null,
          finishedAt: Date.now(),
        }));
      }
    }
  }
  process.exit(0);
}

function writeResult(seq, text) {
  const turnsDir = join(stateDir, "workers", workerId, "turns");
  mkdirSync(turnsDir, { recursive: true });
  writeFileSync(
    join(turnsDir, seq + "-result.json"),
    JSON.stringify({
      version: 1,
      workerId,
      seq,
      outcome: "completed",
      assistantText: text,
      reason: null,
      sessionId: "sess-thread-" + workerId.slice(0, 8),
      transcriptPath: null,
      finishedAt: Date.now(),
    }),
  );
}

if (mode === "dirty") {
  writeFileSync(join(process.cwd(), "worker-edit.txt"), "edited by worker\\n");
  writeResult(1, "created worker-edit.txt");
  if (exitFile) writeFileSync(exitFile, JSON.stringify({ code: 0 }));
  process.exit(0);
}

if (mode === "no-result-exit") {
  if (outFile) writeFileSync(outFile, "plain terminal output line 1\\nfinal screen summary\\n");
  if (exitFile) writeFileSync(exitFile, JSON.stringify({ code: 0 }));
  process.exit(0);
}

if (mode === "hang") {
  if (outFile) writeFileSync(outFile, "still thinking...\\n");
  setInterval(() => {}, 1000);
} else if (lifecycle === "persistent") {
  if (outFile) writeFileSync(outFile, "persistent ready\\n");
  const initialPtr = JSON.parse(readFileSync(join(stateDir, "workers", workerId, "turn.json"), "utf8"));
  const initialPrompt = readFileSync(initialPtr.promptFile, "utf8");
  writeResult(initialPtr.seq, "turn " + initialPtr.seq + " handled: " + initialPrompt.trim());
  let handledSeq = initialPtr.seq;
  setInterval(() => {
    try {
      const ptr = JSON.parse(readFileSync(join(stateDir, "workers", workerId, "turn.json"), "utf8"));
      if (ptr.seq > handledSeq && stdinFile && existsSync(stdinFile)) {
        const written = readFileSync(stdinFile, "utf8");
        if (written.trim().length > 0) {
          handledSeq = ptr.seq;
          writeResult(ptr.seq, "turn " + ptr.seq + " handled: " + written.trim());
        }
      }
    } catch {
      void 0;
    }
  }, 50);
} else {
  if (outFile) writeFileSync(outFile, "ephemeral done\\n");
  const prompt1 = readFileSync(join(stateDir, "workers", workerId, "turns", "1-prompt.md"), "utf8");
  writeResult(1, "completed: " + prompt1.trim());
  if (exitFile) writeFileSync(exitFile, JSON.stringify({ code: 0 }));
  process.exit(0);
}
`;

describe("layout and runtime", () => {
  let rootDir: string;
  let stateFile: string;
  let fakeRexPath: string;
  let fakeAgentPath: string;
  let repoDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  async function readRexState(): Promise<FakeRexState> {
    return JSON.parse(await readFile(stateFile, "utf8")) as FakeRexState;
  }

  async function writeRexState(state: FakeRexState): Promise<void> {
    await writeFile(stateFile, JSON.stringify(state, null, 2), "utf8");
  }

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "rex-agents-rt-"));
    stateFile = join(rootDir, "rex-state.json");
    fakeRexPath = join(rootDir, "fake-rex.mjs");
    fakeAgentPath = join(rootDir, "fake-agent.mjs");
    repoDir = join(rootDir, "repo");
    const rexTmp = join(rootDir, "rex-tmp");
    await mkdir(rexTmp, { recursive: true });
    await initGitRepo(repoDir);

    await writeFile(fakeRexPath, FAKE_REX_SCRIPT, "utf8");
    await chmod(fakeRexPath, 0o755);
    await writeFile(fakeAgentPath, FAKE_AGENT_SCRIPT, "utf8");
    await chmod(fakeAgentPath, 0o755);

    const initialRex: FakeRexState = {
      sessionId: "sess-main",
      activeWindowId: "win-parent",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      terminalCols: 160,
      terminalRows: 50,
      nextId: 10,
      windows: [
        {
          window_id: "win-parent",
          label: "main",
          focused_block_id: "blk-parent",
          layers: [
            {
              layer_id: "layer-tiled-1",
              kind: "tiled",
              state: "normal",
              blocks: [{ block_id: "blk-parent", label: "coordinator" }],
            },
          ],
        },
      ],
      blocks: {
        "blk-parent": {
          pid: process.pid,
          exitCode: null,
          capture: "",
          writes: [],
          stdinFile: null,
        },
      },
      calls: [],
    };
    await writeRexState(initialRex);

    for (const key of [
      "REX_AGENTS_STATE_DIR",
      "REX_AGENTS_CONFIG",
      "REX_AGENTS_REX",
      "REX_AGENTS_CLAUDE",
      "REX_AGENTS_CODEX",
      "REX_AGENTS_PI",
      "REX_AGENT_DEPTH",
      "REX_SESSION",
      "FAKE_REX_STATE",
      "FAKE_REX_TMP",
      "FAKE_AGENT_MODE",
      "FAKE_AGENT_QUEUE_LOG",
    ]) {
      savedEnv[key] = process.env[key];
    }

    process.env.REX_AGENTS_STATE_DIR = join(rootDir, "state");
    process.env.REX_AGENTS_CONFIG = join(rootDir, "config.json");
    process.env.REX_AGENTS_REX = fakeRexPath;
    process.env.REX_AGENTS_CLAUDE = fakeAgentPath;
    process.env.REX_AGENTS_CODEX = fakeAgentPath;
    process.env.REX_AGENTS_PI = fakeAgentPath;
    process.env.FAKE_REX_STATE = stateFile;
    process.env.FAKE_REX_TMP = rexTmp;
    delete process.env.REX_AGENT_DEPTH;
    delete process.env.REX_SESSION;
    delete process.env.FAKE_AGENT_MODE;
    delete process.env.FAKE_AGENT_QUEUE_LOG;
  });

  afterEach(async () => {
    try {
      const s = await readRexState();
      for (const [id, info] of Object.entries(s.blocks)) {
        if (id !== "blk-parent" && !info.remote && info.pid) {
          try {
            process.kill(-info.pid, "SIGKILL");
          } catch {
            try {
              process.kill(info.pid, "SIGKILL");
            } catch {
              void 0;
            }
          }
        }
      }
    } catch {
      void 0;
    }

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(rootDir, { recursive: true, force: true });
  });

  it("formats worker labels and adapts drawer/split/tab layouts plus live switching", async () => {
    expect(workerPaneLabel("reviewer", "claude")).toBe("↳ reviewer [claude]");
    expect(workerPaneLabel("reviewer", "claude", "done")).toBe("✓ reviewer [claude]");
    expect(workerPaneLabel("reviewer", "claude", "taken_over")).toBe("reviewer [claude]");

    const d1 = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "drawer",
      startMinimized: true,
      keepOpen: false,
      label: workerPaneLabel("d1", "claude"),
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    expect(d1.actualLayout).toBe("drawer");
    expect(d1.location.layerId).toBeTruthy();

    const d2 = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "drawer",
      startMinimized: true,
      keepOpen: false,
      label: workerPaneLabel("d2", "codex"),
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    expect(d2.actualLayout).toBe("drawer");
    expect(d2.location.windowId).toBe("win-parent");
    expect(d2.location.layerId).not.toBe(d1.location.layerId);
    const parent = (await readRexState()).windows.find((w) => w.window_id === "win-parent");
    expect(parent?.focused_block_id).toBe("blk-parent");
    expect(parent?.layers.filter((l) => l.kind === "floating").map((l) => l.state)).toEqual([
      "minimized",
      "minimized",
    ]);

    const sp1 = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "split",
      startMinimized: false,
      keepOpen: false,
      label: "s1",
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    expect(sp1.actualLayout).toBe("split");

    const sp2 = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "split",
      startMinimized: false,
      keepOpen: false,
      label: "s2",
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    expect(sp2.actualLayout).toBe("split");

    const sp3 = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "split",
      startMinimized: false,
      keepOpen: false,
      label: "s3",
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    expect(sp3.actualLayout).toBe("tab");

    const rexState = await readRexState();
    const splitCalls = rexState.calls.filter((c) => c.method === "session.new_split");
    expect(splitCalls.length).toBe(2);
    expect((splitCalls[0]?.payload as { direction?: string } | undefined)?.direction).toBe(
      "horizontal",
    );
    expect((splitCalls[1]?.payload as { direction?: string } | undefined)?.direction).toBe(
      "vertical",
    );

    rexState.terminalCols = 90;
    await writeRexState(rexState);
    const narrow = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "split",
      startMinimized: false,
      keepOpen: false,
      label: "narrow",
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    expect(narrow.actualLayout).toBe("tab");
  });

  it("delegates an ephemeral worker, cleans worktree, and closes unfocused pane", async () => {
    const report = await delegateWorker({
      agent: "claude",
      name: "Auth Check",
      task: "audit auth flow",
      cwd: repoDir,
      worktree: true,
    });

    expect(report.worker.name).toBe("auth-check");
    expect(report.worker.status).toBe("completed");
    expect(report.worker.rex).toBeNull();
    expect(report.worker.worktree?.removedAt).toBeTypeOf("number");
    expect(report.result?.assistantText).toContain("completed: audit auth flow");
  });

  it("preserves dirty worktree and keeps focused pane open with done label", async () => {
    process.env.FAKE_AGENT_MODE = "dirty";
    const report = await delegateWorker({
      agent: "claude",
      name: "editor",
      task: "make edits",
      cwd: repoDir,
      worktree: true,
      keepOpen: true,
    });

    expect(report.worker.status).toBe("completed");
    expect(report.worker.worktree?.removedAt).toBeUndefined();
    expect(report.worker.worktree?.keptReason).toContain("uncommitted changes");
    expect(report.worker.worktree?.diffStat).toContain("worker-edit.txt");
    expect(report.worker.rex).not.toBeNull();

    const focusedWorker = { ...report.worker, keepOpen: false };
    const s = await readRexState();
    const blockId = focusedWorker.rex?.blockId ?? "";
    for (const w of s.windows) {
      for (const l of w.layers) {
        if (l.blocks.some((b) => b.block_id === blockId)) {
          s.activeWindowId = w.window_id;
          w.focused_block_id = blockId;
          l.state = "normal";
        }
      }
    }
    await writeRexState(s);

    const closeRes = await closeWorkerPaneIfUnfocused(focusedWorker);
    expect(closeRes).toEqual({ closed: false, reason: "focused" });
    const afterState = await readRexState();
    const labeled = afterState.windows
      .flatMap((w) => w.layers)
      .flatMap((l) => l.blocks)
      .find((b) => b.block_id === blockId);
    expect(labeled?.label).toBe("✓ editor [claude]");
  });

  it("captures screenTail when an ephemeral worker exits cleanly without a structured result", async () => {
    process.env.FAKE_AGENT_MODE = "no-result-exit";
    const report = await delegateWorker({
      agent: "claude",
      name: "plain-exit",
      task: "run something",
      cwd: repoDir,
    });
    expect(report.worker.status).toBe("completed");
    expect(report.result).toBeNull();
    expect(report.worker.diagnostic).toContain("final screen summary");
  });

  it("only minimizes sibling worker drawers when opening or restoring a visible drawer", async () => {
    const unrelated = await openWorkerPane({
      sessionId: "sess-main",
      parentWindowId: "win-parent",
      parentBlockId: "blk-parent",
      layout: "drawer",
      startMinimized: false,
      keepOpen: false,
      label: "logs",
      cwd: repoDir,
      argv: ["sleep", "5"],
    });
    const launch = async (name: string) =>
      (
        await delegateWorker({
          agent: "claude",
          name,
          lifecycle: "persistent",
          task: "hello",
          cwd: repoDir,
          visible: true,
        })
      ).worker;
    const first = await launch("first");
    const second = await launch("second");
    const states = async () => {
      const win = (await readRexState()).windows.find((w) => w.window_id === "win-parent");
      return [unrelated.location, first.rex, second.rex].map(
        (loc) => win?.layers.find((l) => l.layer_id === loc?.layerId)?.state,
      );
    };
    expect(await states()).toEqual(["normal", "minimized", "normal"]);
    await changeWorkerLayout(first.id, "drawer", { focus: true });
    expect(await states()).toEqual(["normal", "normal", "minimized"]);
    await closeWorker(first.id);
    await closeWorker(second.id);
  });

  it("supports persistent workers across turns, live layout switching, and clean close", async () => {
    const turn1 = await delegateWorker({
      agent: "claude",
      name: "pair",
      lifecycle: "persistent",
      task: "first question",
      cwd: repoDir,
      worktree: true,
    });
    expect(turn1.worker.status).toBe("idle");
    expect(turn1.worker.rex).not.toBeNull();
    expect(turn1.result?.assistantText).toContain("turn 1 handled: first question");

    const origBlockId = turn1.worker.rex?.blockId;
    const asSplit = await changeWorkerLayout("pair", "split");
    expect(asSplit.layout).toBe("split");
    expect(asSplit.rex?.blockId).toBe(origBlockId);

    const asTab = await changeWorkerLayout("pair", "tab");
    expect(asTab.layout).toBe("tab");
    expect(asTab.rex?.blockId).toBe(origBlockId);
    expect(asTab.rex?.windowId).not.toBe("win-parent");

    const asDrawer = await switchWorkerLayout(asTab, "drawer");
    expect(asDrawer.layout).toBe("drawer");
    expect(asDrawer.location.blockId).toBe(origBlockId);

    const turn2 = await sendToWorker("pair", "second question");
    expect(turn2.worker.status).toBe("idle");
    expect(turn2.worker.turnSeq).toBe(2);
    expect(turn2.result?.assistantText).toContain("turn 2 handled:");
    expect(turn2.result?.assistantText).toContain("second question");

    const inspected = await inspectWorker("pair");
    expect(inspected.latestResult?.seq).toBe(2);
    expect(inspected.screenTail).toContain("persistent ready");

    const closed = await closeWorker("pair");
    expect(closed.status).toBe("completed");
    expect(closed.rex).toBeNull();
    expect(closed.worktree?.removedAt).toBeTypeOf("number");
  });

  it("uses native queue argv for codex persistent workers when sessionId is present", async () => {
    const queueLog = join(rootDir, "codex-queue.json");
    process.env.FAKE_AGENT_QUEUE_LOG = queueLog;

    const turn1 = await delegateWorker({
      agent: "codex",
      name: "codex-pair",
      lifecycle: "persistent",
      task: "initial codex task",
      cwd: repoDir,
    });
    expect(turn1.worker.status).toBe("idle");
    expect(turn1.worker.sessionId).toMatch(/^sess-thread-/);

    const turn2 = await sendToWorker("codex-pair", "follow-up via native queue");
    expect(turn2.worker.status).toBe("idle");
    expect(turn2.result?.assistantText).toBe("queued reply: follow-up via native queue");

    const logged = JSON.parse(await readFile(queueLog, "utf8")) as { args: string[] };
    expect(logged.args).toContain("queue");
    expect(logged.args).toContain("--thread");

    await closeWorker("codex-pair");
  });

  it("enforces depth, concurrency, and same-repo concurrent writer guards, plus cancel, wait timeout, and takeover", async () => {
    await writeFile(
      join(rootDir, "config.json"),
      JSON.stringify({ maxConcurrent: 2, maxDepth: 2 }),
      "utf8",
    );
    process.env.REX_AGENT_DEPTH = "2";
    await expect(
      delegateWorker({ agent: "claude", task: "too deep", cwd: repoDir }),
    ).rejects.toThrow(/Max delegation depth/i);
    delete process.env.REX_AGENT_DEPTH;

    process.env.FAKE_AGENT_MODE = "hang";
    const bg1 = await delegateWorker({
      agent: "claude",
      name: "writer-1",
      task: "long write",
      cwd: repoDir,
      background: true,
    });
    expect(bg1.worker.status).toBe("working");

    await expect(
      delegateWorker({
        agent: "claude",
        name: "writer-2",
        task: "conflict write",
        cwd: repoDir,
        background: true,
      }),
    ).rejects.toThrow(/worktree: true/i);

    const bg2 = await delegateWorker({
      agent: "claude",
      name: "reader-1",
      access: "read",
      task: "inspect repo",
      cwd: repoDir,
      background: true,
    });
    expect(bg2.worker.status).toBe("working");

    await expect(
      delegateWorker({
        agent: "claude",
        name: "third",
        access: "read",
        task: "over limit",
        cwd: repoDir,
        background: true,
      }),
    ).rejects.toThrow(/Max concurrent workers/i);

    const waited = await waitForWorkers(["writer-1"], { timeoutSeconds: 0.15 });
    expect(waited[0]?.worker.status).toBe("working");
    expect(waited[0]?.result).toBeNull();

    const take1 = await takeoverWorker("writer-1");
    expect(take1.status).toBe("claimed");
    expect(take1.worker.status).toBe("taken_over");
    const take2 = await takeoverWorker("writer-1");
    expect(take2.status).toBe("already");
    await expect(cancelWorker("writer-1")).rejects.toThrow(/taken over/i);

    const cancelled = await cancelWorker("reader-1");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.rex).toBeNull();

    const all = await listSessionWorkers({ sessionId: "sess-main" });
    expect(all.length).toBe(2);
    const activeOnly = await listSessionWorkers({ sessionId: "sess-main", includeTerminal: false });
    expect(activeOnly.length).toBe(0);

    expect(findWorker(all, "reader")?.id).toBe(bg2.worker.id);
    if (take1.worker.rex) {
      expect(findWorker(all, take1.worker.rex.blockId)?.id).toBe(take1.worker.id);
    }
    expect(sanitizeName("  My Worker!! ", "fallback")).toBe("my-worker");
    expect((await readWorker(bg2.worker.id)).status).toBe("cancelled");
  });

  it("lists remote Rex hosts and offloads work over -S <host> without local REX_SESSION", async () => {
    const s = await readRexState();
    s.hosts = [
      { id: "host-fedora", label: "Fedora", endpoints: ["ssh://fedora:22"] },
      { id: "host-gpu", label: "GPU", endpoints: ["tls://gpu:9443"] },
    ];
    s.whoamiFail = true;
    s.remoteMode = "osc-done";
    s.remoteCapture = "Fedora build passed\nAll 42 tests green";
    await writeRexState(s);

    const hosts = await listRexHosts();
    expect(hosts).toEqual([
      { id: "host-fedora", label: "Fedora", endpoints: ["ssh://fedora:22"] },
      { id: "host-gpu", label: "GPU", endpoints: ["tls://gpu:9443"] },
    ]);

    await expect(
      delegateWorker({
        agent: "claude",
        task: "should reject worktree",
        host: "Fedora",
        worktree: true,
      }),
    ).rejects.toThrow("worktree: true is only supported on the local host");

    const report = await delegateWorker({
      agent: "claude",
      name: "fedora-build",
      task: "run remote test suite",
      host: "Fedora",
      cwd: "/home/matt/app",
    });

    expect(report.worker.host).toBe("Fedora");
    expect(report.worker.layout).toBe("tab");
    expect(report.worker.cwd).toBe("/home/matt/app");
    expect(report.worker.status).toBe("completed");
    expect(report.result?.outcome).toBe("completed");
    expect(report.result?.assistantText).toContain("All 42 tests green");

    const invocationsRaw = await readFile(join(rootDir, "rex-tmp", "invocations.jsonl"), "utf8");
    const invocations = invocationsRaw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { host: string | null; args: string[] });

    expect(
      invocations.some((i) => i.host === "Fedora" && i.args[0] === "ls" && i.args[1] === "--json"),
    ).toBe(true);
    expect(
      invocations.some(
        (i) => i.host === "Fedora" && i.args[0] === "new" && i.args[1] === "rex-agents",
      ),
    ).toBe(true);
    expect(invocations.some((i) => i.host === "Fedora" && i.args[0] === "events")).toBe(true);
    expect(invocations.some((i) => i.host === "Fedora" && i.args[0] === "capture")).toBe(true);
    expect(
      invocations.some(
        (i) => i.host === "Fedora" && i.args[0] === "block" && i.args[1] === "close",
      ),
    ).toBe(true);

    const afterState = await readRexState();
    const newWinCall = afterState.calls.find(
      (c) => c.method === "session.new_window" && c.host === "Fedora",
    );
    expect(newWinCall).toBeDefined();
    const layoutPayload = (
      newWinCall?.payload as {
        layout?: {
          block?: { options?: { command?: string[]; cwd?: string; path_prepend?: string[] } };
        };
      }
    )?.layout?.block?.options;
    expect(layoutPayload?.command?.slice(0, 2)).toEqual(["/bin/sh", "-lc"]);
    expect(layoutPayload?.command?.[2]).toContain("cd -- '/home/matt/app' && exec 'claude'");
    expect(layoutPayload?.command?.[2]).not.toContain("REX_AGENTS_STATE_DIR");
    expect(layoutPayload?.cwd).toBeUndefined();
    expect(layoutPayload?.path_prepend).toBeUndefined();

    const s2 = await readRexState();
    s2.remoteMode = "exit";
    s2.remoteCapture = "remote exit output";
    await writeRexState(s2);

    const exitReport = await delegateWorker({
      agent: "codex",
      name: "fedora-exit",
      task: "quick check",
      host: "Fedora",
    });
    expect(exitReport.worker.status).toBe("completed");
    expect(exitReport.result?.assistantText).toContain("remote exit output");

    const s3 = await readRexState();
    s3.remoteMode = "hang";
    await writeRexState(s3);
    const hanging = await delegateWorker({
      agent: "pi",
      name: "fedora-hang",
      task: "long task",
      host: "Fedora",
      background: true,
    });
    expect(hanging.worker.status).toBe("working");
    const cancelled = await cancelWorker("fedora-hang");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.rex).toBeNull();
  });

  it("records the launched policy even when the config changes before inspection", async () => {
    const config = join(rootDir, "config.json");
    await writeFile(config, JSON.stringify({ localYolo: true }));
    const run = await delegateWorker({
      agent: "claude",
      access: "inspect",
      cwd: repoDir,
      task: "review",
    });
    await writeFile(config, "{}");
    const inspection = await inspectWorker(run.worker.id);
    expect(inspection.worker.access).toBe("inspect");
    expect(inspection.worker.launchPolicy).toMatchObject({
      access: "yolo",
      shell: "enabled",
      flags: ["--permission-mode", "bypassPermissions"],
    });
    const text = formatWorkerInspection(inspection);
    expect(text).toContain("requested=inspect");
    expect(text).toContain("bypassPermissions");
    expect(text).toContain("shell=enabled");
    const restricted = await delegateWorker({
      agent: "claude",
      access: "read",
      cwd: repoDir,
      task: "review",
    });
    expect(restricted.worker.launchPolicy).toMatchObject({
      access: "read",
      permissions: "plan",
      shell: "disabled",
      flags: ["--permission-mode", "plan", "--disallowed-tools", "Edit,Write,NotebookEdit,Bash"],
    });
    await writeFile(config, JSON.stringify({ localYolo: true }));
    const continued = await delegateWorker({
      agent: "claude",
      continueFrom: restricted.worker.id,
      cwd: repoDir,
      task: "follow up",
    });
    expect(continued.worker.launchPolicy).toMatchObject({
      access: "read",
      permissions: "dontAsk",
      shell: "disabled",
      tools: "allowed: Read,Grep,Glob; disabled: Edit,Write,NotebookEdit,Bash",
      flags: [
        "--permission-mode",
        "dontAsk",
        "--allowed-tools",
        "Read,Grep,Glob",
        "--disallowed-tools",
        "Edit,Write,NotebookEdit,Bash",
      ],
    });
  });

  it("honors config.defaultLayout through rex_delegate when layout is omitted", async () => {
    await writeFile(join(rootDir, "config.json"), JSON.stringify({ defaultLayout: "tab" }), "utf8");

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });

    const done = runMcpServer(input, output);
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "rex_delegate",
          arguments: { agent: "claude", name: "cfg-layout", task: "check layout", cwd: repoDir },
        },
      })}\n`,
    );
    input.end();
    await done;

    const resp = JSON.parse(Buffer.concat(chunks).toString("utf8").trim()) as JsonRpcResponse;
    expect("result" in resp).toBe(true);
    const workers = await listSessionWorkers({ sessionId: "sess-main" });
    const created = workers.find((w) => w.name === "cfg-layout");
    expect(created?.layout).toBe("tab");
  });

  it("settles fast remote turns from programStatus updatedAt without observing working first", async () => {
    const s = await readRexState();
    s.whoamiFail = true;
    s.remoteMode = "hang";
    s.remoteCapture = "instant remote answer";
    s.remoteProgramStatus = [
      { state: "done", updated_at: new Date(Date.now() + 60_000).toISOString() },
    ];
    await writeRexState(s);

    const report = await delegateWorker({
      agent: "claude",
      name: "fedora-fast",
      task: "quick remote turn",
      host: "Fedora",
      timeoutSeconds: 1,
    });

    expect(report.worker.status).toBe("completed");
    expect(report.result?.outcome).toBe("completed");
    expect(report.result?.assistantText).toContain("instant remote answer");

    const bg = await delegateWorker({
      agent: "claude",
      name: "fedora-fast-reconcile",
      task: "quick reconcile",
      host: "Fedora",
      background: true,
    });
    expect(bg.worker.status).toBe("working");
    const reconciled = await listSessionWorkers();
    expect(reconciled.find((w) => w.id === bg.worker.id)?.status).toBe("completed");
  });

  it("rolls back worker and turn pointer on live delivery failure and falls back cwd after worktree removal", async () => {
    const turn1 = await delegateWorker({
      agent: "claude",
      name: "rollback-worker",
      lifecycle: "persistent",
      task: "first turn",
      cwd: repoDir,
      worktree: true,
    });
    expect(turn1.worker.status).toBe("idle");
    expect(turn1.worker.turnSeq).toBe(1);

    const s = await readRexState();
    s.failWrite = true;
    await writeRexState(s);

    await expect(sendToWorker("rollback-worker", "broken send")).rejects.toThrow();

    const afterFail = await readWorker(turn1.worker.id);
    expect(afterFail.status).toBe("idle");
    expect(afterFail.turnSeq).toBe(1);
    const pointerAfterFail = await readTurnPointer(turn1.worker.id);
    expect(pointerAfterFail?.seq).toBe(1);

    s.failWrite = false;
    await writeRexState(s);

    const closed = await closeWorker("rollback-worker");
    expect(closed.worktree?.removedAt).toBeTypeOf("number");

    const relaunched = await sendToWorker("rollback-worker", "after worktree removal");
    expect(relaunched.worker.status).toBe("idle");
    expect(relaunched.worker.turnSeq).toBe(2);
    expect(relaunched.worker.cwd).toBe(turn1.worker.repoRoot);
    await closeWorker("rollback-worker");
  });

  it("relaunches legacy persistent opencode workers saved with effort but no model", async () => {
    process.env.REX_AGENTS_OPENCODE = fakeAgentPath;
    const turn1 = await delegateWorker({
      agent: "opencode",
      name: "legacy-oc",
      lifecycle: "persistent",
      task: "first turn",
      cwd: repoDir,
    });
    expect(turn1.worker.status).toBe("idle");

    await closeWorker("legacy-oc");
    const saved = await readWorker(turn1.worker.id);
    await writeWorker({ ...saved, model: null, effort: "max" });

    const resumed = await sendToWorker("legacy-oc", "resume after pane exit");
    expect(resumed.worker.status).toBe("idle");
    expect(resumed.worker.turnSeq).toBe(2);
    await closeWorker("legacy-oc");
  });

  it("does not leave empty worker dirs on failed worktree validation and prints clean CLI errors", async () => {
    const nonGitDir = join(rootDir, "not-a-repo");
    await mkdir(nonGitDir, { recursive: true });
    await expect(
      delegateWorker({
        agent: "claude",
        task: "needs git",
        cwd: nonGitDir,
        worktree: true,
      }),
    ).rejects.toThrow(/requires a git repository/i);

    const workersEntries = await readdir(join(rootDir, "state", "workers")).catch(() => []);
    expect(workersEntries).toEqual([]);

    const binPath = fileURLToPath(new URL("../bin/rex-agents.mjs", import.meta.url));
    const cliResult = await new Promise<{ code: number; stderr: string }>((resolvePromise) => {
      execFile(process.execPath, [binPath, "inspect", "missing-worker-xyz"], (error, _out, err) => {
        resolvePromise({
          code: typeof error?.code === "number" ? error.code : 0,
          stderr: err,
        });
      });
    });
    expect(cliResult.code).toBe(1);
    expect(cliResult.stderr.trim()).toBe("Unknown worker: missing-worker-xyz");
    expect(cliResult.stderr).not.toContain("at ");
  });
});
