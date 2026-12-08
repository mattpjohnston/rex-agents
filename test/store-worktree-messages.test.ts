import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatMessages, readAgentInbox, sendAgentMessage } from "../src/messages.ts";
import {
  cleanupOldWorkers,
  isTakenOver,
  listWorkers,
  markTakenOver,
  readConfig,
  readTurnResult,
  readWorker,
  workerPaths,
  writeTurnResultOnce,
  writeWorker,
} from "../src/store.ts";
import type { TurnResult, WorkerRecord } from "../src/types.ts";
import {
  createWorktree,
  findRepoRoot,
  finishWorktree,
  listWorktrees,
  removeWorktree,
  summarizeWorktree,
} from "../src/worktree.ts";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(stdout.trim());
    });
  });
}

async function initGitRepo(dir: string, withCommit = true): Promise<void> {
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test User"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  if (withCommit) {
    await writeFile(join(dir, "README.md"), "hello\n", "utf8");
    await git(dir, ["add", "README.md"]);
    await git(dir, ["commit", "-q", "-m", "init"]);
  }
}

function makeWorkerRecord(id: string, overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  const now = Date.now();
  return {
    version: 1,
    id,
    name: "test-worker",
    agent: "claude",
    lifecycle: "ephemeral",
    access: "write",
    layout: "drawer",
    startMinimized: true,
    keepOpen: false,
    model: null,
    effort: null,
    cwd: "/tmp",
    repoRoot: null,
    parentSessionId: "sess-1",
    parentWindowId: "win-1",
    parentBlockId: "blk-1",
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

describe("store, worktree, and messages", () => {
  let rootDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "rex-agents-swm-"));
    savedEnv.REX_AGENTS_STATE_DIR = process.env.REX_AGENTS_STATE_DIR;
    savedEnv.REX_AGENTS_CONFIG = process.env.REX_AGENTS_CONFIG;
    process.env.REX_AGENTS_STATE_DIR = join(rootDir, "state");
    process.env.REX_AGENTS_CONFIG = join(rootDir, "config.json");
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(rootDir, { recursive: true, force: true });
  });

  it("persists workers, enforces write-once turn results, tracks takeover, and cleans old workers", async () => {
    const cfgDefault = await readConfig();
    expect(cfgDefault.maxConcurrent).toBe(6);
    expect(cfgDefault.defaultLayout).toBe("drawer");

    await writeFile(
      join(rootDir, "config.json"),
      JSON.stringify({ maxConcurrent: 3, defaultLayout: "split" }),
      "utf8",
    );
    const cfgCustom = await readConfig();
    expect(cfgCustom.maxConcurrent).toBe(3);
    expect(cfgCustom.defaultLayout).toBe("split");

    const id1 = "aabbccddeeff001122334455";
    const id2 = "11223344556677889900aabb";
    const oldTime = Date.now() - 40 * 86_400_000;
    await writeWorker(makeWorkerRecord(id1, { name: "live", status: "working" }));
    await writeWorker(
      makeWorkerRecord(id2, {
        name: "stale",
        status: "completed",
        createdAt: oldTime,
        updatedAt: oldTime,
        finishedAt: oldTime,
      }),
    );

    const listed = await listWorkers();
    expect(listed.map((w) => w.id)).toEqual([id1, id2]);
    expect((await readWorker(id1)).name).toBe("live");

    const result: TurnResult = {
      version: 1,
      workerId: id1,
      seq: 1,
      outcome: "completed",
      assistantText: "done",
      reason: null,
      sessionId: "s-1",
      transcriptPath: null,
      finishedAt: Date.now(),
    };
    expect(await writeTurnResultOnce(result)).toBe(true);
    expect(await writeTurnResultOnce({ ...result, assistantText: "overwrite" })).toBe(false);
    expect((await readTurnResult(id1, 1))?.assistantText).toBe("done");

    expect(await isTakenOver(id1)).toBe(false);
    expect(await markTakenOver(id1)).toBe("claimed");
    expect(await markTakenOver(id1)).toBe("already");
    expect(await isTakenOver(id1)).toBe(true);

    await cleanupOldWorkers(30);
    const afterCleanup = await listWorkers();
    expect(afterCleanup.map((w) => w.id)).toEqual([id1]);
    await expect(stat(workerPaths(id2).dir)).rejects.toThrow();
  });

  it("creates, summarizes, cleans up clean worktrees, and preserves dirty or committed worktrees", async () => {
    const emptyRepo = join(rootDir, "unborn-repo");
    await mkdtemp(join(rootDir, "pad-"));
    const repo = join(rootDir, "repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(emptyRepo, { recursive: true });
    await mkdir(repo, { recursive: true });
    await initGitRepo(emptyRepo, false);
    await initGitRepo(repo, true);

    await expect(createWorktree(emptyRepo, emptyRepo, "test", "aabbccddeeff")).rejects.toThrow(
      /unborn/i,
    );

    const detected = await findRepoRoot(repo);
    expect(detected).toBeTruthy();

    // 1. Clean worktree is removed on finishWorktree.
    const clean = await createWorktree(repo, repo, "clean-worker", "001122334455");
    expect((await listWorktrees(repo)).length).toBe(1);
    const cleanDone = await finishWorktree(clean.worktree);
    expect(cleanDone.removedAt).toBeTypeOf("number");
    expect(cleanDone.keptReason).toBeUndefined();
    await expect(stat(clean.worktree.path)).rejects.toThrow();

    // 2. Dirty worktree is preserved with diffStat and keptReason.
    const dirty = await createWorktree(repo, repo, "dirty-worker", "112233445566");
    await writeFile(join(dirty.cwd, "notes.txt"), "draft change\n", "utf8");
    const midSummary = await summarizeWorktree(dirty.worktree);
    expect(midSummary).toContain("notes.txt");
    const dirtyDone = await finishWorktree(dirty.worktree);
    expect(dirtyDone.removedAt).toBeUndefined();
    expect(dirtyDone.keptReason).toContain("uncommitted changes");
    expect(dirtyDone.diffStat).toContain("notes.txt");

    // 3. Committed unmerged worktree is preserved.
    const committed = await createWorktree(repo, repo, "commit-worker", "223344556677");
    await writeFile(join(committed.cwd, "feature.ts"), "export const x = 1;\n", "utf8");
    await git(committed.cwd, ["add", "feature.ts"]);
    await git(committed.cwd, ["commit", "-q", "-m", "add feature"]);
    const committedDone = await finishWorktree(committed.worktree);
    expect(committedDone.removedAt).toBeUndefined();
    expect(committedDone.keptReason).toContain("unmerged commits");
    expect(committedDone.diffStat).toContain("feature.ts");

    const remaining = await listWorktrees(repo);
    expect(remaining.length).toBe(2);

    // Explicit cleanup via removeWorktree.
    await removeWorktree(repo, dirty.worktree.path, dirty.worktree.branch, true);
    await removeWorktree(repo, committed.worktree.path, committed.worktree.branch, true);
    expect((await listWorktrees(repo)).length).toBe(0);
  });

  it("delivers direct and broadcast messages with session filtering and cursor tracking", async () => {
    const m1 = await sendAgentMessage({
      from: "worker-a",
      to: "coordinator",
      body: "found bug in auth",
      sessionId: "sess-1",
    });
    const m2 = await sendAgentMessage({
      from: "worker-b",
      to: "all",
      body: "tests green",
      sessionId: "sess-1",
    });
    await sendAgentMessage({
      from: "coordinator",
      to: "all",
      body: "self broadcast should be filtered",
      sessionId: "sess-1",
    });
    await sendAgentMessage({
      from: "other-session-agent",
      to: "coordinator",
      body: "wrong session",
      sessionId: "sess-2",
    });
    const mGlobal = await sendAgentMessage({
      from: "global-bot",
      to: "coordinator",
      body: "global alert",
      sessionId: null,
    });

    // Peek without advancing cursor.
    const peek = await readAgentInbox({
      reader: "coordinator",
      sessionId: "sess-1",
      markRead: false,
    });
    expect(peek.map((m) => m.id)).toEqual([m1.id, m2.id, mGlobal.id]);

    // Read and advance cursor.
    const firstRead = await readAgentInbox({
      reader: "coordinator",
      sessionId: "sess-1",
    });
    expect(firstRead.map((m) => m.id)).toEqual([m1.id, m2.id, mGlobal.id]);
    expect(formatMessages(firstRead)).toContain("worker-a -> coordinator: found bug in auth");

    // Subsequent read returns empty.
    const emptyRead = await readAgentInbox({
      reader: "coordinator",
      sessionId: "sess-1",
    });
    expect(emptyRead).toEqual([]);

    // New message arrives immediately (same ms handled monotonically).
    const mNext = await sendAgentMessage({
      from: "worker-a",
      to: "coordinator",
      body: "follow-up",
      sessionId: "sess-1",
    });
    const nextRead = await readAgentInbox({
      reader: "coordinator",
      sessionId: "sess-1",
    });
    expect(nextRead.map((m) => m.id)).toEqual([mNext.id]);

    // includeAll ignores cursor.
    const allRead = await readAgentInbox({
      reader: "coordinator",
      sessionId: "sess-1",
      includeAll: true,
      markRead: false,
    });
    expect(allRead.map((m) => m.id)).toEqual([m1.id, m2.id, mGlobal.id, mNext.id]);
  });
});
