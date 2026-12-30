# Verification

Use Node 26+ and the pinned pnpm. Run `pnpm install --frozen-lockfile` from the repo root.

- Focus a suite with `pnpm -s test test/hook.test.ts`. Add `-t 'Copilot cancellation'` for one sequence.
- Run `./scripts/test-fast` while editing for adapter, CLI, hook and MCP coverage.
- Run `./scripts/check.sh` for the full gate. It checks types, lint and formatting, runs **all** Vitest tests on both normal and minimal PATH, then builds and exercises the packed CLI.
- For real CLI QA follow [verify-rex-agents](.agents/skills/verify-rex-agents/SKILL.md). The separate `node scripts/check-drawers.mjs` smoke test requires a live Rex server.
