import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { realpath, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS, buildAdapterLaunch, findExecutable } from "./adapters.ts";
import {
  closeWorkerPaneIfUnfocused,
  openWorkerPane,
  switchWorkerLayout,
  workerPaneLabel,
} from "./layout.ts";
import {
  closeBlock,
  ensureRemoteSession,
  focusBlock,
  minimizeSiblingDrawers,
  observeProcess,
  programStatus,
  requireLocalRex,
  RexEvents,
  screenTail,
  setBlockLabel,
  terminalWrite,
  type BlockEvent,
  type ProgramStatusRecord,
} from "./rex.ts";
import {
  atomicWriteText,
  cleanupOldWorkers,
  ensurePrivateDir,
  isTakenOver,
  listWorkers,
  markTakenOver,
  readConfig,
  readTurnPointer,
  readTurnResult,
  readWorker,
  readWorkerOrNull,
  workerPaths,
  writeTurnPointer,
  writeTurnResultOnce,
  writeWorker,
} from "./store.ts";
import {
  errnoCode,
  errorText,
  isRecord,
  isTerminalStatus,
  type AccessMode,
  type AgentKind,
  type EffortLevel,
  type LayoutMode,
  type RexLocation,
  type TurnResult,
  type WaitingInfo,
  type WorkerLifecycle,
  type WorkerRecord,
  type WorkerStatus,
  type WorktreeInfo,
} from "./types.ts";
import { createWorktree, findRepoRoot, finishWorktree, summarizeWorktree } from "./worktree.ts";

export interface DelegateInput {
  agent: AgentKind;
  task: string;
  name?: string;
  lifecycle?: WorkerLifecycle;
  access?: AccessMode;
  layout?: LayoutMode;
  visible?: boolean;
  worktree?: boolean;
  background?: boolean;
  keepOpen?: boolean;
  model?: string;
  effort?: EffortLevel;
  continueFrom?: string;
  cwd?: string;
  timeoutSeconds?: number;
  host?: string;
}

export interface TurnOutcomeReport {
  worker: WorkerRecord;
  result: TurnResult | null;
  formatted: string;
}

export interface WorkerInspection {
  worker: WorkerRecord;
  screenTail: string | null;
  latestResult: TurnResult | null;
  diffStat: string | null;
}

const ACTIVE_SLOT_STATUSES: ReadonlySet<WorkerStatus> = new Set(["starting", "working", "waiting"]);

function defaultRexAgentsBin(): string {
  const override = process.env.REX_AGENTS_BIN?.trim();
  if (override) return override;
  return fileURLToPath(new URL("../bin/rex-agents.mjs", import.meta.url));
}

function execCommand(command: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      { cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${command} failed: ${stderr.trim() || error.message}`));
        } else {
          resolvePromise(stdout);
        }
      },
    );
  });
}

function cleanSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function sanitizeName(raw: string | undefined, fallback: string): string {
  return cleanSlug(raw ?? "") || cleanSlug(fallback) || "worker";
}

function rankWorkers(candidates: readonly WorkerRecord[]): WorkerRecord | null {
  if (candidates.length === 0) return null;
  const sorted = candidates.toSorted((a, b) => {
    const aLive = isTerminalStatus(a.status) ? 0 : 1;
    const bLive = isTerminalStatus(b.status) ? 0 : 1;
    if (aLive !== bLive) return bLive - aLive;
    return b.createdAt - a.createdAt;
  });
  return sorted[0] ?? null;
}

export function findWorker(workers: readonly WorkerRecord[], query: string): WorkerRecord | null {
  const q = query.trim();
  if (!q) return null;

  const exactId = workers.find((w) => w.id === q);
  if (exactId) return exactId;

  const exactBlock = workers.find((w) => w.rex?.blockId === q);
  if (exactBlock) return exactBlock;

  const exactName = rankWorkers(workers.filter((w) => w.name === q));
  if (exactName) return exactName;

  const lower = q.toLowerCase();
  const ciName = rankWorkers(workers.filter((w) => w.name.toLowerCase() === lower));
  if (ciName) return ciName;

  const idPrefix = rankWorkers(workers.filter((w) => w.id.startsWith(q)));
  if (idPrefix) return idPrefix;

  return rankWorkers(workers.filter((w) => w.name.toLowerCase().startsWith(lower)));
}

export function formatWorkerList(workers: readonly WorkerRecord[]): string {
  if (workers.length === 0) return "No workers found.";
  return workers
    .map((w) => {
      const branch = w.worktree?.branch ?? w.continuedWorktree?.branch;
      const parts = [
        `${w.name} [${w.agent}]`,
        `id=${w.id}`,
        `status=${w.status}`,
        `layout=${w.layout}`,
        `lifecycle=${w.lifecycle}`,
      ];
      if (w.host) parts.push(`host=${w.host}`);
      if (branch) parts.push(`branch=${branch}`);
      if (w.waiting) parts.push(`waiting=${w.waiting.kind}`);
      return parts.join(" · ");
    })
    .join("\n");
}

export function formatWorkerInspection(data: WorkerInspection): string {
  const { worker, screenTail: tail, latestResult, diffStat } = data;
  const branch = worker.worktree?.branch ?? worker.continuedWorktree?.branch;
  const lines = [
    `Worker: ${worker.name} [${worker.agent}] (${worker.id})`,
    `Status: ${worker.status} · layout=${worker.layout} · lifecycle=${worker.lifecycle} · turn=${worker.turnSeq}`,
  ];
  const policy = worker.launchPolicy;
  lines.push(`Access: requested=${worker.access} · launch=${policy?.access ?? "unknown"}`);
  if (policy) {
    lines.push(
      `Permissions at launch: ${policy.permissions} · shell=${policy.shell}`,
      `Tools: ${policy.tools}`,
    );
    if (policy.flags.length) lines.push(`Access flags: ${policy.flags.join(" ")}`);
  }
  if (latestResult?.permissionMode)
    lines.push(`Reported mode at turn #${latestResult.seq}: ${latestResult.permissionMode}`);
  if (worker.host) lines.push(`Host: ${worker.host}`);
  if (worker.cwd) lines.push(`CWD: ${worker.cwd}`);
  if (branch) lines.push(`Branch: ${branch}`);
  if (worker.rex) {
    lines.push(
      `Rex: session=${worker.rex.sessionId} block=${worker.rex.blockId}${worker.rex.windowId ? ` window=${worker.rex.windowId}` : ""}`,
    );
  }
  if (worker.waiting) {
    lines.push(`Waiting: ${worker.waiting.kind} — ${worker.waiting.title}`);
  }
  if (worker.diagnostic) {
    lines.push(`Diagnostic: ${worker.diagnostic}`);
  }
  if (diffStat) {
    lines.push("", "Diff stat:", diffStat);
  }
  if (latestResult) {
    lines.push(
      "",
      `Latest turn #${latestResult.seq} (${latestResult.outcome}):`,
      latestResult.assistantText || "(no assistant text)",
    );
  }
  if (tail) {
    lines.push("", "Screen tail:", tail);
  }
  return lines.join("\n");
}

function formatWorkerReport(worker: WorkerRecord, result?: TurnResult | null): string {
  const lines: string[] = [];
  lines.push(
    `[${worker.name}] (${worker.agent}, ${worker.lifecycle}, ${worker.status}) id=${worker.id.slice(0, 12)}` +
      (result ? ` · turn ${result.seq}` : ""),
  );
  if (worker.launchPolicy?.access === "yolo")
    lines.push(`access: ${worker.access} · local YOLO (full tools)`);
  if (result) {
    if (result.outcome !== worker.status) lines.push(`outcome: ${result.outcome}`);
    if (result.reason && result.reason !== worker.diagnostic)
      lines.push(`reason: ${result.reason}`);
    if (result.assistantText.trim()) lines.push(result.assistantText.trim(), "");
  }
  if (worker.host) {
    lines.push(`host: ${worker.host}`);
  }
  if (worker.cwd) {
    lines.push(`cwd: ${worker.cwd}`);
  }
  if (worker.rex) {
    lines.push(`layout: ${worker.layout} (${worker.rex.blockId})`);
  } else {
    lines.push(`layout: ${worker.layout} (pane closed)`);
  }
  if (worker.worktree) {
    const wt = worker.worktree;
    const wtState = wt.removedAt ? "removed" : wt.keptReason ? `kept: ${wt.keptReason}` : "active";
    lines.push(`worktree: ${wt.branch} (${wtState}) at ${wt.path}`);
    if (wt.cwdNote) lines.push(`note: ${wt.cwdNote}`);
    if (wt.diffStat) {
      lines.push("diffstat:");
      lines.push(wt.diffStat);
    }
  }
  if (worker.waiting) {
    lines.push(`waiting: [${worker.waiting.kind}] ${worker.waiting.title}`);
  }
  if (worker.diagnostic) {
    lines.push(`diagnostic: ${worker.diagnostic}`);
  }
  return lines.join("\n");
}

function extractEventStates(payload: unknown): string[] {
  if (!isRecord(payload)) return [];
  const states: string[] = [];
  if (typeof payload.state === "string") states.push(payload.state.toLowerCase());
  for (const nestedKey of ["record", "status"]) {
    const nested = payload[nestedKey];
    if (isRecord(nested) && typeof nested.state === "string") {
      states.push(nested.state.toLowerCase());
    }
  }
  if (Array.isArray(payload.records)) {
    for (const item of payload.records) {
      if (isRecord(item) && typeof item.state === "string") {
        states.push(item.state.toLowerCase());
      }
    }
  }
  return states;
}

function isRemoteTurnDone(
  records: readonly ProgramStatusRecord[],
  turnStartedAt: number,
  sawWorking: boolean,
): boolean {
  let workingSeen = sawWorking;
  for (const rec of records) {
    const state = rec.state.toLowerCase();
    if (state === "working") {
      workingSeen = true;
    } else if (state === "done" || state === "idle") {
      if (workingSeen) return true;
      if (rec.updatedAt) {
        const ts = Date.parse(rec.updatedAt);
        if (Number.isFinite(ts) && ts >= turnStartedAt) return true;
      }
    }
  }
  return false;
}

async function settleRemoteTurn(
  worker: WorkerRecord,
  location: RexLocation,
  seq: number,
): Promise<{ worker: WorkerRecord; result: TurnResult }> {
  const tail = await screenTail(location, 40);
  const synthetic: TurnResult = {
    version: 1,
    workerId: worker.id,
    seq,
    outcome: "completed",
    assistantText: tail ?? "",
    reason: null,
    sessionId: worker.sessionId,
    transcriptPath: null,
    finishedAt: Date.now(),
  };
  await writeTurnResultOnce(synthetic);
  const saved = (await readTurnResult(worker.id, seq)) ?? synthetic;
  const finalized = await finalizeTurn({ ...worker, rex: location }, saved);
  return { worker: finalized, result: saved };
}

function extractWaitingInfo(records: readonly ProgramStatusRecord[]): WaitingInfo | null {
  for (const rec of records) {
    const state = rec.state.toLowerCase();
    const kind = rec.kind?.toLowerCase() ?? "";
    if (
      state === "waiting" ||
      state === "blocked" ||
      state === "needs_input" ||
      kind === "permission" ||
      kind === "approval" ||
      kind === "input" ||
      kind === "question"
    ) {
      return {
        kind: rec.kind ?? rec.state,
        title: rec.msg ?? rec.app ?? "Waiting for input",
        since: rec.updatedAt ?? new Date().toISOString(),
      };
    }
  }
  return null;
}

async function finalizeTurn(worker: WorkerRecord, result: TurnResult): Promise<WorkerRecord> {
  const now = Date.now();
  if (await isTakenOver(worker.id)) {
    const taken: WorkerRecord = {
      ...worker,
      status: "taken_over",
      sessionId: result.sessionId ?? worker.sessionId,
      transcriptPath: result.transcriptPath ?? worker.transcriptPath,
      waiting: null,
      finishedAt: worker.finishedAt ?? now,
      updatedAt: now,
    };
    await writeWorker(taken);
    if (taken.rex) {
      await setBlockLabel(
        taken.rex.sessionId,
        taken.rex.blockId,
        workerPaneLabel(taken.name, taken.agent, "taken_over"),
        taken.rex.host ?? taken.host,
      );
    }
    return taken;
  }

  if (worker.lifecycle === "persistent") {
    let worktree = worker.worktree;
    if (worktree && !worktree.removedAt) {
      const diffStat = await summarizeWorktree(worktree).catch(() => "");
      worktree = {
        ...worktree,
        ...(diffStat ? { diffStat } : {}),
      };
    }
    const updated: WorkerRecord = {
      ...worker,
      ...(worktree ? { worktree } : {}),
      status: "idle",
      sessionId: result.sessionId ?? worker.sessionId,
      transcriptPath: result.transcriptPath ?? worker.transcriptPath,
      waiting: null,
      diagnostic: result.reason,
      updatedAt: now,
    };
    await writeWorker(updated);
    return updated;
  }

  let worktree = worker.worktree;
  if (worktree && !worktree.removedAt) {
    worktree = await finishWorktree(worktree);
  }
  const status: WorkerStatus = result.outcome === "completed" ? "completed" : "failed";
  const preClose: WorkerRecord = {
    ...worker,
    ...(worktree ? { worktree } : {}),
    status,
    sessionId: result.sessionId ?? worker.sessionId,
    transcriptPath: result.transcriptPath ?? worker.transcriptPath,
    waiting: null,
    diagnostic: result.reason ?? worker.diagnostic,
    finishedAt: result.finishedAt || now,
    updatedAt: now,
  };
  const paneClose = await closeWorkerPaneIfUnfocused(preClose).catch(() => ({
    closed: false,
    reason: "no_pane" as const,
  }));
  const updated: WorkerRecord = {
    ...preClose,
    rex: paneClose.closed ? null : preClose.rex,
    updatedAt: Date.now(),
  };
  await writeWorker(updated);
  return updated;
}

async function reconcileWorker(worker: WorkerRecord): Promise<WorkerRecord> {
  if (isTerminalStatus(worker.status)) return worker;

  const now = Date.now();
  if (await isTakenOver(worker.id)) {
    const updated: WorkerRecord = {
      ...worker,
      status: "taken_over",
      waiting: null,
      finishedAt: worker.finishedAt ?? now,
      updatedAt: now,
    };
    await writeWorker(updated);
    if (updated.rex) {
      await setBlockLabel(
        updated.rex.sessionId,
        updated.rex.blockId,
        workerPaneLabel(updated.name, updated.agent, "taken_over"),
        updated.rex.host ?? updated.host,
      );
    }
    return updated;
  }

  if (ACTIVE_SLOT_STATUSES.has(worker.status)) {
    const turnResult = await readTurnResult(worker.id, worker.turnSeq);
    if (turnResult) {
      return finalizeTurn(worker, turnResult);
    }
  }

  if (!worker.rex) {
    if (worker.lifecycle === "persistent" && worker.status === "idle") {
      return worker;
    }
    const updated: WorkerRecord = {
      ...worker,
      status: "failed",
      waiting: null,
      diagnostic: worker.diagnostic ?? "Rex pane is no longer present",
      finishedAt: now,
      updatedAt: now,
    };
    await writeWorker(updated);
    return updated;
  }

  const obs = await observeProcess(worker.rex);
  let current: WorkerRecord =
    obs.location &&
    (obs.location.windowId !== worker.rex.windowId ||
      obs.location.layerId !== worker.rex.layerId ||
      obs.location.sessionId !== worker.rex.sessionId ||
      obs.location.host !== worker.rex.host)
      ? { ...worker, rex: obs.location, updatedAt: now }
      : worker;

  if (obs.process.state === "exited") {
    const lateResult = await readTurnResult(current.id, current.turnSeq);
    if (lateResult) {
      return finalizeTurn(current, lateResult);
    }

    const tail = obs.location ? await screenTail(obs.location, current.host ? 40 : 30) : null;
    if (current.host) {
      const cleanExit =
        obs.process.code === 0 || (current.lifecycle === "persistent" && current.status === "idle");
      if (current.lifecycle === "persistent" && current.status === "idle") {
        const preClose: WorkerRecord = {
          ...current,
          rex: obs.location,
          status: "completed",
          waiting: null,
          finishedAt: now,
          updatedAt: now,
        };
        const paneClose = obs.location
          ? await closeWorkerPaneIfUnfocused(preClose).catch(() => ({
              closed: false,
              reason: "no_pane" as const,
            }))
          : { closed: true, reason: "no_pane" as const };
        const ended: WorkerRecord = {
          ...preClose,
          rex: paneClose.closed ? null : preClose.rex,
          updatedAt: Date.now(),
        };
        await writeWorker(ended);
        return ended;
      }
      const remoteResult: TurnResult = {
        version: 1,
        workerId: current.id,
        seq: current.turnSeq,
        outcome: cleanExit ? "completed" : "failed",
        assistantText: tail ?? "",
        reason: cleanExit ? null : `Process exited with code ${obs.process.code ?? "unknown"}`,
        sessionId: current.sessionId,
        transcriptPath: null,
        finishedAt: now,
      };
      await writeTurnResultOnce(remoteResult);
      const saved = (await readTurnResult(current.id, current.turnSeq)) ?? remoteResult;
      const finalized = await finalizeTurn({ ...current, rex: obs.location }, saved);
      if (finalized.lifecycle === "persistent") {
        const preClose: WorkerRecord = {
          ...finalized,
          status: cleanExit ? "completed" : "failed",
          rex: obs.location,
          finishedAt: now,
          updatedAt: now,
        };
        const paneClose = obs.location
          ? await closeWorkerPaneIfUnfocused(preClose).catch(() => ({
              closed: false,
              reason: "no_pane" as const,
            }))
          : { closed: true, reason: "no_pane" as const };
        const ended: WorkerRecord = {
          ...preClose,
          rex: paneClose.closed ? null : preClose.rex,
          updatedAt: Date.now(),
        };
        await writeWorker(ended);
        return ended;
      }
      return finalized;
    }

    let worktree = current.worktree;
    if (worktree && !worktree.removedAt) {
      worktree = await finishWorktree(worktree);
    }

    const cleanExit =
      obs.process.code === 0 || (current.lifecycle === "persistent" && current.status === "idle");
    const status: WorkerStatus = cleanExit ? "completed" : "failed";
    const diagnostic =
      current.lifecycle === "persistent" && current.status === "idle"
        ? current.diagnostic
        : cleanExit
          ? tail
            ? `Exited cleanly without structured result.\n\nLast screen output:\n${tail}`
            : "Exited cleanly without structured result."
          : `Process exited with code ${obs.process.code ?? "unknown"}${tail ? `\n\nLast screen output:\n${tail}` : ""}`;

    const preClose: WorkerRecord = {
      ...current,
      ...(worktree ? { worktree } : {}),
      rex: obs.location,
      status,
      waiting: null,
      diagnostic,
      finishedAt: now,
      updatedAt: now,
    };
    const paneClose = obs.location
      ? await closeWorkerPaneIfUnfocused(preClose).catch(() => ({
          closed: false,
          reason: "no_pane" as const,
        }))
      : { closed: true, reason: "no_pane" as const };
    const updated: WorkerRecord = {
      ...preClose,
      rex: paneClose.closed ? null : preClose.rex,
      updatedAt: Date.now(),
    };
    await writeWorker(updated);
    return updated;
  }

  if (obs.process.state === "live" && obs.location && ACTIVE_SLOT_STATUSES.has(current.status)) {
    const records = await programStatus(obs.location);
    if (current.host || current.rex?.host) {
      const turnStartedAt = (await readTurnPointer(current.id))?.startedAt ?? current.updatedAt;
      if (isRemoteTurnDone(records, turnStartedAt, false)) {
        const settled = await settleRemoteTurn(current, obs.location, current.turnSeq);
        return settled.worker;
      }
    }
    const waiting = extractWaitingInfo(records);
    if (waiting && current.status !== "waiting") {
      current = {
        ...current,
        status: "waiting",
        waiting,
        updatedAt: now,
      };
      await writeWorker(current);
    } else if (!waiting && current.status === "waiting") {
      current = {
        ...current,
        status: "working",
        waiting: null,
        updatedAt: now,
      };
      await writeWorker(current);
    } else if (current !== worker) {
      await writeWorker(current);
    }
  } else if (current !== worker) {
    await writeWorker(current);
  }

  return current;
}

async function readPgid(pid: number): Promise<number | null> {
  try {
    const out = await execCommand("ps", ["-o", "pgid=", "-p", String(pid)]);
    const parsed = Number.parseInt(out.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function terminateWorkerProcess(worker: WorkerRecord): Promise<void> {
  if (!worker.rex) return;
  if (worker.host || worker.rex.host) {
    await closeBlock(worker.rex).catch(() => undefined);
    return;
  }
  const obs = await observeProcess(worker.rex);
  if (obs.process.state !== "live" || !obs.process.pid) return;
  const pid = obs.process.pid;
  if (pid === process.pid) return;

  const [ownPgid, targetPgid] = await Promise.all([readPgid(process.pid), readPgid(pid)]);
  const canKillGroup = targetPgid !== null && targetPgid > 1 && targetPgid !== ownPgid;

  const sendSignal = (signal: NodeJS.Signals) => {
    if (canKillGroup) {
      try {
        process.kill(-targetPgid, signal);
        return;
      } catch {
        void 0;
      }
    }
    try {
      process.kill(pid, signal);
    } catch {
      void 0;
    }
  };

  sendSignal("SIGTERM");
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await delay(100);
  }
  if (isPidAlive(pid)) {
    sendSignal("SIGKILL");
  }
}

async function waitForWorkerTurn(
  initialWorker: WorkerRecord,
  targetSeq: number,
  timeoutSeconds?: number,
): Promise<{ worker: WorkerRecord; result: TurnResult | null }> {
  const isRemote = Boolean(initialWorker.host || initialWorker.rex?.host);
  let sawWorking = false;
  let remoteDone = false;

  const isTurnSettled = (w: WorkerRecord, res: TurnResult | null): boolean => {
    if (res) return true;
    if (isTerminalStatus(w.status)) return true;
    if (w.lifecycle === "persistent" && w.status === "idle" && w.turnSeq >= targetSeq) return true;
    return false;
  };

  const evaluate = async (): Promise<{
    done: boolean;
    worker: WorkerRecord;
    result: TurnResult | null;
  }> => {
    const fresh = await readWorker(initialWorker.id);
    const reconciled = await reconcileWorker(fresh);
    const result = await readTurnResult(reconciled.id, targetSeq);
    if (reconciled.turnSeq !== targetSeq) return { done: true, worker: reconciled, result };
    if (result && ACTIVE_SLOT_STATUSES.has(reconciled.status)) {
      const finalized = await finalizeTurn(reconciled, result);
      return { done: true, worker: finalized, result };
    }
    if (isRemote && !result && ACTIVE_SLOT_STATUSES.has(reconciled.status) && reconciled.rex) {
      if (!remoteDone) {
        const records = await programStatus(reconciled.rex);
        for (const rec of records) {
          if (rec.state.toLowerCase() === "working") {
            sawWorking = true;
          }
        }
        const turnStartedAt =
          (await readTurnPointer(reconciled.id))?.startedAt ?? reconciled.updatedAt;
        if (isRemoteTurnDone(records, turnStartedAt, sawWorking)) {
          remoteDone = true;
        }
      }
      if (remoteDone) {
        const settled = await settleRemoteTurn(reconciled, reconciled.rex, targetSeq);
        return { done: true, worker: settled.worker, result: settled.result };
      }
    }
    return {
      done: isTurnSettled(reconciled, result),
      worker: reconciled,
      result,
    };
  };

  const first = await evaluate();
  if (first.done) {
    return { worker: first.worker, result: first.result };
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    let checking = false;
    let pending = false;
    let watcher: FSWatcher | undefined;
    let rexEvents: RexEvents | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      watcher?.close();
      watcher = undefined;
      rexEvents?.stop();
      rexEvents = undefined;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    const finish = (worker: WorkerRecord, result: TurnResult | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({ worker, result });
    };

    const runCheck = async () => {
      if (settled) return;
      if (checking) {
        pending = true;
        return;
      }
      checking = true;
      try {
        do {
          if (settled) return;
          pending = false;
          const check = await evaluate();
          if (check.done) {
            finish(check.worker, check.result);
            return;
          }
        } while (pending);
      } catch {
        void 0;
      } finally {
        checking = false;
      }
    };

    const triggerCheck = () => {
      void runCheck();
    };

    try {
      watcher = watch(workerPaths(initialWorker.id).turnsDir, () => {
        triggerCheck();
      });
      watcher.on("error", () => undefined);
    } catch {
      void 0;
    }

    if (first.worker.rex) {
      rexEvents = new RexEvents(first.worker.host ?? first.worker.rex.host);
      rexEvents.changes.on(first.worker.rex.blockId, (event: BlockEvent) => {
        if (isRemote && event.name === "program_status_changed") {
          const states = extractEventStates(event.payload);
          if (states.includes("working")) {
            sawWorking = true;
          }
          if (sawWorking && (states.includes("done") || states.includes("idle"))) {
            remoteDone = true;
          }
        }
        if (event.name === "child_exited" || event.name === "program_status_changed") {
          triggerCheck();
        }
      });
      rexEvents.watch(first.worker.rex.blockId);
    }

    pollTimer = setInterval(triggerCheck, 2_000);

    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timeoutTimer = setTimeout(() => {
        void (async () => {
          try {
            const latest = await reconcileWorker(await readWorker(initialWorker.id));
            const res = await readTurnResult(latest.id, targetSeq);
            finish(latest, res);
          } catch {
            finish(first.worker, null);
          }
        })();
      }, timeoutSeconds * 1_000);
    }
  });
}

function buildReport(worker: WorkerRecord, result: TurnResult | null): TurnOutcomeReport {
  return {
    worker,
    result,
    formatted: formatWorkerReport(worker, result),
  };
}

async function saveLaunchedWorker(worker: WorkerRecord) {
  await writeWorker(worker);
  if (worker.layout === "drawer" && !worker.startMinimized && worker.rex?.layerId) {
    await minimizeSiblingDrawers(worker.rex.sessionId, worker.rex.layerId, worker.host, true);
  }
}

export async function delegateWorker(input: DelegateInput): Promise<TurnOutcomeReport> {
  const task = input.task.trim();
  if (!task) throw new Error("Delegated task must not be empty");

  const config = await readConfig();
  void cleanupOldWorkers().catch(() => undefined);
  const rawDepth = Number(process.env.REX_AGENT_DEPTH ?? "0");
  const currentDepth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 0;
  const depth = currentDepth + 1;
  if (depth > config.maxDepth) {
    throw new Error(
      `Max delegation depth (${config.maxDepth}) exceeded (current depth: ${currentDepth})`,
    );
  }

  const host = input.host?.trim() || null;
  if (host && input.worktree) {
    throw new Error("worktree: true is only supported on the local host");
  }

  let targetSessionId: string;
  let parentSessionId: string | null;
  let parentWindowId: string | null;
  let parentBlockId: string | null;
  if (host) {
    targetSessionId = await ensureRemoteSession(host);
    parentSessionId = process.env.REX_SESSION?.trim() || null;
    parentWindowId = null;
    parentBlockId = null;
  } else {
    const who = await requireLocalRex();
    targetSessionId = who.sessionId;
    parentSessionId = who.sessionId;
    parentWindowId = who.windowId;
    parentBlockId = who.blockId;
  }

  const existing = await listWorkers();
  const reconciled = await Promise.all(existing.map((w) => reconcileWorker(w)));

  const activeWorkers = reconciled.filter((w) => ACTIVE_SLOT_STATUSES.has(w.status));
  if (activeWorkers.length >= config.maxConcurrent) {
    throw new Error(
      `Max concurrent workers (${config.maxConcurrent}) reached; wait for, cancel, or close an active worker first`,
    );
  }

  let prevWorker: WorkerRecord | null = null;
  let continuedWorktree: { path: string; branch: string } | undefined;
  if (input.continueFrom) {
    prevWorker = findWorker(reconciled, input.continueFrom);
    if (!prevWorker) {
      throw new Error(`Cannot continue from unknown worker: ${input.continueFrom}`);
    }
    if (!host && prevWorker.worktree && !prevWorker.worktree.removedAt && !input.worktree) {
      const wtStat = await stat(prevWorker.worktree.path).catch(() => null);
      if (wtStat?.isDirectory()) {
        continuedWorktree = {
          path: prevWorker.worktree.path,
          branch: prevWorker.worktree.branch,
        };
      }
    }
  }

  const lifecycle: WorkerLifecycle = input.lifecycle ?? "ephemeral";
  const access: AccessMode = input.access ?? prevWorker?.access ?? "write";
  const requestedLayout: LayoutMode = input.layout ?? config.defaultLayout;
  const startMinimized = input.visible !== undefined ? !input.visible : config.startMinimized;
  const keepOpen = input.keepOpen ?? config.keepOpen;
  const useWorktree = !host && Boolean(input.worktree);
  let requestedCwd = "";
  let repoRoot: string | null = null;
  if (host) {
    requestedCwd = input.cwd?.trim() ?? "";
  } else {
    const rawCwd = resolve(input.cwd ?? continuedWorktree?.path ?? process.cwd());
    requestedCwd = await realpath(rawCwd).catch(() => rawCwd);
    repoRoot = await findRepoRoot(requestedCwd);
  }

  if (!host && access === "write" && !useWorktree && repoRoot) {
    const conflict = activeWorkers.find(
      (w) => !w.host && w.access === "write" && !w.worktree && w.repoRoot === repoRoot,
    );
    if (conflict) {
      throw new Error(
        `Active write worker "${conflict.name}" is already modifying ${repoRoot}. Pass worktree: true for an isolated git worktree, or use access: "inspect" or "read".`,
      );
    }
  }

  const id = randomBytes(12).toString("hex");
  const name = sanitizeName(input.name, `${input.agent}-${id.slice(0, 6)}`);

  let effectiveCwd = requestedCwd;
  let worktreeInfo: WorktreeInfo | undefined;
  if (useWorktree) {
    if (!repoRoot) {
      throw new Error(`worktree: true requires a git repository (not found from ${requestedCwd})`);
    }
    const created = await createWorktree(repoRoot, requestedCwd, name, id);
    worktreeInfo = created.worktree;
    effectiveCwd = created.cwd;
  }

  const paths = workerPaths(id);
  await ensurePrivateDir(paths.turnsDir);
  await ensurePrivateDir(paths.sessionDir);

  const now = Date.now();
  const promptFile = paths.turnPrompt(1);
  await atomicWriteText(promptFile, task);
  await writeTurnPointer(id, {
    seq: 1,
    startedAt: now,
    promptFile,
    background: input.background === true,
  });

  const parentWorkerId = process.env.REX_AGENT_RUN_ID?.trim() || null;

  const initialRecord: WorkerRecord = {
    version: 1,
    id,
    name,
    agent: input.agent,
    lifecycle,
    access,
    layout: requestedLayout,
    startMinimized,
    keepOpen,
    model: input.model ?? null,
    effort: input.effort ?? null,
    cwd: effectiveCwd,
    repoRoot,
    parentSessionId,
    parentWindowId,
    parentBlockId,
    parentWorkerId,
    ...(host ? { host } : {}),
    depth,
    rex: null,
    ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
    ...(continuedWorktree ? { continuedWorktree } : {}),
    continueFrom: prevWorker?.id ?? null,
    status: "starting",
    turnSeq: 1,
    sessionId: prevWorker?.sessionId ?? null,
    transcriptPath: null,
    waiting: null,
    diagnostic: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };
  await writeWorker(initialRecord);

  let launched: WorkerRecord;
  try {
    const spec = await buildAdapterLaunch({
      localYolo: config.localYolo,
      workerId: id,
      name,
      agent: input.agent,
      lifecycle,
      access,
      prompt: task,
      promptFile,
      cwd: effectiveCwd,
      sessionDir: paths.sessionDir,
      depth,
      model: input.model ?? null,
      effort: input.effort ?? null,
      continueSessionId: prevWorker?.sessionId ?? null,
      rexAgentsBin: defaultRexAgentsBin(),
      suppressDoneNotifications: config.suppressDoneNotifications,
      remote: Boolean(host),
    });
    const { location, actualLayout } = await openWorkerPane({
      sessionId: targetSessionId,
      parentWindowId,
      parentBlockId,
      layout: requestedLayout,
      startMinimized,
      keepOpen,
      label: workerPaneLabel(name, input.agent, "working"),
      cwd: effectiveCwd,
      argv: spec.argv,
      host,
    });
    launched = {
      ...initialRecord,
      launchPolicy: spec.policy,
      rex: location,
      layout: actualLayout,
      status: "working",
      updatedAt: Date.now(),
    };
    await saveLaunchedWorker(launched);
  } catch (error) {
    let cleanedWorktree = worktreeInfo;
    if (cleanedWorktree) {
      cleanedWorktree = await finishWorktree(cleanedWorktree);
    }
    const failed: WorkerRecord = {
      ...initialRecord,
      ...(cleanedWorktree ? { worktree: cleanedWorktree } : {}),
      status: "failed",
      diagnostic: errorText(error),
      finishedAt: Date.now(),
      updatedAt: Date.now(),
    };
    await writeWorker(failed);
    throw error;
  }

  if (input.background) {
    return buildReport(launched, null);
  }

  const outcome = await waitForWorkerTurn(launched, 1, input.timeoutSeconds);
  return buildReport(outcome.worker, outcome.result);
}

async function requireWorker(query: string): Promise<WorkerRecord> {
  const workers = await listWorkers();
  const found = findWorker(workers, query);
  if (!found) throw new Error(`Unknown worker: ${query}`);
  return found;
}

export async function sendToWorker(
  query: string,
  message: string,
  options?: { wait?: boolean; timeoutSeconds?: number },
): Promise<TurnOutcomeReport> {
  const body = message.trim();
  if (!body) throw new Error("Message to worker must not be empty");

  const found = await requireWorker(query);
  const worker = await reconcileWorker(found);

  if (worker.status === "taken_over") {
    throw new Error(`Worker "${worker.name}" was taken over by the user`);
  }
  if (worker.status === "cancelled") {
    throw new Error(`Worker "${worker.name}" was cancelled`);
  }
  if (worker.lifecycle === "ephemeral" && isTerminalStatus(worker.status)) {
    throw new Error(
      `Ephemeral worker "${worker.name}" has already finished (${worker.status}); delegate a new worker with continueFrom instead`,
    );
  }

  const previousPointer = await readTurnPointer(worker.id);
  const nextSeq = worker.turnSeq + 1;
  const paths = workerPaths(worker.id);
  const promptFile = paths.turnPrompt(nextSeq);
  const now = Date.now();
  await atomicWriteText(promptFile, body);
  await writeTurnPointer(worker.id, {
    seq: nextSeq,
    startedAt: now,
    promptFile,
    background: options?.wait === false,
  });

  const rollback = async () => {
    if (previousPointer) {
      await writeTurnPointer(worker.id, previousPointer).catch(() => undefined);
    } else {
      await rm(paths.turnPointer, { force: true }).catch(() => undefined);
    }
    await writeWorker(worker).catch(() => undefined);
  };

  const obs = worker.rex
    ? await observeProcess(worker.rex)
    : { location: null, process: { state: "exited" as const, code: null } };

  let updated: WorkerRecord = {
    ...worker,
    rex: obs.location ?? worker.rex,
    turnSeq: nextSeq,
    status: "working",
    waiting: null,
    diagnostic: null,
    finishedAt: null,
    updatedAt: now,
  };

  const host = worker.host?.trim() || worker.rex?.host?.trim() || null;

  try {
    if (obs.location && obs.process.state === "live") {
      await writeWorker(updated);
      const adapter = ADAPTERS[worker.agent];
      if (!host && adapter.supportsNativeQueue && adapter.buildQueueArgv && worker.sessionId) {
        const binName = process.env[adapter.envBinKey]?.trim() || adapter.defaultBin;
        const binPath = await findExecutable(binName);
        const queueArgv = adapter.buildQueueArgv(worker.sessionId, body, binPath);
        const [cmd, ...args] = queueArgv;
        if (!cmd) throw new Error(`Adapter ${worker.agent} returned empty queue argv`);
        await execCommand(cmd, args, worker.cwd);
      } else {
        await terminalWrite(obs.location, `\x1b[200~${body}\x1b[201~\r`);
      }
    } else {
      const relaunchCwd =
        !host && worker.worktree?.removedAt
          ? (worker.repoRoot ?? worker.worktree.repository)
          : worker.cwd;
      const sessionId = host
        ? (worker.rex?.sessionId ?? (await ensureRemoteSession(host)))
        : (worker.parentSessionId ?? (await requireLocalRex()).sessionId);
      const config = await readConfig();
      const spec = await buildAdapterLaunch({
        localYolo: config.localYolo,
        workerId: worker.id,
        name: worker.name,
        agent: worker.agent,
        lifecycle: worker.lifecycle,
        access: worker.access,
        prompt: body,
        promptFile,
        cwd: relaunchCwd,
        sessionDir: paths.sessionDir,
        depth: worker.depth,
        model: worker.model,
        // Legacy persistent OpenCode workers created before variant encoding may lack a model.
        effort: worker.agent === "opencode" && !worker.model?.trim() ? null : worker.effort,
        continueSessionId: worker.sessionId,
        rexAgentsBin: defaultRexAgentsBin(),
        suppressDoneNotifications: config.suppressDoneNotifications,
        remote: Boolean(host),
      });
      const { location, actualLayout } = await openWorkerPane({
        sessionId,
        parentWindowId: host ? null : worker.parentWindowId,
        parentBlockId: host ? null : worker.parentBlockId,
        layout: worker.layout,
        startMinimized: worker.startMinimized,
        keepOpen: worker.keepOpen,
        label: workerPaneLabel(worker.name, worker.agent, "working"),
        cwd: relaunchCwd,
        argv: spec.argv,
        host,
      });
      updated = {
        ...updated,
        launchPolicy: spec.policy,
        cwd: relaunchCwd,
        rex: location,
        layout: actualLayout,
        updatedAt: Date.now(),
      };
      await saveLaunchedWorker(updated);
    }
  } catch (error) {
    await rollback();
    throw error;
  }

  if (options?.wait === false) {
    return buildReport(updated, null);
  }

  const outcome = await waitForWorkerTurn(updated, nextSeq, options?.timeoutSeconds);
  return buildReport(outcome.worker, outcome.result);
}

export async function waitForWorkers(
  queries: readonly string[],
  options?: { timeoutSeconds?: number },
): Promise<TurnOutcomeReport[]> {
  if (queries.length === 0) return [];
  const all = await listWorkers();
  const targets = queries.map((q) => {
    const found = findWorker(all, q);
    if (!found) throw new Error(`Unknown worker: ${q}`);
    return found;
  });

  // Reserve the entire batch: a fast worker can finish long before its peers.
  const token = randomBytes(8).toString("hex");
  const claims = targets.map((w) => workerPaths(w.id).waitClaim(w.turnSeq, token));
  try {
    for (const path of claims) await atomicWriteText(path, "");
    const outcomes = await Promise.all(
      targets.map((w) => waitForWorkerTurn(w, w.turnSeq, options?.timeoutSeconds)),
    );
    const reports = outcomes.map(({ worker, result }) => buildReport(worker, result));
    for (const [index, { worker, result }] of reports.entries()) {
      // A timeout or a missing answer must not consume a future result.
      if (result) await atomicWriteText(workerPaths(worker.id).collected(result.seq), "wait\n");
      else if (worker.status === "failed" && targets[index]?.turnSeq === worker.turnSeq)
        await atomicWriteText(workerPaths(worker.id).collected(worker.turnSeq), "wait\n");
    }
    return reports;
  } finally {
    await Promise.all(claims.map((path) => rm(path, { force: true })));
  }
}

export async function settleBackgroundTurn(
  workerId: string,
  targetSeq: number,
  refresh = false,
): Promise<TurnOutcomeReport | null> {
  const fresh = await readWorkerOrNull(workerId);
  if (!fresh || fresh.turnSeq !== targetSeq || fresh.status === "starting") return null;
  const result = await readTurnResult(fresh.id, targetSeq);
  if (!result && !refresh && !isTerminalStatus(fresh.status)) return null;
  const reconciled = await reconcileWorker(fresh);
  if (!result && !isTerminalStatus(reconciled.status) && reconciled.status !== "idle") return null;
  return buildReport(reconciled, result ?? (await readTurnResult(fresh.id, targetSeq)));
}

export async function listSessionWorkers(options?: {
  sessionId?: string | null;
  includeTerminal?: boolean;
  stored?: boolean;
}): Promise<WorkerRecord[]> {
  const all = await listWorkers();
  const reconciled = options?.stored ? all : await Promise.all(all.map((w) => reconcileWorker(w)));
  return reconciled.filter((rec) => {
    if (
      options?.sessionId &&
      rec.parentSessionId !== options.sessionId &&
      rec.rex?.sessionId !== options.sessionId
    ) {
      return false;
    }
    if (options?.includeTerminal === false && isTerminalStatus(rec.status)) {
      return false;
    }
    return true;
  });
}

export async function inspectWorker(
  query: string,
  options?: { lines?: number },
): Promise<WorkerInspection> {
  const found = await requireWorker(query);
  const worker = await reconcileWorker(found);
  const tail = worker.rex ? await screenTail(worker.rex, options?.lines ?? 40) : null;
  let latestResult = await readTurnResult(worker.id, worker.turnSeq);
  if (!latestResult && worker.turnSeq > 1) {
    latestResult = await readTurnResult(worker.id, worker.turnSeq - 1);
  }
  let diffStat = worker.worktree?.diffStat ?? null;
  if (worker.worktree && !worker.worktree.removedAt) {
    const fresh = await summarizeWorktree(worker.worktree).catch(() => "");
    if (fresh) diffStat = fresh;
  }
  return { worker, screenTail: tail, latestResult, diffStat };
}

async function stopWorker(query: string, mode: "cancel" | "close"): Promise<WorkerRecord> {
  const found = await requireWorker(query);
  const worker = await reconcileWorker(found);
  if (await isTakenOver(worker.id)) {
    throw new Error(`Worker "${worker.name}" was taken over by the user`);
  }

  await terminateWorkerProcess(worker);
  if (worker.rex && !worker.host && !worker.rex.host) {
    await closeBlock(worker.rex).catch(() => undefined);
  }
  let worktree = worker.worktree;
  if (worktree && !worktree.removedAt) {
    worktree = await finishWorktree(worktree);
  }
  const now = Date.now();
  const status: WorkerStatus =
    mode === "cancel"
      ? "cancelled"
      : worker.status === "failed" || worker.status === "cancelled"
        ? worker.status
        : "completed";
  const updated: WorkerRecord = {
    ...worker,
    ...(worktree ? { worktree } : {}),
    status,
    rex: null,
    waiting: null,
    finishedAt: mode === "cancel" ? now : (worker.finishedAt ?? now),
    updatedAt: now,
  };
  await writeWorker(updated);
  return updated;
}

export function cancelWorker(query: string): Promise<WorkerRecord> {
  return stopWorker(query, "cancel");
}

export function closeWorker(query: string): Promise<WorkerRecord> {
  return stopWorker(query, "close");
}

export async function takeoverWorker(
  query: string,
): Promise<{ worker: WorkerRecord; status: "claimed" | "already" }> {
  const found = await requireWorker(query);
  const status = await markTakenOver(found.id);
  const now = Date.now();
  const updated: WorkerRecord = {
    ...found,
    status: "taken_over",
    waiting: null,
    finishedAt: found.finishedAt ?? now,
    updatedAt: now,
  };
  await writeWorker(updated);
  if (updated.rex) {
    await setBlockLabel(
      updated.rex.sessionId,
      updated.rex.blockId,
      workerPaneLabel(updated.name, updated.agent, "taken_over"),
      updated.rex.host ?? updated.host,
    );
    await focusBlock(updated.rex).catch(() => undefined);
  }
  return { worker: updated, status };
}

export async function changeWorkerLayout(
  query: string,
  layout: LayoutMode,
  options?: { focus?: boolean },
): Promise<WorkerRecord> {
  const found = await requireWorker(query);
  const { location, layout: actualLayout } = await switchWorkerLayout(found, layout, options);
  const fresh = await readWorker(found.id);
  const updated: WorkerRecord = {
    ...fresh,
    rex: location,
    layout: actualLayout,
    updatedAt: Date.now(),
  };
  await writeWorker(updated);
  return updated;
}
