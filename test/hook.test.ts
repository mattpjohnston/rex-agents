import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractAssistantFromTranscript, handleStopHook } from "../src/hook.ts";
import piReporter, {
  type PiAgentSettledEvent,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiSessionShutdownEvent,
} from "../src/pi-reporter.ts";
import {
  listMessages,
  markTakenOver,
  readTurnResult,
  writeTurnPointer,
  writeWorker,
} from "../src/store.ts";
import type { WorkerRecord } from "../src/types.ts";

let tempDir: string;
let stateDirPath: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "REX_AGENTS_STATE_DIR",
  "REX_AGENT_RUN_ID",
  "REX_AGENT_LIFECYCLE",
  "REX_AGENTS_CODEX",
] as const;

const WORKER_ID = "0123456789abcdef0123";

function makeWorkerRecord(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  const now = Date.now();
  return {
    version: 1,
    id: WORKER_ID,
    name: "test-worker",
    agent: "claude",
    lifecycle: "ephemeral",
    access: "write",
    layout: "drawer",
    startMinimized: true,
    keepOpen: false,
    model: null,
    effort: null,
    cwd: tempDir,
    repoRoot: null,
    parentSessionId: null,
    parentWindowId: null,
    parentBlockId: null,
    parentWorkerId: null,
    depth: 1,
    rex: null,
    continueFrom: null,
    status: "working",
    turnSeq: 1,
    sessionId: null,
    transcriptPath: null,
    waiting: null,
    diagnostic: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  tempDir = await mkdtemp(join(tmpdir(), "rex-agents-hook-"));
  stateDirPath = join(tempDir, "state");
  process.env.REX_AGENTS_STATE_DIR = stateDirPath;
  delete process.env.REX_AGENT_RUN_ID;
  delete process.env.REX_AGENT_LIFECYCLE;
  delete process.env.REX_AGENTS_CODEX;
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  await rm(tempDir, { recursive: true, force: true });
});

describe("extractAssistantFromTranscript", () => {
  it("extracts last assistant text from Claude JSONL and ignores malformed lines and tool-only turns", async () => {
    const transcript = join(tempDir, "claude.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "Fix bug" },
      }),
      "{not-valid-json",
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "internal thoughts" },
            { type: "text", text: "Fixed the parser bug." },
            { type: "tool_use", name: "Bash" },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Read" }],
        },
      }),
    ];
    await writeFile(transcript, `${lines.join("\n")}\n`, "utf8");

    await expect(extractAssistantFromTranscript(transcript)).resolves.toBe("Fixed the parser bug.");
  });

  it("extracts assistant text from Codex rollout JSONL", async () => {
    const transcript = join(tempDir, "codex.jsonl");
    const lines = [
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Earlier update" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Final Codex summary" }],
        },
      }),
    ];
    await writeFile(transcript, `${lines.join("\n")}\n`, "utf8");

    await expect(extractAssistantFromTranscript(transcript)).resolves.toBe("Final Codex summary");
  });

  it("extracts assistant text from Agy JSONL and skips thought parts", async () => {
    const transcript = join(tempDir, "agy.jsonl");
    const lines = [
      JSON.stringify({
        role: "model",
        parts: [{ thought: true, text: "thinking..." }, { text: "Agy completed the audit." }],
      }),
    ];
    await writeFile(transcript, `${lines.join("\n")}\n`, "utf8");

    await expect(extractAssistantFromTranscript(transcript)).resolves.toBe(
      "Agy completed the audit.",
    );
  });

  it("returns empty string for missing transcripts", async () => {
    await expect(extractAssistantFromTranscript(join(tempDir, "missing.jsonl"))).resolves.toBe("");
  });
});

describe("handleStopHook", () => {
  it("is a fast no-op when REX_AGENT_RUN_ID is missing", async () => {
    const res = await handleStopHook("claude-stop", "{}", {});
    expect(res).toEqual({ written: false, reason: "not-a-worker" });
  });

  it("returns unknown-worker when worker record does not exist", async () => {
    const res = await handleStopHook("claude-stop", "{}", { REX_AGENT_RUN_ID: WORKER_ID });
    expect(res).toEqual({ written: false, reason: "unknown-worker" });
  });

  it("skips writing when worker is taken over", async () => {
    await writeWorker(makeWorkerRecord());
    await markTakenOver(WORKER_ID);

    const res = await handleStopHook(
      "claude-stop",
      JSON.stringify({ last_assistant_message: "Should be ignored" }),
      { REX_AGENT_RUN_ID: WORKER_ID },
    );
    expect(res).toEqual({ written: false, reason: "taken-over" });
    await expect(readTurnResult(WORKER_ID, 1)).resolves.toBeNull();
  });

  it("handles claude-stop with direct message, transcript fallback, turn pointer, and strict idempotency", async () => {
    await writeWorker(makeWorkerRecord({ turnSeq: 2 }));
    await writeTurnPointer(WORKER_ID, {
      seq: 3,
      startedAt: Date.now(),
      promptFile: join(tempDir, "3-prompt.md"),
    });

    const transcript = join(tempDir, "claude-turn3.jsonl");
    await writeFile(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "From transcript" } })}\n`,
      "utf8",
    );

    const first = await handleStopHook(
      "claude-stop",
      JSON.stringify({
        session_id: "claude-sess-1",
        transcript_path: transcript,
        last_assistant_message: "Direct final message",
      }),
      { REX_AGENT_RUN_ID: WORKER_ID },
    );
    expect(first).toEqual({ written: true });

    const duplicate = await handleStopHook(
      "claude-stop",
      JSON.stringify({
        session_id: "claude-sess-1",
        last_assistant_message: "Duplicate should not overwrite",
      }),
      { REX_AGENT_RUN_ID: WORKER_ID },
    );
    expect(duplicate).toEqual({ written: false, reason: "already-written" });

    const result = await readTurnResult(WORKER_ID, 3);
    expect(result).toMatchObject({
      version: 1,
      workerId: WORKER_ID,
      seq: 3,
      outcome: "completed",
      assistantText: "Direct final message",
      reason: null,
      sessionId: "claude-sess-1",
      transcriptPath: transcript,
    });

    // Next turn with empty last_assistant_message falls back to transcript_path.
    await writeTurnPointer(WORKER_ID, {
      seq: 4,
      startedAt: Date.now(),
      promptFile: join(tempDir, "4-prompt.md"),
    });
    const fallback = await handleStopHook(
      "claude-stop",
      JSON.stringify({
        session_id: "claude-sess-1",
        transcript_path: transcript,
        last_assistant_message: "",
      }),
      { REX_AGENT_RUN_ID: WORKER_ID },
    );
    expect(fallback).toEqual({ written: true });
    expect((await readTurnResult(WORKER_ID, 4))?.assistantText).toBe("From transcript");
  });

  it("handles codex-stop with kebab-case fields and rollout transcript fallback", async () => {
    await writeWorker(makeWorkerRecord({ agent: "codex", turnSeq: 2 }));
    const rollout = join(tempDir, "rollout.jsonl");
    await writeFile(
      rollout,
      `${JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Rollout output" },
      })}\n`,
      "utf8",
    );

    const res = await handleStopHook(
      "codex-stop",
      JSON.stringify({
        "thread-id": "codex-thread-42",
        rollout_path: rollout,
      }),
      { REX_AGENT_RUN_ID: WORKER_ID },
    );
    expect(res).toEqual({ written: true });

    const saved = await readTurnResult(WORKER_ID, 2);
    expect(saved).toMatchObject({
      seq: 2,
      outcome: "completed",
      assistantText: "Rollout output",
      sessionId: "codex-thread-42",
      transcriptPath: rollout,
    });
  });

  it("handles agy-stop fullyIdle check, terminationReason mapping, and state dir from env arg", async () => {
    const customState = join(tempDir, "custom-state");
    process.env.REX_AGENTS_STATE_DIR = customState;
    await writeWorker(makeWorkerRecord({ agent: "agy", turnSeq: 1 }));
    process.env.REX_AGENTS_STATE_DIR = stateDirPath;

    const transcript = join(tempDir, "agy-stop.jsonl");
    await writeFile(
      transcript,
      `${JSON.stringify({ role: "assistant", content: "Agy partial result" })}\n`,
      "utf8",
    );

    const notIdle = await handleStopHook(
      "agy-stop",
      JSON.stringify({ fullyIdle: false, conversationId: "conv-1", transcriptPath: transcript }),
      { REX_AGENT_RUN_ID: WORKER_ID, REX_AGENTS_STATE_DIR: customState },
    );
    expect(notIdle).toEqual({ written: false, reason: "not-idle" });

    const errored = await handleStopHook(
      "agy-stop",
      JSON.stringify({
        fullyIdle: true,
        terminationReason: "ERROR",
        conversationId: "conv-1",
        transcriptPath: transcript,
      }),
      { REX_AGENT_RUN_ID: WORKER_ID, REX_AGENTS_STATE_DIR: customState },
    );
    expect(errored).toEqual({ written: true });

    process.env.REX_AGENTS_STATE_DIR = customState;
    const savedError = await readTurnResult(WORKER_ID, 1);
    expect(savedError).toMatchObject({
      outcome: "failed",
      reason: "ERROR",
      sessionId: "conv-1",
      transcriptPath: transcript,
      assistantText: "Agy partial result",
    });

    await writeTurnPointer(WORKER_ID, {
      seq: 2,
      startedAt: Date.now(),
      promptFile: join(tempDir, "2-prompt.md"),
    });
    const canceled = await handleStopHook(
      "agy-stop",
      JSON.stringify({
        terminationReason: "USER_CANCELED",
        conversationId: "conv-1",
        transcriptPath: transcript,
      }),
      { REX_AGENT_RUN_ID: WORKER_ID, REX_AGENTS_STATE_DIR: customState },
    );
    expect(canceled).toEqual({ written: true });
    expect((await readTurnResult(WORKER_ID, 2))?.outcome).toBe("aborted");
  });

  it("degrades safely on malformed stdin JSON", async () => {
    await writeWorker(makeWorkerRecord({ turnSeq: 1 }));
    const res = await handleStopHook("claude-stop", "{broken json", {
      REX_AGENT_RUN_ID: WORKER_ID,
    });
    expect(res).toEqual({ written: true });
    expect((await readTurnResult(WORKER_ID, 1))?.assistantText).toBe("");
  });

  it("posts completion to parent inbox and wakes codex parent when notifyParent is true, skipping codex queue when false", async () => {
    const queueLog = join(tempDir, "codex-wakeup.json");
    const fakeCodex = join(tempDir, "fake-codex.mjs");
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(queueLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`,
      "utf8",
    );
    await chmod(fakeCodex, 0o755);

    await writeWorker(
      makeWorkerRecord({
        name: "audit-worker",
        agent: "claude",
        parentName: "chief",
        parentAgent: "codex",
        parentThreadId: "thread-chief-42",
        parentSessionId: "sess-chief",
        notifyParent: true,
        turnSeq: 1,
      }),
    );

    const longReply = `${"A".repeat(260)} trailing`;
    const first = await handleStopHook(
      "claude-stop",
      JSON.stringify({ last_assistant_message: longReply }),
      { REX_AGENT_RUN_ID: WORKER_ID, REX_AGENTS_CODEX: fakeCodex },
    );
    expect(first).toEqual({ written: true });

    const messages = await listMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      from: "audit-worker",
      to: "chief",
      sessionId: "sess-chief",
    });
    expect(messages[0]?.body).toBe(`[turn 1 completed] ${"A".repeat(240)}`);

    const wakeupLines = (await readFile(queueLog, "utf8")).trim().split("\n");
    expect(wakeupLines).toHaveLength(1);
    const wakeupArgs = JSON.parse(wakeupLines[0] ?? "[]") as string[];
    expect(wakeupArgs.slice(0, 4)).toEqual(["queue", "--thread", "thread-chief-42", "--message"]);
    expect(wakeupArgs[4]).toBe(
      `[rex-agents] Worker audit-worker (claude) finished turn 1 (completed): ${"A".repeat(240)}`,
    );

    const silentId = "fedcba9876543210fedc";
    await writeWorker(
      makeWorkerRecord({
        id: silentId,
        name: "silent-worker",
        agent: "codex",
        parentName: "chief",
        parentAgent: "codex",
        parentThreadId: "thread-chief-42",
        parentSessionId: "sess-chief",
        notifyParent: false,
        turnSeq: 1,
      }),
    );
    const silentRes = await handleStopHook(
      "codex-stop",
      JSON.stringify({ last_assistant_message: "Quietly finished" }),
      { REX_AGENT_RUN_ID: silentId, REX_AGENTS_CODEX: fakeCodex },
    );
    expect(silentRes).toEqual({ written: true });

    const allMessages = await listMessages();
    expect(allMessages).toHaveLength(2);
    expect(allMessages[1]).toMatchObject({
      from: "silent-worker",
      to: "chief",
      body: "[turn 1 completed] Quietly finished",
    });
    const afterSilentLines = (await readFile(queueLog, "utf8")).trim().split("\n");
    expect(afterSilentLines).toHaveLength(1);

    const resilientId = "112233445566778899aa";
    await writeWorker(
      makeWorkerRecord({
        id: resilientId,
        name: "resilient-worker",
        agent: "claude",
        parentAgent: "codex",
        parentThreadId: "thread-missing",
        notifyParent: true,
      }),
    );
    await expect(
      handleStopHook("claude-stop", JSON.stringify({ last_assistant_message: "Still ok" }), {
        REX_AGENT_RUN_ID: resilientId,
        REX_AGENTS_CODEX: join(tempDir, "does-not-exist"),
      }),
    ).resolves.toEqual({ written: true });
  });
});

describe("pi-reporter extension", () => {
  type AgentSettledHandler = (
    event: PiAgentSettledEvent,
    ctx: PiExtensionContext,
  ) => Promise<void> | void;
  type SessionShutdownHandler = (
    event: PiSessionShutdownEvent,
    ctx: PiExtensionContext,
  ) => Promise<void> | void;

  function createMockPiApi() {
    let settledHandler: AgentSettledHandler | undefined;
    let shutdownHandler: SessionShutdownHandler | undefined;
    let registeredCount = 0;

    function on(event: "agent_settled", handler: AgentSettledHandler): () => void;
    function on(event: "session_shutdown", handler: SessionShutdownHandler): () => void;
    function on(
      event: "agent_settled" | "session_shutdown",
      handler: AgentSettledHandler | SessionShutdownHandler,
    ): () => void {
      registeredCount += 1;
      if (event === "agent_settled") {
        settledHandler = handler as AgentSettledHandler;
        return () => {
          settledHandler = undefined;
        };
      }
      shutdownHandler = handler as SessionShutdownHandler;
      return () => {
        shutdownHandler = undefined;
      };
    }

    const api: PiExtensionAPI = { on };
    return {
      api,
      get registeredCount() {
        return registeredCount;
      },
      emitSettled: (event: PiAgentSettledEvent, ctx: PiExtensionContext) =>
        settledHandler?.(event, ctx),
      emitShutdown: (event: PiSessionShutdownEvent, ctx: PiExtensionContext) =>
        shutdownHandler?.(event, ctx),
    };
  }

  it("does not register handlers when REX_AGENT_RUN_ID is unset", () => {
    const mock = createMockPiApi();
    piReporter(mock.api);
    expect(mock.registeredCount).toBe(0);
  });

  it("writes turn result and shuts down ephemeral workers on agent_settled", async () => {
    process.env.REX_AGENT_RUN_ID = WORKER_ID;
    process.env.REX_AGENT_LIFECYCLE = "ephemeral";
    await writeWorker(makeWorkerRecord({ agent: "pi", turnSeq: 1 }));
    await writeTurnPointer(WORKER_ID, {
      seq: 2,
      startedAt: Date.now(),
      promptFile: join(tempDir, "2-prompt.md"),
    });

    const mock = createMockPiApi();
    piReporter(mock.api);

    const shutdown = vi.fn();
    const ctx: PiExtensionContext = {
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "user", content: "Do work" } },
          {
            type: "message",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", text: "hmm" },
                { type: "text", text: "All done." },
              ],
            },
          },
        ],
        getSessionId: () => "pi-sess-99",
        getSessionFile: () => "/tmp/pi-sess-99.jsonl",
      },
      shutdown,
    };

    expect(mock.registeredCount).toBe(2);
    await mock.emitSettled({ type: "agent_settled", aborted: false }, ctx);

    expect(shutdown).toHaveBeenCalledTimes(1);
    const saved = await readTurnResult(WORKER_ID, 2);
    expect(saved).toMatchObject({
      workerId: WORKER_ID,
      seq: 2,
      outcome: "completed",
      assistantText: "All done.",
      sessionId: "pi-sess-99",
      transcriptPath: "/tmp/pi-sess-99.jsonl",
    });

    // session_shutdown after settled must not overwrite the completed result.
    await mock.emitShutdown({ type: "session_shutdown", reason: "quit" }, ctx);
    expect((await readTurnResult(WORKER_ID, 2))?.outcome).toBe("completed");

    const inbox = await listMessages();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      from: "test-worker",
      to: "coordinator",
      body: "[turn 2 completed] All done.",
    });
  });

  it("keeps persistent workers alive on agent_settled and writes failed on un-settled quit", async () => {
    process.env.REX_AGENT_RUN_ID = WORKER_ID;
    process.env.REX_AGENT_LIFECYCLE = "persistent";
    await writeWorker(makeWorkerRecord({ agent: "pi", lifecycle: "persistent", turnSeq: 1 }));

    const mock = createMockPiApi();
    piReporter(mock.api);

    const shutdown = vi.fn();
    const ctx: PiExtensionContext = {
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: "Turn 1 ok" } },
        ],
        getSessionId: () => "pi-sess-persist",
        getSessionFile: () => "/tmp/pi-persist.jsonl",
      },
      shutdown,
    };

    await mock.emitSettled({ type: "agent_settled", aborted: false }, ctx);
    expect(shutdown).not.toHaveBeenCalled();
    expect((await readTurnResult(WORKER_ID, 1))?.assistantText).toBe("Turn 1 ok");

    // Advance to turn 2 and simulate abrupt quit before settling.
    await writeTurnPointer(WORKER_ID, {
      seq: 2,
      startedAt: Date.now(),
      promptFile: join(tempDir, "2-prompt.md"),
    });
    await mock.emitShutdown({ type: "session_shutdown", reason: "reload" }, ctx);
    await expect(readTurnResult(WORKER_ID, 2)).resolves.toBeNull();

    await mock.emitShutdown({ type: "session_shutdown", reason: "quit" }, ctx);
    expect(await readTurnResult(WORKER_ID, 2)).toMatchObject({
      seq: 2,
      outcome: "failed",
      assistantText: "",
    });
  });

  it("skips reporting and shutdown when worker is taken over", async () => {
    process.env.REX_AGENT_RUN_ID = WORKER_ID;
    process.env.REX_AGENT_LIFECYCLE = "ephemeral";
    await writeWorker(makeWorkerRecord({ agent: "pi", turnSeq: 1 }));
    await markTakenOver(WORKER_ID);

    const mock = createMockPiApi();
    piReporter(mock.api);

    const shutdown = vi.fn();
    const ctx: PiExtensionContext = {
      sessionManager: {
        getBranch: () => [
          { type: "message", message: { role: "assistant", content: "Human work" } },
        ],
      },
      shutdown,
    };

    await mock.emitSettled({ type: "agent_settled", aborted: false }, ctx);
    await mock.emitShutdown({ type: "session_shutdown", reason: "quit" }, ctx);
    expect(shutdown).not.toHaveBeenCalled();
    await expect(readTurnResult(WORKER_ID, 1)).resolves.toBeNull();
  });
});
