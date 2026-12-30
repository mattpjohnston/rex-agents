import { readFile } from "node:fs/promises";
import { isatty } from "node:tty";
import { handleStopHook, type HookKind } from "./hook.ts";
import { runMcpServer } from "./mcp.ts";
import { listRexHosts } from "./rex.ts";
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
  takeoverWorker,
  waitForWorkers,
} from "./runtime.ts";
import { applyHooksSetup, defaultRepoRoot, formatSetupGuide } from "./setup.ts";
import { AccessMode, AgentKind, EffortLevel, LayoutMode, errorText, parseSchema } from "./types.ts";
import { PACKAGE_VERSION } from "./version.ts";

export type PromptSource =
  | { kind: "inline"; text: string }
  | { kind: "file"; path: string }
  | { kind: "stdin" };

export interface CliIO {
  stdinIsTTY: boolean;
  readStdin: () => Promise<string>;
  readFile: (path: string) => Promise<string>;
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
}

export interface CliDeps {
  runMcpServer: typeof runMcpServer;
  delegateWorker: typeof delegateWorker;
  listRexHosts: typeof listRexHosts;
  sendToWorker: typeof sendToWorker;
  listSessionWorkers: typeof listSessionWorkers;
  waitForWorkers: typeof waitForWorkers;
  inspectWorker: typeof inspectWorker;
  cancelWorker: typeof cancelWorker;
  closeWorker: typeof closeWorker;
  takeoverWorker: typeof takeoverWorker;
  changeWorkerLayout: typeof changeWorkerLayout;
  handleStopHook: typeof handleStopHook;
  applyHooksSetup: typeof applyHooksSetup;
  formatSetupGuide: typeof formatSetupGuide;
  defaultRepoRoot: typeof defaultRepoRoot;
}

export type CommandName =
  | "mcp"
  | "run"
  | "hosts"
  | "send"
  | "list"
  | "wait"
  | "inspect"
  | "cancel"
  | "close"
  | "takeover"
  | "layout"
  | "hook"
  | "setup";

export const COMMAND_USAGE: Record<CommandName, string> = {
  run: [
    "Usage: rex-agents run <agent> [options] [task...]",
    "",
    "Spawn an interactive agent worker (claude|codex|pi|agy|opencode|copilot) inside Rex.",
    "Pass the prompt inline, with --file <path> (or --file - for stdin), with --stdin,",
    "or by piping stdin (for example with a single-quoted heredoc <<'EOF').",
    "",
    "Options:",
    "  --file <path>                  Read prompt from UTF-8 file (use - for stdin)",
    "  --stdin                        Read prompt from stdin",
    "  --name <name>                  Short worker name",
    "  --persistent                   Keep worker warm and idle between turns",
    "  --access <write|inspect|read>  Use inspect for reviews, read for restrictions,",
    "                                 write for changes (default). Local YOLO grants",
    "                                 full tools to inspect and write when configured.",
    "  --layout <drawer|split|tab>    Pane layout (default: drawer)",
    "  --visible                      Open drawer expanded instead of minimized",
    "  --worktree                     Run inside an isolated git worktree",
    "  --bg                           Return immediately without waiting for completion",
    "  --keep-open                    Keep terminal pane open after exit",
    "  --model <model>                Override agent model",
    "  --effort <level>               Effort level (off|minimal|low|medium|high|xhigh|max; OpenCode requires --model)",
    "  --continue <worker>            Resume by ID or name, inheriting access unless set",
    "  --cwd <dir>                    Working directory for the worker",
    "  --timeout <sec>                Turn timeout in seconds",
    "  --host <label>                 Remote Rex host label",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  send: [
    "Usage: rex-agents send <worker> [options] [message...]",
    "",
    "Send a follow-up prompt to a persistent worker.",
    "Pass the message inline, with --file <path> (or --file - for stdin), with --stdin,",
    "or by piping stdin (for example with a single-quoted heredoc <<'EOF').",
    "",
    "Options:",
    "  --file <path>                  Read message from UTF-8 file (use - for stdin)",
    "  --stdin                        Read message from stdin",
    "  --bg                           Return immediately without waiting for completion",
    "  --timeout <sec>                Turn timeout in seconds",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  hosts: [
    "Usage: rex-agents hosts [options]",
    "",
    "List configured remote Rex hosts.",
    "",
    "Options:",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  list: [
    "Usage: rex-agents list [options]",
    "",
    "List workers in the current or specified Rex session.",
    "",
    "Options:",
    "  --all                          Include finished workers",
    "  --stored                       Read saved records without refreshing live status",
    "  --session <id>                 Filter by Rex session ID",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  wait: [
    "Usage: rex-agents wait <worker...> [options]",
    "",
    "Wait for one or more workers to finish their current turn.",
    "",
    "Options:",
    "  --timeout <sec>                Timeout in seconds",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  inspect: [
    "Usage: rex-agents inspect <worker> [options]",
    "",
    "Show requested access, launch permissions and tools, state, diff and screen tail.",
    "",
    "Options:",
    "  --lines <n>                    Number of screen lines to include",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  cancel: [
    "Usage: rex-agents cancel <worker> [options]",
    "",
    "Cancel a running worker.",
    "",
    "Options:",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  close: [
    "Usage: rex-agents close <worker> [options]",
    "",
    "Close a worker pane and remove clean empty worktrees.",
    "",
    "Options:",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  takeover: [
    "Usage: rex-agents takeover <worker> [options]",
    "",
    "Claim a worker pane for manual interaction.",
    "",
    "Options:",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  layout: [
    "Usage: rex-agents layout <worker> <drawer|split|tab> [options]",
    "",
    "Move a worker pane to a different Rex layout.",
    "",
    "Options:",
    "  --focus                        Focus the worker pane after moving",
    "  --json                         Output JSON",
    "  -h, --help                     Show this help",
  ].join("\n"),

  mcp: [
    "Usage: rex-agents mcp [options]",
    "",
    "Start the stdio MCP server (optional fallback for sandboxed clients).",
    "",
    "Options:",
    "  -h, --help                     Show this help",
  ].join("\n"),

  hook: [
    "Usage: rex-agents hook <claude-stop|codex-stop|agy-stop|opencode-stop|copilot-stop>",
    "",
    "Handle Stop hook payload from stdin (fail-safe; always exits 0).",
    "",
    "Options:",
    "  -h, --help                     Show this help",
  ].join("\n"),

  setup: [
    "Usage: rex-agents setup [options]",
    "",
    "Print the setup guide or install global Codex, Antigravity, Copilot, and OpenCode hooks.",
    "",
    "Options:",
    "  --apply                        Install Codex, Antigravity, Copilot, and OpenCode hooks",
    "  --dry-run                      Preview hook changes without writing files",
    "  --json                         Output JSON (with --apply)",
    "  -h, --help                     Show this help",
  ].join("\n"),
};

const DEFAULT_DEPS: CliDeps = {
  runMcpServer,
  delegateWorker,
  listRexHosts,
  sendToWorker,
  listSessionWorkers,
  waitForWorkers,
  inspectWorker,
  cancelWorker,
  closeWorker,
  takeoverWorker,
  changeWorkerLayout,
  handleStopHook,
  applyHooksSetup,
  formatSetupGuide,
  defaultRepoRoot,
};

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

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function defaultCliIO(): CliIO {
  return {
    stdinIsTTY: isatty(0),
    readStdin: readAllStdin,
    readFile: (filePath) => readFile(filePath, "utf8"),
    writeStdout: (text) => {
      process.stdout.write(text);
    },
    writeStderr: (text) => {
      process.stderr.write(text);
    },
  };
}

function isCommandName(value: string): value is CommandName {
  return Object.hasOwn(COMMAND_USAGE, value);
}

function wantsHelp(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === "--") return false;
    if (token === "--help" || token === "-h") return true;
  }
  return false;
}

export function resolvePromptSource(options: {
  inlineText: string;
  file?: string;
  stdinFlag: boolean;
  stdinIsTTY: boolean;
  usageError: string;
}): PromptSource {
  const hasFile = options.file !== undefined;
  const hasInline = options.inlineText.trim().length > 0;

  if (hasFile && options.stdinFlag) {
    throw new Error("Cannot combine --file with --stdin.");
  }
  if (hasFile && hasInline) {
    throw new Error("Cannot combine --file with inline prompt text.");
  }
  if (options.stdinFlag && hasInline) {
    throw new Error("Cannot combine --stdin with inline prompt text.");
  }

  if (hasFile) {
    const filePath = options.file ?? "";
    if (filePath === "-") {
      return { kind: "stdin" };
    }
    if (!filePath.trim()) {
      throw new Error("Missing file path for --file.");
    }
    return { kind: "file", path: filePath };
  }

  if (options.stdinFlag) {
    return { kind: "stdin" };
  }

  if (hasInline) {
    return { kind: "inline", text: options.inlineText };
  }

  if (!options.stdinIsTTY) {
    return { kind: "stdin" };
  }

  throw new Error(options.usageError);
}

export async function readPrompt(
  source: PromptSource,
  io: CliIO,
  usageError: string,
): Promise<string> {
  let raw: string;
  switch (source.kind) {
    case "inline":
      raw = source.text;
      break;
    case "file":
      raw = await io.readFile(source.path);
      break;
    case "stdin":
      raw = await io.readStdin();
      break;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Prompt must not be empty.\n${usageError}`);
  }
  return trimmed;
}

function usage(): string {
  return [
    "Usage: rex-agents <command> [options]",
    "",
    "Commands:",
    "  run <agent> [task...]                Spawn an agent worker (claude|codex|pi|agy|opencode|copilot)",
    "    --file <path> --stdin --name <name> --persistent --access <write|inspect|read>",
    "    --layout <drawer|split|tab> --visible --worktree --bg --keep-open --model <m>",
    "    --effort <level> --continue <worker> --cwd <dir> --timeout <sec> --host <label> --json",
    "  send <worker> [message...]           Send follow-up prompt (--file <path> --stdin --bg --timeout <sec> --json)",
    "  list                                 List workers (--all --stored --session <id> --json)",
    "  wait <worker...>                     Wait for workers (--timeout <sec> --json)",
    "  inspect <worker>                     Inspect worker state & screen (--lines <n> --json)",
    "  cancel <worker>                      Cancel a running worker (--json)",
    "  close <worker>                       Close a worker and clean up (--json)",
    "  takeover <worker>                    Claim a worker pane for manual control (--json)",
    "  layout <worker> <drawer|split|tab>   Move worker layout (--focus --json)",
    "  hosts                                List configured remote Rex hosts (--json)",
    "  setup                                Print setup guide (--apply --dry-run --json)",
    "  mcp                                  Start stdio MCP server (optional fallback)",
    "  hook <claude-stop|codex-stop|agy-stop|opencode-stop|copilot-stop>  Handle Stop hook stdin (always exits 0)",
    "  help [command]                       Show help for a command",
    "",
    "Global options:",
    "  -h, --help                           Show help",
    "  -V, --version                        Print version",
    "",
    "Run `rex-agents <command> --help` for command-specific options.",
    "Bugs: https://github.com/mattpjohnston/rex-agents/issues",
  ].join("\n");
}

export async function main(
  argv: string[],
  options?: { deps?: Partial<CliDeps>; io?: Partial<CliIO> },
): Promise<void> {
  const deps: CliDeps = { ...DEFAULT_DEPS, ...options?.deps };
  const io: CliIO = { ...defaultCliIO(), ...options?.io };

  const printJson = (value: unknown): void => {
    io.writeStdout(`${JSON.stringify(value, null, 2)}\n`);
  };
  const printLine = (text: string): void => {
    io.writeStdout(`${text}\n`);
  };

  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    printLine(usage());
    return;
  }

  if (command === "--version" || command === "-V") {
    printLine(PACKAGE_VERSION);
    return;
  }

  if (command === "help") {
    const target = rest[0];
    if (!target || target === "--help" || target === "-h") {
      printLine(usage());
      return;
    }
    if (isCommandName(target)) {
      printLine(COMMAND_USAGE[target]);
      return;
    }
    throw new Error(`Unknown command: ${target}\n\n${usage()}`);
  }

  if (!isCommandName(command)) {
    throw new Error(`Unknown command: ${command}\n\n${usage()}`);
  }

  if (wantsHelp(rest)) {
    printLine(COMMAND_USAGE[command]);
    return;
  }

  switch (command) {
    case "mcp": {
      await deps.runMcpServer();
      return;
    }

    case "run": {
      const { flags, positionals } = parseArgs(
        rest,
        new Set([
          "file",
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
        new Set(["stdin", "persistent", "visible", "worktree", "bg", "keep-open", "json"]),
      );
      const [rawAgent, ...taskParts] = positionals;
      const usageError = "Usage: rex-agents run <agent> [--file <path> | --stdin | <task...>]";
      if (!rawAgent) {
        throw new Error(usageError);
      }
      const agent = parseSchema(AgentKind, rawAgent);
      const file = stringFlag(flags, "file");
      const source = resolvePromptSource({
        inlineText: taskParts.join(" "),
        ...(file !== undefined ? { file } : {}),
        stdinFlag: boolFlag(flags, "stdin"),
        stdinIsTTY: io.stdinIsTTY,
        usageError,
      });
      const task = await readPrompt(source, io, usageError);

      const rawAccess = stringFlag(flags, "access");
      const rawLayout = stringFlag(flags, "layout");
      const rawEffort = stringFlag(flags, "effort");
      const name = stringFlag(flags, "name");
      const model = stringFlag(flags, "model");
      const continueFrom = stringFlag(flags, "continue");
      const cwd = stringFlag(flags, "cwd");
      const host = stringFlag(flags, "host");
      const timeoutSeconds = numberFlag(flags, "timeout");

      const report = await deps.delegateWorker({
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
      const hosts = await deps.listRexHosts();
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
      const { flags, positionals } = parseArgs(
        rest,
        new Set(["file", "timeout"]),
        new Set(["stdin", "bg", "json"]),
      );
      const [worker, ...messageParts] = positionals;
      const usageError = "Usage: rex-agents send <worker> [--file <path> | --stdin | <message...>]";
      if (!worker) {
        throw new Error(usageError);
      }
      const file = stringFlag(flags, "file");
      const source = resolvePromptSource({
        inlineText: messageParts.join(" "),
        ...(file !== undefined ? { file } : {}),
        stdinFlag: boolFlag(flags, "stdin"),
        stdinIsTTY: io.stdinIsTTY,
        usageError,
      });
      const message = await readPrompt(source, io, usageError);

      const timeoutSeconds = numberFlag(flags, "timeout");
      const report = await deps.sendToWorker(worker, message, {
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
      const { flags } = parseArgs(rest, new Set(["session"]), new Set(["all", "json", "stored"]));
      const sessionId = stringFlag(flags, "session");
      const workers = await deps.listSessionWorkers({
        includeTerminal: boolFlag(flags, "all"),
        ...(boolFlag(flags, "stored") ? { stored: true } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
      if (boolFlag(flags, "json")) {
        printJson(workers);
      } else {
        printLine(formatWorkerList(workers));
      }
      return;
    }

    case "wait": {
      const { flags, positionals } = parseArgs(rest, new Set(["timeout"]), new Set(["json"]));
      if (positionals.length === 0) {
        throw new Error("Usage: rex-agents wait <worker...>");
      }
      const timeoutSeconds = numberFlag(flags, "timeout");
      const reports = await deps.waitForWorkers(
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
      const result = await deps.inspectWorker(worker, lines !== undefined ? { lines } : undefined);
      if (boolFlag(flags, "json")) {
        printJson(result);
        return;
      }
      printLine(formatWorkerInspection(result));
      return;
    }

    case "cancel": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) throw new Error("Usage: rex-agents cancel <worker>");
      const updated = await deps.cancelWorker(worker);
      if (boolFlag(flags, "json")) printJson(updated);
      else printLine(`Cancelled ${updated.name} (${updated.id}).`);
      return;
    }

    case "close": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) throw new Error("Usage: rex-agents close <worker>");
      const updated = await deps.closeWorker(worker);
      if (boolFlag(flags, "json")) printJson(updated);
      else printLine(`Closed ${updated.name} (${updated.id}) [${updated.status}].`);
      return;
    }

    case "takeover": {
      const { flags, positionals } = parseArgs(rest, new Set(), new Set(["json"]));
      const [worker] = positionals;
      if (!worker) throw new Error("Usage: rex-agents takeover <worker>");
      const res = await deps.takeoverWorker(worker);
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
      const updated = await deps.changeWorkerLayout(worker, layout, {
        focus: boolFlag(flags, "focus"),
      });
      if (boolFlag(flags, "json")) printJson(updated);
      else printLine(`Moved ${updated.name} (${updated.id}) to ${updated.layout}.`);
      return;
    }

    case "hook": {
      // Stop hooks must never fail or block the host CLI.
      try {
        const rawKind = rest[0];
        if (
          rawKind !== "claude-stop" &&
          rawKind !== "codex-stop" &&
          rawKind !== "agy-stop" &&
          rawKind !== "opencode-stop" &&
          rawKind !== "copilot-stop"
        ) {
          return;
        }
        const kind: HookKind = rawKind;
        const stdinText = io.stdinIsTTY ? "" : await io.readStdin();
        await deps.handleStopHook(kind, stdinText);
      } catch (error) {
        if (process.env.REX_AGENTS_DEBUG === "1") {
          io.writeStderr(`rex-agents hook error: ${errorText(error)}\n`);
        }
      }
      return;
    }

    case "setup": {
      const { flags } = parseArgs(rest, new Set(), new Set(["apply", "dry-run", "json"]));
      if (boolFlag(flags, "apply")) {
        const result = await deps.applyHooksSetup({ dryRun: boolFlag(flags, "dry-run") });
        if (boolFlag(flags, "json")) {
          printJson(result);
        } else {
          const prefix = result.dryRun ? "[dry-run] " : "";
          printLine(`${prefix}Codex hooks (${result.codex.path}): ${result.codex.status}`);
          printLine(`${prefix}Antigravity hooks (${result.agy.path}): ${result.agy.status}`);
          printLine(`${prefix}Copilot hooks (${result.copilot.path}): ${result.copilot.status}`);
          printLine(
            `${prefix}OpenCode plugin (${result.opencode.path}): ${result.opencode.status}`,
          );
        }
        return;
      }
      printLine(deps.formatSetupGuide(deps.defaultRepoRoot()));
      return;
    }
  }
}
