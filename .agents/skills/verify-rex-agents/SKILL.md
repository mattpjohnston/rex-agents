---
name: verify-rex-agents
description: Verify the local rex-agents CLI across duplicate Stop hooks, takeover and cancellation without a Rex server or agent account.
---

Run from the checkout after installing dependencies. Use Bash and jq. The Rex stand-in returns pane IDs without executing commands. The CLI owns all worker state in a disposable home.

```bash
(
set -euo pipefail
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
cat > "$temp/rex" <<'SH'
#!/bin/sh
case "$1:$3" in
  whoami:*) echo '{"endpoint":"unix:/local","session_id":"qa"}' ;;
  api:session.new_window) echo '{"window_id":"w","block_ids":["b"]}' ;;
  *) echo '{}' ;;
esac
SH
chmod +x "$temp/rex"
qa() {
  env -i HOME="$temp" PATH="$temp" REX_AGENTS_COPILOT="$(type -P false)" REX_AGENT_RUN_ID="${id:-}" \
    "$(command -v node)" bin/rex-agents.mjs "$@"
}

id=$(qa run copilot --bg --name review --access read --json "Check tests" | jq -er .worker.id)
for reason in cancelled completed; do
  echo "{\"stopReason\":\"$reason\"}" | qa hook copilot-stop
  qa wait review --timeout 2 --json | jq -er '.[0].result.outcome'
done
unset id
id=$(qa run copilot --bg --name manual --access read --json "Check docs" | jq -er .worker.id)
qa takeover manual --json | jq -er .status
qa takeover manual --json | jq -er .status
echo '{"lastAssistantMessage":"late"}' | qa hook copilot-stop
unset id
if qa cancel manual; then exit 1; fi
qa inspect manual --json | jq -er 'select(.latestResult == null) | .worker.status'
qa run copilot --bg --name retry --access read "Check docs" >/dev/null
qa cancel retry --json | jq -er .status
qa close retry --json | jq -er .status
)
```

Expect `aborted` twice, then `claimed` and `already`. After takeover the late hook must leave no result, cancellation must fail and inspection must still show `taken_over`. Retry on a fresh worker. Both cancel and close should show `cancelled`.

Keep only these status lines and the error outside Git. The trap removes the temporary home even on failure.
