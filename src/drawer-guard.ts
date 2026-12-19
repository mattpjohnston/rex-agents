// Rex does not dispatch native clicks to init.lua actions. Run one listener per server.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sessionView, setLayerState } from "./rex.ts";
import { isTakenOver, listWorkers } from "./store.ts";
import { isRecord } from "./types.ts";

// The optional Pi-only extension has a separate registry. Only inspect ownership,
// never infer it from labels, bounds, process names or the existence of a float.
async function managedBlocks(sessionId: string, candidates: Set<string>) {
  const owned = new Set<string>();
  for (const worker of await listWorkers()) {
    if (
      worker.rex?.sessionId !== sessionId ||
      worker.host ||
      worker.rex.host ||
      worker.status === "taken_over"
    )
      continue;
    if (candidates.has(worker.rex.blockId) && !(await isTakenOver(worker.id)))
      owned.add(worker.rex.blockId);
  }
  if (owned.size === candidates.size) return owned;
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const runs = join(process.env.PI_SUBAGENTS_STATE_DIR || join(agentDir, "subagents"), "runs");
  for (const id of await readdir(runs).catch(() => [])) {
    if (!/^[a-f0-9]{16,24}$/.test(id)) continue;
    try {
      const run: unknown = JSON.parse(await readFile(join(runs, id, "run.json"), "utf8"));
      if (
        !isRecord(run) ||
        run.version !== 2 ||
        run.id !== id ||
        run.status === "taken_over" ||
        !isRecord(run.rex)
      )
        continue;
      const block = run.rex.blockId;
      if (
        run.rex.sessionId === sessionId &&
        typeof block === "string" &&
        candidates.has(block) &&
        !existsSync(join(runs, id, "taken_over"))
      )
        owned.add(block);
    } catch {
      /* A missing or incomplete record cannot establish ownership. */
    }
  }
  return owned;
}

const scheduled = new Map<string, ReturnType<typeof setTimeout>>();
async function reconcile(sessionId: string, revision: ReturnType<typeof setTimeout>) {
  const view = await sessionView(sessionId);
  for (const win of view.windows) {
    const visible = win.layers.flatMap((l) =>
      l.kind === "floating" && l.state !== "minimized" && l.blocks.length === 1 && l.blocks[0]
        ? [{ id: l.layerId, block: l.blocks[0].blockId }]
        : [],
    );
    if (visible.length < 2) continue;
    const owned = await managedBlocks(sessionId, new Set(visible.map((l) => l.block)));
    const drawers = visible.filter((l) => owned.has(l.block));
    const keep = drawers.find((l) => l.block === win.focusedBlockId) ?? drawers.at(-1);
    for (const drawer of drawers) {
      // A newer view supersedes this snapshot, including changes from our own minimize.
      if (scheduled.get(sessionId) !== revision) return;
      if (drawer !== keep) await setLayerState(sessionId, drawer.id, "minimized");
    }
  }
}

const args = process.argv.slice(2);
if (
  !(args.length === 1 && args[0] === "--all") &&
  !(args.length === 2 && args[0] === "--session" && args[1]?.startsWith("session:"))
) {
  throw new Error("Usage: node src/drawer-guard.ts --all | --session session:ID");
}
const stream = spawn(
  process.env.REX_AGENTS_REX || "rex",
  ["--autostart=false", "events", ...args, "--json"],
  { stdio: ["ignore", "pipe", "inherit"] },
);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stream.kill());
const lines = createInterface({ input: stream.stdout });
for await (const line of lines) {
  if (!line.includes('"session_view_changed"')) continue;
  const raw: unknown = JSON.parse(line);
  if (!isRecord(raw) || raw.type !== "session_event" || !isRecord(raw.payload)) continue;
  const { session_id: sessionId, event } = raw.payload;
  if (typeof sessionId !== "string" || !isRecord(event) || event.type !== "session_view_changed")
    continue;
  // Launch creates a normal layer before minimizing it; let that pair settle first.
  clearTimeout(scheduled.get(sessionId));
  const revision = setTimeout(() => {
    void reconcile(sessionId, revision)
      .catch((error: unknown) => {
        // A close can remove the session or layer during the debounce window.
        if (!/code=(?:session|layer)_not_found\b/.test(String(error))) {
          process.stderr.write(`Drawer reconciliation: ${String(error)}\n`);
        }
      })
      .finally(() => {
        if (scheduled.get(sessionId) === revision) scheduled.delete(sessionId);
      });
  }, 100);
  scheduled.set(sessionId, revision);
}
for (const timer of scheduled.values()) clearTimeout(timer);
