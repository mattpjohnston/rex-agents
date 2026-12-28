import type { AccessMode, AgentKind, LaunchPolicy } from "./types.ts";

export function launchPolicy(options: {
  agent: AgentKind;
  access: AccessMode;
  localYolo?: boolean;
  remote?: boolean;
}): LaunchPolicy {
  const access =
    !options.remote && options.localYolo && options.access !== "read" ? "yolo" : options.access;
  const full = access === "yolo";
  const read = access === "read";
  const review = read || access === "inspect";
  const defaults = "native defaults";
  const policy = (
    permissions: string,
    flags: string[],
    shell: LaunchPolicy["shell"] = "enabled",
    tools = "native tools, no Rex exclusions",
  ): LaunchPolicy => ({ access, permissions, flags, shell, tools });

  switch (options.agent) {
    case "claude": {
      if (full) return policy("bypassPermissions", ["--permission-mode", "bypassPermissions"]);
      if (!review) return policy(defaults, []);
      const denied = read ? "Edit,Write,NotebookEdit,Bash" : "Edit,Write,NotebookEdit";
      return policy(
        read ? "plan" : defaults,
        [...(read ? ["--permission-mode", "plan"] : []), "--disallowed-tools", denied],
        read ? "disabled" : "enabled",
        "disabled: " + denied,
      );
    }
    case "codex":
      if (full) return policy("never, full access", ["--dangerously-bypass-approvals-and-sandbox"]);
      return review
        ? policy(
            "never, read-only sandbox",
            ["-s", "read-only", "-a", "never"],
            "read-only",
            "sandboxed",
          )
        : policy(defaults, []);
    case "agy":
      if (review) return policy("plan", ["--mode", "plan"], "plan", "plan mode");
      return policy(full ? "skip permissions" : "accept edits", [
        "--mode",
        "accept-edits",
        ...(full ? ["--dangerously-skip-permissions"] : []),
      ]);
    case "pi":
      if (read)
        return policy(
          defaults,
          ["--tools", "read,grep,find,ls", "--no-mcp"],
          "disabled",
          "read,grep,find,ls only, MCP off",
        );
      if (review)
        return policy(
          defaults,
          ["--exclude-tools", "edit,write"],
          "enabled",
          "disabled: edit,write",
        );
      return policy(defaults, []);
    case "opencode":
      // mini does not accept the top-level --auto flag. Build inherits native permissions.
      return review
        ? policy("plan", ["--agent", "plan"], "plan", "plan agent")
        : policy("build, native permissions", ["--agent", "build"]);
    case "copilot":
      if (read)
        return policy(
          "plan",
          ["--plan", "--deny-tool", "write", "--deny-tool", "shell"],
          "disabled",
          "disabled: write,shell",
        );
      if (review)
        return policy(
          "all paths",
          ["--deny-tool", "write", "--allow-all-paths"],
          "enabled",
          "disabled: write",
        );
      return policy("allow all", ["--allow-all"]);
    default:
      throw new Error(`Unknown agent: ${String(options.agent satisfies never)}`);
  }
}
