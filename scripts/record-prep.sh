#!/usr/bin/env bash
# Arm and disarm the recording environment.
#
#   ./scripts/record-prep.sh on      # arm: `trial approve` will prompt on camera
#   ./scripts/record-prep.sh off     # disarm: repo back to exactly how it was
#   ./scripts/record-prep.sh status  # which mode am I in?
#
# Why this exists. `trial approve` on an unchanged protocol short-circuits to
# "already approved" and never prompts, so the one human beat cannot be filmed
# while the Production approval record is present.
#
# Two files have to move, not one. `approvalRecord()` falls back to the local
# lock when the committed record is missing, so moving the record alone still
# leaves `promote --check` answering "promotable" on the machine that ran
# `apply`. The gate the film wants to show is the one a fresh clone sees: no
# record, no lock, no approval. So both go aside.
#
#   experiments/approvals/pricing-billing-default.<env>.json   committed
#   experiments/.locks/pricing-billing-default.<env>.json      gitignored
#
# Two more files move on their own when the demo runs, and both are tracked:
#
#   audit.jsonl                                        every gated command appends
#   skills/…/token-log.jsonl                           Beat 7 appends a token row
#
# So all four are snapshotted. `off` restores them, which means a fumbled take
# costs nothing and leaves nothing for git to see.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STASH="${TMPDIR:-/tmp}/trial-take"
ENV_KEY="QoSMGXChKA82BSFzF5oZyr"
RECORD="$ROOT/experiments/approvals/pricing-billing-default.$ENV_KEY.json"
LOCK="$ROOT/experiments/.locks/pricing-billing-default.$ENV_KEY.json"
TOKENS="$ROOT/skills/flagsmith-experiment-lifecycle/token-log.jsonl"
MARKER="$STASH/.armed"

green() { printf '\033[32m%s\033[0m' "$1"; }
yellow() { printf '\033[33m%s\033[0m' "$1"; }
red() { printf '\033[31m%s\033[0m' "$1"; }
dim() { printf '\033[2m%s\033[0m' "$1"; }
bold() { printf '\033[1m%s\033[0m' "$1"; }

dirty() {
  git -C "$ROOT" status --porcelain -- \
    experiments/approvals audit.jsonl skills/flagsmith-experiment-lifecycle/token-log.jsonl
}

arm() {
  if [ -f "$MARKER" ]; then
    printf '  %s already armed — run %s first\n\n' "$(yellow '·')" "$(bold './scripts/record-prep.sh off')"
    return 0
  fi
  if [ ! -f "$RECORD" ]; then
    printf '  %s no approval record at %s\n     nothing to move — already armed?\n\n' \
      "$(red '✖')" "${RECORD#"$ROOT"/}"
    return 1
  fi

  mkdir -p "$STASH/approvals" "$STASH/locks"
  cp "$ROOT/audit.jsonl" "$STASH/audit.jsonl.orig" 2>/dev/null || true
  cp "$TOKENS" "$STASH/token-log.jsonl.orig" 2>/dev/null || true
  mv "$RECORD" "$STASH/approvals/$(basename "$RECORD")"
  [ -f "$LOCK" ] && mv "$LOCK" "$STASH/locks/$(basename "$LOCK")"
  : >"$MARKER"

  printf '\n  %s armed for recording\n\n' "$(green '✓')"
  printf '  %s   %s\n' "$(dim 'moved  ')" "experiments/approvals/$(basename "$RECORD")"
  printf '  %s   %s\n' "$(dim 'moved  ')" "experiments/.locks/$(basename "$LOCK")"
  printf '  %s   %s\n' "$(dim 'stashed')" "${STASH#"$ROOT"/}"
  printf '\n  %s\n\n' "$(dim 'trial approve now prompts; trial promote --check answers "no approval record"')"
}

disarm() {
  if [ ! -f "$MARKER" ]; then
    printf '  %s not armed — nothing to restore\n\n' "$(dim '·')"
    return 0
  fi

  # The take wrote a *new* record with the same name. The stashed copy is the
  # one that was committed, so it wins unconditionally. The two files share a
  # basename, which is exactly why they are stashed in separate directories.
  if [ -f "$STASH/approvals/$(basename "$RECORD")" ]; then
    mv -f "$STASH/approvals/$(basename "$RECORD")" "$RECORD"
  fi
  if [ -f "$STASH/locks/$(basename "$LOCK")" ]; then
    mv -f "$STASH/locks/$(basename "$LOCK")" "$LOCK"
  fi
  if [ -f "$STASH/audit.jsonl.orig" ]; then
    cp "$STASH/audit.jsonl.orig" "$ROOT/audit.jsonl"
  fi
  if [ -f "$STASH/token-log.jsonl.orig" ]; then
    cp "$STASH/token-log.jsonl.orig" "$TOKENS"
  fi
  rm -f "$MARKER"

  printf '\n  %s disarmed\n\n' "$(green '✓')"
  left="$(dirty)"
  if [ -z "$left" ]; then
    printf '  %s  approval record, locks, audit log and token log match the commit\n\n' "$(green '✓')"
  else
    printf '  %s  still differs from the commit:\n' "$(red '✖')"
    printf '%s\n\n' "$left" | sed 's/^/       /'
    printf '  %s\n\n' "$(dim 'git checkout -- experiments/approvals audit.jsonl skills/flagsmith-experiment-lifecycle/token-log.jsonl')"
    return 1
  fi
}

status() {
  printf '\n'
  if [ -f "$MARKER" ]; then
    printf '  %s recording mode — approval record is out, `trial approve` will prompt\n' "$(yellow '●')"
  else
    printf '  %s normal — `trial approve` says "already approved"\n' "$(green '●')"
  fi

  printf '\n  %s\n' "$(dim 'surfaces')"
  for pair in "flagsmith http://localhost:8000/health/liveness/" "app http://localhost:5173/?debug=1"; do
    name="${pair%% *}"; url="${pair#* }"
    code="$(curl -s -o /dev/null -m 2 -w '%{http_code}' "$url" 2>/dev/null || echo 000)"
    if [ "$code" = "200" ]; then
      printf '    %s  %-9s %s\n' "$(green '✓')" "$name" "$(dim "$url")"
    else
      printf '    %s  %-9s %s\n' "$(red '✖')" "$name" "$(dim "$url")"
    fi
  done

  if command -v trial >/dev/null 2>&1; then
    printf '    %s  %-9s %s\n' "$(green '✓')" "trial" "$(dim "$(command -v trial)")"
  elif [ -x "$ROOT/bin/trial" ]; then
    printf '    %s  %-9s %s\n' "$(yellow '●')" "trial" "$(dim 'present, not on PATH — export PATH="$PWD/bin:$PATH"')"
  else
    printf '    %s  %-9s %s\n' "$(red '✖')" "trial" "$(dim 'missing — bin/trial is not executable')"
  fi
  printf '\n'
}

case "${1:-status}" in
  on) arm ;;
  off) disarm ;;
  status) status ;;
  *)
    printf '\n  usage: %s {on|off|status}\n\n' "${0##*/}"
    exit 2
    ;;
esac
