// Opt-in live smoke test. Use real Rex layer restoration, not the extension's focus action.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openWorkerPane } from "../src/layout.ts";
import { sessionView } from "../src/rex.ts";
import { markTakenOver, writeWorker } from "../src/store.ts";

const temp = await mkdtemp(join(tmpdir(), "rex-drawers-"));
process.env.REX_AGENTS_STATE_DIR = join(temp, "workers");
process.env.PI_SUBAGENTS_STATE_DIR = join(temp, "pi");
delete process.env.REX_AGENTS_REX;
const rex = (...args) => execFileSync("rex", args, { encoding: "utf8" }).trim();
const sessionId = rex(
  "new",
  `pirs-h-drawers-${process.pid}`,
  "--shell",
  "none",
  "--",
  "sleep",
  "60",
);
const view = async () => (await sessionView(sessionId)).windows[0];
let guard;
try {
  const { windowId: parentWindowId, focusedBlockId: parentBlockId } = await view();
  const drawers = [];
  for (const [i, label] of ["a", "b", "pi", "taken", "logs"].entries()) {
    const { location } = await openWorkerPane({
      sessionId,
      parentWindowId,
      parentBlockId,
      label,
      layout: "drawer",
      startMinimized: true,
      keepOpen: false,
      cwd: temp,
      argv: ["sleep", "45"],
    });
    drawers.push(location);
    const id = String(i + 1).repeat(20);
    if (label === "logs") continue;
    if (label === "pi") {
      const dir = join(process.env.PI_SUBAGENTS_STATE_DIR, "runs", id);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "run.json"),
        JSON.stringify({ version: 2, id, status: "running", rex: location }),
      );
      continue;
    }
    await writeWorker({
      version: 1,
      id,
      name: label,
      agent: "codex",
      lifecycle: "persistent",
      access: "read",
      layout: "drawer",
      startMinimized: true,
      keepOpen: false,
      model: null,
      effort: null,
      cwd: temp,
      repoRoot: null,
      parentSessionId: sessionId,
      parentWindowId,
      parentBlockId,
      parentWorkerId: null,
      depth: 1,
      rex: location,
      continueFrom: null,
      status: "idle",
      turnSeq: 1,
      sessionId: null,
      transcriptPath: null,
      waiting: null,
      diagnostic: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
    });
    if (label === "taken") await markTakenOver(id);
  }
  guard = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/drawer-guard.ts", import.meta.url)), "--session", sessionId],
    { stdio: ["ignore", "inherit", "pipe"] },
  );
  guard.stderr.on("data", (chunk) => {
    if (!guard.killed) process.stderr.write(chunk);
  });
  await sleep(700);
  const restore = (i) =>
    rex(
      "api",
      "call",
      "session.set_layer_state",
      JSON.stringify({
        session_id: sessionId,
        layer_id: drawers[i].layerId,
        state: "normal",
        focus: true,
      }),
    );
  restore(3);
  restore(4);
  restore(0);
  for (const next of [1, 2, 0]) {
    restore(next);
    const deadline = Date.now() + 4000;
    for (;;) {
      const win = await view();
      const visible = win.layers
        .filter((l) => l.kind === "floating" && l.state !== "minimized")
        .map((l) => l.layerId);
      assert.equal(win.focusedBlockId, drawers[next].blockId);
      if (visible.length === 3 || Date.now() > deadline) {
        assert.deepEqual(new Set(visible), new Set([3, 4, next].map((i) => drawers[i].layerId)));
        break;
      }
      await sleep(70);
    }
  }
  assert.equal(guard.exitCode, null);
  console.log("Native restore: one managed drawer, taken-over pane and logs preserved");
} finally {
  guard?.kill();
  rex("kill", sessionId);
  await rm(temp, { recursive: true, force: true });
}
