import { readFile } from "node:fs/promises";
import { isTakenOver, readTurnPointer, readWorkerOrNull, writeTurnResultOnce } from "./store.ts";
import { isRecord, type TurnOutcome, type TurnResult } from "./types.ts";

export type HookKind = "claude-stop" | "codex-stop" | "agy-stop" | "opencode-stop" | "copilot-stop";

function isAssistantRole(value: unknown): boolean {
  return value === "assistant" || value === "model";
}

function firstNonEmptyString(
  payload: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    if (item.thought === true) continue;
    const blockType = item.type;
    if (
      blockType === "thinking" ||
      blockType === "reasoning" ||
      blockType === "tool_use" ||
      blockType === "tool_call" ||
      blockType === "toolCall" ||
      blockType === "tool_result"
    ) {
      continue;
    }
    if (
      typeof item.text === "string" &&
      (blockType === undefined || blockType === "text" || blockType === "output_text")
    ) {
      if (item.text.trim()) parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function extractAssistantTextFromEntry(entry: unknown): string | null {
  if (!isRecord(entry)) return null;

  if (entry.type === "assistant.message" && isRecord(entry.data)) {
    const text = extractTextFromContent(entry.data.content ?? entry.data.text);
    if (text) return text;
  }

  if (isRecord(entry.message)) {
    const msg = entry.message;
    if (isAssistantRole(msg.role) || entry.type === "assistant") {
      const text = extractTextFromContent(msg.content ?? msg.parts ?? msg.text);
      if (text) return text;
    }
  }

  if (isRecord(entry.payload)) {
    const payload = entry.payload;
    if (payload.type === "agent_message" && typeof payload.message === "string") {
      const trimmed = payload.message.trim();
      if (trimmed) return trimmed;
    }
    if (isAssistantRole(payload.role)) {
      const text = extractTextFromContent(payload.content ?? payload.parts ?? payload.text);
      if (text) return text;
    }
  }

  if (isRecord(entry.item)) {
    const item = entry.item;
    if (item.type === "agent_message" || isAssistantRole(item.role)) {
      const text = extractTextFromContent(item.text ?? item.content);
      if (text) return text;
    }
  }

  if (entry.type === "PLANNER_RESPONSE" && entry.source === "MODEL" && entry.status === "DONE") {
    return extractTextFromContent(entry.content) || null;
  }

  if (isRecord(entry.plannerResponse)) {
    const text = extractTextFromContent(
      entry.plannerResponse.modifiedResponse ?? entry.plannerResponse.response,
    );
    if (text) return text;
  }

  if (
    isAssistantRole(entry.role) ||
    isAssistantRole(entry.author) ||
    entry.type === "assistant" ||
    entry.type === "model" ||
    entry.type === "agent_message" ||
    entry.type === "agent_response"
  ) {
    const text = extractTextFromContent(
      entry.content ?? entry.parts ?? entry.text ?? entry.message ?? entry.response,
    );
    if (text) return text;
  }

  return null;
}

export async function extractAssistantFromTranscript(transcriptPath: string): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(transcriptPath, "utf8");
  } catch {
    return "";
  }

  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const text = extractAssistantTextFromEntry(parsed);
    if (text) return text;
  }

  try {
    const whole = JSON.parse(raw) as unknown;
    if (Array.isArray(whole)) {
      for (let i = whole.length - 1; i >= 0; i -= 1) {
        const text = extractAssistantTextFromEntry(whole[i]);
        if (text) return text;
      }
    } else if (isRecord(whole)) {
      const list = whole.messages ?? whole.entries ?? whole.steps;
      if (Array.isArray(list)) {
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const text = extractAssistantTextFromEntry(list[i]);
          if (text) return text;
        }
      }
      const text = extractAssistantTextFromEntry(whole);
      if (text) return text;
    }
  } catch {
    return "";
  }

  return "";
}

function parsePayloadObject(stdinText: string): Record<string, unknown> {
  const trimmed = stdinText.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function withStateDirEnv<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const override = env.REX_AGENTS_STATE_DIR;
  if (override === undefined || override === process.env.REX_AGENTS_STATE_DIR) {
    return fn();
  }
  const previous = process.env.REX_AGENTS_STATE_DIR;
  process.env.REX_AGENTS_STATE_DIR = override;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.REX_AGENTS_STATE_DIR;
    } else {
      process.env.REX_AGENTS_STATE_DIR = previous;
    }
  }
}

export async function handleStopHook(
  kind: HookKind,
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ written: boolean; reason?: string }> {
  const workerId = env.REX_AGENT_RUN_ID?.trim();
  if (!workerId) {
    return { written: false, reason: "not-a-worker" };
  }

  return withStateDirEnv(env, async () => {
    const worker = await readWorkerOrNull(workerId);
    if (!worker) {
      return { written: false, reason: "unknown-worker" };
    }

    if (await isTakenOver(workerId)) {
      return { written: false, reason: "taken-over" };
    }

    const pointer = await readTurnPointer(workerId);
    const seq = pointer?.seq ?? worker.turnSeq;
    const payload = parsePayloadObject(stdinText);

    let outcome: TurnOutcome = "completed";
    let reason: string | null = null;
    let sessionId: string | null = worker.sessionId;
    let transcriptPath: string | null = worker.transcriptPath;
    let assistantText = "";

    if (kind === "claude-stop") {
      sessionId = firstNonEmptyString(payload, ["session_id", "sessionId"]) ?? sessionId;
      transcriptPath =
        firstNonEmptyString(payload, ["transcript_path", "transcriptPath"]) ?? transcriptPath;
      const directMessage = firstNonEmptyString(payload, ["last_assistant_message"]);
      assistantText =
        directMessage ??
        (transcriptPath ? await extractAssistantFromTranscript(transcriptPath) : "");
    } else if (kind === "codex-stop") {
      sessionId =
        firstNonEmptyString(payload, [
          "session_id",
          "thread_id",
          "thread-id",
          "sessionId",
          "threadId",
        ]) ?? sessionId;
      transcriptPath =
        firstNonEmptyString(payload, [
          "transcript_path",
          "rollout_path",
          "transcriptPath",
          "rolloutPath",
        ]) ?? transcriptPath;
      const directMessage = firstNonEmptyString(payload, [
        "last_assistant_message",
        "last-assistant-message",
        "message",
      ]);
      assistantText =
        directMessage ??
        (transcriptPath ? await extractAssistantFromTranscript(transcriptPath) : "");
    } else if (kind === "copilot-stop") {
      sessionId = firstNonEmptyString(payload, ["sessionId", "session_id"]) ?? sessionId;
      transcriptPath =
        firstNonEmptyString(payload, ["transcriptPath", "transcript_path"]) ?? transcriptPath;
      const stopReason = firstNonEmptyString(payload, ["stopReason", "stop_reason"]);
      if (stopReason && /error|fail/i.test(stopReason)) {
        outcome = "failed";
        reason = stopReason;
      } else if (stopReason && /abort|cancel|interrupt/i.test(stopReason)) {
        outcome = "aborted";
        reason = stopReason;
      }
      const directMessage = firstNonEmptyString(payload, [
        "lastAssistantMessage",
        "last_assistant_message",
      ]);
      assistantText =
        directMessage ??
        (transcriptPath ? await extractAssistantFromTranscript(transcriptPath) : "");
    } else if (kind === "opencode-stop") {
      sessionId =
        firstNonEmptyString(payload, ["sessionID", "session_id", "sessionId"]) ?? sessionId;
      const rawOutcome = firstNonEmptyString(payload, ["outcome"]);
      if (rawOutcome === "failed" || rawOutcome === "aborted" || rawOutcome === "incomplete") {
        outcome = rawOutcome;
      }
      reason = firstNonEmptyString(payload, ["reason", "error"]);
      assistantText =
        firstNonEmptyString(payload, ["last_assistant_message", "assistantText", "message"]) ?? "";
    } else {
      if (payload.fullyIdle === false) {
        return { written: false, reason: "not-idle" };
      }
      const terminationReason = firstNonEmptyString(payload, ["terminationReason"]);
      if (terminationReason === "ERROR") {
        outcome = "failed";
        reason = firstNonEmptyString(payload, ["errorMessage", "error"]) ?? "ERROR";
      } else if (terminationReason === "USER_CANCELED") {
        outcome = "aborted";
        reason = "USER_CANCELED";
      }
      sessionId = firstNonEmptyString(payload, ["conversationId", "conversation_id"]) ?? sessionId;
      transcriptPath =
        firstNonEmptyString(payload, ["transcriptPath", "transcript_path"]) ?? transcriptPath;
      assistantText = transcriptPath ? await extractAssistantFromTranscript(transcriptPath) : "";
      if (!assistantText) {
        assistantText =
          firstNonEmptyString(payload, ["lastAssistantMessage", "last_assistant_message"]) ?? "";
      }
    }

    const permissionMode = firstNonEmptyString(payload, ["permission_mode", "permissionMode"]);
    const result: TurnResult = {
      version: 1,
      workerId,
      seq,
      outcome,
      assistantText,
      ...(permissionMode ? { permissionMode } : {}),
      reason,
      sessionId,
      transcriptPath,
      finishedAt: Date.now(),
    };

    const written = await writeTurnResultOnce(result);
    return written ? { written: true } : { written: false, reason: "already-written" };
  });
}
