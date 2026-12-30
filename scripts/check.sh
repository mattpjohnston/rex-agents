#!/usr/bin/env bash
set -u
cd "$(dirname "$0")/.." || exit 1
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
run test pnpm -s test --no-allowOnly
# System bin directories can contain Rex or agent CLIs too.
bare=$(mktemp -d) || exit 1
trap 'rm -rf "$bare"' EXIT
ln -s "$(node -p process.execPath)" "$bare/node" || exit 1
# Launchers such as pyenv need tools missing from this intentionally bare PATH.
python_bin=$(python3 -c 'import sys; print(sys.executable)') || exit 1
ln -s "$python_bin" "$bare/python3" || exit 1
for tool in git ps sleep yes; do
  ln -s "$(type -P "$tool")" "$bare/$tool" || exit 1
done
run "test (no rex or agent CLIs on PATH)" env PATH="$bare" node node_modules/vitest/vitest.mjs run --no-allowOnly
run "packed CLI" ./scripts/check-package.sh
exit $fail
