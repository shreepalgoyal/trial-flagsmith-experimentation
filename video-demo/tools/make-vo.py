#!/usr/bin/env python3
"""Narration for the Trial demo film.

    python3 tools/make-vo.py            # synth every missing line
    python3 tools/make-vo.py --force    # re-synth everything

Reads  src/voice.json  ->  writes  public/vo/<id>.mp3  and  src/timing.json

timing.json is the single source of truth for the edit: each spoken line owns a
window, each segment owns the union of its lines. The picture is cut to the
audio, never the other way round, so no sentence can ever be clipped by a cut.
"""
from __future__ import annotations

import asyncio
import json
import pathlib
import subprocess
import sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
SPEC = ROOT / "src" / "voice.json"
OUT = ROOT / "public" / "vo"
TIMING = ROOT / "src" / "timing.json"
FPS = 30


def duration(path: pathlib.Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True,
    )
    try:
        return float(out.stdout.strip())
    except ValueError:
        return -1.0


async def synth(text: str, voice: str, rate: str, pitch: str, dest: pathlib.Path) -> None:
    import edge_tts

    last = None
    for attempt in range(6):
        try:
            comm = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
            await comm.save(str(dest))
            if dest.exists() and dest.stat().st_size > 2000:
                return
            last = "empty response"
        except Exception as exc:  # the endpoint rate-limits hard when bursted
            last = str(exc)
        if dest.exists():
            dest.unlink()
        await asyncio.sleep(4.0 + 3.0 * attempt)
    raise RuntimeError(f"{dest.name}: {last}")


async def main() -> int:
    force = "--force" in sys.argv
    spec = json.loads(SPEC.read_text())
    OUT.mkdir(parents=True, exist_ok=True)
    gap = float(spec.get("gap", 0.34))
    seg_gap = float(spec.get("segmentGap", 0.5))

    cursor = 0.0
    prev_seg = None
    rows = []

    for line in spec["lines"]:
        dest = OUT / f'{line["id"]}.mp3'
        if force or not dest.exists():
            await asyncio.sleep(2.0)
            await synth(
                line["text"].strip(),
                line.get("voice", spec["voice"]),
                line.get("rate", spec["rate"]),
                line.get("pitch", spec["pitch"]),
                dest,
            )
        d = duration(dest)
        if d <= 0:
            print(f"  ! {line['id']}: no audio", file=sys.stderr)
            return 1

        seg = line["seg"]
        if prev_seg is not None and seg != prev_seg:
            cursor += seg_gap
        rows.append({
            "id": line["id"],
            "seg": seg,
            "file": f"vo/{line['id']}.mp3",
            "start": round(cursor, 3),
            "dur": round(d, 3),
        })
        print(f"  {line['id']:<4} {seg:<10} {d:>5.2f}s  @ {cursor:>6.2f}s  {line['text'][:52]}")
        cursor += d + gap
        prev_seg = seg

    # segment windows = first line start .. last line end
    segments = []
    for row in rows:
        if segments and segments[-1]["id"] == row["seg"]:
            segments[-1]["end"] = max(segments[-1]["end"], row["start"] + row["dur"])
        else:
            segments.append({"id": row["seg"], "start": row["start"], "end": row["start"] + row["dur"]})

    total = segments[-1]["end"] if segments else 0.0
    TIMING.write_text(json.dumps({
        "fps": FPS,
        "lines": rows,
        "segments": segments,
        "total": round(total, 3),
    }, indent=2) + "\n")

    print(f"\n  speech ends at {total:.2f}s ({int(total // 60)}:{total % 60:04.1f}) — picture adds holds on top")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
