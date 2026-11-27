#!/usr/bin/env bash
# Prove the claim: all five ways Flagsmith documents that an experiment records
# nothing are caught before traffic moves.
#
#   ./scripts/prove-silent-failures.sh
#
# Each fixture is a small app with exactly one of the documented failures. The
# script runs the linter against each and asserts it exits non-zero.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LINT="$ROOT/skills/flagsmith-experiment-lifecycle/scripts/lint_setup.py"

green() { printf '\033[32m%s\033[0m' "$1"; }
red() { printf '\033[31m%s\033[0m' "$1"; }
dim() { printf '\033[2m%s\033[0m' "$1"; }

printf '\n  %s\n' "$(printf '\033[1mfive documented silent failures, each caught\033[0m')"
printf '  %s\n\n' "$(dim 'fixture → detection')"

failed=0
for dir in "$ROOT"/examples/silent-failures/*/; do
  name="$(basename "$dir")"
  out="$(python3 "$LINT" --root "$dir" 2>&1)"
  code=$?

  reason="$(printf '%s' "$out" | sed 's/\x1b\[[0-9;]*m//g' | grep -E '^  (✖|▲)' | head -1 | sed 's/^  [✖▲] //')"

  if [ "$code" -ne 0 ]; then
    printf '  %s  %-26s %s\n' "$(green '✓')" "$name" "$(dim "$reason")"
  else
    printf '  %s  %-26s %s\n' "$(red '✖')" "$name" "NOT DETECTED"
    failed=$((failed + 1))
  fi
done

printf '\n'
if [ "$failed" -eq 0 ]; then
  printf '  %s\n\n' "$(green 'all five caught, none of them at runtime')"
  exit 0
fi

printf '  %s\n\n' "$(red "$failed not detected")"
exit 1
