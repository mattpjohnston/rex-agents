import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMAND_USAGE,
  main,
  readPrompt,
  resolvePromptSource,
  type CliDeps,
  type CliIO,
  type CommandName,
} from "../src/cli.ts";
import type { TurnResult, WorkerRecord } from "../src/types.ts";
import { PACKAGE_VERSION } from "../src/version.ts";

const BIN_PATH = fileURLToPath(new URL("../bin/rex-agents.mjs", import.meta.url));
const PACKAGE_JSON_PATH = fileURLToPath(new URL("../package.json", import.meta.url));

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  const now = 1_700_000_000_000;
  return {
    version: 1,
    id: "abcdef0123456789",
    name: "backend",
    agent: "codex",
    lifecycle: "ephemeral",
    access: "write",
    layout: "drawer",
    startMinimized: true,
    keepOpen: false,
    model: null,
    effort: null,
    cwd: "/tmp/repo",
    repoRoot: "/tmp/repo",
    parentSessionId: "session:1",
    parentWindowId: "window:1",
    parentBlockId: "block:parent",
    parentWorkerId: null,
    depth: 1,
    rex: {
      sessionId: "session:1",
      windowId: "window:1",
      blockId: "block:worker",
      layerId: "layer:1",
    },
    continueFrom: null,
    status: "idle",
    turnSeq: 1,
    sessionId: "cli-sess-1",
    transcriptPath: null,
    waiting: null,
    diagnostic: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

function makeTurnResult(overrides: Partial<TurnResult> = {}): TurnResult {
  return {
    version: 1,
    workerId: "abcdef0123456789",
    seq: 1,
    outcome: "completed",
    assistantText: "All checks passed.",
    reason: null,
    sessionId: "cli-sess-1",
    transcriptPath: null,
    finishedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function createMemoryIO(overrides: Partial<CliIO> = {}): {
  io: CliIO;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const io: CliIO = {
    stdinIsTTY: true,
    readStdin: async () => "",
    readFile: async (path) => {
      throw new Error(`Unexpected readFile(${path})`);
    },
    writeStdout: (text) => {
      out += text;
    },
    writeStderr: (text) => {
      err += text;
    },
    ...overrides,
  };
  return {
    io,
    stdout: () => out,
    stderr: () => err,
  };
}

function runBin(
  args: readonly string[],
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN_PATH, ...args],
      { encoding: "utf8" },
      (error, stdout, stderr) => {
        const code =
          error && typeof error === "object" && "code" in error && typeof error.code === "number"
            ? error.code
            : error
              ? 1
              : 0;
        resolve({ code, stdout, stderr });
      },
    );
    if (stdinText !== undefined) {
      child.stdin?.end(stdinText);
    } else {
      child.stdin?.end();
    }
  });
}

describe("prompt boundary helpers", () => {
  const usageError = "Usage: rex-agents run <agent> [--file <path> | --stdin | <task...>]";

  it("resolves inline, file, --file -, --stdin, and piped non-TTY stdin", () => {
    expect(
      resolvePromptSource({
        inlineText: "Review diff",
        stdinFlag: false,
        stdinIsTTY: true,
        usageError,
      }),
    ).toEqual({ kind: "inline", text: "Review diff" });

    expect(
      resolvePromptSource({
        inlineText: "",
        file: "/tmp/prompt.md",
        stdinFlag: false,
        stdinIsTTY: true,
        usageError,
      }),
    ).toEqual({ kind: "file", path: "/tmp/prompt.md" });

    expect(
      resolvePromptSource({
        inlineText: "",
        file: "-",
        stdinFlag: false,
        stdinIsTTY: true,
        usageError,
      }),
    ).toEqual({ kind: "stdin" });

    expect(
      resolvePromptSource({
        inlineText: "",
        stdinFlag: true,
        stdinIsTTY: true,
        usageError,
      }),
    ).toEqual({ kind: "stdin" });

    expect(
      resolvePromptSource({
        inlineText: "",
        stdinFlag: false,
        stdinIsTTY: false,
        usageError,
      }),
    ).toEqual({ kind: "stdin" });
  });

  it("rejects conflicting prompt sources and missing prompts", () => {
    expect(() =>
      resolvePromptSource({
        inlineText: "hello",
        file: "a.txt",
        stdinFlag: false,
        stdinIsTTY: true,
        usageError,
      }),
    ).toThrow(/Cannot combine --file with inline/);

    expect(() =>
      resolvePromptSource({
        inlineText: "hello",
        stdinFlag: true,
        stdinIsTTY: true,
        usageError,
      }),
    ).toThrow(/Cannot combine --stdin with inline/);

    expect(() =>
      resolvePromptSource({
        inlineText: "",
        file: "a.txt",
        stdinFlag: true,
        stdinIsTTY: true,
        usageError,
      }),
    ).toThrow(/Cannot combine --file with --stdin/);

    expect(() =>
      resolvePromptSource({
        inlineText: "",
        file: "-",
        stdinFlag: true,
        stdinIsTTY: true,
        usageError,
      }),
    ).toThrow(/Cannot combine --file with --stdin/);

    expect(() =>
      resolvePromptSource({
        inlineText: "",
        file: "   ",
        stdinFlag: false,
        stdinIsTTY: true,
        usageError,
      }),
    ).toThrow(/Missing file path for --file/);

    expect(() =>
      resolvePromptSource({
        inlineText: "",
        stdinFlag: false,
        stdinIsTTY: true,
        usageError,
      }),
    ).toThrow(usageError);
  });

  it("reads prompts preserving internal multi-line formatting and rejects whitespace-only", async () => {
    const multiLine = 'Line 1\n  indented `$HOME` and "quotes"\n\nLine 4\n';
    const { io } = createMemoryIO({
      readFile: async () => multiLine,
      readStdin: async () => multiLine,
    });

    const expected = 'Line 1\n  indented `$HOME` and "quotes"\n\nLine 4';
    expect(await readPrompt({ kind: "inline", text: multiLine }, io, usageError)).toBe(expected);
    expect(await readPrompt({ kind: "file", path: "p.md" }, io, usageError)).toBe(expected);
    expect(await readPrompt({ kind: "stdin" }, io, usageError)).toBe(expected);

    const emptyIO = createMemoryIO({
      readFile: async () => "   \n\t  \n",
      readStdin: async () => "   \n",
    }).io;
    await expect(
      readPrompt({ kind: "inline", text: "  \n " }, emptyIO, usageError),
    ).rejects.toThrow(/Prompt must not be empty/);
    await expect(readPrompt({ kind: "file", path: "e.md" }, emptyIO, usageError)).rejects.toThrow(
      /Prompt must not be empty/,
    );
    await expect(readPrompt({ kind: "stdin" }, emptyIO, usageError)).rejects.toThrow(
      /Prompt must not be empty/,
    );
  });
});

describe("CLI prompt input for run and send", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("supports inline, piped stdin, --stdin, --file <path>, and --file - for run", async () => {
    const receivedTasks: string[] = [];
    const worker = makeWorker();
    const deps: Partial<CliDeps> = {
      delegateWorker: async (input) => {
        receivedTasks.push(input.task);
        return { worker, result: makeTurnResult(), formatted: `ran:${input.task}` };
      },
    };

    const inlineMem = createMemoryIO({ stdinIsTTY: true });
    await main(["run", "codex", "Fix", "the", "race"], { deps, io: inlineMem.io });
    expect(inlineMem.stdout()).toBe("ran:Fix the race\n");

    const pipedPrompt = "Line one\n  Line two with `$VAR` and 'quotes'\n";
    const pipedMem = createMemoryIO({
      stdinIsTTY: false,
      readStdin: async () => pipedPrompt,
    });
    await main(["run", "codex", "--access", "read"], { deps, io: pipedMem.io });

    const explicitStdinMem = createMemoryIO({
      stdinIsTTY: true,
      readStdin: async () => "Explicit stdin task\n",
    });
    await main(["run", "codex", "--stdin"], { deps, io: explicitStdinMem.io });

    const dir = await mkdtemp(join(tmpdir(), "rex-agents-cli-"));
    tempDirs.push(dir);
    const promptPath = join(dir, "prompt.md");
    await writeFile(promptPath, "File line 1\n\n  File line 3\n", "utf8");
    let fileStdout = "";
    await main(["run", "codex", "--file", promptPath], {
      deps,
      io: {
        stdinIsTTY: true,
        writeStdout: (text) => {
          fileStdout += text;
        },
      },
    });
    expect(fileStdout).toContain("File line 1");

    const dashMem = createMemoryIO({
      stdinIsTTY: true,
      readStdin: async () => "From dash file\n",
    });
    await main(["run", "codex", "--file", "-"], { deps, io: dashMem.io });

    expect(receivedTasks).toEqual([
      "Fix the race",
      "Line one\n  Line two with `$VAR` and 'quotes'",
      "Explicit stdin task",
      "File line 1\n\n  File line 3",
      "From dash file",
    ]);
  });

  it("supports inline, piped stdin, --stdin, --file <path>, and --file - for send", async () => {
    const receivedMessages: string[] = [];
    const worker = makeWorker();
    const deps: Partial<CliDeps> = {
      sendToWorker: async (_worker, message) => {
        receivedMessages.push(message);
        return { worker, result: makeTurnResult(), formatted: `sent:${message}` };
      },
    };

    const inlineMem = createMemoryIO({ stdinIsTTY: true });
    await main(["send", "backend", "Continue", "now"], { deps, io: inlineMem.io });
    expect(inlineMem.stdout()).toBe("sent:Continue now\n");

    const pipedMem = createMemoryIO({
      stdinIsTTY: false,
      readStdin: async () => "Follow-up 1\n  Follow-up 2\n",
    });
    await main(["send", "backend"], { deps, io: pipedMem.io });

    const stdinFlagMem = createMemoryIO({
      stdinIsTTY: true,
      readStdin: async () => "From --stdin",
    });
    await main(["send", "backend", "--stdin"], { deps, io: stdinFlagMem.io });

    const fileMem = createMemoryIO({
      stdinIsTTY: true,
      readFile: async (path) => `content from ${path}\nsecond line`,
    });
    await main(["send", "backend", "--file", "/tmp/msg.txt"], { deps, io: fileMem.io });

    const dashMem = createMemoryIO({
      stdinIsTTY: true,
      readStdin: async () => "From --file -",
    });
    await main(["send", "backend", "--file", "-"], { deps, io: dashMem.io });

    expect(receivedMessages).toEqual([
      "Continue now",
      "Follow-up 1\n  Follow-up 2",
      "From --stdin",
      "content from /tmp/msg.txt\nsecond line",
      "From --file -",
    ]);
  });

  it("rejects conflicting sources and empty prompts on run and send", async () => {
    const { io } = createMemoryIO({
      stdinIsTTY: false,
      readStdin: async () => "   \n",
      readFile: async () => " \t ",
    });

    await expect(main(["run", "codex", "--file", "a.txt", "inline"], { io })).rejects.toThrow(
      /Cannot combine --file with inline/,
    );
    await expect(main(["run", "codex", "--stdin", "inline"], { io })).rejects.toThrow(
      /Cannot combine --stdin with inline/,
    );
    await expect(main(["run", "codex", "--file", "a.txt", "--stdin"], { io })).rejects.toThrow(
      /Cannot combine --file with --stdin/,
    );
    await expect(main(["run", "codex"], { io })).rejects.toThrow(/Prompt must not be empty/);
    await expect(main(["run", "codex", "--file", "empty.txt"], { io })).rejects.toThrow(
      /Prompt must not be empty/,
    );

    await expect(main(["send", "backend", "--file", "a.txt", "inline"], { io })).rejects.toThrow(
      /Cannot combine --file with inline/,
    );
    await expect(main(["send", "backend", "--stdin", "inline"], { io })).rejects.toThrow(
      /Cannot combine --stdin with inline/,
    );
    await expect(main(["send", "backend", "--file", "a.txt", "--stdin"], { io })).rejects.toThrow(
      /Cannot combine --file with --stdin/,
    );
    await expect(main(["send", "backend"], { io })).rejects.toThrow(/Prompt must not be empty/);
  });

  it("treats --help after -- as prompt text rather than help flag", async () => {
    let capturedTask = "";
    const { io } = createMemoryIO();
    await main(["run", "codex", "--", "--help"], {
      io,
      deps: {
        delegateWorker: async (input) => {
          capturedTask = input.task;
          return { worker: makeWorker(), result: makeTurnResult(), formatted: "ok" };
        },
      },
    });
    expect(capturedTask).toBe("--help");
  });
});

describe("CLI help and version", () => {
  it("prints top-level help and package version", async () => {
    const pkg = JSON.parse(await readFile(PACKAGE_JSON_PATH, "utf8")) as { version: string };
    expect(PACKAGE_VERSION).toBe(pkg.version);

    for (const argv of [[], ["--help"], ["-h"], ["help"]]) {
      const mem = createMemoryIO();
      await main(argv, { io: mem.io });
      expect(mem.stdout()).toContain("Usage: rex-agents <command> [options]");
      expect(mem.stdout()).toContain("--file <path>");
      expect(mem.stdout()).toContain("--version");
    }

    for (const argv of [["--version"], ["-V"]]) {
      const mem = createMemoryIO();
      await main(argv, { io: mem.io });
      expect(mem.stdout()).toBe(`${PACKAGE_VERSION}\n`);
    }
  });

  it("supports --help, -h, and help <command> for every subcommand", async () => {
    const commands = Object.keys(COMMAND_USAGE) as CommandName[];
    expect(commands).toContain("run");
    expect(commands).toContain("send");
    expect(commands).toContain("mcp");
    expect(commands).toContain("hook");

    const throwingDeps: Partial<CliDeps> = {
      runMcpServer: async () => {
        throw new Error("should not run mcp");
      },
      delegateWorker: async () => {
        throw new Error("should not delegate");
      },
      handleStopHook: async () => {
        throw new Error("should not run hook");
      },
    };

    for (const cmd of commands) {
      for (const argv of [
        [cmd, "--help"],
        [cmd, "-h"],
        ["help", cmd],
      ]) {
        const mem = createMemoryIO();
        await main(argv, { deps: throwingDeps, io: mem.io });
        expect(mem.stdout()).toBe(`${COMMAND_USAGE[cmd]}\n`);
      }
    }

    await expect(main(["help", "unknown-cmd"], { io: createMemoryIO().io })).rejects.toThrow(
      /Unknown command: unknown-cmd/,
    );
    await expect(main(["unknown-cmd"], { io: createMemoryIO().io })).rejects.toThrow(
      /Unknown command: unknown-cmd/,
    );
  });
});

describe("CLI command dispatch and --json vs formatted output", () => {
  it("formats and serializes JSON across run, send, list, wait, inspect, cancel, close, takeover, layout, hosts, setup, and hook", async () => {
    const worker = makeWorker({
      worktree: { path: "/tmp/wt", branch: "rex/test", base: "main", repository: "/tmp/repo" },
    });
    const turnResult = makeTurnResult();
    const calls: Array<{ fn: string; args: unknown }> = [];

    const deps: Partial<CliDeps> = {
      delegateWorker: async (input) => {
        calls.push({ fn: "delegateWorker", args: input });
        return { worker, result: turnResult, formatted: "Run OK" };
      },
      sendToWorker: async (query, message, options) => {
        calls.push({ fn: "sendToWorker", args: { query, message, options } });
        return { worker, result: turnResult, formatted: "Send OK" };
      },
      listSessionWorkers: async (options) => {
        calls.push({ fn: "listSessionWorkers", args: options });
        return [worker];
      },
      waitForWorkers: async (queries, options) => {
        calls.push({ fn: "waitForWorkers", args: { queries, options } });
        return [{ worker, result: turnResult, formatted: "Wait OK" }];
      },
      inspectWorker: async (query, options) => {
        calls.push({ fn: "inspectWorker", args: { query, options } });
        return {
          worker,
          screenTail: "prompt> done",
          latestResult: turnResult,
          diffStat: "1 file changed",
        };
      },
      cancelWorker: async (query) => {
        calls.push({ fn: "cancelWorker", args: query });
        return makeWorker({ status: "cancelled" });
      },
      closeWorker: async (query) => {
        calls.push({ fn: "closeWorker", args: query });
        return makeWorker({ status: "completed" });
      },
      takeoverWorker: async (query) => {
        calls.push({ fn: "takeoverWorker", args: query });
        return { worker: makeWorker({ status: "taken_over" }), status: "claimed" };
      },
      changeWorkerLayout: async (query, layout, options) => {
        calls.push({ fn: "changeWorkerLayout", args: { query, layout, options } });
        return makeWorker({ layout });
      },
      listRexHosts: async () => {
        calls.push({ fn: "listRexHosts", args: null });
        return [{ id: "host-ws", label: "ws", endpoints: ["ssh://ws"] }];
      },
      applyHooksSetup: async (options) => {
        calls.push({ fn: "applyHooksSetup", args: options });
        return {
          codex: { path: "/tmp/codex.json", status: "added", command: "node bin hook codex-stop" },
          agy: { path: "/tmp/agy.json", status: "unchanged", command: "node bin hook agy-stop" },
          copilot: {
            path: "/tmp/copilot.json",
            status: "added",
            command: "node bin hook copilot-stop",
          },
          opencode: {
            path: "/tmp/opencode.js",
            status: "added",
            command: "node bin hook opencode-stop",
          },
          dryRun: options?.dryRun ?? false,
        };
      },
      formatSetupGuide: (root) => `guide:${root}`,
      defaultRepoRoot: () => "/tmp/rex-agents",
    };

    const runFmt = createMemoryIO();
    await main(
      [
        "run",
        "claude",
        "--name",
        "backend",
        "--persistent",
        "--access",
        "inspect",
        "--layout",
        "split",
        "--visible",
        "--worktree",
        "--bg",
        "--keep-open",
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--continue",
        "prev-1",
        "--cwd",
        "/tmp/repo",
        "--timeout",
        "45",
        "--host",
        "ws",
        "Build API",
      ],
      { deps, io: runFmt.io },
    );
    expect(runFmt.stdout()).toBe("Run OK\n");
    expect(calls.at(-1)).toEqual({
      fn: "delegateWorker",
      args: {
        agent: "claude",
        task: "Build API",
        lifecycle: "persistent",
        name: "backend",
        access: "inspect",
        layout: "split",
        visible: true,
        worktree: true,
        background: true,
        keepOpen: true,
        model: "sonnet",
        effort: "high",
        continueFrom: "prev-1",
        cwd: "/tmp/repo",
        timeoutSeconds: 45,
        host: "ws",
      },
    });

    const runJson = createMemoryIO();
    await main(["run", "codex", "--json", "Review"], { deps, io: runJson.io });
    expect(JSON.parse(runJson.stdout())).toMatchObject({
      formatted: "Run OK",
      worker: { id: worker.id },
    });

    const sendFmt = createMemoryIO();
    await main(["send", "backend", "--bg", "--timeout", "30", "Next step"], {
      deps,
      io: sendFmt.io,
    });
    expect(sendFmt.stdout()).toBe("Send OK\n");
    expect(calls.at(-1)).toEqual({
      fn: "sendToWorker",
      args: {
        query: "backend",
        message: "Next step",
        options: { wait: false, timeoutSeconds: 30 },
      },
    });
    const sendJson = createMemoryIO();
    await main(["send", "backend", "--json", "Next step"], { deps, io: sendJson.io });
    expect(JSON.parse(sendJson.stdout())).toMatchObject({ formatted: "Send OK" });

    const listFmt = createMemoryIO();
    await main(["list", "--all", "--session", "session:1"], { deps, io: listFmt.io });
    expect(listFmt.stdout()).toContain("backend [codex]");
    expect(calls.at(-1)).toEqual({
      fn: "listSessionWorkers",
      args: { includeTerminal: true, sessionId: "session:1" },
    });
    const listJson = createMemoryIO();
    await main(["list", "--json"], { deps, io: listJson.io });
    expect(JSON.parse(listJson.stdout())).toHaveLength(1);
    await main(["list", "--stored", "--all", "--session", "session:1"], { deps, io: listFmt.io });
    expect(calls.at(-1)).toEqual({
      fn: "listSessionWorkers",
      args: { stored: true, includeTerminal: true, sessionId: "session:1" },
    });

    const waitFmt = createMemoryIO();
    await main(["wait", "backend", "frontend", "--timeout", "60"], { deps, io: waitFmt.io });
    expect(waitFmt.stdout()).toBe("Wait OK\n");
    expect(calls.at(-1)).toEqual({
      fn: "waitForWorkers",
      args: { queries: ["backend", "frontend"], options: { timeoutSeconds: 60 } },
    });
    const waitJson = createMemoryIO();
    await main(["wait", "backend", "--json"], { deps, io: waitJson.io });
    expect(JSON.parse(waitJson.stdout())).toHaveLength(1);

    const inspectFmt = createMemoryIO();
    await main(["inspect", "backend", "--lines", "25"], { deps, io: inspectFmt.io });
    expect(inspectFmt.stdout()).toContain("prompt> done");
    expect(inspectFmt.stdout()).toContain("1 file changed");
    const inspectJson = createMemoryIO();
    await main(["inspect", "backend", "--json"], { deps, io: inspectJson.io });
    expect(JSON.parse(inspectJson.stdout())).toMatchObject({ screenTail: "prompt> done" });

    const cancelFmt = createMemoryIO();
    await main(["cancel", "backend"], { deps, io: cancelFmt.io });
    expect(cancelFmt.stdout()).toBe(`Cancelled backend (${worker.id}).\n`);
    const cancelJson = createMemoryIO();
    await main(["cancel", "backend", "--json"], { deps, io: cancelJson.io });
    expect(JSON.parse(cancelJson.stdout())).toMatchObject({ status: "cancelled" });

    const closeFmt = createMemoryIO();
    await main(["close", "backend"], { deps, io: closeFmt.io });
    expect(closeFmt.stdout()).toBe(`Closed backend (${worker.id}) [completed].\n`);
    const closeJson = createMemoryIO();
    await main(["close", "backend", "--json"], { deps, io: closeJson.io });
    expect(JSON.parse(closeJson.stdout())).toMatchObject({ status: "completed" });

    const takeoverFmt = createMemoryIO();
    await main(["takeover", "backend"], { deps, io: takeoverFmt.io });
    expect(takeoverFmt.stdout()).toBe(`Worker backend (${worker.id}): claimed.\n`);
    const takeoverJson = createMemoryIO();
    await main(["takeover", "backend", "--json"], { deps, io: takeoverJson.io });
    expect(JSON.parse(takeoverJson.stdout())).toMatchObject({ status: "claimed" });

    const layoutFmt = createMemoryIO();
    await main(["layout", "backend", "tab", "--focus"], { deps, io: layoutFmt.io });
    expect(layoutFmt.stdout()).toBe(`Moved backend (${worker.id}) to tab.\n`);
    expect(calls.at(-1)).toEqual({
      fn: "changeWorkerLayout",
      args: { query: "backend", layout: "tab", options: { focus: true } },
    });
    const layoutJson = createMemoryIO();
    await main(["layout", "backend", "split", "--json"], { deps, io: layoutJson.io });
    expect(JSON.parse(layoutJson.stdout())).toMatchObject({ layout: "split" });

    const hostsFmt = createMemoryIO();
    await main(["hosts"], { deps, io: hostsFmt.io });
    expect(hostsFmt.stdout()).toBe("ws  host-ws  ssh://ws\n");
    const hostsJson = createMemoryIO();
    await main(["hosts", "--json"], { deps, io: hostsJson.io });
    expect(JSON.parse(hostsJson.stdout())).toEqual([
      { id: "host-ws", label: "ws", endpoints: ["ssh://ws"] },
    ]);
    const hostsEmpty = createMemoryIO();
    await main(["hosts"], { deps: { listRexHosts: async () => [] }, io: hostsEmpty.io });
    expect(hostsEmpty.stdout()).toBe("No remote Rex hosts configured.\n");

    const setupGuide = createMemoryIO();
    await main(["setup"], { deps, io: setupGuide.io });
    expect(setupGuide.stdout()).toBe("guide:/tmp/rex-agents\n");
    const setupDry = createMemoryIO();
    await main(["setup", "--apply", "--dry-run"], { deps, io: setupDry.io });
    expect(setupDry.stdout()).toContain("[dry-run] Codex hooks (/tmp/codex.json): added");
    expect(setupDry.stdout()).toContain("[dry-run] Antigravity hooks (/tmp/agy.json): unchanged");
    expect(setupDry.stdout()).toContain("[dry-run] Copilot hooks (/tmp/copilot.json): added");
    expect(setupDry.stdout()).toContain("[dry-run] OpenCode plugin (/tmp/opencode.js): added");
    const setupJson = createMemoryIO();
    await main(["setup", "--apply", "--json"], { deps, io: setupJson.io });
    expect(JSON.parse(setupJson.stdout())).toMatchObject({ dryRun: false });
  });

  it("keeps hook fail-safe when kind is invalid or handler throws", async () => {
    const received: Array<{ kind: string; stdin: string }> = [];
    const mem = createMemoryIO({
      stdinIsTTY: false,
      readStdin: async () => '{"ok":true}',
    });

    await main(["hook", "codex-stop"], {
      io: mem.io,
      deps: {
        handleStopHook: async (kind, stdinText) => {
          received.push({ kind, stdin: stdinText });
          return { written: true };
        },
      },
    });
    expect(received).toEqual([{ kind: "codex-stop", stdin: '{"ok":true}' }]);

    await expect(main(["hook", "unknown-kind"], { io: mem.io })).resolves.toBeUndefined();

    await expect(
      main(["hook", "claude-stop"], {
        io: mem.io,
        deps: {
          handleStopHook: async () => {
            throw new Error("boom");
          },
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("bin/rex-agents.mjs subprocess", () => {
  it("supports --version, run --help, and exits non-zero on conflicting prompt flags", async () => {
    const ver = await runBin(["--version"]);
    expect(ver.code).toBe(0);
    expect(ver.stdout).toBe(`${PACKAGE_VERSION}\n`);
    expect(ver.stderr).toBe("");

    const help = await runBin(["run", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toBe(`${COMMAND_USAGE.run}\n`);
    expect(help.stderr).toBe("");

    const conflictRun = await runBin(["run", "codex", "--file", "a.txt", "--stdin"]);
    expect(conflictRun.code).toBe(1);
    expect(conflictRun.stderr).toContain("Cannot combine --file with --stdin.");
    expect(conflictRun.stderr).not.toContain("Bugs:");

    const conflictSend = await runBin(["send", "backend", "--stdin", "inline text"]);
    expect(conflictSend.code).toBe(1);
    expect(conflictSend.stderr).toContain("Cannot combine --stdin with inline prompt text.");
    expect(conflictSend.stderr).not.toContain("Bugs:");

    const topHelp = await runBin(["--help"]);
    expect(topHelp.code).toBe(0);
    expect(topHelp.stdout).toContain("Bugs: https://github.com/mattpjohnston/rex-agents/issues");
  });
});
