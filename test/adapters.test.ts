import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADAPTERS,
  buildAdapterLaunch,
  findExecutable,
  type AdapterLaunchOptions,
} from "../src/adapters.ts";

let tempDir: string;
let binDir: string;
let stateRoot: string;

async function createExecutableStub(dir: string, name: string): Promise<string> {
  const full = join(dir, name);
  await writeFile(full, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(full, 0o755);
  return full;
}

function makeOptions(overrides: Partial<AdapterLaunchOptions> = {}): AdapterLaunchOptions {
  return {
    workerId: "aabbccddeeff00112233",
    name: "worker-alpha",
    agent: "claude",
    lifecycle: "ephemeral",
    access: "write",
    prompt: "Implement the parser",
    promptFile: join(stateRoot, "workers", "aabbccddeeff00112233", "turns", "1-prompt.md"),
    cwd: tempDir,
    sessionDir: join(stateRoot, "workers", "aabbccddeeff00112233", "session"),
    depth: 1,
    ...overrides,
  };
}

function stripEnvPrefix(argv: string[]): { envEntries: string[]; cliArgs: string[] } {
  expect(argv[0]).toBe("/usr/bin/env");
  const envEntries: string[] = [];
  let idx = 1;
  while (idx < argv.length) {
    const token = argv[idx];
    if (token && /^[A-Z0-9_]+=/.test(token)) {
      envEntries.push(token);
      idx += 1;
    } else {
      break;
    }
  }
  return { envEntries, cliArgs: argv.slice(idx) };
}

function modelFlagValue(cliArgs: string[]): string | undefined {
  const idx = cliArgs.indexOf("--model");
  return idx === -1 ? undefined : cliArgs[idx + 1];
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "rex-agents-adapters-"));
  binDir = join(tempDir, "bin");
  stateRoot = join(tempDir, "state");
  await mkdir(binDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });

  vi.stubEnv("PATH", binDir);
  vi.stubEnv("REX_AGENTS_STATE_DIR", stateRoot);
  vi.stubEnv("REX_AGENTS_CONFIG", undefined);
  vi.stubEnv("REX_AGENTS_REX", undefined);
  vi.stubEnv("REX_AGENTS_BIN", undefined);
  vi.stubEnv("REX_AGENTS_PYTHON3", undefined);
  for (const adapter of Object.values(ADAPTERS)) vi.stubEnv(adapter.envBinKey, undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tempDir, { recursive: true, force: true });
});

describe("findExecutable", () => {
  it("finds executable stubs on an isolated PATH and ignores non-executables", async () => {
    const nonExecDir = join(tempDir, "non-exec");
    await mkdir(nonExecDir, { recursive: true });
    await writeFile(join(nonExecDir, "my-agent"), "#!/bin/sh\n", "utf8");
    await chmod(join(nonExecDir, "my-agent"), 0o644);
    await mkdir(join(nonExecDir, "dir-agent"), { recursive: true });

    const stubPath = await createExecutableStub(binDir, "my-agent");
    process.env.PATH = `${nonExecDir}:${binDir}`;

    await expect(findExecutable("my-agent")).resolves.toBe(stubPath);
    await expect(findExecutable("dir-agent")).rejects.toThrow(/not found/i);
    await expect(findExecutable("missing-agent")).rejects.toThrow(/not found/i);
    await expect(findExecutable("   ")).rejects.toThrow(/must not be empty/i);
  });

  it("resolves explicit executable paths and rejects non-executable paths", async () => {
    const stubPath = await createExecutableStub(tempDir, "custom-cli");
    await expect(findExecutable(stubPath)).resolves.toBe(stubPath);

    const nonExec = join(tempDir, "plain-file");
    await writeFile(nonExec, "hello", "utf8");
    await chmod(nonExec, 0o644);
    await expect(findExecutable(nonExec)).rejects.toThrow(/not found or not executable/i);
  });
});

describe("buildAdapterLaunch and environment wrapping", () => {
  it("resolves defaultBin from PATH and wraps env vars matching spec.env", async () => {
    const claudeStub = await createExecutableStub(binDir, "claude");
    const spec = await buildAdapterLaunch(makeOptions({ agent: "claude", depth: 2 }));

    expect(spec.env).toEqual({
      REX_AGENT_RUN_ID: "aabbccddeeff00112233",
      REX_AGENT_NAME: "worker-alpha",
      REX_AGENT_KIND: "claude",
      REX_AGENT_LIFECYCLE: "ephemeral",
      REX_AGENT_DEPTH: "2",
      REX_AGENTS_STATE_DIR: stateRoot,
    });
    expect(isAbsolute(spec.env.REX_AGENTS_STATE_DIR ?? "")).toBe(true);

    const { envEntries, cliArgs } = stripEnvPrefix(spec.argv);
    expect(envEntries).toEqual(Object.entries(spec.env).map(([k, v]) => `${k}=${v}`));
    expect(cliArgs[0]).toBe(claudeStub);

    process.env.REX_AGENTS_CONFIG = "/tmp/custom-config.json";
    process.env.REX_AGENTS_REX = "/tmp/custom-rex";
    process.env.REX_AGENTS_BIN = "/tmp/custom-bin.mjs";
    const withPassthrough = await buildAdapterLaunch(makeOptions({ agent: "claude", depth: 1 }));
    expect(withPassthrough.env.REX_AGENTS_CONFIG).toBe("/tmp/custom-config.json");
    expect(withPassthrough.env.REX_AGENTS_REX).toBe("/tmp/custom-rex");
    expect(withPassthrough.env.REX_AGENTS_BIN).toBe("/tmp/custom-bin.mjs");
  });

  it("prefers adapter envBinKey over defaultBin on PATH", async () => {
    await createExecutableStub(binDir, "codex");
    const overrideStub = await createExecutableStub(tempDir, "codex-custom");
    process.env.REX_AGENTS_CODEX = overrideStub;

    const spec = await buildAdapterLaunch(makeOptions({ agent: "codex" }));
    const { cliArgs } = stripEnvPrefix(spec.argv);
    expect(cliArgs[0]).toBe(overrideStub);
  });

  it("wraps local launches with pty-filter.py when suppressDoneNotifications is true and skips it for false, remote, or missing python3", async () => {
    const codexStub = await createExecutableStub(binDir, "codex");
    const pyStub = await createExecutableStub(binDir, "python3");

    const wrapped = await buildAdapterLaunch(
      makeOptions({ agent: "codex", suppressDoneNotifications: true }),
    );
    const { cliArgs } = stripEnvPrefix(wrapped.argv);
    expect(cliArgs[0]).toBe(pyStub);
    expect(cliArgs[1]).toBe("-B");
    expect(cliArgs[2]?.endsWith("bin/pty-filter.py")).toBe(true);
    expect(cliArgs[3]).toBe("--taken-over");
    expect(cliArgs[4]).toBe(join(stateRoot, "workers", "aabbccddeeff00112233", "taken_over"));
    expect(cliArgs[5]).toBe("--");
    expect(cliArgs[6]).toBe(codexStub);

    const unwrapped = await buildAdapterLaunch(
      makeOptions({ agent: "codex", suppressDoneNotifications: false }),
    );
    expect(stripEnvPrefix(unwrapped.argv).cliArgs[0]).toBe(codexStub);

    const remote = await buildAdapterLaunch(
      makeOptions({ agent: "codex", suppressDoneNotifications: true, remote: true }),
    );
    expect(remote.argv.slice(0, 2)).toEqual(["/bin/sh", "-lc"]);
    expect(remote.argv[2]).not.toContain("pty-filter.py");

    process.env.REX_AGENTS_PYTHON3 = join(tempDir, "missing-python3");
    const fallback = await buildAdapterLaunch(
      makeOptions({ agent: "codex", suppressDoneNotifications: true }),
    );
    expect(stripEnvPrefix(fallback.argv).cliArgs[0]).toBe(codexStub);
  });
});

describe("local YOLO", () => {
  const cases = [
    ["claude", ["--permission-mode", "bypassPermissions"]],
    ["codex", ["--dangerously-bypass-approvals-and-sandbox"]],
    ["agy", ["--mode", "accept-edits", "--dangerously-skip-permissions"]],
    ["pi", []],
    ["opencode", ["--agent", "build"]],
    ["copilot", ["--allow-all"]],
  ] as const;

  it.each(cases)(
    "retains the shell and full tools for inspect and write on %s",
    async (agent, flags) => {
      await createExecutableStub(binDir, agent);
      for (const access of ["inspect", "write"] as const) {
        const spec = await buildAdapterLaunch(
          makeOptions({ agent, access, localYolo: true, continueSessionId: "previous" }),
        );
        expect(spec.policy).toMatchObject({ access: "yolo", shell: "enabled", flags });
        const { cliArgs } = stripEnvPrefix(spec.argv);
        expect(cliArgs).toEqual(expect.arrayContaining([...flags]));
        for (const denied of [
          "--disallowed-tools",
          "--tools",
          "--no-mcp",
          "--exclude-tools",
          "--deny-tool",
          "--plan",
          "plan",
          "read-only",
          "-a",
          "-s",
        ]) {
          expect(cliArgs).not.toContain(denied);
        }
      }
    },
  );

  it.each(cases.filter(([agent]) => agent !== "claude"))(
    "leaves read unchanged on %s",
    async (agent) => {
      await createExecutableStub(binDir, agent);
      const read = makeOptions({ agent, access: "read" });
      expect(await buildAdapterLaunch({ ...read, localYolo: true })).toEqual(
        await buildAdapterLaunch(read),
      );
    },
  );

  it("switches local claude read to dontAsk while keeping write and shell tools disabled", async () => {
    await createExecutableStub(binDir, "claude");
    const readYolo = await buildAdapterLaunch(
      makeOptions({ agent: "claude", access: "read", localYolo: true }),
    );
    const expectedFlags = [
      "--permission-mode",
      "dontAsk",
      "--allowed-tools",
      "Read,Grep,Glob",
      "--disallowed-tools",
      "Edit,Write,NotebookEdit,Bash",
    ];
    expect(readYolo.policy).toMatchObject({
      access: "read",
      permissions: "dontAsk",
      shell: "disabled",
      tools: "allowed: Read,Grep,Glob; disabled: Edit,Write,NotebookEdit,Bash",
      flags: expectedFlags,
    });
    const { cliArgs: readArgs } = stripEnvPrefix(readYolo.argv);
    expect(readArgs).toEqual(expect.arrayContaining(expectedFlags));
    expect(readArgs).not.toContain("plan");
    expect(readArgs).not.toContain("bypassPermissions");
  });

  it("never forwards the local override to a remote host", async () => {
    const opts = makeOptions({ agent: "claude", access: "inspect", remote: true });
    const spec = await buildAdapterLaunch({ ...opts, localYolo: true });
    expect(spec).toEqual(await buildAdapterLaunch(opts));
    expect(spec.policy).toMatchObject({ access: "inspect", shell: "enabled" });

    const readOpts = makeOptions({ agent: "claude", access: "read", remote: true });
    const readSpec = await buildAdapterLaunch({ ...readOpts, localYolo: true });
    expect(readSpec).toEqual(await buildAdapterLaunch(readOpts));
    expect(readSpec.policy).toMatchObject({
      access: "read",
      permissions: "plan",
      shell: "disabled",
    });
  });
});

describe("claude adapter", () => {
  it("builds interactive command with inline Stop hook settings, access modes, effort, resume, and prompt", async () => {
    const customBin = "/tmp/it's a path/rex-agents.mjs";
    const readSpec = await ADAPTERS.claude.buildLaunch(
      makeOptions({
        agent: "claude",
        access: "read",
        model: "claude-sonnet-4-6",
        effort: "off",
        continueSessionId: "sess-123",
        rexAgentsBin: customBin,
      }),
      "/stub/claude",
    );

    const { cliArgs } = stripEnvPrefix(readSpec.argv);
    expect(cliArgs[0]).toBe("/stub/claude");
    expect(cliArgs.slice(1, 3)).toEqual(["--name", "worker-alpha"]);
    expect(cliArgs[3]).toBe("--settings");

    const parsedSettings = JSON.parse(cliArgs[4] ?? "{}") as {
      hooks?: { Stop?: Array<{ hooks?: Array<{ type?: string; command?: string }> }> };
    };
    const stopHook = parsedSettings.hooks?.Stop?.[0]?.hooks?.[0];
    expect(stopHook?.type).toBe("command");
    expect(stopHook?.command).toContain("hook claude-stop");
    expect(stopHook?.command).toContain(`'${process.execPath}'`);
    expect(stopHook?.command).toContain("'/tmp/it'\\''s a path/rex-agents.mjs'");

    expect(cliArgs).toContain("--permission-mode");
    expect(cliArgs[cliArgs.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(cliArgs[cliArgs.indexOf("--disallowed-tools") + 1]).toBe("Edit,Write,NotebookEdit,Bash");
    expect(cliArgs[cliArgs.indexOf("--model") + 1]).toBe("claude-sonnet-4-6");
    expect(cliArgs[cliArgs.indexOf("--effort") + 1]).toBe("low");
    expect(cliArgs.slice(cliArgs.indexOf("--resume"), cliArgs.indexOf("--resume") + 3)).toEqual([
      "--resume",
      "sess-123",
      "--fork-session",
    ]);
    expect(cliArgs.slice(-2)).toEqual(["--", "Implement the parser"]);

    const inspectSpec = await ADAPTERS.claude.buildLaunch(
      makeOptions({
        agent: "claude",
        access: "inspect",
        effort: "minimal",
        prompt: "-leading-dash",
      }),
      "/stub/claude",
    );
    const { cliArgs: inspectArgs } = stripEnvPrefix(inspectSpec.argv);
    expect(inspectArgs).not.toContain("--permission-mode");
    expect(inspectArgs[inspectArgs.indexOf("--disallowed-tools") + 1]).toBe(
      "Edit,Write,NotebookEdit",
    );
    expect(inspectArgs[inspectArgs.indexOf("--effort") + 1]).toBe("low");
    expect(inspectArgs.slice(-2)).toEqual([
      "--",
      `Read and follow the instructions in ${makeOptions().promptFile}`,
    ]);

    const readLargePromptSpec = await ADAPTERS.claude.buildLaunch(
      makeOptions({ agent: "claude", access: "read", prompt: "x".repeat(33_000) }),
      "/stub/claude",
    );
    const { cliArgs: readLargeArgs } = stripEnvPrefix(readLargePromptSpec.argv);
    expect(readLargeArgs.slice(-4)).toEqual([
      "--disallowed-tools",
      "Edit,Write,NotebookEdit,Bash",
      "--",
      `Read and follow the instructions in ${makeOptions().promptFile}`,
    ]);

    const largePromptSpec = await ADAPTERS.claude.buildLaunch(
      makeOptions({ agent: "claude", access: "write", effort: "max", prompt: "x".repeat(33_000) }),
      "/stub/claude",
    );
    const { cliArgs: largeArgs } = stripEnvPrefix(largePromptSpec.argv);
    expect(largeArgs).not.toContain("--disallowed-tools");
    expect(largeArgs[largeArgs.indexOf("--effort") + 1]).toBe("max");
    expect(largeArgs.slice(-2)).toEqual([
      "--",
      `Read and follow the instructions in ${makeOptions().promptFile}`,
    ]);
  });
});

describe("codex adapter", () => {
  it("maps access, model, effort, resume, oversized prompt, and native queue argv", async () => {
    expect(ADAPTERS.codex.supportsNativeQueue).toBe(true);
    expect(ADAPTERS.codex.buildQueueArgv?.("thread-9", "follow up", "/stub/codex")).toEqual([
      "/stub/codex",
      "queue",
      "--thread",
      "thread-9",
      "--message",
      "follow up",
    ]);

    const readSpec = await ADAPTERS.codex.buildLaunch(
      makeOptions({
        agent: "codex",
        access: "read",
        model: "gpt-5.4",
        effort: "max",
      }),
      "/stub/codex",
    );
    const { cliArgs: readArgs } = stripEnvPrefix(readSpec.argv);
    expect(readArgs).toEqual([
      "/stub/codex",
      "-s",
      "read-only",
      "-a",
      "never",
      "-m",
      "gpt-5.4",
      "-c",
      'model_reasoning_effort="xhigh"',
      "Implement the parser",
    ]);

    const inspectSpec = await ADAPTERS.codex.buildLaunch(
      makeOptions({
        agent: "codex",
        access: "inspect",
        effort: "off",
        continueSessionId: "codex-thread-1",
      }),
      "/stub/codex",
    );
    const { cliArgs: inspectArgs } = stripEnvPrefix(inspectSpec.argv);
    expect(inspectArgs).toEqual([
      "/stub/codex",
      "resume",
      "codex-thread-1",
      "-s",
      "read-only",
      "-a",
      "never",
      "Implement the parser",
    ]);

    const writeLargeSpec = await ADAPTERS.codex.buildLaunch(
      makeOptions({
        agent: "codex",
        access: "write",
        effort: "minimal",
        prompt: "y".repeat(33_000),
      }),
      "/stub/codex",
    );
    const { cliArgs: writeArgs } = stripEnvPrefix(writeLargeSpec.argv);
    expect(writeArgs).toEqual([
      "/stub/codex",
      "-c",
      'model_reasoning_effort="minimal"',
      `Read and follow the instructions in ${makeOptions().promptFile}`,
    ]);
  });
});

describe("agy adapter", () => {
  it("maps modes, model, effort, resume, and prompt", async () => {
    const readSpec = await ADAPTERS.agy.buildLaunch(
      makeOptions({
        agent: "agy",
        access: "read",
        model: "gemini-3",
        effort: "minimal",
      }),
      "/stub/agy",
    );
    expect(stripEnvPrefix(readSpec.argv).cliArgs).toEqual([
      "/stub/agy",
      "--mode",
      "plan",
      "--model",
      "gemini-3",
      "--effort",
      "low",
      "-i",
      "Implement the parser",
    ]);

    const inspectSpec = await ADAPTERS.agy.buildLaunch(
      makeOptions({ agent: "agy", access: "inspect" }),
      "/stub/agy",
    );
    expect(stripEnvPrefix(inspectSpec.argv).cliArgs).toEqual([
      "/stub/agy",
      "--mode",
      "plan",
      "-i",
      "Implement the parser",
    ]);

    const writeSpec = await ADAPTERS.agy.buildLaunch(
      makeOptions({
        agent: "agy",
        access: "write",
        effort: "xhigh",
        continueSessionId: "conv-77",
        prompt: "z".repeat(33_000),
      }),
      "/stub/agy",
    );
    expect(stripEnvPrefix(writeSpec.argv).cliArgs).toEqual([
      "/stub/agy",
      "--mode",
      "accept-edits",
      "--effort",
      "xhigh",
      "-r",
      "conv-77",
      "-i",
      `Read and follow the instructions in ${makeOptions().promptFile}`,
    ]);
  });
});

describe("pi adapter", () => {
  it("attaches pi-reporter, maps access, splits provider/model, maps thinking, forks, and handles prompt prefixes", async () => {
    const opts = makeOptions({
      agent: "pi",
      access: "read",
      model: "anthropic/claude-sonnet-4-6",
      effort: "max",
      continueSessionId: "pi-sess-42",
    });
    const spec = await ADAPTERS.pi.buildLaunch(opts, "/stub/pi");
    const { cliArgs } = stripEnvPrefix(spec.argv);

    const extPath = cliArgs[cliArgs.indexOf("-e") + 1] ?? "";
    expect(isAbsolute(extPath)).toBe(true);
    expect(extPath.endsWith("pi-reporter.ts")).toBe(true);
    expect((await stat(extPath)).isFile()).toBe(true);

    expect(cliArgs).toEqual([
      "/stub/pi",
      "--session-dir",
      opts.sessionDir,
      "--name",
      "worker-alpha",
      "-e",
      extPath,
      "--tools",
      "read,grep,find,ls",
      "--no-mcp",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet-4-6",
      "--thinking",
      "xhigh",
      "--fork",
      "pi-sess-42",
      "--",
      "Implement the parser",
    ]);

    const inspectAtSpec = await ADAPTERS.pi.buildLaunch(
      makeOptions({
        agent: "pi",
        access: "inspect",
        model: "sonnet",
        effort: "off",
        prompt: "@file-like-prompt",
      }),
      "/stub/pi",
    );
    const { cliArgs: inspectArgs } = stripEnvPrefix(inspectAtSpec.argv);
    expect(inspectArgs).toContain("--exclude-tools");
    expect(inspectArgs[inspectArgs.indexOf("--exclude-tools") + 1]).toBe("edit,write");
    expect(inspectArgs).not.toContain("--provider");
    expect(inspectArgs[inspectArgs.indexOf("--model") + 1]).toBe("sonnet");
    expect(inspectArgs[inspectArgs.indexOf("--thinking") + 1]).toBe("off");
    expect(inspectArgs.at(-1)).toBe(`@${opts.promptFile}`);

    const slashPromptSpec = await ADAPTERS.pi.buildLaunch(
      makeOptions({ agent: "pi", prompt: "/help me" }),
      "/stub/pi",
    );
    expect(stripEnvPrefix(slashPromptSpec.argv).cliArgs.at(-1)).toBe(`@${opts.promptFile}`);

    const nulPromptSpec = await ADAPTERS.pi.buildLaunch(
      makeOptions({ agent: "pi", prompt: "hello\0world" }),
      "/stub/pi",
    );
    expect(stripEnvPrefix(nulPromptSpec.argv).cliArgs.at(-1)).toBe(`@${opts.promptFile}`);
  });
});

describe("remote adapter launch", () => {
  it("builds /bin/sh -lc launch with bare CLIs, cd -- cwd, clean flags, and zero local paths", async () => {
    process.env.PATH = "";
    process.env.REX_AGENTS_CLAUDE = "/local/only/claude";

    const claudeSpec = await buildAdapterLaunch(
      makeOptions({
        agent: "claude",
        access: "read",
        model: "claude-sonnet-4-6",
        effort: "high",
        continueSessionId: "sess-remote-1",
        cwd: "/home/matt/my repo",
        prompt: "Audit the API",
        remote: true,
      }),
    );

    expect(claudeSpec.env).toEqual({});
    expect(claudeSpec.argv.slice(0, 2)).toEqual(["/bin/sh", "-lc"]);
    const claudeScript = claudeSpec.argv[2] ?? "";
    expect(claudeScript).toBe(
      "cd -- '/home/matt/my repo' && exec 'claude' '--name' 'worker-alpha' '--permission-mode' 'plan' '--disallowed-tools' 'Edit,Write,NotebookEdit,Bash' '--model' 'claude-sonnet-4-6' '--effort' 'high' '--resume' 'sess-remote-1' '--fork-session' '--' 'Audit the API'",
    );
    expect(claudeScript).not.toContain("REX_AGENTS_STATE_DIR");
    expect(claudeScript).not.toContain("--settings");
    expect(claudeScript).not.toContain("rex-agents.mjs");
    expect(claudeScript).not.toContain(stateRoot);

    const piSpec = await buildAdapterLaunch(
      makeOptions({
        agent: "pi",
        access: "inspect",
        model: "anthropic/claude-sonnet-4-6",
        effort: "max",
        continueSessionId: "pi-remote-2",
        cwd: "",
        prompt: "Check logs",
        remote: true,
      }),
    );
    expect(piSpec.env).toEqual({});
    expect(piSpec.argv).toEqual([
      "/bin/sh",
      "-lc",
      "exec 'pi' '--name' 'worker-alpha' '--exclude-tools' 'edit,write' '--provider' 'anthropic' '--model' 'claude-sonnet-4-6' '--thinking' 'xhigh' '--fork' 'pi-remote-2' '--' 'Check logs'",
    ]);
    expect(piSpec.argv[2]).not.toContain("pi-reporter.ts");
    expect(piSpec.argv[2]).not.toContain("--session-dir");

    const codexSpec = await buildAdapterLaunch(
      makeOptions({
        agent: "codex",
        access: "write",
        model: "gpt-5.4",
        effort: "high",
        cwd: "/srv/app",
        prompt: "Run tests",
        remote: true,
      }),
    );
    expect(codexSpec.argv).toEqual([
      "/bin/sh",
      "-lc",
      "cd -- '/srv/app' && exec 'codex' '-m' 'gpt-5.4' '-c' 'model_reasoning_effort=\"high\"' 'Run tests'",
    ]);

    const agySpec = await buildAdapterLaunch(
      makeOptions({
        agent: "agy",
        access: "read",
        effort: "medium",
        cwd: undefined,
        prompt: "Summarize diff",
        remote: true,
      }),
    );
    expect(agySpec.argv).toEqual([
      "/bin/sh",
      "-lc",
      "exec 'agy' '--mode' 'plan' '--effort' 'medium' '-i' 'Summarize diff'",
    ]);
  });
});

describe("opencode adapter", () => {
  it("launches opencode mini --standalone with plan/build access, model, session, and prompt", async () => {
    const readSpec = await ADAPTERS.opencode.buildLaunch(
      makeOptions({
        agent: "opencode",
        access: "read",
        model: "opencode-go/deepseek-v4.1-flash",
        continueSessionId: "ses_123",
        prompt: "Audit diff",
      }),
      "/usr/local/bin/opencode",
    );
    expect(stripEnvPrefix(readSpec.argv).cliArgs).toEqual([
      "/usr/local/bin/opencode",
      "mini",
      "--standalone",
      "--agent",
      "plan",
      "--model",
      "opencode-go/deepseek-v4.1-flash",
      "--session",
      "ses_123",
      "--prompt",
      "Audit diff",
    ]);

    const writeSpec = await ADAPTERS.opencode.buildLaunch(
      makeOptions({ agent: "opencode", access: "write", prompt: "Fix tests" }),
      "/usr/local/bin/opencode",
    );
    expect(stripEnvPrefix(writeSpec.argv).cliArgs).toEqual([
      "/usr/local/bin/opencode",
      "mini",
      "--standalone",
      "--agent",
      "build",
      "--prompt",
      "Fix tests",
    ]);
  });

  it("encodes --effort onto --model as provider/model#variant, validates model, and preserves legacy resume", async () => {
    const validCases: Array<{
      model: string;
      effort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
      expected: string;
    }> = [
      {
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "max",
        expected: "opencode-go/deepseek-v4.1-flash#max",
      },
      {
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "minimal",
        expected: "opencode-go/deepseek-v4.1-flash#low",
      },
      {
        model: "opencode-go/deepseek-v4.1-flash#high",
        effort: "off",
        expected: "opencode-go/deepseek-v4.1-flash#low",
      },
      {
        model: "openrouter/deepseek/deepseek-v4.1-flash#medium",
        effort: "xhigh",
        expected: "openrouter/deepseek/deepseek-v4.1-flash#xhigh",
      },
      {
        model: "opencode-go/deepseek-v4.1-flash#high",
        expected: "opencode-go/deepseek-v4.1-flash#high",
      },
    ];

    for (const tc of validCases) {
      const spec = await ADAPTERS.opencode.buildLaunch(
        makeOptions({
          agent: "opencode",
          access: "write",
          model: tc.model,
          ...(tc.effort ? { effort: tc.effort } : {}),
          prompt: "Implement feature",
        }),
        "/usr/local/bin/opencode",
      );
      expect(modelFlagValue(stripEnvPrefix(spec.argv).cliArgs)).toBe(tc.expected);
    }

    for (const badModel of [
      undefined,
      "",
      "   ",
      "#high",
      "deepseek",
      "opencode-go/",
      "/flash",
      "opencode-go / flash",
    ]) {
      await expect(
        ADAPTERS.opencode.buildLaunch(
          makeOptions({
            agent: "opencode",
            access: "write",
            ...(badModel !== undefined ? { model: badModel } : {}),
            effort: "max",
            prompt: "Invalid model with effort",
          }),
          "/usr/local/bin/opencode",
        ),
      ).rejects.toThrow("OpenCode --effort requires --model");
    }

    // Explicit continuation (`run opencode --continue <worker> --effort ...`) without --model must still reject.
    await expect(
      ADAPTERS.opencode.buildLaunch(
        makeOptions({
          agent: "opencode",
          access: "inspect",
          effort: "max",
          continueSessionId: "ses_continue_123",
          prompt: "Continue turn",
        }),
        "/usr/local/bin/opencode",
      ),
    ).rejects.toThrow("OpenCode --effort requires --model");
  });
});

describe("copilot adapter", () => {
  it("builds interactive copilot args for read, inspect, write, effort, model, and resume", async () => {
    const readSpec = await ADAPTERS.copilot.buildLaunch(
      makeOptions({
        agent: "copilot",
        access: "read",
        model: "gpt-5.6-sol",
        effort: "off",
        continueSessionId: "cop-123",
        prompt: "Review PR",
      }),
      "/usr/local/bin/copilot",
    );
    expect(stripEnvPrefix(readSpec.argv).cliArgs).toEqual([
      "/usr/local/bin/copilot",
      "--name",
      "worker-alpha",
      "--no-auto-update",
      "--plan",
      "--deny-tool",
      "write",
      "--deny-tool",
      "shell",
      "--model",
      "gpt-5.6-sol",
      "--reasoning-effort",
      "none",
      "--resume",
      "cop-123",
      "-i",
      "Review PR",
    ]);

    const inspectSpec = await ADAPTERS.copilot.buildLaunch(
      makeOptions({ agent: "copilot", access: "inspect", effort: "high", prompt: "Run tests" }),
      "/usr/local/bin/copilot",
    );
    expect(stripEnvPrefix(inspectSpec.argv).cliArgs).toEqual([
      "/usr/local/bin/copilot",
      "--name",
      "worker-alpha",
      "--no-auto-update",
      "--deny-tool",
      "write",
      "--allow-all-paths",
      "--reasoning-effort",
      "high",
      "-i",
      "Run tests",
    ]);

    const writeSpec = await ADAPTERS.copilot.buildLaunch(
      makeOptions({ agent: "copilot", access: "write", prompt: "Implement feature" }),
      "/usr/local/bin/copilot",
    );
    expect(stripEnvPrefix(writeSpec.argv).cliArgs).toEqual([
      "/usr/local/bin/copilot",
      "--name",
      "worker-alpha",
      "--no-auto-update",
      "--allow-all",
      "-i",
      "Implement feature",
    ]);
  });
});
