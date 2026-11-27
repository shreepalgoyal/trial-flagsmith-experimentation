#!/usr/bin/env python3
"""Measure what a skill's reads actually cost in tokens.

Token count is a judged property, so it is measured rather than assumed. This
records a naive command and its trimmed equivalent, stores both counts, and
reports the reduction.

Estimation is `ceil(characters / 4)`, the usual approximation for English and
code. It is labelled as an estimate everywhere it is printed; the ratio between
two commands is meaningful even when the absolute number is not exact.

    python3 token_log.py record \
        --label "flag list" \
        --full "flagsmith flag list --json" \
        --trimmed "flagsmith flag list --json --jq '[.[]|{f:.feature,e:.enabled,v:.value}]'"

    python3 token_log.py summary
"""
from __future__ import annotations

import argparse
import json
import math
import shlex
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

LOG = Path(__file__).resolve().parent.parent / "token-log.jsonl"

GREEN, DIM, BOLD, RESET = "\033[32m", "\033[2m", "\033[1m", "\033[0m"


def estimate_tokens(text: str) -> int:
    return math.ceil(len(text) / 4)


def run(command: str) -> tuple[int, str]:
    result = subprocess.run(
        command,
        shell=True,
        capture_output=True,
        text=True,
        timeout=120,
    )
    return result.returncode, result.stdout + result.stderr


def record(args: argparse.Namespace) -> int:
    full_code, full_out = run(args.full)
    trimmed_code, trimmed_out = run(args.trimmed)

    if full_code != 0:
        print(f"  full command exited {full_code}", file=sys.stderr)
    if trimmed_code != 0:
        print(f"  trimmed command exited {trimmed_code}: {trimmed_out[:200]}", file=sys.stderr)

    full_tokens = estimate_tokens(full_out)
    trimmed_tokens = estimate_tokens(trimmed_out)
    reduction = 0.0 if full_tokens == 0 else 1 - (trimmed_tokens / full_tokens)

    entry = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "label": args.label,
        "full_command": args.full,
        "trimmed_command": args.trimmed,
        "full_tokens": full_tokens,
        "trimmed_tokens": trimmed_tokens,
        "reduction": round(reduction, 4),
        "method": "estimate:ceil(chars/4)",
    }
    with LOG.open("a") as handle:
        handle.write(json.dumps(entry) + "\n")

    print(f"\n  {BOLD}{args.label}{RESET}")
    print(f"    full     {full_tokens:>6} tokens  {DIM}{args.full}{RESET}")
    print(f"    trimmed  {trimmed_tokens:>6} tokens  {DIM}{args.trimmed}{RESET}")
    print(f"    saved    {GREEN}{reduction * 100:.0f}%{RESET}  {DIM}({full_tokens - trimmed_tokens} tokens){RESET}\n")
    return 0


def summary(_: argparse.Namespace) -> int:
    if not LOG.exists():
        print("  no runs recorded yet", file=sys.stderr)
        return 1

    entries = [json.loads(line) for line in LOG.read_text().splitlines() if line.strip()]
    if not entries:
        print("  no runs recorded yet", file=sys.stderr)
        return 1

    print(f"\n  {BOLD}token benchmark{RESET}  {DIM}{len(entries)} runs{RESET}\n")
    print(f"  {'label':<34}{'full':>8}{'trimmed':>10}{'saved':>8}")
    print(f"  {'-' * 34}{'-' * 8:>8}{'-' * 10:>10}{'-' * 8:>8}")

    total_full = total_trimmed = 0
    for entry in entries:
        total_full += entry["full_tokens"]
        total_trimmed += entry["trimmed_tokens"]
        print(
            f"  {entry['label'][:33]:<34}"
            f"{entry['full_tokens']:>8}"
            f"{entry['trimmed_tokens']:>10}"
            f"{entry['reduction'] * 100:>7.0f}%"
        )

    overall = 0.0 if total_full == 0 else 1 - (total_trimmed / total_full)
    print(f"  {'-' * 34}{'-' * 8:>8}{'-' * 10:>10}{'-' * 8:>8}")
    print(
        f"  {'total':<34}{total_full:>8}{total_trimmed:>10}"
        f"{GREEN}{overall * 100:>7.0f}%{RESET}"
    )
    print(f"\n  {DIM}single-run cost: {total_trimmed} tokens (estimate, chars/4){RESET}\n")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    rec = sub.add_parser("record", help="measure one command pair")
    rec.add_argument("--label", required=True)
    rec.add_argument("--full", required=True)
    rec.add_argument("--trimmed", required=True)
    rec.set_defaults(func=record)

    summ = sub.add_parser("summary", help="print the recorded benchmark")
    summ.set_defaults(func=summary)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
