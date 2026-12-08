import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { formatMessages, readAgentInbox, sendAgentMessage } from "./messages.ts";
import type { RexHostInfo } from "./rex.ts";
import {
  cancelWorker,
  changeWorkerLayout,
  closeWorker,
  delegateWorker,
  inspectWorker,
  listAvailableHosts,
  listSessionWorkers,
  sendToWorker,
  waitForWorkers,
  type DelegateInput,
  type TurnOutcomeReport,
} from "./runtime.ts";
import {
  AccessMode,
  AgentKind,
  EffortLevel,
  LayoutMode,
  WorkerLifecycle,
  errorText,
  type AgentMessage,
  type TurnResult,
  type WorkerRecord,
} from "./types.ts";

export const MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = {
  name: "rex-agents",
  version: "0.1.0",
} as const;

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcErrorObject };

export interface McpToolContent {
  type: "text";
  text: string;
}

export interface McpToolResult {
  content: McpToolContent[];
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: TSchema;
}

export interface McpDeps {
  delegateWorker: (input: DelegateInput) => Promise<TurnOutcomeReport>;
  sendToWorker: (
    query: string,
    message: string,
    options?: { wait?: boolean; timeoutSeconds?: number },
  ) => Promise<TurnOutcomeReport>;
  waitForWorkers: (
    queries: readonly string[],
    options?: { timeoutSeconds?: number },
  ) => Promise<TurnOutcomeReport[]>;
  listAvailableHosts: () => Promise<RexHostInfo[]>;
  listSessionWorkers: (options?: {
    sessionId?: string | null;
    includeTerminal?: boolean;
  }) => Promise<WorkerRecord[]>;
  inspectWorker: (
    query: string,
    options?: { lines?: number },
  ) => Promise<{
    worker: WorkerRecord;
    screenTail: string | null;
    latestResult: TurnResult | null;
    diffStat: string | null;
  }>;
  cancelWorker: (query: string) => Promise<WorkerRecord>;
  closeWorker: (query: string) => Promise<WorkerRecord>;
  changeWorkerLayout: (
    query: string,
    layout: LayoutMode,
    options?: { focus?: boolean },
  ) => Promise<WorkerRecord>;
  sendAgentMessage: (input: {
    from: string;
    to: string;
    body: string;
    sessionId?: string | null;
  }) => Promise<AgentMessage>;
  readAgentInbox: (options: {
    reader: string;
    sessionId?: string | null;
    markRead?: boolean;
    includeAll?: boolean;
  }) => Promise<AgentMessage[]>;
  formatMessages: (messages: readonly AgentMessage[]) => string;
}

export const RexDelegateSchema = Type.Object(
  {
    agent: AgentKind,
    task: Type.String({ minLength: 1, description: "Initial task or prompt for the worker" }),
    name: Type.Optional(Type.String({ minLength: 1, description: "Short worker name" })),
    lifecycle: Type.Optional(WorkerLifecycle),
    access: Type.Optional(AccessMode),
    layout: Type.Optional(LayoutMode),
    visible: Type.Optional(
      Type.Boolean({ description: "Open drawer expanded instead of minimized" }),
    ),
    worktree: Type.Optional(Type.Boolean({ description: "Run inside an isolated git worktree" })),
    background: Type.Optional(
      Type.Boolean({ description: "Return immediately without waiting for turn completion" }),
    ),
    keepOpen: Type.Optional(Type.Boolean({ description: "Keep terminal pane open after exit" })),
    model: Type.Optional(Type.String({ minLength: 1 })),
    effort: Type.Optional(EffortLevel),
    continueFrom: Type.Optional(
      Type.String({ minLength: 1, description: "Existing worker ID or name to resume from" }),
    ),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    host: Type.Optional(
      Type.String({ minLength: 1, description: "Remote Rex host label to offload execution to" }),
    ),
    notifyParent: Type.Optional(
      Type.Boolean({
        description: "Notify/wake parent session when worker finishes a turn",
      }),
    ),
  },
  { additionalProperties: false },
);

export const RexWorkerSendSchema = Type.Object(
  {
    worker: Type.String({ minLength: 1, description: "Worker ID, name, or Rex block ID" }),
    message: Type.String({ minLength: 1, description: "Follow-up prompt to send" }),
    wait: Type.Optional(
      Type.Boolean({ description: "Wait for the turn to complete (default true)" }),
    ),
    timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  },
  { additionalProperties: false },
);

export const RexWorkerControlSchema = Type.Object(
  {
    operation: Type.Union([
      Type.Literal("list"),
      Type.Literal("wait"),
      Type.Literal("inspect"),
      Type.Literal("cancel"),
      Type.Literal("close"),
      Type.Literal("layout"),
      Type.Literal("hosts"),
    ]),
    worker: Type.Optional(Type.String({ minLength: 1 })),
    workers: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    layout: Type.Optional(LayoutMode),
    focus: Type.Optional(Type.Boolean()),
    lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    includeTerminal: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const RexMessageSchema = Type.Object(
  {
    operation: Type.Union([Type.Literal("send"), Type.Literal("inbox")]),
    to: Type.Optional(Type.String({ minLength: 1 })),
    body: Type.Optional(Type.String({ minLength: 1 })),
    from: Type.Optional(Type.String({ minLength: 1 })),
    markRead: Type.Optional(Type.Boolean()),
    includeAll: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "rex_delegate",
    description:
      "Spawn an ephemeral or persistent interactive CLI agent (claude, codex, pi, agy) inside Rex. Defaults to lifecycle='ephemeral', layout='drawer' (minimized), access='write'.",
    inputSchema: RexDelegateSchema,
  },
  {
    name: "rex_worker_send",
    description: "Send a follow-up prompt to a warm persistent worker.",
    inputSchema: RexWorkerSendSchema,
  },
  {
    name: "rex_worker_control",
    description:
      "List, wait on, inspect, cancel, close, change layout of Rex agent workers, or list remote Rex hosts.",
    inputSchema: RexWorkerControlSchema,
  },
  {
    name: "rex_message",
    description: "Send a message to another agent or read your agent inbox.",
    inputSchema: RexMessageSchema,
  },
];

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number";
}

function validateArgs<T extends TSchema>(schema: T, raw: unknown): Static<T> {
  if (!Value.Check(schema, raw)) {
    const [first] = Value.Errors(schema, raw);
    throw new InvalidParamsError(
      `Invalid params at ${first?.instancePath || "/"}: ${first?.message ?? "schema mismatch"}`,
    );
  }
  return raw as Static<T>;
}

function textResult(text: string, isError = false): McpToolResult {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

function defaultIdentity(): string {
  return process.env.REX_AGENT_NAME?.trim() || "coordinator";
}

function defaultSessionId(): string | null {
  return process.env.REX_SESSION?.trim() || null;
}

function formatWorkerList(workers: readonly WorkerRecord[]): string {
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

function formatHostList(hosts: readonly RexHostInfo[]): string {
  if (hosts.length === 0) return "No remote Rex hosts configured.";
  return hosts
    .map((h) => {
      const endpoints = h.endpoints.length > 0 ? ` (${h.endpoints.join(", ")})` : "";
      return `${h.label} [id=${h.id}]${endpoints}`;
    })
    .join("\n");
}

function formatInspection(data: {
  worker: WorkerRecord;
  screenTail: string | null;
  latestResult: TurnResult | null;
  diffStat: string | null;
}): string {
  const { worker, screenTail, latestResult, diffStat } = data;
  const branch = worker.worktree?.branch ?? worker.continuedWorktree?.branch;
  const lines = [
    `Worker: ${worker.name} [${worker.agent}] (${worker.id})`,
    `Status: ${worker.status} · layout=${worker.layout} · lifecycle=${worker.lifecycle} · turn=${worker.turnSeq}`,
  ];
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
  if (screenTail) {
    lines.push("", "Screen tail:", screenTail);
  }
  return lines.join("\n");
}

const DEFAULT_DEPS: McpDeps = {
  delegateWorker,
  sendToWorker,
  waitForWorkers,
  listAvailableHosts,
  listSessionWorkers,
  inspectWorker,
  cancelWorker,
  closeWorker,
  changeWorkerLayout,
  sendAgentMessage,
  readAgentInbox,
  formatMessages,
};

async function callTool(name: string, rawArgs: unknown, deps: McpDeps): Promise<McpToolResult> {
  const argsObj = rawArgs === undefined ? {} : rawArgs;

  switch (name) {
    case "rex_delegate": {
      const args = validateArgs(RexDelegateSchema, argsObj);
      const input: DelegateInput = {
        agent: args.agent,
        task: args.task,
        lifecycle: args.lifecycle ?? "ephemeral",
        access: args.access ?? "write",
        layout: args.layout ?? "drawer",
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.visible !== undefined ? { visible: args.visible } : {}),
        ...(args.worktree !== undefined ? { worktree: args.worktree } : {}),
        ...(args.background !== undefined ? { background: args.background } : {}),
        ...(args.keepOpen !== undefined ? { keepOpen: args.keepOpen } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.effort !== undefined ? { effort: args.effort } : {}),
        ...(args.continueFrom !== undefined ? { continueFrom: args.continueFrom } : {}),
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
        ...(args.host !== undefined ? { host: args.host } : {}),
        ...(args.notifyParent !== undefined ? { notifyParent: args.notifyParent } : {}),
      };
      const report = await deps.delegateWorker(input);
      return textResult(report.formatted);
    }

    case "rex_worker_send": {
      const args = validateArgs(RexWorkerSendSchema, argsObj);
      const report = await deps.sendToWorker(args.worker, args.message, {
        wait: args.wait ?? true,
        ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
      });
      return textResult(report.formatted);
    }

    case "rex_worker_control": {
      const args = validateArgs(RexWorkerControlSchema, argsObj);
      switch (args.operation) {
        case "list": {
          const workers = await deps.listSessionWorkers(
            args.includeTerminal !== undefined
              ? { includeTerminal: args.includeTerminal }
              : undefined,
          );
          return textResult(formatWorkerList(workers));
        }
        case "wait": {
          const queries = args.workers ?? (args.worker ? [args.worker] : []);
          if (queries.length === 0) {
            throw new InvalidParamsError("rex_worker_control wait requires 'worker' or 'workers'");
          }
          const reports = await deps.waitForWorkers(
            queries,
            args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : undefined,
          );
          return textResult(reports.map((r) => r.formatted).join("\n\n---\n\n"));
        }
        case "inspect": {
          if (!args.worker) {
            throw new InvalidParamsError("rex_worker_control inspect requires 'worker'");
          }
          const inspected = await deps.inspectWorker(
            args.worker,
            args.lines !== undefined ? { lines: args.lines } : undefined,
          );
          return textResult(formatInspection(inspected));
        }
        case "cancel": {
          if (!args.worker) {
            throw new InvalidParamsError("rex_worker_control cancel requires 'worker'");
          }
          const worker = await deps.cancelWorker(args.worker);
          return textResult(`Cancelled worker ${worker.name} (${worker.id}).`);
        }
        case "close": {
          if (!args.worker) {
            throw new InvalidParamsError("rex_worker_control close requires 'worker'");
          }
          const worker = await deps.closeWorker(args.worker);
          return textResult(`Closed worker ${worker.name} (${worker.id}) [${worker.status}].`);
        }
        case "layout": {
          if (!args.worker || !args.layout) {
            throw new InvalidParamsError(
              "rex_worker_control layout requires both 'worker' and 'layout'",
            );
          }
          const worker = await deps.changeWorkerLayout(
            args.worker,
            args.layout,
            args.focus !== undefined ? { focus: args.focus } : undefined,
          );
          return textResult(
            `Moved worker ${worker.name} (${worker.id}) to layout=${worker.layout}.`,
          );
        }
        case "hosts": {
          const hosts = await deps.listAvailableHosts();
          return textResult(formatHostList(hosts));
        }
      }
      break;
    }

    case "rex_message": {
      const args = validateArgs(RexMessageSchema, argsObj);
      if (args.operation === "send") {
        if (!args.to || !args.body) {
          throw new InvalidParamsError("rex_message send requires 'to' and 'body'");
        }
        const message = await deps.sendAgentMessage({
          from: args.from ?? defaultIdentity(),
          to: args.to,
          body: args.body,
          sessionId: defaultSessionId(),
        });
        return textResult(`Sent message ${message.id} (${message.from} -> ${message.to}).`);
      }
      const messages = await deps.readAgentInbox({
        reader: args.from ?? defaultIdentity(),
        sessionId: defaultSessionId(),
        ...(args.markRead !== undefined ? { markRead: args.markRead } : {}),
        ...(args.includeAll !== undefined ? { includeAll: args.includeAll } : {}),
      });
      const formatted = deps.formatMessages(messages);
      return textResult(formatted || "Inbox empty.");
    }

    default:
      throw new InvalidParamsError(`Unknown tool: ${name}`);
  }
}

export function createMcpHandler(
  overrides?: Partial<McpDeps>,
): (raw: unknown) => Promise<JsonRpcResponse | null> {
  const deps: McpDeps = { ...DEFAULT_DEPS, ...overrides };

  return async (raw: unknown): Promise<JsonRpcResponse | null> => {
    if (!isObject(raw)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: "Invalid Request" },
      };
    }

    const hasId = "id" in raw && raw.id !== undefined;
    const id: JsonRpcId = hasId && isJsonRpcId(raw.id) ? raw.id : null;

    if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string" || raw.method.length === 0) {
      if (!hasId) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: "Invalid Request" },
      };
    }

    if (hasId && !isJsonRpcId(raw.id)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: "Invalid request id" },
      };
    }

    if (!hasId) {
      // JSON-RPC notifications (e.g. notifications/initialized) must never receive a response.
      return null;
    }

    const { method, params } = raw;

    switch (method) {
      case "initialize": {
        const requested =
          isObject(params) &&
          typeof params.protocolVersion === "string" &&
          params.protocolVersion.trim().length > 0
            ? params.protocolVersion.trim()
            : MCP_DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: {} },
            serverInfo: MCP_SERVER_INFO,
          },
        };
      }

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };

      case "tools/call": {
        if (!isObject(params) || typeof params.name !== "string" || params.name.length === 0) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: JSON_RPC_ERRORS.INVALID_PARAMS,
              message: "tools/call requires params.name",
            },
          };
        }
        try {
          const result = await callTool(params.name, params.arguments, deps);
          return { jsonrpc: "2.0", id, result };
        } catch (error) {
          if (error instanceof InvalidParamsError) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: JSON_RPC_ERRORS.INVALID_PARAMS, message: error.message },
            };
          }
          return {
            jsonrpc: "2.0",
            id,
            result: textResult(errorText(error), true),
          };
        }
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: JSON_RPC_ERRORS.METHOD_NOT_FOUND,
            message: `Method not found: ${method}`,
          },
        };
    }
  };
}

export async function runMcpServer(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  overrides?: Partial<McpDeps>,
): Promise<void> {
  const handle = createMcpHandler(overrides);
  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  const writeResponse = (response: JsonRpcResponse): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      writeResponse({
        jsonrpc: "2.0",
        id: null,
        error: { code: JSON_RPC_ERRORS.PARSE_ERROR, message: "Parse error" },
      });
      return;
    }

    try {
      const response = await handle(parsed);
      if (response) writeResponse(response);
    } catch (error) {
      const id = isObject(parsed) && isJsonRpcId(parsed.id) ? parsed.id : null;
      writeResponse({
        jsonrpc: "2.0",
        id,
        error: { code: JSON_RPC_ERRORS.INTERNAL_ERROR, message: errorText(error) },
      });
    }
  };

  await new Promise<void>((resolvePromise, rejectPromise) => {
    rl.on("line", (line) => {
      const task = processLine(line);
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    });
    rl.once("error", rejectPromise);
    rl.once("close", () => {
      void Promise.allSettled(inFlight).then(() => resolvePromise());
    });
  });
}
