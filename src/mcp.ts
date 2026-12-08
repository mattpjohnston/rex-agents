import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  defaultIdentity,
  defaultSessionId,
  formatMessages,
  readAgentInbox,
  sendAgentMessage,
} from "./messages.ts";
import { listRexHosts, type RexHostInfo } from "./rex.ts";
import {
  cancelWorker,
  changeWorkerLayout,
  closeWorker,
  delegateWorker,
  formatWorkerInspection,
  formatWorkerList,
  inspectWorker,
  listSessionWorkers,
  sendToWorker,
  waitForWorkers,
  type DelegateInput,
  type TurnOutcomeReport,
  type WorkerInspection,
} from "./runtime.ts";
import {
  AccessMode,
  AgentKind,
  EffortLevel,
  LayoutMode,
  WorkerLifecycle,
  errorText,
  isRecord,
  type AgentMessage,
  type WorkerRecord,
} from "./types.ts";

export const MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MCP_SERVER_INFO = {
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

type JsonRpcId = string | number | null;

interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcErrorObject };

interface McpToolContent {
  type: "text";
  text: string;
}

interface McpToolResult {
  content: McpToolContent[];
  isError?: boolean;
}

interface McpToolDefinition {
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
  listRexHosts: () => Promise<RexHostInfo[]>;
  listSessionWorkers: (options?: {
    sessionId?: string | null;
    includeTerminal?: boolean;
  }) => Promise<WorkerRecord[]>;
  inspectWorker: (query: string, options?: { lines?: number }) => Promise<WorkerInspection>;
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

const RexDelegateSchema = Type.Object(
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

const RexWorkerSendSchema = Type.Object(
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

const RexWorkerControlSchema = Type.Object(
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

const RexMessageSchema = Type.Object(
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

const MCP_TOOLS: readonly McpToolDefinition[] = [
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

function formatHostList(hosts: readonly RexHostInfo[]): string {
  if (hosts.length === 0) return "No remote Rex hosts configured.";
  return hosts
    .map((h) => {
      const endpoints = h.endpoints.length > 0 ? ` (${h.endpoints.join(", ")})` : "";
      return `${h.label} [id=${h.id}]${endpoints}`;
    })
    .join("\n");
}

const DEFAULT_DEPS: McpDeps = {
  delegateWorker,
  sendToWorker,
  waitForWorkers,
  listRexHosts,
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
        ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
        ...(args.access !== undefined ? { access: args.access } : {}),
        ...(args.layout !== undefined ? { layout: args.layout } : {}),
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
          return textResult(formatWorkerInspection(inspected));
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
          const hosts = await deps.listRexHosts();
          return textResult(formatHostList(hosts));
        }
      }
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

function createMcpHandler(
  overrides?: Partial<McpDeps>,
): (raw: unknown) => Promise<JsonRpcResponse | null> {
  const deps: McpDeps = { ...DEFAULT_DEPS, ...overrides };

  return async (raw: unknown): Promise<JsonRpcResponse | null> => {
    if (!isRecord(raw)) {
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
          isRecord(params) &&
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
        if (!isRecord(params) || typeof params.name !== "string" || params.name.length === 0) {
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
      const id = isRecord(parsed) && isJsonRpcId(parsed.id) ? parsed.id : null;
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
