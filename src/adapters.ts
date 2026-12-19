import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir } from "./store.ts";
import type { AccessMode, AgentKind, EffortLevel, WorkerLifecycle } from "./types.ts";

export interface AdapterLaunchOptions {
  workerId: string;
  name: string;
  agent: AgentKind;
  lifecycle: WorkerLifecycle;
  access: AccessMode;
  prompt: string;
  promptFile: string;
  cwd?: string | undefined;
  sessionDir: string;
  depth: number;
  model?: string | null;
  effort?: EffortLevel | null;
  continueSessionId?: string | null;
  rexAgentsBin?: string;
  remote?: boolean;
}

interface AdapterLaunchSpec {
  argv: string[];
  env: Record<string, string>;
}

interface AgentAdapter {
  readonly kind: AgentKind;
  readonly defaultBin: string;
  readonly envBinKey: string;
  readonly supportsNativeQueue: boolean;
  buildLaunch(options: AdapterLaunchOptions, binPath: string): Promise<AdapterLaunchSpec>;
  buildQueueArgv?(sessionId: string, message: string, binPath: string): string[];
}

const MAX_INLINE_PROMPT_BYTES = 32 * 1024;
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REX_AGENTS_BIN = resolve(SRC_DIR, "..", "bin", "rex-agents.mjs");
const PI_REPORTER_PATH = resolve(SRC_DIR, "..", "src", "pi-reporter.ts");

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function promptFileInstruction(promptFile: string): string {
  return `Read and follow the instructions in ${promptFile}`;
}

function canPassInlinePrompt(prompt: string, disallowPrefixes: readonly string[]): boolean {
  if (Buffer.byteLength(prompt, "utf8") > MAX_INLINE_PROMPT_BYTES) return false;
  if (prompt.includes("\0")) return false;
  for (const prefix of disallowPrefixes) {
    if (prompt.startsWith(prefix)) return false;
  }
  return true;
}

function buildWorkerEnv(options: AdapterLaunchOptions): Record<string, string> {
  const env: Record<string, string> = {
    REX_AGENT_RUN_ID: options.workerId,
    REX_AGENT_NAME: options.name,
    REX_AGENT_KIND: options.agent,
    REX_AGENT_LIFECYCLE: options.lifecycle,
    REX_AGENT_DEPTH: String(options.depth),
    REX_AGENTS_STATE_DIR: stateDir(),
  };
  for (const key of ["REX_AGENTS_CONFIG", "REX_AGENTS_REX", "REX_AGENTS_BIN"] as const) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  return env;
}

function wrapWithEnv(options: AdapterLaunchOptions, cliArgs: string[]): AdapterLaunchSpec {
  const env = buildWorkerEnv(options);
  const envEntries = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  return {
    argv: ["/usr/bin/env", ...envEntries, ...cliArgs],
    env,
  };
}

function wrapRemoteLaunch(cwd: string | undefined, cliArgs: string[]): AdapterLaunchSpec {
  const execCmd = `exec ${cliArgs.map(shellQuote).join(" ")}`;
  const trimmedCwd = cwd?.trim();
  const script = trimmedCwd ? `cd -- ${shellQuote(trimmedCwd)} && ${execCmd}` : execCmd;
  return {
    argv: ["/bin/sh", "-lc", script],
    env: {},
  };
}

function finalizeLaunch(options: AdapterLaunchOptions, cliArgs: string[]): AdapterLaunchSpec {
  return options.remote ? wrapRemoteLaunch(options.cwd, cliArgs) : wrapWithEnv(options, cliArgs);
}

function mapClaudeOrAgyEffort(effort: EffortLevel): "low" | "medium" | "high" | "xhigh" | "max" {
  if (effort === "off" || effort === "minimal") return "low";
  return effort;
}

function mapCodexEffort(
  effort: EffortLevel,
): "minimal" | "low" | "medium" | "high" | "xhigh" | null {
  if (effort === "off") return null;
  if (effort === "max") return "xhigh";
  return effort;
}

function mapPiEffort(effort: EffortLevel): "off" | "minimal" | "low" | "medium" | "high" | "xhigh" {
  if (effort === "max") return "xhigh";
  return effort;
}

function mapCopilotEffort(
  effort: EffortLevel,
): "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" {
  if (effort === "off") return "none";
  return effort;
}

function buildClaudeSettings(rexAgentsBin?: string): string {
  const binPath = rexAgentsBin?.trim() || DEFAULT_REX_AGENTS_BIN;
  const command = `${shellQuote(process.execPath)} ${shellQuote(binPath)} hook claude-stop`;
  return JSON.stringify({
    hooks: {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command,
            },
          ],
        },
      ],
    },
  });
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findExecutable(name: string): Promise<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Executable name must not be empty");
  }
  if (isAbsolute(trimmed) || trimmed.includes("/")) {
    const resolved = resolve(trimmed);
    if (await isExecutableFile(resolved)) return resolved;
    throw new Error(`Executable not found or not executable: ${trimmed}`);
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, trimmed);
    if (await isExecutableFile(candidate)) return candidate;
  }
  throw new Error(`Executable not found on PATH: ${trimmed}`);
}

const claudeAdapter: AgentAdapter = {
  kind: "claude",
  defaultBin: "claude",
  envBinKey: "REX_AGENTS_CLAUDE",
  supportsNativeQueue: false,
  buildLaunch(options, binPath) {
    const args: string[] = [binPath, "--name", options.name];
    if (!options.remote) {
      args.push("--settings", buildClaudeSettings(options.rexAgentsBin));
    }

    if (options.access === "read") {
      args.push("--permission-mode", "plan", "--disallowed-tools", "Edit,Write,NotebookEdit,Bash");
    } else if (options.access === "inspect") {
      args.push("--disallowed-tools", "Edit,Write,NotebookEdit");
    }

    if (options.model) {
      args.push("--model", options.model);
    }
    if (options.effort) {
      args.push("--effort", mapClaudeOrAgyEffort(options.effort));
    }
    if (options.continueSessionId) {
      args.push("--resume", options.continueSessionId, "--fork-session");
    }

    if (options.remote || canPassInlinePrompt(options.prompt, ["-"])) {
      args.push("--", options.prompt);
    } else {
      args.push(promptFileInstruction(options.promptFile));
    }

    return Promise.resolve(finalizeLaunch(options, args));
  },
};

const codexAdapter: AgentAdapter = {
  kind: "codex",
  defaultBin: "codex",
  envBinKey: "REX_AGENTS_CODEX",
  supportsNativeQueue: true,
  buildLaunch(options, binPath) {
    const args: string[] = [binPath];
    if (options.continueSessionId) {
      args.push("resume", options.continueSessionId);
    }

    if (options.access === "read") {
      args.push("-s", "read-only", "-a", "never");
    } else if (options.access === "inspect") {
      args.push("-s", "read-only", "-a", "on-request");
    } else {
      args.push("-s", "workspace-write", "-a", "on-request");
    }

    if (options.model) {
      args.push("-m", options.model);
    }
    if (options.effort) {
      const mapped = mapCodexEffort(options.effort);
      if (mapped) {
        args.push("-c", `model_reasoning_effort="${mapped}"`);
      }
    }

    if (options.remote) {
      if (options.prompt.startsWith("-")) {
        args.push("--", options.prompt);
      } else {
        args.push(options.prompt);
      }
    } else {
      const promptArg = canPassInlinePrompt(options.prompt, ["-"])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
      args.push(promptArg);
    }

    return Promise.resolve(finalizeLaunch(options, args));
  },
  buildQueueArgv(sessionId, message, binPath) {
    return [binPath, "queue", "--thread", sessionId, "--message", message];
  },
};

const agyAdapter: AgentAdapter = {
  kind: "agy",
  defaultBin: "agy",
  envBinKey: "REX_AGENTS_AGY",
  supportsNativeQueue: false,
  buildLaunch(options, binPath) {
    const args: string[] = [
      binPath,
      "--mode",
      options.access === "write" ? "accept-edits" : "plan",
    ];

    if (options.model) {
      args.push("--model", options.model);
    }
    if (options.effort) {
      args.push("--effort", mapClaudeOrAgyEffort(options.effort));
    }
    if (options.continueSessionId) {
      args.push("-r", options.continueSessionId);
    }

    const promptArg =
      options.remote || canPassInlinePrompt(options.prompt, [])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
    args.push("-i", promptArg);

    return Promise.resolve(finalizeLaunch(options, args));
  },
};

const piAdapter: AgentAdapter = {
  kind: "pi",
  defaultBin: "pi",
  envBinKey: "REX_AGENTS_PI",
  supportsNativeQueue: false,
  buildLaunch(options, binPath) {
    const args: string[] = options.remote
      ? [binPath, "--name", options.name]
      : [
          binPath,
          "--session-dir",
          options.sessionDir,
          "--name",
          options.name,
          "-e",
          PI_REPORTER_PATH,
        ];

    if (options.access === "read") {
      args.push("--tools", "read,grep,find,ls", "--no-mcp");
    } else if (options.access === "inspect") {
      args.push("--exclude-tools", "edit,write");
    }

    if (options.model) {
      const slash = options.model.indexOf("/");
      if (slash > 0 && slash < options.model.length - 1) {
        args.push(
          "--provider",
          options.model.slice(0, slash),
          "--model",
          options.model.slice(slash + 1),
        );
      } else {
        args.push("--model", options.model);
      }
    }
    if (options.effort) {
      args.push("--thinking", mapPiEffort(options.effort));
    }
    if (options.continueSessionId) {
      args.push("--fork", options.continueSessionId);
    }

    if (options.remote || canPassInlinePrompt(options.prompt, ["@", "/"])) {
      args.push("--", options.prompt);
    } else {
      args.push(`@${options.promptFile}`);
    }

    return Promise.resolve(finalizeLaunch(options, args));
  },
};

const opencodeAdapter: AgentAdapter = {
  kind: "opencode",
  defaultBin: "opencode",
  envBinKey: "REX_AGENTS_OPENCODE",
  supportsNativeQueue: false,
  buildLaunch(options, binPath) {
    // --standalone runs a private server so REX_AGENT_RUN_ID stays scoped to this worker's plugin.
    const args: string[] = [
      binPath,
      "mini",
      "--standalone",
      "--agent",
      options.access === "write" ? "build" : "plan",
    ];

    if (options.model) {
      args.push("--model", options.model);
    }
    if (options.continueSessionId) {
      args.push("--session", options.continueSessionId);
    }

    const promptArg =
      options.remote || canPassInlinePrompt(options.prompt, [])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
    args.push("--prompt", promptArg);

    return Promise.resolve(finalizeLaunch(options, args));
  },
};

const copilotAdapter: AgentAdapter = {
  kind: "copilot",
  defaultBin: "copilot",
  envBinKey: "REX_AGENTS_COPILOT",
  supportsNativeQueue: false,
  buildLaunch(options, binPath) {
    const args: string[] = [binPath, "--name", options.name, "--no-auto-update"];

    if (options.access === "read") {
      args.push("--plan", "--deny-tool", "write", "--deny-tool", "shell");
    } else if (options.access === "inspect") {
      args.push("--deny-tool", "write", "--allow-all-paths");
    } else {
      args.push("--allow-all");
    }

    if (options.model) {
      args.push("--model", options.model);
    }
    if (options.effort) {
      args.push("--reasoning-effort", mapCopilotEffort(options.effort));
    }
    if (options.continueSessionId) {
      args.push("--resume", options.continueSessionId);
    }

    const promptArg =
      options.remote || canPassInlinePrompt(options.prompt, [])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
    args.push("-i", promptArg);

    return Promise.resolve(finalizeLaunch(options, args));
  },
};

export const ADAPTERS: Record<AgentKind, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  pi: piAdapter,
  agy: agyAdapter,
  opencode: opencodeAdapter,
  copilot: copilotAdapter,
};

export async function buildAdapterLaunch(
  options: AdapterLaunchOptions,
): Promise<AdapterLaunchSpec> {
  const adapter = ADAPTERS[options.agent];
  if (options.remote) {
    return adapter.buildLaunch(options, adapter.defaultBin);
  }
  const configuredBin = process.env[adapter.envBinKey]?.trim();
  const binPath = await findExecutable(configuredBin || adapter.defaultBin);
  return adapter.buildLaunch(options, binPath);
}
