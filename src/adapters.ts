import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchPolicy } from "./access.ts";
import { stateDir, WORKER_ID_RE, workerPaths } from "./store.ts";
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
  suppressDoneNotifications?: boolean;
  remote?: boolean;
  localYolo?: boolean;
}

interface Command {
  argv: string[];
  env: Record<string, string>;
}

interface AdapterLaunchSpec extends Command {
  policy: ReturnType<typeof launchPolicy>;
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
const PTY_FILTER_PATH = resolve(SRC_DIR, "..", "bin", "pty-filter.py");
const PI_REPORTER_PATH = resolve(SRC_DIR, "..", "src", "pi-reporter.ts");
const FALLBACK_PYTHON3_PATHS = [
  "/usr/bin/python3",
  "/usr/local/bin/python3",
  "/opt/homebrew/bin/python3",
] as const;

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

function wrapWithEnv(options: AdapterLaunchOptions, cliArgs: string[]): Command {
  const env = buildWorkerEnv(options);
  const envEntries = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  return {
    argv: ["/usr/bin/env", ...envEntries, ...cliArgs],
    env,
  };
}

function wrapRemoteLaunch(cwd: string | undefined, cliArgs: string[]): Command {
  const execCmd = `exec ${cliArgs.map(shellQuote).join(" ")}`;
  const trimmedCwd = cwd?.trim();
  const script = trimmedCwd ? `cd -- ${shellQuote(trimmedCwd)} && ${execCmd}` : execCmd;
  return {
    argv: ["/bin/sh", "-lc", script],
    env: {},
  };
}

async function findPython3(): Promise<string | null> {
  const override = process.env.REX_AGENTS_PYTHON3?.trim();
  if (override) {
    try {
      return await findExecutable(override);
    } catch {
      return null;
    }
  }
  try {
    return await findExecutable("python3");
  } catch {
    for (const candidate of FALLBACK_PYTHON3_PATHS) {
      if (await isExecutableFile(candidate)) return candidate;
    }
    return null;
  }
}

async function maybeWrapPtyFilter(
  options: AdapterLaunchOptions,
  cliArgs: string[],
): Promise<string[]> {
  if (options.remote || !options.suppressDoneNotifications) return cliArgs;
  try {
    const info = await stat(PTY_FILTER_PATH);
    if (!info.isFile()) return cliArgs;
  } catch {
    return cliArgs;
  }
  const python3 = await findPython3();
  if (!python3) return cliArgs;
  const prefix = [python3, "-B", PTY_FILTER_PATH];
  if (WORKER_ID_RE.test(options.workerId)) {
    prefix.push("--taken-over", workerPaths(options.workerId).takenOver);
  }
  return [...prefix, "--", ...cliArgs];
}

async function finalizeLaunch(
  options: AdapterLaunchOptions,
  cliArgs: string[],
  policy: AdapterLaunchSpec["policy"],
): Promise<AdapterLaunchSpec> {
  if (options.remote) {
    return { ...wrapRemoteLaunch(options.cwd, cliArgs), policy };
  }
  const wrappedArgs = await maybeWrapPtyFilter(options, cliArgs);
  return { ...wrapWithEnv(options, wrappedArgs), policy };
}

function mapStandardEffort(effort: EffortLevel): "low" | "medium" | "high" | "xhigh" | "max" {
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

    const policy = launchPolicy(options);
    args.push(...policy.flags);

    if (options.model) {
      args.push("--model", options.model);
    }
    if (options.effort) {
      args.push("--effort", mapStandardEffort(options.effort));
    }
    if (options.continueSessionId) {
      args.push("--resume", options.continueSessionId, "--fork-session");
    }

    // Always terminate variadic --disallowed-tools so prompt text is never parsed as a tool name.
    const promptArg =
      options.remote || canPassInlinePrompt(options.prompt, ["-"])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
    args.push("--", promptArg);

    return finalizeLaunch(options, args, policy);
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

    const policy = launchPolicy(options);
    args.push(...policy.flags);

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

    return finalizeLaunch(options, args, policy);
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
    const policy = launchPolicy(options);
    const args = [binPath, ...policy.flags];

    if (options.model) {
      args.push("--model", options.model);
    }
    if (options.effort) {
      args.push("--effort", mapStandardEffort(options.effort));
    }
    if (options.continueSessionId) {
      args.push("-r", options.continueSessionId);
    }

    const promptArg =
      options.remote || canPassInlinePrompt(options.prompt, [])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
    args.push("-i", promptArg);

    return finalizeLaunch(options, args, policy);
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

    const policy = launchPolicy(options);
    args.push(...policy.flags);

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

    return finalizeLaunch(options, args, policy);
  },
};

function formatOpencodeModel(model: string, effort?: EffortLevel | null): string {
  const trimmed = model.trim();
  if (!effort) return trimmed;
  const hash = trimmed.indexOf("#");
  const base = (hash === -1 ? trimmed : trimmed.slice(0, hash)).trim();
  const slash = base.indexOf("/");
  if (slash <= 0 || slash === base.length - 1 || /\s/.test(base)) {
    throw new Error(
      "OpenCode --effort requires --model <provider/model> (encoded as provider/model#variant)",
    );
  }
  return `${base}#${mapStandardEffort(effort)}`;
}

const opencodeAdapter: AgentAdapter = {
  kind: "opencode",
  defaultBin: "opencode",
  envBinKey: "REX_AGENTS_OPENCODE",
  supportsNativeQueue: false,
  async buildLaunch(options, binPath) {
    // --standalone runs a private server so REX_AGENT_RUN_ID stays scoped to this worker's plugin.
    const policy = launchPolicy(options);
    const args = [binPath, "mini", "--standalone", ...policy.flags];

    const trimmedModel = options.model?.trim() ?? "";
    if (trimmedModel) {
      args.push("--model", formatOpencodeModel(trimmedModel, options.effort));
    } else if (options.effort) {
      throw new Error(
        "OpenCode --effort requires --model <provider/model> (encoded as provider/model#variant)",
      );
    }
    if (options.continueSessionId) {
      args.push("--session", options.continueSessionId);
    }

    const promptArg =
      options.remote || canPassInlinePrompt(options.prompt, [])
        ? options.prompt
        : promptFileInstruction(options.promptFile);
    args.push("--prompt", promptArg);

    return finalizeLaunch(options, args, policy);
  },
};

const copilotAdapter: AgentAdapter = {
  kind: "copilot",
  defaultBin: "copilot",
  envBinKey: "REX_AGENTS_COPILOT",
  supportsNativeQueue: false,
  buildLaunch(options, binPath) {
    const args: string[] = [binPath, "--name", options.name, "--no-auto-update"];

    const policy = launchPolicy(options);
    args.push(...policy.flags);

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

    return finalizeLaunch(options, args, policy);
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
