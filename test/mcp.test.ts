import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  JSON_RPC_ERRORS,
  MCP_DEFAULT_PROTOCOL_VERSION,
  runMcpServer,
  type JsonRpcResponse,
  type McpDeps,
} from "../src/mcp.ts";
import { applyHooksSetup, formatSetupGuide } from "../src/setup.ts";
import type { TurnResult, WorkerRecord } from "../src/types.ts";
import { PACKAGE_VERSION } from "../src/version.ts";

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  const now = 1_700_000_000_000;
  return {
    version: 1,
    id: "abcdef0123456789",
    name: "worker-1",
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

async function runSession(
  lines: readonly string[],
  deps: Partial<McpDeps>,
): Promise<JsonRpcResponse[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on("data", (chunk: Buffer | string) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  });

  const serverDone = runMcpServer(input, output, deps);
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  input.end();
  await serverDone;

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((l) => JSON.parse(l) as JsonRpcResponse);
}

describe("MCP stdio JSON-RPC server", () => {
  it("handles initialize, notifications/initialized, ping, and tools/list", async () => {
    const responses = await runSession(
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05" },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: {},
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "ping",
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/list",
        }),
      ],
      {},
    );

    expect(responses).toHaveLength(4);

    const initCustom = responses[0];
    expect(initCustom).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "rex-agents", version: PACKAGE_VERSION },
      },
    });

    const initDefault = responses[1];
    expect(initDefault && "result" in initDefault ? initDefault.result : null).toMatchObject({
      protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION,
    });

    expect(responses[2]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });

    const listResp = responses[3];
    expect(listResp && "result" in listResp).toBe(true);
    const tools =
      listResp && "result" in listResp
        ? (
            listResp.result as {
              tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
            }
          ).tools
        : [];
    expect(tools.map((t) => t.name)).toEqual([
      "rex_delegate",
      "rex_worker_send",
      "rex_worker_control",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("dispatches all 3 tools with defaults and returns text content", async () => {
    const calls: Array<{ fn: string; args: unknown }> = [];
    const worker = makeWorker({
      worktree: { path: "/tmp/wt", branch: "rex/test", base: "main", repository: "/tmp/repo" },
    });

    const fakeDeps: McpDeps = {
      delegateWorker: async (input) => {
        calls.push({ fn: "delegateWorker", args: input });
        return { worker, result: makeTurnResult(), formatted: "Delegated OK" };
      },
      sendToWorker: async (query, body, options) => {
        calls.push({ fn: "sendToWorker", args: { query, body, options } });
        return { worker, result: makeTurnResult(), formatted: "Follow-up OK" };
      },
      waitForWorkers: async (queries, options) => {
        calls.push({ fn: "waitForWorkers", args: { queries, options } });
        return [{ worker, result: makeTurnResult(), formatted: "Wait OK" }];
      },
      listRexHosts: async () => {
        calls.push({ fn: "listRexHosts", args: null });
        return [{ id: "host-fedora", label: "Fedora", endpoints: ["ssh://fedora"] }];
      },
      listSessionWorkers: async (options) => {
        calls.push({ fn: "listSessionWorkers", args: options });
        return [worker];
      },
      inspectWorker: async (query, options) => {
        calls.push({ fn: "inspectWorker", args: { query, options } });
        return {
          worker,
          screenTail: "prompt> done",
          latestResult: makeTurnResult(),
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
      changeWorkerLayout: async (query, layout, options) => {
        calls.push({ fn: "changeWorkerLayout", args: { query, layout, options } });
        return makeWorker({ layout });
      },
    };

    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "rex_delegate", arguments: { agent: "claude", task: "Review diff" } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "rex_worker_send", arguments: { worker: "worker-1", message: "Continue" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "rex_worker_control", arguments: { operation: "list" } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "rex_worker_control",
          arguments: { operation: "wait", workers: ["worker-1"] },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "rex_worker_control",
          arguments: { operation: "inspect", worker: "worker-1", lines: 20 },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "rex_worker_control",
          arguments: { operation: "layout", worker: "worker-1", layout: "split", focus: true },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "rex_worker_control",
          arguments: { operation: "cancel", worker: "worker-1" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "rex_worker_control",
          arguments: { operation: "close", worker: "worker-1" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "rex_worker_control",
          arguments: { operation: "hosts" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "rex_delegate",
          arguments: {
            agent: "codex",
            task: "Build on Linux",
            host: "Fedora",
          },
        },
      },
    ];

    const responses = await runSession(
      requests.map((r) => JSON.stringify(r)),
      fakeDeps,
    );

    expect(responses).toHaveLength(10);
    const byId = new Map<string | number | null, JsonRpcResponse>();
    for (const resp of responses) byId.set(resp.id, resp);

    const textOf = (id: number): string => {
      const resp = byId.get(id);
      if (!resp || !("result" in resp)) throw new Error(`Expected success for id=${id}`);
      const content = (resp.result as { content: Array<{ text: string }> }).content;
      return content[0]?.text ?? "";
    };

    expect(textOf(1)).toBe("Delegated OK");
    expect(calls[0]).toEqual({
      fn: "delegateWorker",
      args: {
        agent: "claude",
        task: "Review diff",
      },
    });

    expect(textOf(2)).toBe("Follow-up OK");
    expect(calls[1]).toEqual({
      fn: "sendToWorker",
      args: { query: "worker-1", body: "Continue", options: { wait: true } },
    });

    expect(textOf(3)).toContain("worker-1 [codex]");
    expect(textOf(3)).toContain("branch=rex/test");
    expect(textOf(4)).toBe("Wait OK");
    expect(textOf(5)).toContain("prompt> done");
    expect(textOf(5)).toContain("1 file changed");
    expect(textOf(6)).toContain("layout=split");
    expect(textOf(7)).toContain("Cancelled worker");
    expect(textOf(8)).toContain("Closed worker");
    expect(textOf(9)).toContain("Fedora [id=host-fedora] (ssh://fedora)");
    expect(textOf(10)).toBe("Delegated OK");
    expect(calls.at(-1)).toEqual({
      fn: "delegateWorker",
      args: {
        agent: "codex",
        task: "Build on Linux",
        host: "Fedora",
      },
    });
  });

  it("returns proper JSON-RPC errors for malformed JSON, unknown method/tool, invalid params, and tool failures", async () => {
    const responses = await runSession(
      [
        "{not valid json",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "nope/unknown" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "nonexistent_tool", arguments: {} },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "rex_delegate", arguments: { agent: "unknown-agent", task: "hi" } },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "rex_worker_control", arguments: { operation: "inspect" } },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "rex_worker_control",
            arguments: { operation: "cancel", worker: "missing" },
          },
        }),
        JSON.stringify({ jsonrpc: "1.0", id: 6, method: "ping" }),
      ],
      {
        cancelWorker: async () => {
          throw new Error("Unknown worker: missing");
        },
      },
    );

    expect(responses).toHaveLength(7);

    const byId = new Map<string | number | null, JsonRpcResponse>();
    for (const resp of responses) {
      byId.set(resp.id, resp);
    }

    const errCode = (id: string | number | null): number | undefined => {
      const resp = byId.get(id);
      return resp && "error" in resp ? resp.error.code : undefined;
    };

    expect(errCode(null)).toBe(JSON_RPC_ERRORS.PARSE_ERROR);
    expect(errCode(1)).toBe(JSON_RPC_ERRORS.METHOD_NOT_FOUND);
    expect(errCode(2)).toBe(JSON_RPC_ERRORS.INVALID_PARAMS);
    expect(errCode(3)).toBe(JSON_RPC_ERRORS.INVALID_PARAMS);
    expect(errCode(4)).toBe(JSON_RPC_ERRORS.INVALID_PARAMS);

    const runtimeErr = byId.get(5);
    expect(runtimeErr && "result" in runtimeErr).toBe(true);
    expect(
      runtimeErr && "result" in runtimeErr
        ? (runtimeErr.result as { isError?: boolean; content: Array<{ text: string }> })
        : null,
    ).toEqual({
      isError: true,
      content: [{ type: "text", text: "Unknown worker: missing" }],
    });

    expect(errCode(6)).toBe(JSON_RPC_ERRORS.INVALID_REQUEST);
  });
});

const posixQuote = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`;

describe("setup helper", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("idempotently installs and updates the four completion hooks in temporary paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rex-agents-setup-"));
    dirs.push(dir);
    const codexPath = join(dir, "codex", "hooks.json");
    const agyPath = join(dir, "gemini", "hooks.json");
    const copilotPath = join(dir, "copilot", "hooks", "rex-agents.json");
    const opencodePath = join(dir, "opencode", "plugins", "rex-agents.js");
    const paths = {
      codexHooksPath: codexPath,
      agyHooksPath: agyPath,
      copilotHooksPath: copilotPath,
      opencodePluginPath: opencodePath,
    };
    const binPath = join(dir, "bin", "rex-agents.mjs");

    const dry = await applyHooksSetup({
      ...paths,
      binPath,
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.codex.status).toBe("added");
    expect(dry.agy.status).toBe("added");
    expect(dry.copilot.status).toBe("added");
    expect(dry.opencode.status).toBe("added");
    for (const path of Object.values(paths)) {
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    }

    const existingCodex = {
      hooks: {
        SessionStart: [
          {
            hooks: [{ type: "command", command: "echo session-start", timeout: 5 }],
          },
        ],
        Stop: [
          {
            hooks: [{ type: "command", command: "echo user-stop", timeout: 5 }],
          },
        ],
      },
    };
    const existingAgy = {
      "user-linter": {
        Stop: [{ type: "command", command: "echo agy-user-stop", timeout: 5 }],
      },
    };

    await mkdir(join(dir, "codex"), { recursive: true });
    await mkdir(join(dir, "gemini"), { recursive: true });
    await writeFile(codexPath, JSON.stringify(existingCodex, null, 2));
    await writeFile(agyPath, JSON.stringify(existingAgy, null, 2));

    const first = await applyHooksSetup({ ...paths, binPath });
    expect(first.codex.status).toBe("added");
    expect(first.agy.status).toBe("added");
    expect(first.copilot).toMatchObject({ path: copilotPath, status: "added" });
    expect(first.opencode).toMatchObject({ path: opencodePath, status: "added" });

    const codexAfterFirst = JSON.parse(await readFile(codexPath, "utf8")) as {
      hooks: {
        SessionStart: unknown[];
        Stop: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    expect(codexAfterFirst.hooks.SessionStart).toHaveLength(1);
    expect(codexAfterFirst.hooks.Stop).toHaveLength(2);
    expect(codexAfterFirst.hooks.Stop[0]?.hooks[0]?.command).toBe("echo user-stop");
    expect(codexAfterFirst.hooks.Stop[1]?.hooks[0]?.command).toBe(
      `${posixQuote(process.execPath)} ${posixQuote(binPath)} hook codex-stop`,
    );

    const agyAfterFirst = JSON.parse(await readFile(agyPath, "utf8")) as {
      "user-linter": { Stop: Array<{ command: string }> };
      "rex-agents": { Stop: Array<{ command: string }> };
    };
    expect(agyAfterFirst["user-linter"].Stop).toHaveLength(1);
    expect(agyAfterFirst["rex-agents"].Stop).toHaveLength(1);
    expect(agyAfterFirst["rex-agents"].Stop[0]?.command).toBe(
      `${posixQuote(process.execPath)} ${posixQuote(binPath)} hook agy-stop`,
    );

    const copilotAfterFirst = await readFile(copilotPath, "utf8");
    const opencodeAfterFirst = await readFile(opencodePath, "utf8");
    expect(JSON.parse(copilotAfterFirst)).toMatchObject({
      hooks: {
        agentStop: [
          { bash: `${posixQuote(process.execPath)} ${posixQuote(binPath)} hook copilot-stop` },
        ],
      },
    });
    expect(opencodeAfterFirst).toContain(`const REX_AGENTS_BIN = ${JSON.stringify(binPath)};`);

    const second = await applyHooksSetup({ ...paths, binPath });
    expect(second.codex.status).toBe("unchanged");
    expect(second.agy.status).toBe("unchanged");
    expect(second.copilot.status).toBe("unchanged");
    expect(second.opencode.status).toBe("unchanged");
    expect(await readFile(copilotPath, "utf8")).toBe(copilotAfterFirst);
    expect(await readFile(opencodePath, "utf8")).toBe(opencodeAfterFirst);

    const codexAfterSecond = JSON.parse(
      await readFile(codexPath, "utf8"),
    ) as typeof codexAfterFirst;
    const agyAfterSecond = JSON.parse(await readFile(agyPath, "utf8")) as typeof agyAfterFirst;
    expect(codexAfterSecond.hooks.Stop).toHaveLength(2);
    expect(agyAfterSecond["rex-agents"].Stop).toHaveLength(1);

    const newBinPath = join(dir, "new's bin", "rex-agents.mjs");
    const third = await applyHooksSetup({ ...paths, binPath: newBinPath });
    expect(third.codex.status).toBe("updated");
    expect(third.agy.status).toBe("updated");
    expect(third.copilot.status).toBe("updated");
    expect(third.opencode.status).toBe("updated");

    const codexAfterThird = JSON.parse(await readFile(codexPath, "utf8")) as typeof codexAfterFirst;
    const agyAfterThird = JSON.parse(await readFile(agyPath, "utf8")) as typeof agyAfterFirst;
    expect(codexAfterThird.hooks.Stop).toHaveLength(2);
    expect(codexAfterThird.hooks.Stop[1]?.hooks[0]?.command).toBe(
      `${posixQuote(process.execPath)} ${posixQuote(newBinPath)} hook codex-stop`,
    );
    expect(agyAfterThird["rex-agents"].Stop).toHaveLength(1);
    expect(agyAfterThird["rex-agents"].Stop[0]?.command).toBe(
      `${posixQuote(process.execPath)} ${posixQuote(newBinPath)} hook agy-stop`,
    );
    expect(JSON.parse(await readFile(copilotPath, "utf8"))).toMatchObject({
      hooks: {
        agentStop: [
          { bash: `${posixQuote(process.execPath)} ${posixQuote(newBinPath)} hook copilot-stop` },
        ],
      },
    });
    expect(await readFile(opencodePath, "utf8")).toContain(
      `const REX_AGENTS_BIN = ${JSON.stringify(newBinPath)};`,
    );
  });

  it("formats CLI-first setup guide with skill, Rex, and optional MCP snippets", () => {
    const guide = formatSetupGuide("/Users/example/rex-agents");
    expect(guide).toContain("cd /Users/example/rex-agents && pnpm add -g link:.");
    expect(guide).toContain("npm install -g rex-agents");
    expect(guide).toContain("rex-agents setup --apply");
    expect(guide).toContain("node /Users/example/rex-agents/bin/rex-agents.mjs setup --apply");
    expect(guide).toContain("npx skills add mattpjohnston/rex-agents");
    expect(guide).toContain("Optional: register the stdio MCP server");
    expect(guide).toContain(
      "claude mcp add --scope user rex-agents -- node /Users/example/rex-agents/bin/rex-agents.mjs mcp",
    );
    expect(guide).toContain(
      "codex mcp add rex-agents -- node /Users/example/rex-agents/bin/rex-agents.mjs mcp",
    );
    expect(guide).toContain(
      "agy mcp add rex-agents node /Users/example/rex-agents/bin/rex-agents.mjs mcp",
    );
    expect(guide).toContain("mcp_config.json");
    expect(guide).toContain('dofile("/Users/example/rex-agents/rex/agents.lua")');
    expect(guide).toContain("rex_agents_toggle_drawer");
    expect(guide).toContain("rex_agents_picker");
    expect(guide).toContain("rex_agents_cycle_layout");
    expect(guide).toContain("rex_agents_takeover");
    expect(guide).toContain("rex_agents_jump_parent");
    expect(guide).toContain("rex_agents_next_waiting");
  });
});
