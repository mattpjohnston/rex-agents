import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { RexEvents } from "./rex.ts";
import { settleBackgroundTurn, type TurnOutcomeReport } from "./runtime.ts";
import {
  hasActiveWait,
  isTakenOver,
  listWorkers,
  ownsPiTurn,
  readConfig,
  readTurnPointer,
  stateDir,
  workerPaths,
  WORKER_ID_RE,
} from "./store.ts";
import {
  DEFAULT_CONFIG,
  isRecord,
  isTerminalStatus,
  type Config,
  type WorkerRecord,
} from "./types.ts";

const RECEIPT = "rex-agents-delivered";
const RESULT = "rex-agent-result";
const BATCH_MS = 750;

interface PiSessionEntry {
  type?: string;
  customType?: string;
  data?: unknown;
  details?: unknown;
}

export interface PiWatchContext {
  sessionManager: { getBranch(): readonly PiSessionEntry[]; getSessionId(): string };
  isIdle?(): boolean;
  ui?: { setWidget(key: string, lines: string[] | undefined): void };
}

export interface PiWatchMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: Record<string, unknown>;
}

export interface PiWatchSendOptions {
  triggerTurn?: boolean;
  deliverAs?: "steer" | "followUp" | "nextTurn";
}

export interface PiWatchExtensionAPI {
  on(event: string, handler: (event: unknown, ctx: PiWatchContext) => unknown): unknown;
  appendEntry(customType: string, data?: unknown): void;
  sendMessage(message: PiWatchMessage, options?: PiWatchSendOptions): void;
  registerMessageRenderer?(type: string, renderer: typeof renderResult): void;
}

export interface PiWatchDeps {
  parentBlockId?: string | null;
  isWorkerChild?: boolean;
  settleTurn?: typeof settleBackgroundTurn;
  watch?: (path: string, listener: () => void) => FSWatcher;
}

function plain(text: string) {
  return stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
}

function renderResult(
  message: PiWatchMessage,
  options: { expanded: boolean; keyHint?: (id: "app.tools.expand", description: string) => string },
  theme: { fg: (color: "error" | "muted" | "dim", text: string) => string },
) {
  const details = message.details;
  const failed = details?.failed === true || details?.status === "failed";
  const summary =
    typeof details?.summary === "string"
      ? details.summary
      : `${typeof details?.name === "string" ? details.name : "Worker"} · ${typeof details?.status === "string" ? details.status : "finished"}`;
  return {
    invalidate() {},
    render(width: number) {
      const title = truncateToWidth(`${failed ? "✗" : "✓"} ${plain(summary)}`, width);
      const lines = [theme.fg(failed ? "error" : "muted", title)];
      if (!options.expanded && !details?.full && options.keyHint) {
        const hint = ` (${options.keyHint("app.tools.expand", "to expand")})`;
        if (visibleWidth(title + hint) <= width) lines[0] += hint;
      }
      if (options.expanded || details?.full) {
        for (const line of wrapTextWithAnsi(
          stripVTControlCharacters(message.content),
          Math.max(1, width),
        )) {
          lines.push(theme.fg("dim", line));
        }
      }
      return lines;
    },
  };
}

type PendingReport = TurnOutcomeReport & { startedAt: number };

function batchMessage(reports: PendingReport[], keys: string[], config: Config): PiWatchMessage {
  const labels = reports.map(({ worker, result, startedAt }) => {
    const failed = worker.status === "failed" || result?.outcome !== "completed";
    const detail = failed
      ? result?.reason || worker.diagnostic || result?.outcome || "missing result"
      : "completed";
    const seconds = Math.max(
      0,
      Math.round(((result?.finishedAt ?? worker.finishedAt ?? Date.now()) - startedAt) / 1000),
    );
    const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const files = worker.worktree?.diffStat?.match(/\d+ files? changed/iu)?.[0];
    return {
      failed,
      label: [`${worker.name} [${worker.agent}]`, detail, duration, files]
        .filter(Boolean)
        .join(" · "),
    };
  });
  const failed = labels.some((l) => l.failed);
  const prefix = reports.length > 1 ? `${reports.length} agents · ` : "";
  const summary =
    prefix +
    labels
      .toSorted((a, b) => Number(b.failed) - Number(a.failed))
      .map((l) => l.label)
      .join(" · ");
  return {
    customType: RESULT,
    content: reports.map((r) => r.formatted).join("\n\n---\n\n"),
    display: failed || config.piNotifications !== "silent",
    details: { keys, summary, failed, full: config.piNotifications === "full" },
  };
}

function collected(workerId: string, seq: number) {
  return existsSync(workerPaths(workerId).collected(seq));
}

export function createPiWatchExtension(deps: PiWatchDeps = {}): (pi: PiWatchExtensionAPI) => void {
  return (pi) => {
    if (deps.isWorkerChild ?? Boolean(process.env.REX_AGENT_RUN_ID?.trim())) return;
    const parent =
      deps.parentBlockId === undefined ? process.env.REX_BLOCK?.trim() : deps.parentBlockId;
    if (!parent) return;
    pi.registerMessageRenderer?.(RESULT, renderResult);
    const settle = deps.settleTurn ?? settleBackgroundTurn;
    const watchFs = deps.watch ?? watch;
    let config = DEFAULT_CONFIG;
    let context: PiWatchContext | undefined;
    const delivered = new Set<string>();
    const foreign = new Set<string>();
    const pending = new Map<string, PendingReport>();
    const known = new Set<string>();
    const watches = new Map<string, FSWatcher>();
    const blocks = new Map<string, RexEvents>();
    const changed = new Set<string>();
    const events = new Map<string, RexEvents>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let lastWidget = "";
    let queue = Promise.resolve();

    // Serialize boundary hooks with filesystem callbacks so a turn can only leave pending once.
    function serialized<T>(fn: () => Promise<T>) {
      const job = queue.then(fn);
      queue = job.then(
        () => undefined,
        () => undefined,
      );
      return job;
    }

    function watchDir(path: string) {
      if (watches.has(path)) return;
      try {
        const handle = watchFs(path, schedule);
        handle.on("error", () => {
          handle.close();
          watches.delete(path);
        });
        watches.set(path, handle);
      } catch {
        /* A worker directory can disappear during retention cleanup. */
      }
    }

    function schedule() {
      if (!context || debounce) return;
      debounce = setTimeout(() => {
        debounce = undefined;
        void serialized(async () => {
          await scan();
          scheduleIdle();
        }).catch(() => undefined);
      }, 80);
    }

    function onChange(event: { blockId: string }) {
      changed.add(event.blockId);
      schedule();
    }

    function widget(active: WorkerRecord[]) {
      if (!context) return;
      const labels = active
        .toSorted((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting"))
        .map((w) =>
          w.status === "waiting" ? `! ${w.name}: waiting · ${w.waiting?.title ?? "input"}` : w.name,
        );
      const label = labels.length
        ? truncateToWidth(
            plain(`${labels.length} active · ${labels.join(" · ")}`),
            Math.max(1, (process.stdout.columns || 100) - 4),
          )
        : "";
      if (label !== lastWidget) context.ui?.setWidget("rex-agents", label ? [label] : undefined);
      lastWidget = label;
    }

    async function scan() {
      if (!context) return;
      const root = join(stateDir(), "workers");
      const dirs = new Set([root]);
      const sessionId = context.sessionManager.getSessionId();
      const active: WorkerRecord[] = [];
      const liveBlocks = new Map<string, string>();
      const names = await readdir(root).catch(() => []);
      // The parent directory notification may precede worker.json on Linux.
      for (const id of names) {
        if (!WORKER_ID_RE.test(id) || known.has(id)) continue;
        const paths = workerPaths(id);
        if (!existsSync(paths.record)) watchDir(paths.dir);
      }
      const workers = await listWorkers();
      for (const w of workers) known.add(w.id);
      for (const id of names) {
        if (!WORKER_ID_RE.test(id) || known.has(id)) continue;
        const dir = workerPaths(id).dir;
        if (watches.has(dir)) dirs.add(dir);
      }
      for (const w of workers) {
        if (w.parentBlockId !== parent || w.status === "taken_over" || w.status === "cancelled")
          continue;
        const paths = workerPaths(w.id);
        const live = !isTerminalStatus(w.status);
        if (live || pending.has(`${w.id}:${w.turnSeq}`)) {
          watchDir(paths.dir);
          watchDir(paths.turnsDir);
          dirs.add(paths.dir);
          dirs.add(paths.turnsDir);
        }
        const key = `${w.id}:${w.turnSeq}`;
        if (foreign.has(key) || pending.has(key) || collected(w.id, w.turnSeq)) continue;
        const pointer = await readTurnPointer(w.id).catch(() => null);
        if (pointer?.seq !== w.turnSeq) continue;
        if (pointer.background && !(await ownsPiTurn(w.id, w.turnSeq, sessionId))) {
          foreign.add(key);
          continue;
        }
        if (delivered.has(key)) continue;
        const block = w.rex?.blockId;
        const refresh = Boolean(block && (changed.delete(block) || !blocks.has(block)));
        if (pointer.background && (await hasActiveWait(w.id, w.turnSeq))) {
          // Explicit waits own reconciliation too: never finalize a worktree twice.
          dirs.add(paths.turnsDir);
          if (live && w.status !== "idle") active.push(w);
          continue;
        }
        if (pointer.background) {
          const report = await settle(w.id, w.turnSeq, refresh).catch(() => null);
          if (report) {
            if (report.worker.status !== "taken_over" && report.worker.status !== "cancelled") {
              pending.set(key, { ...report, startedAt: pointer.startedAt });
              dirs.add(paths.turnsDir);
            }
            continue;
          }
        }
        if (live && w.status !== "idle") {
          active.push(w);
          if (block && pointer.background) liveBlocks.set(block, w.host ?? w.rex?.host ?? "");
        }
      }
      for (const [id, host] of liveBlocks)
        if (!blocks.has(id)) {
          const stream = events.get(host) ?? new RexEvents(host);
          events.set(host, stream);
          blocks.set(id, stream);
          stream.changes.on(id, onChange);
          stream.watch(id);
        }
      for (const [id, stream] of blocks)
        if (!liveBlocks.has(id)) {
          blocks.delete(id);
          stream.changes.off(id, onChange);
          stream.unwatch(id);
        }
      for (const dir of dirs) watchDir(dir);
      for (const [dir, handle] of watches)
        if (!dirs.has(dir)) {
          handle.close();
          watches.delete(dir);
        }
      widget(active);
    }

    async function flush(wake: boolean, entries?: unknown[]) {
      if (!context || !pending.size) return undefined;
      const ready = new Map<string, PendingReport>();
      for (const [key, report] of pending) {
        const { worker } = report;
        if (await isTakenOver(worker.id)) {
          pending.delete(key);
          continue;
        }
        if (!(await hasActiveWait(worker.id, worker.turnSeq))) ready.set(key, report);
      }
      if (wake && !entries && context.isIdle?.() === false) return undefined;
      // A wait may have consumed a queued report while we were reading claims.
      for (const [key, { worker }] of ready)
        if (collected(worker.id, worker.turnSeq)) {
          pending.delete(key);
          ready.delete(key);
        }
      if (!ready.size) return undefined;
      const keys = [...ready.keys()];
      const message = batchMessage([...ready.values()], keys, config);
      const triggerTurn = wake && config.piAutoWake;
      if (!entries) pi.sendMessage(message, { triggerTurn });
      for (const key of keys) {
        delivered.add(key);
        pending.delete(key);
      }
      if (entries)
        return {
          entries: [...entries, { type: "custom_message", ...message }],
          ...(triggerTurn ? { continue: true } : {}),
        };
      pi.appendEntry(RECEIPT, { keys });
      return undefined;
    }

    function scheduleIdle() {
      if (!context || !pending.size || timer || context.isIdle?.() === false) return;
      timer = setTimeout(() => {
        timer = undefined;
        void serialized(async () => {
          await scan();
          await flush(true);
        }).catch(() => undefined);
      }, BATCH_MS);
    }

    function stop() {
      clearTimeout(timer);
      timer = undefined;
      clearTimeout(debounce);
      debounce = undefined;
      for (const handle of watches.values()) handle.close();
      watches.clear();
      known.clear();
      for (const stream of events.values()) stream.stop();
      events.clear();
      blocks.clear();
      changed.clear();
      pending.clear();
      delivered.clear();
      foreign.clear();
      widget([]);
      context = undefined;
    }

    for (const hook of ["session_start", "session_switch", "session_fork", "session_tree"]) {
      pi.on(hook, (_event, ctx) =>
        serialized(async () => {
          stop();
          context = ctx;
          config = await readConfig();
          for (const entry of ctx.sessionManager.getBranch()) {
            const data =
              entry.customType === RECEIPT
                ? entry.data
                : entry.customType === RESULT
                  ? entry.details
                  : null;
            if (!isRecord(data)) continue;
            if (typeof data.key === "string") delivered.add(data.key);
            if (Array.isArray(data.keys))
              for (const key of data.keys) if (typeof key === "string") delivered.add(key);
          }
          const root = join(stateDir(), "workers");
          await mkdir(root, { recursive: true, mode: 0o700 });
          watchDir(root);
          await scan();
          await flush(false);
        }),
      );
    }
    for (const hook of ["turn_end", "agent_before_settle"]) {
      pi.on(hook, (event) =>
        serialized(async () => {
          if (!isRecord(event) || event.outcome !== "completed" || !Array.isArray(event.entries))
            return undefined;
          await scan();
          return flush(true, event.entries);
        }),
      );
    }
    pi.on("agent_settled", (event) =>
      serialized(async () => {
        if (isRecord(event) && event.aborted) {
          clearTimeout(timer);
          timer = undefined;
          await scan();
          await flush(false);
        } else scheduleIdle();
      }),
    );
    pi.on("session_shutdown", () => serialized(async () => stop()));
  };
}

export default createPiWatchExtension();
