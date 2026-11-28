#!/usr/bin/env python3
"""Check a repository's Flagsmith experimentation instrumentation.

Standalone: no Flagsmith credentials, no network. It answers one question --
is this app wired so that exposures and conversions actually reach the
warehouse? -- and prints the checks it could not make so nothing looks green
by accident.

Exit codes: 0 clean or warnings only, 1 errors found, 2 bad invocation.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SOURCE_SUFFIXES = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go",
    ".rb", ".java", ".kt", ".swift", ".dart", ".php",
}
SKIP_DIRS = {
    "node_modules", "dist", "build", ".git", ".next", "coverage",
    ".venv", "venv", "__pycache__", "target", "vendor", "site-packages",
}

def _skipped(part: str, extra_skip: set[str]) -> bool:
    """Vendored code and tool caches are not this app's instrumentation.

    Hidden directories are skipped wholesale: they hold local virtualenvs,
    agent scratch space and caches, and scanning them produced hundreds of
    false "hardcoded key" hits on Python stdlib type names.
    """
    if part in SKIP_DIRS or part in extra_skip:
        return True
    return part.startswith(".")

# Calls that record an exposure. A plain flag read does not.
EXPOSURE_CALLS = re.compile(
    r"getExperimentFlag|get_experiment_flag|getExperimentFlags|"
    r"useExperiment|trackExposureEvent|track_exposure_event"
)
EVENT_CALLS = re.compile(r"trackEvent|track_event|sendEvent|send_event")
CLIENT_SIDE_KEY = re.compile(r"(FLAGSMITH_ENVIRONMENT_ID|FLAGSMITH_ENV_KEY)")
HARDCODED_KEY = re.compile(r"[\"']([A-Za-z0-9]{20,})[\"']")

GREEN, RED, YELLOW, DIM, BOLD, RESET = (
    "\033[32m", "\033[31m", "\033[33m", "\033[2m", "\033[1m", "\033[0m"
)


class Report:
    def __init__(self) -> None:
        self.errors = 0
        self.warnings = 0
        self.skipped: list[str] = []

    def ok(self, label: str, detail: str = "") -> None:
        print(f"  {GREEN}\u2713{RESET} {label}" + (f"  {DIM}{detail}{RESET}" if detail else ""))

    def error(self, label: str, fix: str) -> None:
        self.errors += 1
        print(f"  {RED}\u2716{RESET} {label}")
        print(f"      {DIM}{fix}{RESET}")

    def warn(self, label: str, fix: str) -> None:
        self.warnings += 1
        print(f"  {YELLOW}\u25b2{RESET} {label}")
        print(f"      {DIM}{fix}{RESET}")

    def skip(self, label: str, why: str) -> None:
        self.skipped.append(label)
        print(f"  {DIM}\u25cb {label} -- {why}{RESET}")


def collect(root: Path, extra_skip: set[str]) -> list[Path]:
    files: list[Path] = []
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
            continue
        if any(_skipped(part, extra_skip) for part in path.parts):
            continue
        files.append(path)
    return files


def _parse_scalar(text: str):
    text = text.strip()
    if text.startswith(("[", "{")):
        # Inline collections are only used for simple scalars in our schema.
        inner = text[1:-1].strip()
        if text.startswith("["):
            return [s.strip().strip("'\"") for s in inner.split(",") if s.strip()]
        pairs = {}
        for part in inner.split(","):
            if ":" in part:
                k, v = part.split(":", 1)
                pairs[k.strip()] = _parse_scalar(v)
        return pairs
    if text.startswith(("'", '"')) and text.endswith(text[0]):
        return text[1:-1]
    lowered = text.lower()
    if lowered in {"true", "yes"}:
        return True
    if lowered in {"false", "no"}:
        return False
    if lowered in {"null", "~", ""}:
        return None
    try:
        return float(text) if "." in text else int(text)
    except ValueError:
        return text


def _minimal_yaml(text: str):
    """A deliberately small YAML reader for protocol files.

    Handles nested mappings, lists of mappings, inline lists/maps and block
    scalars (``>``/``|``), which is the whole grammar our schema uses. It exists
    so the lint runs on a bare Python install with no PyYAML.
    """
    lines = text.splitlines()
    output: list[tuple[int, str]] = []
    i = 0
    while i < len(lines):
        raw = lines[i]
        if not raw.strip() or raw.lstrip().startswith("#"):
            i += 1
            continue
        indent = len(raw) - len(raw.lstrip())
        stripped = raw.strip()
        if stripped.endswith((":", ">", "|")) or ": " in stripped or stripped.startswith("- "):
            output.append((indent, stripped))
            i += 1
        else:
            output.append((indent, stripped))
            i += 1

    # Fold block scalars into a single quoted value.
    folded: list[tuple[int, str]] = []
    i = 0
    while i < len(output):
        indent, text_line = output[i]
        if text_line.endswith((">", "|")):
            key = text_line[:-1].strip()
            j = i + 1
            parts = []
            while j < len(output) and output[j][0] > indent:
                parts.append(output[j][1])
                j += 1
            folded.append((indent, f"{key}: " + " ".join(parts)))
            i = j
        else:
            folded.append((indent, text_line))
            i += 1

    def parse_block(index: int, indent: int):
        items: list = []
        mapping: dict = {}
        is_list = index < len(folded) and folded[index][1].startswith("- ")
        container = items if is_list else mapping

        while index < len(folded):
            line_indent, text_line = folded[index]
            if line_indent < indent:
                break
            if line_indent > indent:
                break

            if text_line.startswith("- "):
                remainder = text_line[2:].strip()
                index += 1
                if ":" in remainder and not remainder.startswith(("'", '"')):
                    key, value = remainder.split(":", 1)
                    entry: dict = {}
                    value = value.strip()
                    if value:
                        entry[key.strip()] = _parse_scalar(value)
                        items.append(entry)
                    else:
                        child, index = parse_block(index, folded[index][0] if index < len(folded) else indent + 2)
                        entry[key.strip()] = child
                        items.append(entry)
                    # absorb following keys of the same list entry
                    while index < len(folded) and folded[index][0] > indent and not folded[index][1].startswith("- "):
                        sub_indent, sub_text = folded[index]
                        if ":" in sub_text:
                            k, v = sub_text.split(":", 1)
                            v = v.strip()
                            index += 1
                            if v:
                                entry[k.strip()] = _parse_scalar(v)
                            else:
                                child, index = parse_block(
                                    index, folded[index][0] if index < len(folded) else sub_indent + 2
                                )
                                entry[k.strip()] = child
                        else:
                            index += 1
                else:
                    items.append(_parse_scalar(remainder))
            else:
                if ":" not in text_line:
                    index += 1
                    continue
                key, value = text_line.split(":", 1)
                value = value.strip()
                index += 1
                if value:
                    mapping[key.strip()] = _parse_scalar(value)
                else:
                    if index < len(folded) and folded[index][0] > indent:
                        child, index = parse_block(index, folded[index][0])
                        mapping[key.strip()] = child
                    else:
                        mapping[key.strip()] = None
        return container, index

    if not folded:
        return {}
    result, _ = parse_block(0, folded[0][0])
    return result


def strip_comments(text: str) -> str:
    """Remove comments before analysis.

    A comment that says "the metric is checkout_started" should not make the
    linter believe the code emits it. URLs are protected: `//` preceded by `:`
    is part of `http://`, not a comment.
    """
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    text = re.sub(r"(?<!:)//[^\n]*", "", text)
    return text


def load_protocols(root: Path) -> tuple[list[dict], str]:
    """Return parsed protocols and the parser that produced them."""
    try:
        import yaml  # type: ignore
    except ImportError:
        yaml = None

    protocols = []
    for path in sorted((root / "experiments").glob("*.y*ml")):
        text = path.read_text()
        try:
            doc = yaml.safe_load(text) if yaml else _minimal_yaml(text)
        except Exception:
            doc = _minimal_yaml(text)
        if isinstance(doc, dict):
            protocols.append(doc)
    return protocols, ("pyyaml" if yaml else "builtin")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".", help="repository root to scan")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"not a directory: {root}", file=sys.stderr)
        return 2

    report = Report()
    print(f"\n{BOLD}  flagsmith setup lint{RESET}  {DIM}{root}{RESET}\n")

    files = collect(root, set())
    if not files:
        report.error("no source files found", f"check --root; looked under {root}")
        return 1
    report.ok("scanned source", f"{len(files)} files")

    corpus = "\n".join(f.read_text(errors="ignore") for f in files)
    # Analyse code, not prose. Comments must not satisfy a check.
    code = strip_comments(corpus)

    # 1. SDK present at all
    if re.search(r"flagsmith", code, re.IGNORECASE):
        report.ok("flagsmith SDK referenced")
    else:
        report.error(
            "no Flagsmith SDK usage found",
            "import the SDK and initialise it with the environment key",
        )

    # 2. events turned on
    if re.search(r"enableEvents\s*[:=]\s*true|enable_events\s*=\s*True", code):
        report.ok("events enabled at init")
    else:
        report.error(
            "events not enabled",
            "set enableEvents: true (JS) or enable_events=True (Python); "
            "without it trackEvent is a no-op and no exposure is recorded",
        )

    # 3. exposure recording
    if EXPOSURE_CALLS.search(code):
        report.ok("exposure-recording call present")
    else:
        report.error(
            "no exposure-recording call",
            "use getExperimentFlag() (or the useExperiment hook) where the user "
            "sees the change; a plain flag read records nothing",
        )

    # 4. conversion events
    if EVENT_CALLS.search(code):
        report.ok("conversion event call present")
    else:
        report.warn(
            "no conversion event call",
            "track the metric event after the user acts, e.g. trackEvent('checkout_started')",
        )

    # 5. identity before exposure
    if re.search(r"identify\(|identifier", code):
        report.ok("identity supplied")
    else:
        report.error(
            "no identity before exposure",
            "exposures are joined to conversions per identity; without one the "
            "exposure is skipped. Call identify(id) or pass identifier=",
        )

    # 6. self-hosted events URL
    has_local_api = bool(re.search(r"localhost:\d+|127\.0\.0\.1", code))
    explicit_cloud = bool(re.search(r"events\.api\.flagsmith\.com", code))
    has_events_config = bool(
        re.search(r"eventProcessorConfig|eventsApiUrl|events_api_url|eventsUri", code)
    )

    if has_local_api and explicit_cloud:
        report.error(
            "events URL points at Flagsmith Cloud",
            "on a self-hosted instance set eventProcessorConfig.eventsApiUrl to "
            "your API URL ending in /api/; otherwise every event lands somewhere "
            "your warehouse cannot see",
        )
    elif has_local_api and not has_events_config:
        # The SDK default is Flagsmith Cloud. Pointing the flags API at a local
        # instance while leaving events on the default splits the app in two.
        report.error(
            "self-hosted API but no events URL",
            "the SDK sends events to Flagsmith Cloud by default. Set "
            "eventProcessorConfig.eventsApiUrl to http://localhost:8000/api/",
        )
    elif explicit_cloud:
        report.ok("events URL points at Flagsmith Cloud", "correct for a cloud instance")
    elif has_events_config:
        report.ok("events URL configured")
    else:
        report.skip(
            "events URL",
            "not configured in source; SDKs default to Flagsmith Cloud",
        )

    # 7. buffered events flushed before a short-lived process exits
    is_script = bool(
        re.search(r"^import .*\n(?!.*\bwindow\b)", code, re.M)
        and not re.search(r"document\.|window\.|React", code)
    )
    has_flush = bool(
        re.search(
            r"flushEvents|flush_events|\.close\(\)|close\(\)|beforeunload|stop\(",
            corpus,
        )
    )
    if is_script and not has_flush:
        report.error(
            "script never flushes buffered events",
            "events are batched; a process that exits drops them. Call "
            "flushEvents() (JS) or close() (Java/Node) before exit",
        )
    elif has_flush:
        report.ok("buffered events flushed")

    # 8. no hardcoded environment keys
    secrets = []
    for path in files:
        for match in HARDCODED_KEY.finditer(path.read_text(errors="ignore")):
            value = match.group(1)
            if value.isupper() or " " in value:
                continue
            if len(value) >= 20 and re.fullmatch(r"[A-Za-z0-9]+", value):
                if CLIENT_SIDE_KEY.search(path.read_text(errors="ignore")):
                    continue
                secrets.append((path, value[:8]))
    if secrets:
        report.warn(
            f"{len(secrets)} possible hardcoded key(s)",
            "read the environment key from configuration, not source",
        )
    else:
        report.ok("no hardcoded environment keys")

    # 8. protocol consistency
    protocols, parser = load_protocols(root)
    if not protocols:
        report.warn(
            "no experiment protocol found",
            "expected experiments/*.yaml; without one there is nothing to "
            "check against the code",
        )
    else:
        if parser != "pyyaml":
            print(f"  {DIM}(parsed with the built-in reader; pip install pyyaml for full YAML){RESET}")
        for protocol in protocols:
            name = protocol.get("name", "unnamed")
            flag = (protocol.get("flag") or {}).get("name")
            if flag and flag in code:
                report.ok(f"protocol {name}: flag read in code", flag)
            elif flag:
                report.error(
                    f"protocol {name}: flag {flag} is never read",
                    "nobody can be exposed to a flag the app does not evaluate",
                )

            events = [protocol.get("metric") or {}]
            events += protocol.get("secondary_metrics") or []
            events += protocol.get("guardrails") or []
            for metric in events:
                event = metric.get("event")
                if not event:
                    continue
                if event in code:
                    report.ok(f"protocol {name}: emits {event}")
                else:
                    report.error(
                        f"protocol {name}: no code emits {event}",
                        "the metric stays at zero and the experiment never concludes",
                    )

            for variant in (protocol.get("flag") or {}).get("variants") or []:
                if not variant.get("key"):
                    report.error(
                        f"protocol {name}: variant without a key",
                        "exposures are attributed by label; add key:",
                    )

    print()
    if report.errors:
        print(f"  {RED}{report.errors} error(s){RESET}", end="")
    if report.warnings:
        print(f"{', ' if report.errors else '  '}{YELLOW}{report.warnings} warning(s){RESET}", end="")
    if report.skipped:
        print(f"  {DIM}{len(report.skipped)} check(s) skipped{RESET}", end="")
    if not report.errors and not report.warnings:
        print(f"  {GREEN}clean{RESET}", end="")
    print("\n")

    if args.json:
        print(json.dumps({
            "errors": report.errors,
            "warnings": report.warnings,
            "skipped": report.skipped,
        }))

    return 1 if report.errors else 0


if __name__ == "__main__":
    sys.exit(main())
