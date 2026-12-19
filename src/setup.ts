import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errnoCode, isRecord } from "./types.ts";

type HookFileStatus = "added" | "updated" | "unchanged";

interface HookInstallOutcome {
  path: string;
  status: HookFileStatus;
  command: string;
}

interface SetupApplyResult {
  codex: HookInstallOutcome;
  agy: HookInstallOutcome;
  copilot: HookInstallOutcome;
  opencode: HookInstallOutcome;
  dryRun: boolean;
}

const HOOK_TIMEOUT_SECONDS = 10;

function defaultBinPath(): string {
  return fileURLToPath(new URL("../bin/rex-agents.mjs", import.meta.url));
}

export function defaultRepoRoot(): string {
  return fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
}

function posixQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function shellQuote(arg: string): string {
  return /^[a-zA-Z0-9._/@:-]+$/.test(arg) ? arg : posixQuote(arg);
}

type ManagedHookKind = "codex-stop" | "agy-stop" | "copilot-stop" | "opencode-stop";

function buildHookCommand(binPath: string, hookKind: ManagedHookKind): string {
  return `${posixQuote(process.execPath)} ${posixQuote(binPath)} hook ${hookKind}`;
}

function isManagedHookCommand(value: unknown, hookKind: ManagedHookKind): boolean {
  return (
    typeof value === "string" && value.includes("rex-agents") && value.includes(`hook ${hookKind}`)
  );
}

async function readJsonObjectOrEmpty(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(filePath, "utf8");
    if (!raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error(`Expected JSON object in ${filePath}`);
    }
    return parsed;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return {};
    throw error;
  }
}

async function atomicWriteTextFile(filePath: string, text: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, filePath);
}

async function atomicWriteJsonFile(filePath: string, data: unknown): Promise<void> {
  await atomicWriteTextFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function mergeCodexStopHook(
  root: Record<string, unknown>,
  command: string,
): { next: Record<string, unknown>; status: HookFileStatus } {
  const existingHooks = isRecord(root.hooks) ? { ...root.hooks } : {};
  const existingStop = Array.isArray(existingHooks.Stop) ? [...existingHooks.Stop] : [];

  for (let i = 0; i < existingStop.length; i += 1) {
    const group = existingStop[i];
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    for (let j = 0; j < group.hooks.length; j += 1) {
      const handler = group.hooks[j];
      if (!isRecord(handler)) continue;
      if (handler.command === command) {
        return { next: root, status: "unchanged" };
      }
      if (isManagedHookCommand(handler.command, "codex-stop")) {
        const updatedHandlers = [...group.hooks];
        updatedHandlers[j] = {
          ...handler,
          type: "command",
          command,
          timeout: HOOK_TIMEOUT_SECONDS,
        };
        existingStop[i] = { ...group, hooks: updatedHandlers };
        return {
          next: { ...root, hooks: { ...existingHooks, Stop: existingStop } },
          status: "updated",
        };
      }
    }
  }

  existingStop.push({
    hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }],
  });

  return {
    next: { ...root, hooks: { ...existingHooks, Stop: existingStop } },
    status: "added",
  };
}

// Antigravity hooks.json uses top-level named hook objects with a flat Stop handler array.
function mergeAgyStopHook(
  root: Record<string, unknown>,
  command: string,
): { next: Record<string, unknown>; status: HookFileStatus } {
  for (const value of Object.values(root)) {
    if (!isRecord(value) || !Array.isArray(value.Stop)) continue;
    for (const handler of value.Stop) {
      if (isRecord(handler) && handler.command === command) {
        return { next: root, status: "unchanged" };
      }
    }
  }

  const existingNamed = isRecord(root["rex-agents"]) ? { ...root["rex-agents"] } : {};
  const existingStop = Array.isArray(existingNamed.Stop) ? [...existingNamed.Stop] : [];

  for (let i = 0; i < existingStop.length; i += 1) {
    const handler = existingStop[i];
    if (isRecord(handler) && isManagedHookCommand(handler.command, "agy-stop")) {
      existingStop[i] = { ...handler, type: "command", command, timeout: HOOK_TIMEOUT_SECONDS };
      return {
        next: { ...root, "rex-agents": { ...existingNamed, Stop: existingStop } },
        status: "updated",
      };
    }
  }

  existingStop.push({ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS });

  return {
    next: { ...root, "rex-agents": { ...existingNamed, Stop: existingStop } },
    status: "added",
  };
}

function mergeCopilotStopHook(
  root: Record<string, unknown>,
  command: string,
): { next: Record<string, unknown>; status: HookFileStatus } {
  const existingHooks = isRecord(root.hooks) ? { ...root.hooks } : {};
  const existingStop = Array.isArray(existingHooks.agentStop) ? [...existingHooks.agentStop] : [];

  for (let i = 0; i < existingStop.length; i += 1) {
    const handler = existingStop[i];
    if (!isRecord(handler)) continue;
    if (handler.bash === command) {
      return { next: root, status: "unchanged" };
    }
    if (isManagedHookCommand(handler.bash, "copilot-stop")) {
      existingStop[i] = {
        ...handler,
        type: "command",
        bash: command,
        timeoutSec: HOOK_TIMEOUT_SECONDS,
      };
      return {
        next: { ...root, version: 1, hooks: { ...existingHooks, agentStop: existingStop } },
        status: "updated",
      };
    }
  }

  existingStop.push({ type: "command", bash: command, timeoutSec: HOOK_TIMEOUT_SECONDS });

  return {
    next: { ...root, version: 1, hooks: { ...existingHooks, agentStop: existingStop } },
    status: "added",
  };
}

function buildOpenCodePluginSource(nodePath: string, binPath: string): string {
  return `// Managed by rex-agents setup --apply. Exits immediately outside rex-agents workers.
import { spawn } from "node:child_process";

const NODE_BIN = ${JSON.stringify(nodePath)};
const REX_AGENTS_BIN = ${JSON.stringify(binPath)};

function extractAssistantText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.type !== "assistant" && msg.role !== "assistant") continue;
    const content = msg.content ?? msg.parts;
    if (typeof content === "string" && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const chunks = [];
      for (const part of content) {
        if (typeof part === "string" && part.trim()) chunks.push(part);
        else if (part && typeof part === "object" && (part.type === "text" || part.type === undefined) && typeof part.text === "string" && part.text.trim()) {
          chunks.push(part.text);
        }
      }
      if (chunks.length > 0) return chunks.join("\\n").trim();
    }
  }
  return "";
}

function sendStopPayload(payload) {
  return new Promise((resolve) => {
    const child = spawn(NODE_BIN, [REX_AGENTS_BIN, "hook", "opencode-stop"], {
      stdio: ["pipe", "ignore", "ignore"],
      env: process.env,
    });
    child.on("error", () => resolve());
    child.on("close", () => resolve());
    child.stdin.end(JSON.stringify(payload));
  });
}

export default {
  id: "rex-agents",
  setup(ctx) {
    if (!process.env.REX_AGENT_RUN_ID?.trim()) return;
    const controller = new AbortController();

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const type = event?.type;
          if (
            type !== "session.execution.succeeded" &&
            type !== "session.execution.failed" &&
            type !== "session.execution.interrupted"
          ) {
            continue;
          }
          const data = event?.data && typeof event.data === "object" ? event.data : {};
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
          let assistantText = "";
          if (sessionID && ctx.session && typeof ctx.session.context === "function") {
            try {
              const messages = await ctx.session.context({ sessionID });
              assistantText = extractAssistantText(messages);
            } catch {
              assistantText = "";
            }
          }
          const outcome =
            type === "session.execution.failed"
              ? "failed"
              : type === "session.execution.interrupted"
                ? "aborted"
                : "completed";
          const reason =
            type === "session.execution.failed"
              ? (data.error?.message ?? "failed")
              : type === "session.execution.interrupted"
                ? (data.reason ?? "interrupted")
                : null;
          await sendStopPayload({
            sessionID,
            outcome,
            reason,
            last_assistant_message: assistantText,
          });
        }
      } catch {
        return;
      }
    })();

    return () => controller.abort();
  },
};
`;
}

async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

export async function applyHooksSetup(options?: {
  codexHooksPath?: string;
  agyHooksPath?: string;
  copilotHooksPath?: string;
  opencodePluginPath?: string;
  binPath?: string;
  dryRun?: boolean;
}): Promise<SetupApplyResult> {
  const binPath = resolve(options?.binPath ?? defaultBinPath());
  const codexHooksPath = resolve(
    options?.codexHooksPath ?? join(homedir(), ".codex", "hooks.json"),
  );
  const agyHooksPath = resolve(
    options?.agyHooksPath ?? join(homedir(), ".gemini", "config", "hooks.json"),
  );
  const copilotHome = process.env.COPILOT_HOME?.trim() || join(homedir(), ".copilot");
  const copilotHooksPath = resolve(
    options?.copilotHooksPath ?? join(copilotHome, "hooks", "rex-agents.json"),
  );
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const opencodePluginPath = resolve(
    options?.opencodePluginPath ?? join(xdgConfig, "opencode", "plugins", "rex-agents.js"),
  );
  const dryRun = options?.dryRun ?? false;

  const codexCommand = buildHookCommand(binPath, "codex-stop");
  const agyCommand = buildHookCommand(binPath, "agy-stop");
  const copilotCommand = buildHookCommand(binPath, "copilot-stop");
  const opencodeCommand = buildHookCommand(binPath, "opencode-stop");

  const codexRoot = await readJsonObjectOrEmpty(codexHooksPath);
  const codexMerged = mergeCodexStopHook(codexRoot, codexCommand);
  if (!dryRun && codexMerged.status !== "unchanged") {
    await atomicWriteJsonFile(codexHooksPath, codexMerged.next);
  }

  const agyRoot = await readJsonObjectOrEmpty(agyHooksPath);
  const agyMerged = mergeAgyStopHook(agyRoot, agyCommand);
  if (!dryRun && agyMerged.status !== "unchanged") {
    await atomicWriteJsonFile(agyHooksPath, agyMerged.next);
  }

  const copilotRoot = await readJsonObjectOrEmpty(copilotHooksPath);
  const copilotMerged = mergeCopilotStopHook(copilotRoot, copilotCommand);
  if (!dryRun && copilotMerged.status !== "unchanged") {
    await atomicWriteJsonFile(copilotHooksPath, copilotMerged.next);
  }

  const nextPlugin = buildOpenCodePluginSource(process.execPath, binPath);
  const existingPlugin = await readTextOrNull(opencodePluginPath);
  const opencodeStatus: HookFileStatus =
    existingPlugin === null ? "added" : existingPlugin === nextPlugin ? "unchanged" : "updated";
  if (!dryRun && opencodeStatus !== "unchanged") {
    await atomicWriteTextFile(opencodePluginPath, nextPlugin);
  }

  return {
    codex: { path: codexHooksPath, status: codexMerged.status, command: codexCommand },
    agy: { path: agyHooksPath, status: agyMerged.status, command: agyCommand },
    copilot: { path: copilotHooksPath, status: copilotMerged.status, command: copilotCommand },
    opencode: { path: opencodePluginPath, status: opencodeStatus, command: opencodeCommand },
    dryRun,
  };
}

export function formatSetupGuide(repoRoot: string): string {
  const root = resolve(repoRoot);
  const binPath = join(root, "bin", "rex-agents.mjs");
  const luaPath = join(root, "rex", "agents.lua");
  const quotedRoot = shellQuote(root);
  const quotedBin = shellQuote(binPath);

  const agyMcpSnippet = JSON.stringify(
    {
      mcpServers: {
        "rex-agents": {
          command: "node",
          args: [binPath, "mcp"],
        },
      },
    },
    null,
    2,
  );

  return [
    "rex-agents setup guide",
    "======================",
    "",
    "1. Put rex-agents on PATH and install global Codex, Antigravity, Copilot, and OpenCode hooks (idempotent):",
    `   cd ${quotedRoot} && pnpm add -g link:.`,
    "   # Or install from npm: npm install -g rex-agents",
    "   rex-agents setup --apply",
    `   # Or without PATH: node ${quotedBin} setup --apply`,
    "",
    "2. Install the skill:",
    "   npx skills add mattpjohnston/rex-agents",
    "",
    "3. Add Rex cockpit actions & keybindings to ~/.config/rex/init.lua:",
    `   dofile(${JSON.stringify(luaPath)})`,
    '   rex.bind("ctrl+shift+d", "rex_agents_toggle_drawer")',
    '   rex.bind("ctrl+shift+a", "rex_agents_picker")',
    '   rex.bind("ctrl+shift+l", "rex_agents_cycle_layout")',
    '   rex.bind("ctrl+shift+t", "rex_agents_takeover")',
    '   rex.bind("ctrl+shift+b", "rex_agents_jump_parent")',
    '   rex.bind("ctrl+shift+n", "rex_agents_next_waiting")',
    '   rex.bind("ctrl+shift+g", "client.mode.enter", { name = "agents", once = true })',
    '   rex.bind("agents/]", "rex_agents_next_drawer")',
    '   rex.bind("agents/[", "rex_agents_previous_drawer")',
    "",
    "4. Optional: register the stdio MCP server for sandboxed Codex or Claude Code sessions:",
    "   Claude Code:",
    `   claude mcp add --scope user rex-agents -- node ${quotedBin} mcp`,
    "   Codex:",
    `   codex mcp add rex-agents -- node ${quotedBin} mcp`,
    "   Antigravity:",
    `   agy mcp add rex-agents node ${quotedBin} mcp`,
    "   Or add to ~/.gemini/config/mcp_config.json (and ~/.pi/agent/mcp.json for Pi):",
    agyMcpSnippet
      .split("\n")
      .map((line) => `   ${line}`)
      .join("\n"),
  ].join("\n");
}
