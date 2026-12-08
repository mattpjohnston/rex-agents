#!/usr/bin/env bash
set -u
cd "$(dirname "$0")/.."
fail=0
run() {
  local name=$1
  shift
  local out code
  out=$("$@" 2>&1)
  code=$?
  if [ $code -eq 0 ]; then
    echo "$name: pass $(printf '%s\n' "$out" | grep -E '^ +Tests ' | tr -s ' ')"
  else
    echo "$name: FAIL (exit $code)"
    printf '%s\n' "$out" | tail -40
    fail=1
  fi
}
run typecheck pnpm -s typecheck
run lint pnpm -s lint
run fmt:check pnpm -s fmt:check
run test pnpm -s test
bare=$(mktemp -d)
ln -s "$(node -p process.execPath)" "$bare/node"
ln -s "$(command -v git)" "$bare/git"
run "test (no rex or agent CLIs on PATH)" env PATH="$bare:/usr/bin:/bin:/usr/sbin:/sbin" node node_modules/vitest/vitest.mjs run
rm -rf "$bare"
exit $fail
