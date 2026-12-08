import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  AgentMessageSchema,
  ConfigSchema,
  DEFAULT_CONFIG,
  isTerminalStatus,
  parseSchema,
  TurnPointerSchema,
  TurnResultSchema,
  WorkerRecordSchema,
  type AgentMessage,
  type Config,
  type TurnPointer,
  type TurnResult,
  type WorkerRecord,
} from "./types.ts";

const WORKER_ID_RE = /^[a-f0-9]{12,40}$/;

export function stateDir(): string {
  const override = process.env.REX_AGENTS_STATE_DIR?.trim();
  if (override) return resolve(override);
  const xdg = process.env.XDG_STATE_HOME?.trim();
  return xdg ? join(resolve(xdg), "rex-agents") : join(homedir(), ".local", "state", "rex-agents");
}

export function configPath(): string {
  const override = process.env.REX_AGENTS_CONFIG?.trim();
  if (override) return resolve(override);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? join(resolve(xdg), "rex-agents") : join(homedir(), ".config", "rex-agents");
  return join(base, "config.json");
}

export function workersDir(): string {
  return join(stateDir(), "workers");
}

export function messagesDir(): string {
  return join(stateDir(), "messages");
}

export function cursorsDir(): string {
  return join(stateDir(), "cursors");
}

export function assertWorkerId(workerId: string): void {
  if (!WORKER_ID_RE.test(workerId)) throw new Error(`Invalid worker ID: ${workerId}`);
}

export function workerPaths(workerId: string) {
  assertWorkerId(workerId);
  const dir = join(workersDir(), workerId);
  return {
    dir,
    record: join(dir, "worker.json"),
    turnPointer: join(dir, "turn.json"),
    turnsDir: join(dir, "turns"),
    sessionDir: join(dir, "session"),
    takenOver: join(dir, "taken_over"),
    turnPrompt: (seq: number) => join(dir, "turns", `${seq}-prompt.md`),
    turnResult: (seq: number) => join(dir, "turns", `${seq}-result.json`),
  };
}

export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
}

export async function atomicWriteText(filePath: string, text: string): Promise<void> {
  await ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, filePath);
}

async function readJsonOrNull(filePath: string): Promise<unknown> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readConfig(): Promise<Config> {
  const raw = await readJsonOrNull(configPath()).catch(() => null);
  if (!raw) return { ...DEFAULT_CONFIG };
  const parsed = parseSchema(ConfigSchema, raw);
  return {
    maxConcurrent: parsed.maxConcurrent ?? DEFAULT_CONFIG.maxConcurrent,
    maxDepth: parsed.maxDepth ?? DEFAULT_CONFIG.maxDepth,
    defaultLayout: parsed.defaultLayout ?? DEFAULT_CONFIG.defaultLayout,
    startMinimized: parsed.startMinimized ?? DEFAULT_CONFIG.startMinimized,
    keepOpen: parsed.keepOpen ?? DEFAULT_CONFIG.keepOpen,
    keepWorkersForDays: parsed.keepWorkersForDays ?? DEFAULT_CONFIG.keepWorkersForDays,
    autoNotifyParent: parsed.autoNotifyParent ?? DEFAULT_CONFIG.autoNotifyParent,
  };
}

export async function writeWorker(record: WorkerRecord): Promise<void> {
  const paths = workerPaths(record.id);
  await atomicWriteJson(paths.record, record);
}

export async function readWorker(workerId: string): Promise<WorkerRecord> {
  const raw = await readJsonOrNull(workerPaths(workerId).record);
  if (!raw) throw new Error(`Unknown worker: ${workerId}`);
  return parseSchema(WorkerRecordSchema, raw);
}

export async function readWorkerOrNull(workerId: string): Promise<WorkerRecord | null> {
  if (!WORKER_ID_RE.test(workerId)) return null;
  try {
    const raw = await readJsonOrNull(workerPaths(workerId).record);
    return raw ? parseSchema(WorkerRecordSchema, raw) : null;
  } catch {
    return null;
  }
}

export async function listWorkers(): Promise<WorkerRecord[]> {
  let entries: string[];
  try {
    entries = await readdir(workersDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: WorkerRecord[] = [];
  for (const name of entries) {
    const rec = await readWorkerOrNull(name);
    if (rec) records.push(rec);
  }
  records.sort((a, b) => b.createdAt - a.createdAt);
  return records;
}

export async function writeTurnPointer(workerId: string, pointer: TurnPointer): Promise<void> {
  await atomicWriteJson(workerPaths(workerId).turnPointer, pointer);
}

export async function readTurnPointer(workerId: string): Promise<TurnPointer | null> {
  const raw = await readJsonOrNull(workerPaths(workerId).turnPointer);
  return raw ? parseSchema(TurnPointerSchema, raw) : null;
}

export async function writeTurnResultOnce(result: TurnResult): Promise<boolean> {
  const target = workerPaths(result.workerId).turnResult(result.seq);
  await ensurePrivateDir(dirname(target));
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  try {
    await link(tmp, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

export async function readTurnResult(workerId: string, seq: number): Promise<TurnResult | null> {
  const raw = await readJsonOrNull(workerPaths(workerId).turnResult(seq));
  return raw ? parseSchema(TurnResultSchema, raw) : null;
}

export async function isTakenOver(workerId: string): Promise<boolean> {
  try {
    await access(workerPaths(workerId).takenOver, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function markTakenOver(workerId: string): Promise<"claimed" | "already"> {
  const target = workerPaths(workerId).takenOver;
  await ensurePrivateDir(dirname(target));
  try {
    const fh = await open(target, "wx", 0o600);
    try {
      await fh.writeFile(`${new Date().toISOString()}\n`, "utf8");
    } finally {
      await fh.close();
    }
    return "claimed";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "already";
    throw error;
  }
}

export async function appendMessage(message: AgentMessage): Promise<void> {
  const dir = messagesDir();
  await ensurePrivateDir(dir);
  const stamp = String(message.createdAt).padStart(14, "0");
  await atomicWriteJson(join(dir, `${stamp}-${message.id}.json`), message);
}

export async function listMessages(): Promise<AgentMessage[]> {
  let entries: string[];
  try {
    entries = await readdir(messagesDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  entries.sort();
  const out: AgentMessage[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await readJsonOrNull(join(messagesDir(), name));
      if (raw) out.push(parseSchema(AgentMessageSchema, raw));
    } catch {
      continue;
    }
  }
  return out;
}

function safeReaderFile(readerKey: string): string {
  const clean = readerKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "default";
  return join(cursorsDir(), `${clean}.json`);
}

export async function readInboxCursor(readerKey: string): Promise<number> {
  const raw = await readJsonOrNull(safeReaderFile(readerKey)).catch(() => null);
  if (
    raw &&
    typeof raw === "object" &&
    "lastTimestamp" in raw &&
    typeof raw.lastTimestamp === "number"
  ) {
    return raw.lastTimestamp;
  }
  return 0;
}

export async function writeInboxCursor(readerKey: string, lastTimestamp: number): Promise<void> {
  await atomicWriteJson(safeReaderFile(readerKey), { lastTimestamp, updatedAt: Date.now() });
}

export async function cleanupOldWorkers(maxAgeDays?: number): Promise<void> {
  const days = maxAgeDays ?? (await readConfig()).keepWorkersForDays;
  const cutoff = Date.now() - days * 86_400_000;
  for (const rec of await listWorkers()) {
    if (!isTerminalStatus(rec.status)) continue;
    const stamp = rec.finishedAt ?? rec.updatedAt;
    if (stamp < cutoff) {
      await rm(workerPaths(rec.id).dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  let entries: string[] = [];
  try {
    entries = await readdir(messagesDir());
  } catch {
    return;
  }
  for (const file of entries) {
    const full = join(messagesDir(), file);
    const info = await stat(full).catch(() => null);
    if (info && info.mtimeMs < cutoff) {
      await rm(full, { force: true }).catch(() => undefined);
    }
  }
}
