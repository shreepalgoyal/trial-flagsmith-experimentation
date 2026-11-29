# Trial — demo film

A 2½-minute demo of Trial, built entirely in code. No screen recorder, no
cameras: the terminal is rendered from React, the narration is synthesised, and
the only photographic material is two screenshots of the running stack.

```
video-demo/
  src/voice.json      narration + voice settings  (the edit's source of truth)
  src/timing.json     generated: where every line sits on the timeline
  src/segments.tsx    one component per beat, all on-screen text is literal
  src/components/     Terminal, Browser, FileView, Slate, Caption
  tools/make-vo.py    edge-tts → public/vo/*.mp3 + timing.json
  tools/shots.mjs     screenshots of localhost:5173 and :8000
  out/trial-demo.mp4  the render
```

## Rebuild

```bash
cd video-demo
python3 tools/make-vo.py          # 16 lines → public/vo, writes src/timing.json
node tools/shots.mjs              # only if the demo stack changed
npm run render                    # → out/trial-demo.mp4
ffmpeg -i out/trial-demo.mp4 -c:v copy \
  -af "loudnorm=I=-16:TP=-1.5:LRA=11" -c:a aac -b:a 192k \
  -movflags +faststart out/trial-demo-final.mp4
```

The picture is cut to the audio, not the other way round: `make-vo.py` measures
each synthesised line and writes its window, and `Film.tsx` lays the beats out
from that file. Edit a sentence in `voice.json`, re-run, and the edit re-times
itself — no sentence can be clipped by a cut.

## What is real on screen

Everything printed in the terminal windows is copied from an actual run against
the dockerised Flagsmith at `localhost:8000`:

| beat | source |
| - | - |
| refusals, approval, passing check | `trial promote --check`, `trial approve` |
| five silent failures | `scripts/prove-silent-failures.sh` |
| the protocol | `experiments/pricing-billing-default.yaml` |
| the result | `trial readout` |
| three refusals at 90% | `docs/evidence/audit-sample.jsonl` |
| six checks | `make verify` |
| 3282 → 332 | `token_log.py workflow` |

Two claims are stated carefully on purpose:

- the 24,001 identities are **synthetic** — generated at a declared 18% lift and
  driven through the real SDK. The pipeline is real, the customers are not.
- the passing `promote --check` is **read-only**. It is permission, not a
  deployment, and no rollout is performed anywhere in the film.

`90% less` is labelled on screen as `(estimate, chars/4)` and is never called a
measurement.
