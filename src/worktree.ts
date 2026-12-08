import { execFile } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { WorktreeInfo } from "./types.ts";

const DIFF_STAT_CAP = 4_000;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args[0]}: ${stderr.trim() || error.message}`));
        else resolvePromise(stdout.trim());
      },
    );
  });
}

export async function findRepoRoot(cwd: string): Promise<string | null> {
  try {
    const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
    return top ? await realpath(top) : null;
  } catch {
    return null;
  }
}

async function mainRepoRoot(repoRoot: string): Promise<string> {
  try {
    const common = await git(repoRoot, ["rev-parse", "--git-common-dir"]);
    const commonAbs = await realpath(resolve(repoRoot, common));
    return basename(commonAbs) === ".git" ? dirname(commonAbs) : repoRoot;
  } catch {
    return repoRoot;
  }
}

function worktreeContainer(mainRoot: string): string {
  return join(dirname(mainRoot), `${basename(mainRoot)}.worktrees`);
}

function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "worker"
  );
}

function capStat(text: string): string {
  if (text.length <= DIFF_STAT_CAP) return text;
  return `${text.slice(0, DIFF_STAT_CAP)}\n… (truncated)`;
}

export async function createWorktree(
  repoRoot: string,
  cwd: string,
  label: string,
  id: string,
): Promise<{ worktree: WorktreeInfo; cwd: string }> {
  const mainRoot = await mainRepoRoot(repoRoot);
  const name = `${slug(label)}-${id.slice(0, 8)}`;
  const container = worktreeContainer(mainRoot);
  const path = join(container, name);
  const branch = `rex-agent/${name}`;
  let base: string;
  try {
    base = await git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new Error(
      `worktree: true requires at least one commit in ${repoRoot} (HEAD is unborn; create an initial commit first)`,
    );
  }
  await mkdir(container, { recursive: true });
  await git(repoRoot, ["worktree", "add", "-q", "-b", branch, path, base]);
  const rel = relative(repoRoot, cwd);
  const desiredCwd = rel ? join(path, rel) : path;
  const desiredStat = await stat(desiredCwd).catch(() => null);
  const effectiveCwd = desiredStat?.isDirectory() ? desiredCwd : path;
  const cwdNote = desiredStat?.isDirectory()
    ? undefined
    : `Requested subdirectory "${rel}" is absent at HEAD; started at worktree root`;
  return {
    worktree: { path, branch, base, repository: mainRoot, ...(cwdNote ? { cwdNote } : {}) },
    cwd: effectiveCwd,
  };
}

export async function summarizeWorktree(worktree: WorktreeInfo): Promise<string> {
  const dirty = await git(worktree.path, ["status", "--porcelain", "--untracked-files=all"]).catch(
    () => "",
  );
  const trackedStat = await git(worktree.path, ["diff", "--stat", worktree.base]).catch(() => "");
  const rawStat = [trackedStat, dirty].filter(Boolean).join("\n");
  return rawStat ? capStat(rawStat) : "";
}

export async function finishWorktree(worktree: WorktreeInfo): Promise<WorktreeInfo> {
  try {
    const dirty = await git(worktree.path, ["status", "--porcelain", "--untracked-files=all"]);
    const tip = await git(worktree.path, ["rev-parse", "HEAD"]);
    const shortTip = tip.slice(0, 12);
    const currentBranch = await git(worktree.path, ["branch", "--show-current"]).catch(() => "");
    const isDetached = !currentBranch;
    const branchLabel = isDetached ? `detached@${shortTip}` : currentBranch;
    const diffStat = await summarizeWorktree(worktree);

    if (dirty) {
      return {
        ...worktree,
        branch: branchLabel,
        ...(diffStat ? { diffStat } : {}),
        keptReason: isDetached
          ? `uncommitted changes (detached HEAD at ${shortTip})`
          : "uncommitted changes",
      };
    }

    const isHeldElsewhere = async (commit: string, exclude: string[]) => {
      if (commit === worktree.base) return true;
      const holders = (
        await git(worktree.repository, [
          "for-each-ref",
          "--format=%(refname)",
          "--contains",
          commit,
          "refs/heads",
        ])
      )
        .split("\n")
        .filter((ref) => ref && !exclude.includes(ref));
      return holders.length > 0;
    };

    const headExcludes = isDetached
      ? [`refs/heads/${worktree.branch}`]
      : [`refs/heads/${worktree.branch}`, `refs/heads/${currentBranch}`];
    if (!(await isHeldElsewhere(tip, headExcludes))) {
      return {
        ...worktree,
        branch: branchLabel,
        ...(diffStat ? { diffStat } : {}),
        keptReason: isDetached
          ? `unmerged commits on detached HEAD (${shortTip})`
          : currentBranch !== worktree.branch
            ? `unmerged commits on branch ${currentBranch}`
            : "unmerged commits on branch",
      };
    }

    const origTip = await git(worktree.repository, [
      "rev-parse",
      "--verify",
      `refs/heads/${worktree.branch}`,
    ]).catch(() => "");
    if (origTip && !(await isHeldElsewhere(origTip, [`refs/heads/${worktree.branch}`]))) {
      const branchStat = await git(worktree.repository, [
        "diff",
        "--stat",
        `${worktree.base}..refs/heads/${worktree.branch}`,
      ]).catch(() => "");
      const origDiffStat = branchStat ? capStat(branchStat) : diffStat;
      return {
        ...worktree,
        branch: worktree.branch,
        ...(origDiffStat ? { diffStat: origDiffStat } : {}),
        keptReason: `unmerged commits on branch ${worktree.branch}`,
      };
    }

    await git(worktree.repository, ["worktree", "remove", worktree.path]);
    await git(worktree.repository, ["branch", "-D", worktree.branch]).catch(() => undefined);
    return { ...worktree, branch: currentBranch || worktree.branch, removedAt: Date.now() };
  } catch (error) {
    return {
      ...worktree,
      keptReason: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface ListedWorktree {
  path: string;
  branch: string;
  dirty: boolean;
}

export async function listWorktrees(repoRoot: string): Promise<ListedWorktree[]> {
  const mainRoot = await mainRepoRoot(repoRoot);
  const container = `${worktreeContainer(mainRoot)}/`;
  const raw = await git(mainRoot, ["worktree", "list", "--porcelain"]);
  const entries: ListedWorktree[] = [];
  let path = "";
  let branch = "";
  const flush = async () => {
    if (path && (branch.startsWith("rex-agent/") || path.startsWith(container))) {
      const status = await git(path, ["status", "--porcelain", "--untracked-files=all"]).catch(
        () => "",
      );
      entries.push({ path, branch: branch || "(detached)", dirty: status.length > 0 });
    }
    path = "";
    branch = "";
  };
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      await flush();
    } else if (line.startsWith("worktree ")) {
      path = line.slice("worktree ".length);
    } else if (line.startsWith("branch refs/heads/")) {
      branch = line.slice("branch refs/heads/".length);
    }
  }
  await flush();
  return entries;
}

export async function removeWorktree(
  repoRoot: string,
  path: string,
  branch: string,
  force = false,
): Promise<void> {
  const mainRoot = await mainRepoRoot(repoRoot);
  await git(mainRoot, ["worktree", "remove", ...(force ? ["--force"] : []), path]);
  if (branch && branch !== "(detached)") {
    await git(mainRoot, ["branch", "-d", branch]).catch(() => undefined);
  }
}
