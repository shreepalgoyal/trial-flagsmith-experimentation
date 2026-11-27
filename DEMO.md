# Demo script

Three minutes, four beats, one track each. The submission form has **one** video
field for the whole project, so each beat has to be visible on screen and
labelled.

## Before recording

```bash
export PATH="$PWD/bin:$PATH"   # so `trial …` resolves
make up                        # stack + bootstrap + seed, idempotent
make simulate                  # traffic so the readout is conclusive
open http://localhost:8000     # log in as admin@example.com
open http://localhost:5173/?debug=1
```

Set the terminal to a large font (16pt+) and a dark theme. The `trial` output is
designed for it.

Reset to a blank slate if you want the refusal beat:

```bash
make reset-traffic
```

## Beat 1 — the hypothesis (0:00–0:35) · Track 01

**On screen:** the pricing page, then the protocol file.

Say: *"This is Ember's pricing page. We think defaulting to annual billing lifts
checkout starts — but a default that pushes people into a plan they abandon
isn't a win, so there's a guardrail too. The whole experiment is one file."*

Show `?debug=1` so the resolved variant is visible in the corner, then reload to
show it stays the same — deterministic bucketing, no flicker.

Click "Start free trial" and fill the signup sheet so the conversion is visible
on screen, then close it. That is the event the experiment counts.

## Beat 2 — the plan and the gate (0:35–1:10) · Track 02

```bash
trial plan experiments/pricing-billing-default.yaml
trial apply
```

**Say:** *"Before anything is written, it checks the things Flagsmith documents
as failing silently — an unkeyed variation, an event nothing emits. Then it
stops and asks."*

Point at the `[y/N]` prompt. Press `y`. Show the experiment appear in the
dashboard.

## Beat 3 — the refusal (1:10–1:35) · Track 02

The strongest 25 seconds in the video. Three ways to show it, strongest first.

**Option A — the audit trail (fastest, always available).** The refusals already
happened during the real run:

```bash
grep '"decision":"refused"' audit.jsonl | cut -c1-140
```

Three lines, each a refusal at 90.2% before the traffic was conclusive.

**Option B — a live refusal.** The Development environment currently has a
guardrail regression, so the gate closes for a real reason:

```bash
export TRIAL_ENVIRONMENT_KEY=$FLAGSMITH_DEVELOPMENT_ENVIRONMENT_KEY TRIAL_ENV=Development
trial promote --check
#   not promotable  pricing-billing-default
#     · guardrail billing_switched_away rose 2.01% vs 0.00% on control
#     win 99.0%  lift +30.2%
echo "exit=$?"     # 1
unset TRIAL_ENVIRONMENT_KEY TRIAL_ENV
```

Note what that line says: **99% chance to win and it still refuses**, because
the guardrail moved. That is the argument for the whole project in one output.

**Option C — the approval prompt.** `trial apply` with no `--yes` stops at
`Apply these changes? [y/N]`. Outside a terminal it throws rather than assume.

**Say:** *"It won't ship below 95% confidence, it won't ship past a guardrail,
and `--check` is the same gate for CI — it writes nothing and answers with an
exit code."*

## Beat 4 — the ship and the receipts (1:35–2:20) · Tracks 01, 04

```bash
trial readout            # conclusive: ~99% chance to win
trial promote
```

**Say:** *"Now the evidence is there. It asks again, and this time we ship."*

Then the token measurement:

```bash
python3 skills/flagsmith-experiment-lifecycle/scripts/token_log.py workflow
```

**Say:** *"The skill wraps the official CLI. Inspecting a live experiment costs
283 tokens instead of 2,908 — measured on every run, not estimated."*

## Beat 5 — reuse (2:20–2:50) · Track 03

```bash
make verify
```

**Say:** *"This is self-hosted. One command brings up Flagsmith with
experimentation, a connected warehouse, and a seeded project. `make verify`
proves it can run an experiment — that's what another developer runs against
their own instance."*

## Beat 6 — close (2:50–3:00)

**Say:** *"Trial. Experiments as files, gates on every write, and a refusal when
the data doesn't support the claim."*

Show the repo URL.

## What to capture for the submission

Track 01 asks for up to three screenshots of results. Capture:

1. The experiment page with the **winner banner** visible
2. The **analysis table** with exposures, rates, delta and credible interval
3. The **exposures chart** showing traffic across both variants

Save them under `docs/` and reference them in the README.

## Numbers to quote

Fill these in after the final run so the video and the submission text agree:

| | |
| - | - |
| Total exposures | |
| Control / variant split | |
| Control rate → variant rate | |
| Lift | |
| 95% credible interval | |
| Chance to win | |
| Token saving | |

## Final numbers (filled in)

| | |
| - | - |
| Total exposures | 24,000 |
| Control / variant split | 12,049 / 11,951 |
| Control rate → variant rate | 4.47% → 5.11% |
| Lift | +14.5% |
| 95% credible interval | +1.6% … +27.4% |
| Chance to win | 98.6% (dashboard: 99%) |
| Guardrail | clear (0.00% → 0.18%) |
| Inspection cost | 283 tokens vs 2,908 (90% less) |

## Optional beat — a second environment

Proves the protocol is not tied to one instance state:

```bash
export TRIAL_ENVIRONMENT_KEY=$FLAGSMITH_DEVELOPMENT_ENVIRONMENT_KEY TRIAL_ENV=Development
trial apply --yes && trial enroll --yes
trial promote --check     # Development has its own results and its own lock
unset TRIAL_ENVIRONMENT_KEY TRIAL_ENV
```

Locks are per environment, so this cannot disturb Production.
