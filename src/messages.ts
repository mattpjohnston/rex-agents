import { randomBytes } from "node:crypto";
import { appendMessage, listMessages, readInboxCursor, writeInboxCursor } from "./store.ts";
import type { AgentMessage } from "./types.ts";

let lastMessageTimestamp = 0;

function nextTimestamp(): number {
  const now = Date.now();
  const ts = now > lastMessageTimestamp ? now : lastMessageTimestamp + 1;
  lastMessageTimestamp = ts;
  return ts;
}

export async function sendAgentMessage(input: {
  from: string;
  to: string;
  body: string;
  sessionId?: string | null;
}): Promise<AgentMessage> {
  const from = input.from.trim();
  const to = input.to.trim();
  const body = input.body.trim();
  if (!from) throw new Error("Message sender (from) must not be empty");
  if (!to) throw new Error("Message recipient (to) must not be empty");
  if (!body) throw new Error("Message body must not be empty");

  const message: AgentMessage = {
    version: 1,
    id: randomBytes(8).toString("hex"),
    from,
    to,
    body,
    sessionId: input.sessionId ?? null,
    createdAt: nextTimestamp(),
  };
  await appendMessage(message);
  return message;
}

export async function readAgentInbox(options: {
  reader: string;
  sessionId?: string | null;
  markRead?: boolean;
  includeAll?: boolean;
}): Promise<AgentMessage[]> {
  const reader = options.reader.trim();
  if (!reader) return [];

  const cursor = options.includeAll ? 0 : await readInboxCursor(reader);
  const all = await listMessages();
  const filtered = all.filter((msg) => {
    if (msg.from === reader) return false;
    if (msg.to !== reader && msg.to !== "all") return false;
    if (options.sessionId && msg.sessionId !== null && msg.sessionId !== options.sessionId) {
      return false;
    }
    if (!options.includeAll && msg.createdAt <= cursor) return false;
    return true;
  });

  if (options.markRead !== false && filtered.length > 0) {
    let maxCreatedAt = cursor;
    for (const msg of filtered) {
      if (msg.createdAt > maxCreatedAt) maxCreatedAt = msg.createdAt;
    }
    await writeInboxCursor(reader, maxCreatedAt);
  }

  return filtered;
}

export function defaultIdentity(): string {
  return process.env.REX_AGENT_NAME?.trim() || "coordinator";
}

export function defaultSessionId(): string | null {
  return process.env.REX_SESSION?.trim() || null;
}

export function formatMessages(messages: readonly AgentMessage[]): string {
  if (messages.length === 0) return "";
  return messages
    .map((m) => `[${new Date(m.createdAt).toISOString()}] ${m.from} -> ${m.to}: ${m.body}`)
    .join("\n");
}
