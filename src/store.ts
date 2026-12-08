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
  errnoCode,
  isRecord,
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

function configPath(): string {
  const override = process.env.REX_AGENTS_CONFIG?.trim();
  if (override) return resolve(override);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? join(resolve(xdg), "rex-agents") : join(homedir(), ".config", "rex-agents");
  return join(base, "config.json");
}

function workersDir(): string {
  return join(stateDir(), "workers");
}

function messagesDir(): string {
  return join(stateDir(), "messages");
}

function cursorsDir(): string {
  return join(stateDir(), "cursors");
}

function assertWorkerId(workerId: string): void {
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

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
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
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

export async function readConfig(): Promise<Config> {
  const raw = await readJsonOrNull(configPath());
  if (!raw) return { ...DEFAULT_CONFIG };
  const parsed = parseSchema(ConfigSchema, raw);
  return { ...DEFAULT_CONFIG, ...parsed };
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
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
  const loaded = await Promise.all(entries.map((name) => readWorkerOrNull(name)));
  const records = loaded.filter((rec): rec is WorkerRecord => rec !== null);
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
    if (errnoCode(error) === "EEXIST") return false;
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
    if (errnoCode(error) === "EEXIST") return "already";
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
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
  entries.sort();
  const loaded = await Promise.all(
    entries
      .filter((name) => name.endsWith(".json"))
      .map(async (name): Promise<AgentMessage | null> => {
        try {
          const raw = await readJsonOrNull(join(messagesDir(), name));
          return raw ? parseSchema(AgentMessageSchema, raw) : null;
        } catch {
          return null;
        }
      }),
  );
  return loaded.filter((msg): msg is AgentMessage => msg !== null);
}

function safeReaderFile(readerKey: string): string {
  const clean = readerKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "default";
  return join(cursorsDir(), `${clean}.json`);
}

export async function readInboxCursor(readerKey: string): Promise<number> {
  const raw = await readJsonOrNull(safeReaderFile(readerKey)).catch(() => null);
  if (isRecord(raw) && typeof raw.lastTimestamp === "number") {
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
  const workers = await listWorkers();
  await Promise.all(
    workers
      .filter((rec) => isTerminalStatus(rec.status) && (rec.finishedAt ?? rec.updatedAt) < cutoff)
      .map((rec) =>
        rm(workerPaths(rec.id).dir, { recursive: true, force: true }).catch(() => undefined),
      ),
  );
  let entries: string[] = [];
  try {
    entries = await readdir(messagesDir());
  } catch {
    return;
  }
  await Promise.all(
    entries.map(async (file) => {
      const full = join(messagesDir(), file);
      const info = await stat(full).catch(() => null);
      if (info && info.mtimeMs < cutoff) {
        await rm(full, { force: true }).catch(() => undefined);
      }
    }),
  );
}
