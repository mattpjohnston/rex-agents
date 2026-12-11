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

function buildHookCommand(binPath: string, hookKind: "codex-stop" | "agy-stop"): string {
  return `${posixQuote(process.execPath)} ${posixQuote(binPath)} hook ${hookKind}`;
}

function isManagedHookCommand(value: unknown, hookKind: "codex-stop" | "agy-stop"): boolean {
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

async function atomicWriteJsonFile(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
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

export async function applyHooksSetup(options?: {
  codexHooksPath?: string;
  agyHooksPath?: string;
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
  const dryRun = options?.dryRun ?? false;

  const codexCommand = buildHookCommand(binPath, "codex-stop");
  const agyCommand = buildHookCommand(binPath, "agy-stop");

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

  return {
    codex: { path: codexHooksPath, status: codexMerged.status, command: codexCommand },
    agy: { path: agyHooksPath, status: agyMerged.status, command: agyCommand },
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
    "1. Put rex-agents on PATH and install global Codex & Antigravity Stop hooks (idempotent):",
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
