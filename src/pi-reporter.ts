import { notifyParentCompletion } from "./hook.ts";
import { isTakenOver, readTurnPointer, readWorkerOrNull, writeTurnResultOnce } from "./store.ts";
import type { TurnOutcome, TurnResult } from "./types.ts";

interface PiContentBlock {
  type?: string;
  text?: string;
}

interface PiMessage {
  role?: string;
  content?: string | readonly PiContentBlock[];
  stopReason?: string;
  errorMessage?: string;
}

interface PiSessionEntry {
  type?: string;
  message?: PiMessage;
}

interface PiSessionManager {
  getBranch(): readonly PiSessionEntry[];
  getSessionId?(): string;
  getSessionFile?(): string | undefined;
}

export interface PiExtensionContext {
  sessionManager: PiSessionManager;
  shutdown(): void;
}

export interface PiAgentSettledEvent {
  type: "agent_settled";
  aborted?: boolean;
}

export interface PiSessionShutdownEvent {
  type: "session_shutdown";
  reason?: string;
}

export interface PiExtensionAPI {
  on(
    event: "agent_settled",
    handler: (event: PiAgentSettledEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): unknown;
  on(
    event: "session_shutdown",
    handler: (event: PiSessionShutdownEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): unknown;
}

function extractMessageText(content: PiMessage["content"]): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  const chunks: string[] = [];
  for (const part of content) {
    if (typeof part.text === "string" && (part.type === undefined || part.type === "text")) {
      if (part.text.trim()) chunks.push(part.text);
    }
  }
  return chunks.join("\n").trim();
}

function readBranchOutcome(
  entries: readonly PiSessionEntry[],
  aborted: boolean,
): { assistantText: string; outcome: TurnOutcome; reason: string | null } {
  let latestAssistant: PiMessage | null = null;
  let assistantText = "";

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const msg = entry?.message;
    if (!msg || msg.role !== "assistant") continue;
    if (!latestAssistant) latestAssistant = msg;
    const text = extractMessageText(msg.content);
    if (text) {
      assistantText = text;
      break;
    }
  }

  if (aborted || latestAssistant?.stopReason === "aborted") {
    return { assistantText, outcome: "aborted", reason: "aborted" };
  }
  if (latestAssistant?.stopReason === "error") {
    return {
      assistantText,
      outcome: "failed",
      reason: latestAssistant.errorMessage?.trim() || "error",
    };
  }
  return { assistantText, outcome: "completed", reason: null };
}

async function resolveCurrentSeq(workerId: string): Promise<number> {
  const pointer = await readTurnPointer(workerId);
  if (pointer) return pointer.seq;
  const worker = await readWorkerOrNull(workerId);
  return worker?.turnSeq ?? 1;
}

function readSessionMeta(sessionManager: PiSessionManager): {
  sessionId: string | null;
  transcriptPath: string | null;
} {
  const rawId = sessionManager.getSessionId?.()?.trim();
  const rawFile = sessionManager.getSessionFile?.()?.trim();
  return {
    sessionId: rawId || null,
    transcriptPath: rawFile || null,
  };
}

export default function piReporter(pi: PiExtensionAPI): void {
  const workerId = process.env.REX_AGENT_RUN_ID?.trim();
  if (!workerId) return;

  pi.on("agent_settled", async (event, ctx) => {
    if (await isTakenOver(workerId)) return;

    const seq = await resolveCurrentSeq(workerId);
    const { assistantText, outcome, reason } = readBranchOutcome(
      ctx.sessionManager.getBranch(),
      event.aborted === true,
    );
    const { sessionId, transcriptPath } = readSessionMeta(ctx.sessionManager);

    const result: TurnResult = {
      version: 1,
      workerId,
      seq,
      outcome,
      assistantText,
      reason,
      sessionId,
      transcriptPath,
      finishedAt: Date.now(),
    };
    const written = await writeTurnResultOnce(result);
    if (written) {
      const worker = await readWorkerOrNull(workerId);
      if (worker) {
        await notifyParentCompletion(worker, result);
      }
    }

    if (process.env.REX_AGENT_LIFECYCLE !== "persistent") {
      ctx.shutdown();
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason !== "quit") return;
    if (await isTakenOver(workerId)) return;

    const seq = await resolveCurrentSeq(workerId);
    const { sessionId, transcriptPath } = readSessionMeta(ctx.sessionManager);

    const result: TurnResult = {
      version: 1,
      workerId,
      seq,
      outcome: "failed",
      assistantText: "",
      reason: "Session quit before turn completed",
      sessionId,
      transcriptPath,
      finishedAt: Date.now(),
    };
    const written = await writeTurnResultOnce(result);
    if (written) {
      const worker = await readWorkerOrNull(workerId);
      if (worker) {
        await notifyParentCompletion(worker, result);
      }
    }
  });
}
