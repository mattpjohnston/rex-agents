import { watch, type FSWatcher } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPiWatchExtension,
  type PiWatchContext,
  type PiWatchExtensionAPI,
  type PiWatchMessage,
  type PiWatchSendOptions,
} from "../src/pi-watch.ts";
import {
  ensurePrivateDir,
  workerPaths,
  writeTurnPointer,
  writeTurnResultOnce,
  writeWorker,
} from "../src/store.ts";
import { waitForWorkers } from "../src/runtime.ts";
import type { TurnResult, WorkerRecord } from "../src/types.ts";

type PiRenderer = Parameters<NonNullable<PiWatchExtensionAPI["registerMessageRenderer"]>>[1];
interface Harness {
  api: PiWatchExtensionAPI;
  ctx: PiWatchContext;
  entries: Array<{ type: string; customType: string; data?: unknown }>;
  messages: Array<{ message: PiWatchMessage; options: PiWatchSendOptions | undefined }>;
  emit: (event: string, payload?: object) => Promise<unknown>;
  renderers: Map<string, PiRenderer>;
  widgets: Array<string[] | undefined>;
}

function createHarness(sessionId = "original"): Harness {
  const handlers = new Map<string, Array<(event: unknown, ctx: PiWatchContext) => unknown>>();
  const entries: Array<{ type: string; customType: string; data?: unknown }> = [];
  const messages: Array<{ message: PiWatchMessage; options: PiWatchSendOptions | undefined }> = [];

  const renderers = new Map<string, PiRenderer>();
  const widgets: Array<string[] | undefined> = [];
  const ctx: PiWatchContext = {
    isIdle: () => true,
    ui: {
      setWidget(_key, lines) {
        widgets.push(lines);
      },
    },
    sessionManager: {
      getBranch: () => entries,
      getSessionId: () => sessionId,
    },
  };

  const api: PiWatchExtensionAPI = {
    registerMessageRenderer(key, renderer) {
      renderers.set(key, renderer);
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };

  return {
    api,
    ctx,
    entries,
    messages,
    renderers,
    widgets,
    async emit(event: string, payload?: object) {
      let response: unknown;
      for (const handler of handlers.get(event) ?? []) {
        response = await handler(
          { ...payload, outcome: "completed", entries: [{ type: "custom", customType: "prior" }] },
          ctx,
        );
      }
      return response;
    },
  };
}

function makeWorker(overrides: Partial<WorkerRecord> & { id: string }): WorkerRecord {
  const now = Date.now();
  return {
    version: 1,
    id: overrides.id,
    name: overrides.name ?? "review",
    agent: overrides.agent ?? "codex",
    lifecycle: overrides.lifecycle ?? "ephemeral",
    access: overrides.access ?? "read",
    layout: overrides.layout ?? "drawer",
    startMinimized: true,
    keepOpen: false,
    model: null,
    effort: null,
    cwd: "/tmp",
    repoRoot: null,
    parentSessionId: "sess-1",
    parentWindowId: "win-1",
    parentBlockId: overrides.parentBlockId ?? "block-parent",
    parentWorkerId: null,
    depth: 1,
    rex: null,
    continueFrom: null,
    status: overrides.status ?? "working",
    turnSeq: overrides.turnSeq ?? 1,
    sessionId: null,
    transcriptPath: null,
    waiting: null,
    diagnostic: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: overrides.finishedAt ?? null,
  };
}

function makeResult(workerId: string, seq: number, text: string): TurnResult {
  return {
    version: 1,
    workerId,
    seq,
    outcome: "completed",
    assistantText: text,
    reason: null,
    sessionId: null,
    transcriptPath: null,
    finishedAt: Date.now(),
  };
}

async function publish(id: string, status: WorkerRecord["status"] = "completed", seq = 1) {
  const paths = workerPaths(id);
  await ensurePrivateDir(paths.turnsDir);
  await writeWorker(makeWorker({ id, name: "job-" + id[0], status, turnSeq: seq }));
  await writeTurnPointer(id, {
    seq,
    startedAt: Date.now(),
    promptFile: paths.turnPrompt(seq),
    background: true,
  });
  if (status === "completed" || status === "failed") {
    await writeTurnResultOnce({
      ...makeResult(id, seq, "answer-" + id),
      ...(status === "failed" ? { outcome: "failed" as const, reason: "build failed" } : {}),
    });
  }
}

describe("pi-watch extension", () => {
  let tempDir = "";
  const prevStateDir = process.env.REX_AGENTS_STATE_DIR;
  const prevConfig = process.env.REX_AGENTS_CONFIG;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "rex-agents-pi-watch-"));
    process.env.REX_AGENTS_STATE_DIR = tempDir;
    process.env.REX_AGENTS_CONFIG = join(tempDir, "config.json");
  });

  afterEach(async () => {
    if (prevStateDir === undefined) {
      delete process.env.REX_AGENTS_STATE_DIR;
    } else {
      process.env.REX_AGENTS_STATE_DIR = prevStateDir;
    }
    if (prevConfig === undefined) delete process.env.REX_AGENTS_CONFIG;
    else process.env.REX_AGENTS_CONFIG = prevConfig;
    await rm(tempDir, { recursive: true, force: true });
  });

  const a = "aaaaaaaaaaaaaaaa";
  const b = "bbbbbbbbbbbbbbbb";

  it("does not replay a previous Pi session's reports in a new conversation on the same block", async () => {
    await publish(a);
    for (const id of ["first", "new"]) {
      const h = createHarness(id);
      createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
      await h.emit("session_start");
      try {
        expect(h.messages).toHaveLength(id === "first" ? 1 : 0);
        if (id === "new") {
          await publish(a, "completed", 2);
          expect(await h.emit("turn_end")).toMatchObject({ continue: true });
        }
      } finally {
        await h.emit("session_shutdown");
      }
    }
  });

  it("reports a successful outcome once and puts the answer before paths", async () => {
    await publish(a);
    const [report] = await waitForWorkers([a]);
    expect(report?.formatted.match(/completed/g)).toHaveLength(1);
    expect(report?.formatted.split("\n")[1]).toBe("answer-" + a);
  });

  it("honors explicit wait receipts per turn even if a result was already discovered", async () => {
    const h = createHarness();
    h.ctx.isIdle = () => false;
    createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
    await h.emit("session_start");
    try {
      await publish(a);
      await waitForWorkers([a]);
      expect(await h.emit("turn_end")).toBeUndefined();
      expect(h.messages).toHaveLength(0);
      await publish(a, "completed", 2);
      const result = await h.emit("turn_end");
      expect(result).toMatchObject({
        continue: true,
        entries: [
          { customType: "prior" },
          { type: "custom_message", content: expect.stringContaining("answer-" + a) },
        ],
      });
      expect(await h.emit("agent_before_settle")).toBeUndefined();
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("defers a claimed result until a concurrent wait releases it, without blocking peers", async () => {
    const h = createHarness();
    h.ctx.isIdle = () => false;
    createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
    await h.emit("session_start");
    try {
      await Promise.all([publish(a), publish(b)]);
      const claim = join(workerPaths(a).turnsDir, `1-wait-${process.pid}-abc`);
      await writeFile(claim, "");
      const boundary = JSON.stringify(await h.emit("turn_end"));
      expect(boundary).toContain("answer-" + b);
      expect(boundary).not.toContain("answer-" + a);
      await rm(claim);
      expect(JSON.stringify(await h.emit("agent_before_settle"))).toContain("answer-" + a);
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("surfaces missing completed reports in silent mode and never treats them as collected", async () => {
    await writeFile(join(tempDir, "config.json"), JSON.stringify({ piNotifications: "silent" }));
    await publish(a);
    await rm(workerPaths(a).turnResult(1));
    await waitForWorkers([a]);
    const h = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
    await h.emit("session_start");
    try {
      expect(h.messages[0]?.message.display).toBe(true);
      expect(h.messages[0]?.message.details?.summary).toMatch(/missing result/i);
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("does not wake an aborted parent for an already queued completion", async () => {
    const h = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
    await h.emit("session_start");
    try {
      await publish(a);
      await h.emit("agent_settled", { aborted: true });
      await vi.waitFor(() => expect(h.messages).toHaveLength(1), { timeout: 2500 });
      expect(h.messages[0]?.options?.triggerTurn).toBe(false);
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("groups idle completions into one wake, with expandable full details", async () => {
    const h = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
    await h.emit("session_start");
    try {
      await Promise.all([publish(a), publish(b)]);
      await vi.waitFor(() => expect(h.messages).toHaveLength(1), { timeout: 3000 });
      const delivered = h.messages[0];
      expect(delivered?.options?.triggerTurn).toBe(true);
      expect(delivered?.message.content).toContain("answer-" + a);
      expect(delivered?.message.content).toContain("answer-" + b);
      const render = h.renderers.get("rex-agent-result");
      if (!render || !delivered) throw Error("Missing result renderer");
      const lines = (expanded: boolean) =>
        render(delivered.message, { expanded }, { fg: (_c, s) => s }).render(70);
      const hinted = (width: number) =>
        render(
          delivered.message,
          { expanded: false, keyHint: () => "ctrl+o to expand" },
          { fg: (_c, s) => s },
        ).render(width);
      expect(hinted(120)[0]).toContain("ctrl+o to expand");
      expect(hinted(32)[0]).not.toContain("ctrl+o");
      expect(lines(false)).toHaveLength(1);
      expect(lines(false)[0]).toContain("2");
      expect(lines(true).join(" ")).toContain("answer-" + a);
      expect(h.widgets.at(-1)).toBeUndefined();
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("keeps successful silent results in model context and makes failures visible", async () => {
    await writeFile(
      join(tempDir, "config.json"),
      JSON.stringify({ piNotifications: "silent", piAutoWake: false }),
    );
    const h = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent" })(h.api);
    await h.emit("session_start");
    try {
      await publish(a);
      await vi.waitFor(() => expect(h.messages).toHaveLength(1), { timeout: 3000 });
      expect(h.messages[0]?.message.display).toBe(false);
      expect(h.messages[0]?.options?.triggerTurn).toBe(false);
      await publish(b, "failed");
      await vi.waitFor(() => expect(h.messages).toHaveLength(2), { timeout: 3000 });
      expect(h.messages[1]?.message.display).toBe(true);
      expect(h.messages[1]?.options?.triggerTurn).toBe(false);
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("shows one row for active workers, clears it after takeover and never wakes for it", async () => {
    await publish(a, "working");
    await publish(b, "waiting");
    const h = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent", settleTurn: async () => null })(h.api);
    await h.emit("session_start");
    try {
      expect(h.widgets.at(-1)).toHaveLength(1);
      expect(h.widgets.at(-1)?.[0]).toMatch(/waiting/i);
      await Promise.all([publish(a, "taken_over"), publish(b, "cancelled")]);
      await vi.waitFor(() => expect(h.widgets.at(-1)).toBeUndefined());
      expect(h.messages).toHaveLength(0);
    } finally {
      await h.emit("session_shutdown");
    }
  });

  it("does not attach inside a worker child or outside Rex", async () => {
    const h1 = createHarness();
    createPiWatchExtension({ parentBlockId: "block-parent", isWorkerChild: true })(h1.api);
    await h1.emit("session_start");
    expect(h1.messages).toHaveLength(0);

    const h2 = createHarness();
    createPiWatchExtension({ parentBlockId: "", isWorkerChild: false })(h2.api);
    await h2.emit("session_start");
    expect(h2.messages).toHaveLength(0);
  });

  it("delivers settled --bg workers for the same pane and skips foreground or other panes", async () => {
    const bgId = "aaaa1111bbbb2222";
    const fgId = "cccc3333dddd4444";
    const otherPaneId = "eeee5555ffff6666";

    for (const id of [bgId, fgId, otherPaneId]) {
      await ensurePrivateDir(workerPaths(id).turnsDir);
    }

    const bgWorker = makeWorker({ id: bgId, name: "bg-review", status: "completed" });
    await writeWorker(bgWorker);
    await writeTurnPointer(bgId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(bgId).turnPrompt(1),
      background: true,
    });
    await writeTurnResultOnce(makeResult(bgId, 1, "All checks look solid."));

    await writeWorker(makeWorker({ id: fgId, name: "fg-review", status: "completed" }));
    await writeTurnPointer(fgId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(fgId).turnPrompt(1),
      background: false,
    });
    await writeTurnResultOnce(makeResult(fgId, 1, "Foreground answer."));

    await writeWorker(
      makeWorker({
        id: otherPaneId,
        name: "other-pane",
        parentBlockId: "block-other",
        status: "completed",
      }),
    );
    await writeTurnPointer(otherPaneId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(otherPaneId).turnPrompt(1),
      background: true,
    });
    await writeTurnResultOnce(makeResult(otherPaneId, 1, "Other pane answer."));

    const h = createHarness();
    createPiWatchExtension({
      parentBlockId: "block-parent",
      isWorkerChild: false,
      settleTurn: async (workerId, seq) => ({
        worker: { ...bgWorker, id: workerId },
        result: makeResult(workerId, seq, "All checks look solid."),
        formatted: `Worker bg-review [codex] completed:\nAll checks look solid.`,
      }),
    })(h.api);

    await h.emit("session_start");
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.message.customType).toBe("rex-agent-result");
    expect(h.messages[0]?.message.content).toContain("All checks look solid.");
    expect(h.messages[0]?.options?.triggerTurn).toBe(false);
    expect(h.entries).toHaveLength(1);

    // Reloading the session branch does not double-deliver the same turn.
    await h.emit("session_start");
    expect(h.messages).toHaveLength(1);

    await h.emit("session_shutdown");
  });

  it("picks up a --bg worker created after session_start even when mkdir precedes worker.json", async () => {
    const lateId = "1122334455667788";
    const h = createHarness();
    let resultReady = false;

    createPiWatchExtension({
      parentBlockId: "block-parent",
      isWorkerChild: false,
      settleTurn: async (workerId, seq) => {
        if (!resultReady) return null;
        const w = makeWorker({ id: workerId, name: "late-worker", status: "completed" });
        return {
          worker: w,
          result: makeResult(workerId, seq, "Late worker done."),
          formatted: "Worker late-worker [codex] completed:\nLate worker done.",
        };
      },
    })(h.api);

    await h.emit("session_start");
    expect(h.messages).toHaveLength(0);

    // Simulate non-recursive watcher race: directory appears before worker.json and result.json.
    await ensurePrivateDir(workerPaths(lateId).turnsDir);
    await new Promise((r) => setTimeout(r, 40));

    await writeWorker(makeWorker({ id: lateId, name: "late-worker", status: "working" }));
    await writeTurnPointer(lateId, {
      seq: 1,
      startedAt: Date.now(),
      promptFile: workerPaths(lateId).turnPrompt(1),
      background: true,
    });
    await new Promise((r) => setTimeout(r, 180));
    expect(h.messages).toHaveLength(0);

    resultReady = true;
    await writeTurnResultOnce(makeResult(lateId, 1, "Late worker done."));

    const deadline = Date.now() + 2000;
    while (h.messages.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.message.content).toContain("Late worker done.");

    await h.emit("session_shutdown");
  });

  it("does not watch and immediately close worker directories that already have worker.json", async () => {
    const foreignId = "1111111111111111";
    const doneId = "2222222222222222";
    const corruptId = "3333333333333333";
    const pendingId = "4444444444444444";

    await writeWorker(
      makeWorker({ id: foreignId, parentBlockId: "block-other", status: "completed" }),
    );
    await writeWorker(
      makeWorker({ id: doneId, parentBlockId: "block-parent", status: "completed" }),
    );
    await ensurePrivateDir(workerPaths(corruptId).dir);
    await writeFile(workerPaths(corruptId).record, "{invalid json");
    await ensurePrivateDir(workerPaths(pendingId).dir);

    const watched: string[] = [];
    const closed: string[] = [];
    const h = createHarness();
    createPiWatchExtension({
      parentBlockId: "block-parent",
      isWorkerChild: false,
      watch(path, listener) {
        watched.push(path);
        const handle: FSWatcher = watch(path, listener);
        const origClose = handle.close.bind(handle);
        handle.close = () => {
          closed.push(path);
          origClose();
        };
        return handle;
      },
    })(h.api);

    await h.emit("session_start");
    expect(watched).toEqual([join(tempDir, "workers"), workerPaths(pendingId).dir]);
    expect(closed).toEqual([]);

    await h.emit("session_shutdown");
  });
});
