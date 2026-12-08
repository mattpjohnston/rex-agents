import { handleStopHook, type HookKind } from "./hook.ts";
import { runMcpServer } from "./mcp.ts";
import { formatMessages, readAgentInbox, sendAgentMessage } from "./messages.ts";
import {
  cancelWorker,
  changeWorkerLayout,
  closeWorker,
  delegateWorker,
  inspectWorker,
  listAvailableHosts,
  listSessionWorkers,
  sendToWorker,
  takeoverWorker,
  waitForWorkers,
} from "./runtime.ts";
import { applyHooksSetup, defaultRepoRoot, formatSetupGuide } from "./setup.ts";
import {
  AccessMode,
  AgentKind,
  EffortLevel,
  LayoutMode,
  errorText,
  parseSchema,
  type WorkerRecord,
} from "./types.ts";

interface ParsedFlags {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

function parseArgs(
  argv: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): ParsedFlags {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    const name = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (boolFlags.has(name)) {
      if (inlineValue !== undefined) {
        flags.set(name, inlineValue !== "false" && inlineValue !== "0");
      } else {
        flags.set(name, true);
      }
      continue;
    }

    if (valueFlags.has(name)) {
      if (inlineValue !== undefined) {
        flags.set(name, inlineValue);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for --${name}`);
      }
      flags.set(name, next);
      i += 1;
      continue;
    }

    throw new Error(`Unknown flag: --${name}`);
  }

  return { flags, positionals };
}

function stringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function numberFlag(flags: Map<string, string | boolean>, name: string): number | undefined {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid numeric value for --${name}: ${raw}`);
  }
  return parsed;
}

function intFlag(flags: Map<string, string | boolean>, name: string): number | undefined {
  const parsed = numberFlag(flags, name);
  if (parsed === undefined) return undefined;
  if (!Number.isInteger(parsed)) {
    throw new Error(`Expected integer value for --${name}: ${parsed}`);
  }
  return parsed;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

function formatWorkersTable(workers: readonly WorkerRecord[]): string {
  if (workers.length === 0) return "No workers found.";
  return workers
    .map((w) => {
      const branch = w.worktree?.branch ?? w.continuedWorktree?.branch;
      const parts = [w.id.slice(0, 12), `${w.name} [${w.agent}]`, w.status, w.layout, w.lifecycle];
      if (w.host) parts.push(`host=${w.host}`);
      if (branch) parts.push(`branch=${branch}`);
      if (w.waiting) parts.push(`waiting:${w.waiting.kind}`);
      return parts.join("  ");
    })
    .join("\n");
}

function defaultIdentity(): string {
  return process.env.REX_AGENT_NAME?.trim() || "coordinator";
}

function defaultSessionId(): string | null {
  return process.env.REX_SESSION?.trim() || null;
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function usage(): string {
  return [
    "Usage: rex-agents <command> [options]",
    "",
    "Commands:",
    "  mcp                                  Start stdio MCP server",
    "  run <agent> <task...>                Spawn an agent worker (claude|codex|pi|agy)",
    "    --name <name> --persistent --access <write|inspect|read> --layout <drawer|split|tab>",
    "    --visible --worktree --bg --keep-open --model <m> --effort <level>",
    "    --continue <worker> --cwd <dir> --timeout <sec> --host <label> --no-notify --json",
    "  hosts                                List configured remote Rex hosts (--json)",
    "  send <worker> <message...>           Send follow-up prompt (--bg --timeout <sec> --json)",
    "  list                                 List workers (--all --session <id> --json)",
    "  wait <worker...>                     Wait for workers (--timeout <sec> --json)",
    "  inspect <worker>                     Inspect worker state & screen (--lines <n> --json)",
    "  cancel <worker>                      Cancel a running worker (--json)",
    "  close <worker>                       Close a worker and clean up (--json)",
    "  takeover <worker>                    Claim a worker pane for manual control (--json)",
    "  layout <worker> <drawer|split|tab>   Move worker layout (--focus --json)",
    "  message send <to> <body...>          Send agent message (--from <sender> --json)",
    "  message inbox                        Read agent inbox (--reader <r> --peek --all --json)",
    "  hook <claude-stop|codex-stop|agy-stop>  Handle Stop hook stdin (always exits 0)",
    "  setup                                Print setup guide (--apply --dry-run --json)",
  ].join("\n");
}

export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printLine(usage());
    return;
  }

  switch (command) {
    case "mcp": {
      await runMcpServer();
      return;
    }

    case "run": {
      const { flags, positionals } = parseArgs(
        rest,
        new Set([
          "name",
          "access",
          "layout",
          "model",
          "effort",
          "continue",
          "cwd",
          "timeout",
          "host",
        ]),
        new Set(["persistent", "visible", "worktree", "bg", "keep-open", "no-notify", "json"]),
      );
      const [rawAgent, ...taskParts] = positionals;
      const task = taskParts.join(" ").trim();
      if (!rawAgent || !task) {
        throw new Error("Usage: rex-agents run <agent> <task...>");
      }
      const agent = parseSchema(AgentKind, rawAgent);
      const rawAccess = stringFlag(flags, "access");
      const rawLayout = stringFlag(flags, "layout");
      const rawEffort = stringFlag(flags, "effort");
      const name = stringFlag(flags, "name");
      const model = stringFlag(flags, "model");
      const continueFrom = stringFlag(flags, "continue");
      const cwd = stringFlag(flags, "cwd");
      const host = stringFlag(flags, "host");
      const timeoutSeconds = numberFlag(flags, "timeout");

      const report = await delegateWorker({
        agent,
        task,
        lifecycle: boolFlag(flags, "persistent") ? "persistent" : "ephemeral",
        ...(name !== undefined ? { name } : {}),
        ...(rawAccess !== undefined ? { access: parseSchema(AccessMode, rawAccess) } : {}),
        ...(rawLayout !== undefined ? { layout: parseSchema(LayoutMode, rawLayout) } : {}),
        ...(boolFlag(flags, "visible") ? { visible: true } : {}),
        ...(boolFlag(flags, "worktree") ? { worktree: true } : {}),
        ...(boolFlag(flags, "bg") ? { background: true } : {}),
        ...(boolFlag(flags, "keep-open") ? { keepOpen: true } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(rawEffort !== undefined ? { effort: parseSchema(EffortLevel, rawEffort) } : {}),
        ...(continueFrom !== undefined ? { continueFrom } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(host !== undefined ? { host } : {}),
        ...(boolFlag(flags, "no-notify") ? { notifyParent: false } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      });

      if (boolFlag(flags, "json")) {
        printJson(report);
      } else {
        printLine(report.formatted);
      }
      return;
    }

    case "hosts": {
      const { flags } = parseArgs(rest, new Set(), new Set(["json"]));
      const hosts = await listAvailableHosts();
      if (boolFlag(flags, "json")) {
        printJson(hosts);
      } else if (hosts.length === 0) {
        printLine("No remote Rex hosts configured.");
      } else {
        printLine(
          hosts
            .map((h) => {
              const endpoints = h.endpoints.length > 0 ? `  ${h.endpoints.join(", ")}` : "";
              return `${h.label}  ${h.id}${endpoints}`;
            })
            .join("\n"),
        );
      }
      return;
    }

    case "send": {
      const { flags, positionals } = parseArgs(rest, new Set(["timeout"]), new Set(["bg", "json"]));
      const [worker, ...messageParts] = positionals;
      const message = messageParts.join(" ").trim();
      if (!worker || !message) {
        throw new Error("Usage: rex-agents send <worker> <message...>");
      }
      const timeoutSeconds = numberFlag(flags, "timeout");
      const report = await sendToWorker(worker, message, {
        wait: !boolFlag(flags, "bg"),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      });
      if (boolFlag(flags, "json")) {
        printJson(report);
      } else {
        printLine(report.formatted);
      }
      return;
    }

    case "list": {
      const { flags } = parseArgs(rest, new Set(["session"]), new Set(["all", "json"]));
      const sessionId = stringFlag(flags, "session");
      const workers = await listSessionWorkers({
        includeTerminal: boolFlag(flags, "all"),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
      if (boolFlag(flags, "json")) {
        printJson(workers);
      } else {
        printLine(formatWorkersTable(workers));
      }
      return;
    }

    case "wait": {
      const { flags, positionals } = parseArgs(rest, new Set(["timeout"]), new Set(["json"]));
      if (positionals.length === 0) {
        throw new Error("Usage: rex-agents wait <worker...>");
      }
      const timeoutSeconds = numberFlag(flags, "timeout");
      const reports = await waitForWorkers(
        positionals,
        timeoutSeconds !== undefined ? { timeoutSeconds } : undefined,
      );
      if (boolFlag(flags, "json")) {
        printJson(reports);
      } else {
        printLine(reports.map((r) => r.formatted).join("\n\n---\n\n"));
      }
      return;
    }

    case "inspect": {
      const { flags, positionals } = parseArgs(rest, new Set(["lines"]), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) {
        throw new Error("Usage: rex-agents inspect <worker>");
      }
      const lines = intFlag(flags, "lines");
      const result = await inspectWorker(worker, lines !== undefined ? { lines } : undefined);
      if (boolFlag(flags, "json")) {
        printJson(result);
        return;
      }
      const out = [
        `${result.worker.name} [${result.worker.agent}] (${result.worker.id})`,
        `status=${result.worker.status} layout=${result.worker.layout} lifecycle=${result.worker.lifecycle} turn=${result.worker.turnSeq}`,
      ];
      if (result.worker.host) out.push(`host=${result.worker.host}`);
      if (result.worker.cwd) out.push(`cwd=${result.worker.cwd}`);
      if (result.diffStat) out.push("", "Diff stat:", result.diffStat);
      if (result.latestResult) {
        out.push(
          "",
          `Turn #${result.latestResult.seq} (${result.latestResult.outcome}):`,
          result.latestResult.assistantText || "(empty)",
        );
      }
      if (result.screenTail) out.push("", "Screen tail:", result.screenTail);
      printLine(out.join("\n"));
      return;
    }

    case "cancel": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) throw new Error("Usage: rex-agents cancel <worker>");
      const updated = await cancelWorker(worker);
      if (boolFlag(flags, "json")) printJson(updated);
      else printLine(`Cancelled ${updated.name} (${updated.id}).`);
      return;
    }

    case "close": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) throw new Error("Usage: rex-agents close <worker>");
      const updated = await closeWorker(worker);
      if (boolFlag(flags, "json")) printJson(updated);
      else printLine(`Closed ${updated.name} (${updated.id}) [${updated.status}].`);
      return;
    }

    case "takeover": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) throw new Error("Usage: rex-agents takeover <worker>");
      const res = await takeoverWorker(worker);
      if (boolFlag(flags, "json")) printJson(res);
      else printLine(`Worker ${res.worker.name} (${res.worker.id}): ${res.status}.`);
      return;
    }

    case "layout": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["focus", "json"]));
      const [worker, rawLayout] = positionals;
      if (!worker || !rawLayout) {
        throw new Error("Usage: rex-agents layout <worker> <drawer|split|tab>");
      }
      const layout = parseSchema(LayoutMode, rawLayout);
      const updated = await changeWorkerLayout(worker, layout, {
        focus: boolFlag(flags, "focus"),
      });
      if (boolFlag(flags, "json")) printJson(updated);
      else printLine(`Moved ${updated.name} (${updated.id}) to ${updated.layout}.`);
      return;
    }

    case "message": {
      const [subcommand, ...subRest] = rest;
      if (subcommand === "send") {
        const { flags, positionals } = parseArgs(subRest, new Set(["from"]), new Set(["json"]));
        const [to, ...bodyParts] = positionals;
        const body = bodyParts.join(" ").trim();
        if (!to || !body) {
          throw new Error("Usage: rex-agents message send <to> <body...>");
        }
        const msg = await sendAgentMessage({
          from: stringFlag(flags, "from") ?? defaultIdentity(),
          to,
          body,
          sessionId: defaultSessionId(),
        });
        if (boolFlag(flags, "json")) printJson(msg);
        else printLine(`Sent ${msg.id}: ${msg.from} -> ${msg.to}`);
        return;
      }
      if (subcommand === "inbox") {
        const { flags } = parseArgs(subRest, new Set(["reader"]), new Set(["peek", "all", "json"]));
        const messages = await readAgentInbox({
          reader: stringFlag(flags, "reader") ?? defaultIdentity(),
          sessionId: defaultSessionId(),
          markRead: !boolFlag(flags, "peek"),
          includeAll: boolFlag(flags, "all"),
        });
        if (boolFlag(flags, "json")) printJson(messages);
        else printLine(formatMessages(messages) || "Inbox empty.");
        return;
      }
      throw new Error("Usage: rex-agents message <send|inbox> ...");
    }

    case "hook": {
      // Stop hooks must never fail or block the host CLI.
      try {
        const rawKind = rest[0];
        if (rawKind !== "claude-stop" && rawKind !== "codex-stop" && rawKind !== "agy-stop") {
          return;
        }
        const kind: HookKind = rawKind;
        const stdinText = await readAllStdin();
        await handleStopHook(kind, stdinText);
      } catch (error) {
        if (process.env.REX_AGENTS_DEBUG === "1") {
          process.stderr.write(`rex-agents hook error: ${errorText(error)}\n`);
        }
      }
      return;
    }

    case "setup": {
      const { flags } = parseArgs(rest, new Set(), new Set(["apply", "dry-run", "json"]));
      if (boolFlag(flags, "apply")) {
        const result = await applyHooksSetup({ dryRun: boolFlag(flags, "dry-run") });
        if (boolFlag(flags, "json")) {
          printJson(result);
        } else {
          const prefix = result.dryRun ? "[dry-run] " : "";
          printLine(`${prefix}Codex hooks (${result.codex.path}): ${result.codex.status}`);
          printLine(`${prefix}Antigravity hooks (${result.agy.path}): ${result.agy.status}`);
        }
        return;
      }
      printLine(formatSetupGuide(defaultRepoRoot()));
      return;
    }

    default:
      throw new Error(`Unknown command: ${command}\n\n${usage()}`);
  }
}
