# Trial

**Experiment protocols as code for Flagsmith.** A CLI and an Agent Skill: write
the A/B test as a file, validate it against your source before any traffic moves,
gate every change on a human, and refuse to ship a winner the data cannot
support.

**The point is the refusal.** An agent that knows when *not* to ship is worth
more than one that always finds a reason to.

*Toggle Wars · WeMakeDevs × Flagsmith, November 2026* · **[Watch the 3-minute demo](https://www.youtube.com/watch?v=m2Q8XyiY3n0)**

Two verdicts, one command, the same protocol file:

```
$ TRIAL_ENV=Development TRIAL_ENVIRONMENT_KEY=$DEV_ENV \
    trial promote --check                          # a guardrail moved
  not promotable  pricing-billing-default
    · guardrail billing_switched_away rose 3.10% vs 0.00% on control
    win 97.5%  lift +31.2%
$ echo $?
1

$ trial promote --check                            # Production, guardrail clear
  promotable  pricing-billing-default
    win 99.8%  lift +20.1%
$ echo $?
0
```

HOLD when a guardrail moved, ship when the evidence holds — and the exit code is
what a pipeline reads. An earlier run of this protocol was refused three times at
90.2% before more traffic arrived; that trail is committed at
[`docs/evidence/audit-sample.jsonl`](docs/evidence/audit-sample.jsonl). An agent
that can say no is the point of the project.

| The experiment in this repo, run end to end | |
| - | - |
| Identities | **24,001**, split 12,001 / 12,000 (a clean 50/50) |
| Control → variant | 4.36% → 5.23% checkout starts |
| Lift | **+20.1%**, 95% credible interval **+6.5% … +33.7%** |
| Chance to win | **99.8%** at decision time — the dashboard shows it as 99% |
| Guardrail | clear — no rise large enough to detect (0.00% → 0.15%) |
| Verdict | shipped; every identity now resolves `annual` |

![The Flagsmith results page for this run, with the winner banner](docs/screenshots/01-results-winner-banner.jpeg)

These are the numbers from the run in this repo. `make up` re-runs the same
protocol with the same seeds and reaches the same conclusion; the last digits
move a little between installs, because Flagsmith's bucket key includes
identifiers that differ per environment.

**The traffic is synthetic, and the repo says so.** 24,000 of those identities
come from two deterministic runs (`sim42` 14,000 + `sim7` 10,000) that drive the
real `@flagsmith/nodejs` SDK against this self-hosted instance with a declared
**+18% ground-truth lift**; the 24,001st is one visit to the demo app by hand.
The exposures, the events, the warehouse and the Bayesian engine are all real —
only the visitors are generated. That is what makes the result checkable: the
readout has to recover a known effect, and it does.

```bash
make up      # self-hosted Flagsmith + experiment + sample app, one command
make test    # 109 unit tests, typecheck, instrumentation lint
```

Trial wraps Flagsmith Experimentation with three things the dashboard does not
give you: a validation step that catches the failures Flagsmith documents as
*silent*, an approval gate before anything changes who sees what, and a readout
that declines to recommend a winner it cannot defend.

It is used in all four tracks:

| Track | What Trial contributes |
| - | - |
| **01 · Test Something Real** | A real experiment on a working pricing page: multivariate flag, occurrence metric, guardrail metric, Bayesian readout, winner shipped at 100% |
| **02 · AI Agents and Feature Flags** | Built for an agent to drive the whole lifecycle through the Flagsmith CLI and API: three explicit approval gates, a refusal below 95% confidence, and a read-only audit path a cold-start agent ran end to end |
| **03 · Build on Open Source Flagsmith** | `docker compose up` gives a self-hosted Flagsmith with experimentation enabled, a connected warehouse and a seeded project — plus a composite **GitHub Action** that lints protocols on a PR and gates a release on the decision (validated inside this repo's own workflow; not yet run as a third-party `uses:` step) |
| **04 · Flagsmith Agent Skills** | `skills/flagsmith-experiment-lifecycle/` — a measured, token-efficient skill for the whole lifecycle over the official CLI. The read path has been run end to end by an agent; the write path by the CLI and its tests |

---

## The problem

Flagsmith's own troubleshooting page lists five ways an experiment records
nothing:

1. a variation without a key — exposures are attributed by label, so they vanish
2. an event name that does not exactly match the metric (case-sensitive)
3. an identity that is not set before the experiment flag is evaluated
4. an events URL still pointing at Flagsmith Cloud on a self-hosted instance
5. buffered events never flushed before the process exits

Every one of these fails **silently**. You find out days later, when the
results page is empty and the traffic is already spent.

Trial makes each of them a build-time error, and then makes the rest of the
lifecycle — plan, enrol, read, ship — reproducible and gated.

![The Trial lifecycle: protocol, plan, apply, enroll, readout, gate, ship or refuse](docs/flow.svg)

**Each of the five has a fixture in this repo, and each is caught:**

```bash
$ ./scripts/prove-silent-failures.sh
  ✓  01-unkeyed-variant         protocol unkeyed-variant: variant without a key
  ✓  02-event-name-mismatch     protocol event-name-mismatch: no code emits checkout_started
  ✓  03-no-identity             no identity before exposure
  ✓  04-cloud-events-url        self-hosted API but no events URL
  ✓  05-no-flush                script never flushes buffered events

  all five caught, none of them at runtime
```

That is a test, not a claim: [`docs/silent-failures.md`](docs/silent-failures.md)
shows the output for each, and the script goes red if a rule regresses.

```
$ trial plan experiments/pricing-billing-default.yaml

  ✖ flag  no code reads the flag "pricing_billing_default"
      the flag exists but nothing renders it, so nobody is exposed
  ✖ metric checkout_started  no code emits the event "checkout_started"
      the metric will stay at zero and the experiment will never conclude

  2 errors · 1 warning
  plan blocked — fix the errors above
```

That check takes **80ms**. The failure it prevents surfaces in days.

### Why not just use the dashboard?

You should — Trial does not replace it. It calls the same API and the dashboard
is where you watch exposures arrive.

The differences are the four things a dashboard cannot do:

| | Dashboard | Trial |
| - | - | - |
| Prove the flag and events exist in the code | you click and hope | scans the source in 80ms |
| Review the experiment before it runs | a form, gone once saved | a file in a pull request |
| Keep an agent from changing production alone | not its job | three gates, plus a read-only `--check` for CI |
| Refuse a winner | it suggests, you decide | it refuses, and writes down why |

It is not infrastructure-as-code for flags either. The Terraform-style tools
manage flag *state*. Trial manages an experiment's *statistical validity*: is
this recording anything, is the split healthy, is the effect real, and may we
ship it.

### Why not just ask an agent to create the experiment?

Because an agent that can create an experiment can create a *broken* one, and it
will sound equally confident either way. Trial makes the protocol an artefact
the agent cannot quietly reinterpret:

- it is validated against your source before anything is created
- it is hashed, so it cannot change while the experiment is running
- the decision is computed from the warehouse, not asserted in prose
- the writes are gated, and the refusal is written down with its reason

The agent's job is to operate the tool. It is not asked to be trusted for the
statistics.

### What it looks like

```
$ trial readout
  trial · readout  pricing-billing-default  ◼ completed
  ────────────────────────────
  as of 2026-11-27T13:00:06.335849Z · 31.2h old

  enrolled  24,001  control 12,001  annual_first 12,000

  role   metric                 control  variant    lift       95% CI    win
  ─────  ─────────────────────  ───────  ───────  ──────  ───────────  ─────
  goal   checkout_started         4.36%    5.23%  +20.1%  6.5 … 33.7%  99.8%
  guard  billing_switched_away    0.00%    0.15%       —            —  clear

  secondary  revenue 18,864 → 265,536
  SRM p=0.995 — split looks healthy · computed from exposure counts

  ╭───────────────────────────────────────╮
  │ recommendation ───────────────────── │
  │ SHIP  annual_first beats control      │
  │ chance to win 99.8%  ·  lift +20.1%   │
  │ 95% CI 6.5% … 33.7%                   │
  ╰───────────────────────────────────────╯
```

```
$ trial promote --check
  not promotable  pricing-billing-default
    · guardrail billing_switched_away rose 3.10% vs 0.00% on control
    win 97.5%  lift +31.2%
    evidence running · as of 2026-11-28T19:49:34.617129Z
$ echo $?
1
```

Note the second one: **99% chance to win, and it still refuses.** The guardrail
moved, so the gate stays shut. That is the whole argument for the project in
one output. This exact command sends GET requests only — it is the same code
path a CI pipeline uses.

---

## Quick start

Requirements: Docker (4 GB), Node.js 22.6+, and optionally the Flagsmith CLI.

```bash
git clone https://github.com/shreepalgoyal/trial-flagsmith-experimentation
cd trial-flagsmith-experimentation
export PATH="$PWD/bin:$PATH"    # so `trial …` works without a global install

make up          # installs deps, starts Flagsmith, bootstraps, seeds, verifies
```

`make up` is idempotent and does the whole setup:

1. starts self-hosted Flagsmith with `EXPERIMENTATION_ENABLED=true`
2. creates the admin user, organisation, project and two environments
3. connects both environments to the Flagsmith database warehouse
4. mints an organisation API key and binds the official `flagsmith` CLI
5. creates the flag, variant, metrics and experiment
6. verifies the whole path, including that events reach the warehouse

Then:

```bash
make demo        # the pricing page on http://localhost:5173
make readout     # current results with lift, credible interval and win chance
make test        # 109 unit tests over validation, inference, the gate, the help path and every partial failure of the write path
```

| | |
| - | - |
| Dashboard | http://localhost:8000 |
| Login | `admin@example.com` / `TrialDevPassword123!` |
| Demo app | http://localhost:5173/?debug=1 |

Those credentials are created by `scripts/bootstrap.ts` inside your local
Docker volume, for this self-hosted instance only. They are not a real account
and are never used anywhere else — override them with
`TRIAL_ADMIN_EMAIL` / `TRIAL_ADMIN_PASSWORD` if you prefer, and never reuse the
defaults outside `localhost`.

---

## The experiment (Track 01)

**Hypothesis.** Defaulting the pricing table to annual billing will increase
checkout starts by at least 10% relative to a monthly default, within two
weeks, without increasing the share of visitors who switch away from the
default.

| | |
| - | - |
| Flag | `pricing_billing_default` (multivariate) |
| Control | `monthly` — the editorial default |
| Variant | `annual_first` → `annual`, keyed so exposures are attributed |
| Rollout | 100% of identified visitors, 50/50 |
| Goal metric | `checkout_started` — occurrence, higher is better |
| Secondary | `revenue` — sum of the annualised plan value |
| Guardrail | `billing_switched_away` — occurrence, should not increase |

The page is a small product, not a mockup: pricing table, a signup sheet with
work email and company, and a confirmation. The experiment measures the moment
the visitor commits to a trial; `signup_completed` fires when the form is
submitted, which is the rest of the funnel and the event a real team would
watch next.

The guardrail is the point. A default that lifts checkouts by pushing people
into a billing period they then abandon is not a win, and the readout refuses
to call it one.

Bucketing is deterministic on the visitor id, so the pricing table does not
flicker between page loads — the visitor id is created once and kept.

A second, ordinary flag sits alongside the experiment: `pricing_hero` is remote
config, a JSON value holding the eyebrow, headline and subheading. Changing it
in Flagsmith changes the page on reload with no deploy. It is deliberately
*not* an experiment — it shows the flags doing everyday work, which is most of
what a flags platform is for.

![Control: monthly default](docs/screenshots/04-app-control-monthly.jpeg)
![Treatment: annual-first default](docs/screenshots/05-app-annual-first.jpeg)
![The signup step the conversion leads into](docs/screenshots/06-app-signup.jpeg)

### Result

24,001 identities, split 12,001 / 12,000 — 50.0 / 50.0. Flagsmith's results
payload returns `srm_p_value: null` on this instance, so Trial computes the
chi-square test from the exposure counts itself and labels it as local:
**p = 0.99**, the split behaved.

| | |
| - | - |
| Control | 4.36% checkout starts |
| Annual-first | 5.23% checkout starts |
| Lift | **+20.1%** |
| 95% credible interval | +6.5% … +33.7% (excludes zero) |
| Chance to win | **99.8%** at decision time, 99% on the dashboard |
| Guardrail | clear (0.00% → 0.15%, under the 0.5pp threshold) |
| Verdict | **ship annual_first** |

The declared ground truth was +18%, and the readout recovered +20.1% — the
estimate lands inside its own credible interval, which is the check that the
pipeline from SDK to warehouse to Bayes is intact. Flagsmith's own dashboard
agreed independently: *"99% Winner Probability Confirmed."*

### What this result does and does not establish

The gate decided that annual-first beats monthly: a 99.8% chance of a positive
effect, with a credible interval (+6.5% … +33.7%) that excludes zero.

The hypothesis file also names a business target of **at least 10% relative
lift**. The point estimate (+20.1%) clears that target; the lower bound of the
interval does not. So this experiment establishes *better than monthly*, not
*at least 10% better*. Trial reports the interval rather than collapsing it into
a single win probability, and the target is kept separate from the statistical
gate instead of being quietly equated with it.

An earlier run of the same protocol was **not** conclusive at 90.2%, below the
95% gate, and the tool refused three times before the extra traffic landed. The
refusals are in `docs/evidence/audit-sample.jsonl`; they are the point.

![Flagsmith results page with the winner banner](docs/screenshots/01-results-winner-banner.jpeg)
![Analysis table with exposures, rates, delta and credible interval](docs/screenshots/02-results-analysis.jpeg)
![Enrolment split, 50/50](docs/screenshots/03-results-exposures.jpeg)

`promote` then ships it with Flagsmith's own rollout operation —
`POST experiments/<id>/complete/` with `rollout_decision: variant` — rather than
hand-editing the feature, because a feature PATCH leaves the experiment's split
in place and silently keeps serving control to half the traffic. After promotion
every identity resolves `annual` at `SPLIT; weight=100.0`.

### Traffic

Both modes are supported:

```bash
# Real visitors: run the app, share its URL, and let people use the page
trial simulate --mode=live

# Synthetic: drive real identities through the real SDK against the real instance
trial simulate --mode=synthetic --users 2400 --true-lift 0.18 --seed 42
```

The synthetic mode is honest about what it is: it **declares** the effect size
(control converts at 4.2%, treatment at 4.2% × 1.18), then sends genuine
exposures and conversion events through `@flagsmith/nodejs` into the real
warehouse. The readout is then asked to recover a number that is known in
advance. A simulator that declares its own ground truth is a stronger test of
the statistics engine than "we got some visitors".

Seeds are deterministic: the same seed replays the same visitors and the same
conversions, so a run can be re-derived. Bucket assignment still depends on the
instance, so a fresh install lands on the same conclusion with slightly
different digits.

---

## The agent (Track 02)

The agent never writes without asking. Three gates — create, start traffic,
ship — and one refusal it cannot talk its way out of.

**Gate 1 — creating the experiment.** `trial plan` prints every resource it
would create, then `trial apply` prompts. `--yes` is explicit approval for
unattended runs; without a TTY and without `--yes`, the tool throws instead of
assuming consent.

```
  + flag        pricing_billing_default      create  multivariate · control=monthly
  + variant     annual_first                 create  annual · 50%
  + metric      checkout_started             create  occurrence ↑ checkout_started
  + metric      billing_switched_away        create  occurrence ≤ billing_switched_away
  + experiment  pricing-billing-default      create  100% rollout · primary=checkout_started

  Apply these changes? [y/N]
```

**Gate 2 — starting traffic.** `trial enroll` prompts again and then locks the
flag for that environment, so a stray edit cannot re-bucket live visitors
mid-test.

**Gate 3 — shipping the winner.** `trial promote` re-reads the live results and
applies a hard gate. Below the threshold it refuses and leaves the experiment
running:

```
  trial · promote  pricing-billing-default
  refused — the gate is closed

    · guardrail billing_switched_away rose 3.10% vs 0.00% on control

  nothing was changed. the experiment keeps running.
```

That is the refusal from the run in this repo, not an illustration: the same
protocol, in an environment where the guardrail moved.

The gate is deliberately not configurable at the command line. It lives in the
protocol file, so lowering it is a reviewed change to a versioned artefact
rather than a flag an agent can add when it is in a hurry.

### Who approves, and how the record is made

The hash the gate compares against is written by exactly two commands:

| Command | Writes the record when | Never |
| - | - | - |
| `trial apply` | the operator confirms the printed plan (`y`, or `--yes` on purpose), and the instance was actually changed | — |
| `trial approve` | the live instance already matches the file and the operator confirms | touches the instance; approves a changed file while an experiment is enrolled or already concluded |

`trial apply` will **not** re-approve as a side effect. If the file changed but
the live resources already match it — a lowered threshold, a removed guardrail,
an edited hypothesis, none of which show up in a resource diff — `apply`
refuses and points at `trial approve`, which prompts and writes an audit entry.
That is the one deliberate path from "edited" to "approved".

The record is not a signature:

```json
{
  "protocol": "24adddb80c4c…",
  "name": "pricing-billing-default",
  "environment": "QoSMGXChKA82BSFzF5oZyr",
  "environmentLabel": "Production",
  "experimentId": 1,
  "featureId": 2,
  "approvedAt": "2026-11-28T20:36:53.893Z",
  "approvedBy": "shreepalgoyal",
  "approvedVia": "trial approve --yes"
}
```

`approvedBy` is self-reported by the machine that ran the command, and anyone
who can edit the YAML can edit this file too. Its force comes from being
**committed in the same commit as the protocol change**: the hash in the diff
and the file in the diff are the review. That is the same trust model as a
lockfile, and it is worth being blunt about the limit — a reviewer who approves
a diff without reading it has approved whatever it contains.

And it is not a single threshold. It refuses when any one of these is missing
or wrong:

| Check | Refuses when |
| - | - |
| effect | chance to win is below `min_chance_to_win`, or the interval points at the variant being worse |
| sample | either arm is under `min_exposures_per_arm` |
| split | there is no SRM test, or p is below `srm_p_value_threshold` |
| freshness | there is no valid timestamp, or results are older than `max_result_age_seconds` while the experiment is open |
| guardrails | a declared guardrail has no results, an empty arm, too few exposures, or regressed past both tolerances |
| shape | there is more than one treatment arm, so the comparison would be ambiguous |
| approval | the protocol file changed after it was approved, or has no approval record. The SHA-256 lives in `experiments/approvals/` — a committed record, not local state — so a cloned repo cannot silently evaluate a modified protocol. `apply` refuses to re-approve a changed file as a side effect |

Missing evidence is a refusal, not a pass. After a human approves, the gate
re-reads and re-decides before the first write, so a long pause at the prompt
cannot ship evidence that expired while it was being read.

**Every decision is logged** to `audit.jsonl`:

```json
{"ts":"2026-11-27T10:25:43.568Z","actor":"agent","action":"readout","target":"pricing-billing-default","decision":"refused","reason":"chance to win 90.2% is below the 95% threshold","detail":{"chanceToWin":0.9024316147662585,"lift":0.10792404930051754,"exposures":14000}}
{"ts":"2026-11-27T13:00:06.090Z","actor":"human","action":"promote","target":"pricing-billing-default","decision":"approved","reason":"operator approved shipping annual_first","detail":{"winner":"annual_first","lift":0.20086488209050365}}
```

The whole trail, from the first refusal to the shipped rollout, is committed at
[`docs/evidence/audit-sample.jsonl`](docs/evidence/audit-sample.jsonl).

`actor` records who made the call, which is the difference between an audit
trail and a log file.

**How Flagsmith is reached.** The official `flagsmith` CLI for flag state
(`flagsmith flag list --json --jq '…'`, `flagsmith eval`), the Management API
for the experimentation endpoints that do not have CLI verbs yet, and
`flagsmith api` when a raw call is needed. The MCP server exposes the same
surface for IDE-driven agents; Trial's protocol file is the transport-neutral
part.

---

## Self-hosting (Track 03)

`docker-compose.yml` runs the whole platform. Experimentation needs three
settings, all present:

```yaml
EXPERIMENTATION_ENABLED: 'true'          # turn experimentation on
USE_POSTGRES_FOR_ANALYTICS: 'true'       # API + flag analytics in Postgres
WAREHOUSE_CREDENTIALS_SECRET: '…'        # encrypt stored warehouse config
```

Events are stored in the Flagsmith database (PostgreSQL). That is documented as
an evaluation setup — events share the database that serves flags — and it is
the right trade for a demo that has to come up in one command. For production,
point the environment at ClickHouse or Databricks instead; only the warehouse
connection changes, not the protocol file.

```bash
make up        # stack, bootstrap, seed, verify
make verify    # prove it can run an experiment end to end
make down      # stop, keep volumes
make clean     # stop, delete volumes and local config
```

`make verify` is the reuse story: it is the check another developer runs to
confirm their instance is wired correctly, and it prints the fix for whatever
fails.

**Moving it onto your own app** is five steps — see
[`docs/adapting.md`](docs/adapting.md).

**In a pipeline** the same gate runs on every pull request and every release —
see [`docs/ci.md`](docs/ci.md). `plan` fails a PR whose protocol no longer
matches the code; `check` fails a release while the experiment is inconclusive.
Both write nothing.

| Check | Passes when |
| - | - |
| experimentation enabled | `/version/` reports `experimentation_enabled: true` |
| warehouse connected | the environment's warehouse connection is `connected` |
| experiment seeded | an experiment exists in the bound environment |
| exposures recorded | the warehouse has at least one exposure |
| CLI bound | `flagsmith.json` points at the project |

---

## The skill (Track 04)

`skills/flagsmith-experiment-lifecycle/SKILL.md` — Agent Skills format, with
progressive disclosure:

```
skills/flagsmith-experiment-lifecycle/
├── SKILL.md                         the workflow and the rules
├── references/
│   ├── cli-recipes.md               --json --jq expressions with token costs
│   ├── safety.md                    the autonomy split and refusal contract
│   └── protocol-schema.md           every protocol field
└── scripts/
    ├── lint_setup.py                standalone instrumentation check
    └── token_log.py                 measured token benchmark
```

It wraps the official `flagsmith` CLI rather than reimplementing CRUD. Reads are
always trimmed, and the saving comes from real command output rather than a
made-up example:

| | full | trimmed | saved |
| - | - | - | - |
| `flag list` (10 flags) | 780 tok | 168 tok | **78%** |
| `flag get` (one flag) | 100 tok | 14 tok | **86%** |
| **whole inspection run** | **3,282 tok** | **332 tok** | **90%** |

The method is deliberately crude and stated: both sides are the byte length of
the actual responses divided by four, so they are token *estimates* from real
payloads, not a tokenizer count. The comparison is still fair because both
numbers use the same rule.

Two numbers, because one number would be dishonest:

| Run | Cost | Against raw API dumps |
| - | - | - |
| **warm** — skill already loaded | 332 tok | **90% less** than 3,282 |
| **cold** — first run, including loading `SKILL.md` (3,041 tok) | 3,373 tok | **3% more** than 3,282 |

The 90% is the repeat cost, and the one that compounds across an agent session.

The cold figure is the honest one, and it is a loss: `SKILL.md` is 3,041
tokens, so a single cold inspection costs slightly **more** than reading the
untrimmed dumps. That is a deliberate trade. The safety rules — the eight
refusal reasons, the approval record, the partial-failure behaviour — have to be
loaded *before* the agent acts, or they do not prevent anything. Putting them in
a reference file would make the cold number look better and the agent less safe.
The warm number is what compounds; the cold number is the insurance premium.

Reference files stay on disk until a step needs them, which is what progressive
disclosure buys; the workflow and the rules do not.

```bash
python3 skills/flagsmith-experiment-lifecycle/scripts/token_log.py workflow
python3 skills/flagsmith-experiment-lifecycle/scripts/token_log.py summary
```

---

## Against the scorecard

| Criterion | Evidence |
| - | - |
| **Use of Flagsmith** | A multivariate flag with a keyed variation drives what price each visitor sees; three metrics over real events; a guardrail; deterministic bucketing; the experiment completed and the winner rolled out through Flagsmith's own `rollout_decision`; a second flag serving remote config; the CLI, the Management API and `flagsmith api`; self-hosted with experimentation enabled |
| **Impact** | Five documented silent failures, each caught before traffic, provable with `make prove`; a decision gate that refuses; a GitHub Action so a pipeline can gate on the decision |
| **Creativity** | The refusal. An agent that declines to ship a 97.5%-chance winner because a guardrail moved is not a pattern you see in flag tooling |
| **Demo video** | Eight beats in under three minutes, opened on two refusals: a guardrail stops a 97.5% winner, and an approval is refused for a weakened file. The only write on camera is the approval record itself, which is why the human gate is visible |

## Against each track's checklist

Judges score against these bullets, so here is each one answered.

**Track 01 · Test Something Real**

| Bullet | Where |
| - | - |
| One experiment done well beats many features | One protocol, one hypothesis, one flag. It also runs in a second environment purely to demonstrate the refusal — same file, not a second experiment design |
| A clear hypothesis to test | `experiments/pricing-billing-default.yaml`, written before any data |
| Versions behind a flag | `pricing_billing_default`: control `monthly`, variant `annual_first` (keyed) |
| A metric from real events | `checkout_started`, occurrence, from `trackEvent` — 24,001 exposures, 12,001 / 12,000 |
| Results you can explain | +20.1%, interval +6.5 … +33.7, 99.8% chance to win, guardrail clear |

**Track 02 · AI Agents and Feature Flags**

| Bullet | Where |
| - | - |
| Flagsmith CLI, API or MCP | The CLI for flag state and `eval`; the Management API for experimentation; `flagsmith api` for anything without a verb |
| Saves real time | A protocol check takes **80ms**; the failure it prevents surfaces in days. Five failure modes caught before traffic in `make prove`. What it replaces is not typing: `apply` creates the flag, the variants, three metrics and the experiment through separate Management API calls, and `readout` does the Beta-Binomial maths and the sample-size check. No time-saved percentage is claimed here, because there is no fair baseline to measure one against |
| A human approves changes | Three gates, an `audit.jsonl` recording who approved what, and `promote --check` which writes nothing and answers with an exit code |
| Clear output | `trial readout` and `trial promote --check`, both shown verbatim above |

**Track 03 · Build on Open Source Flagsmith**

| Bullet | Where |
| - | - |
| Self-hosted Flagsmith | `docker-compose.yml`: `EXPERIMENTATION_ENABLED`, `USE_POSTGRES_FOR_ANALYTICS`, `WAREHOUSE_CREDENTIALS_SECRET` |
| Integrations and plugins | `action.yml` — a composite GitHub Action that lints protocols on a PR and gates a release on the decision (`docs/ci.md`). It runs in this repo's own `checks.yml`; it has not yet been consumed as a third-party `uses:` step, and that is stated rather than implied |
| Developer tools | `trial` CLI, 109 tests, `make verify`, `lint_setup.py` |
| Easy for others to reuse | `make up` is one command and idempotent; `docs/adapting.md` is five steps; `make verify` prints the fix for whatever is wrong |

**Track 04 · Flagsmith Agent Skills**

| Bullet | Where |
| - | - |
| Completes the whole job | `skills/flagsmith-experiment-lifecycle/` — audit or run, from hypothesis to shipped winner. That is the skill's design and its branch structure; which half has actually been executed is stated below |
| Token efficiency | **90% less** warm (3,282 → 332), measured by `scripts/token_log.py workflow`; the cold run is 3% *worse* than the dumps because `SKILL.md` loads in full |
| Creative use of the CLI | `--jq` trimming, `api /api/v1/…`, `eval --test` for pipeline gating, `config --json`, `flag update`, `feature create` |
| Safety around production changes | A stated autonomy split, a refusal contract that forbids retrying with a lower bar, per-environment locks, and an exit-code table |

**What an agent has and has not done.** The skill was given to a cold-start
coding agent with only `SKILL.md` in context, and that session ran the **audit
path** end to end — `flagsmith flag list`, `flagsmith config`, `trial status`,
`trial plan --json`, `trial promote --check --json` — then stopped at the
approval boundary without writing anything. The **run path** (`apply`,
`enroll`, `simulate`, `promote`) is covered by the 109 tests and by the CLI in
the demo; it has not been driven end to end by an agent in a recorded session.
The distinction is the same one the tool itself enforces: an audit is not a run.

**Flagsmith surfaces used:** Feature flags · Experimentation · Segments (the
experiment's rollout segment) · Remote config (`pricing_hero`) · Flagsmith CLI ·
Flagsmith API · Self-hosted Flagsmith.

> **On the guardrail.** Its control arm recorded no switch-aways in this
> traffic, so a relative comparison against zero would be meaningless. Trial
> requires both a relative rise (10%) and an absolute one (half a percentage
> point) before it calls a guardrail regressed. Those tolerances default to
> those values, are documented in the protocol schema, and can be overridden
> under `decision:`; the comparison itself has no other magic numbers.
> 0.15% against 0.00% therefore reads as clear — and that verdict means "no
> regression large enough to detect in this sample", not "no harm". With zero
> events on control, the data cannot rule out a small real difference.

---

## Repository layout

```
experiments/
  pricing-billing-default.yaml     the experiment, as a reviewed file
  approvals/                       committed SHA-256 of each approved protocol
bin/trial                          runs the CLI from a checkout
tooling/src/
  cli.ts                           plan · apply · enroll · simulate · readout · promote
  protocol.ts                      parsing, validation, code scan
  engine.ts                        diff and apply against the live environment
  readout.ts                       results, decision gate, SRM check
  stats.ts                         Beta-Binomial inference, chi-square SRM, sample size
  audit.ts                         append-only decision trail
  approval.ts                      the interactive yes/no gate, used by every write
  simulate.ts                      synthetic traffic through the real SDK
tooling/test/
  lifecycle.test.ts                65 tests over the logic that decides what ships
  check-readonly.test.ts           7 tests: the gate sends no writes, and a fresh
                                   checkout is verified against the committed approval
  promote-recovery.test.ts        18 tests: every partial failure of promote/rollback,
                                   that a retry converges, that apply will not re-approve
                                   a changed file, that an unattended `approve` refuses
                                   without `--yes`, that an approved one writes no
                                   instance changes — including after it has concluded —
                                   and that `--check <file>` gates the file it was given
  lint-detector.test.ts            3 tests: the instrumentation lint still detects
                                   what it claims to, after narrowing its scope
  help.test.ts                     16 tests: every spelling of `--help` exits 0 with
                                   no credentials and sends no request, so asking for
                                   documentation can never start a run
scripts/
  bootstrap.ts                     idempotent instance setup
  verify.ts                        end-to-end proof
demo-app/                          the pricing page under test
docs/
  adapting.md                      move Trial onto your own app in five steps
  ci.md                            the GitHub Action and pipeline gating
  silent-failures.md               the five documented failures, each caught
  flow.svg                         the lifecycle diagram above
  evidence/audit-sample.jsonl      the decision trail from the run in this README
  screenshots/                     the recorded results
examples/silent-failures/          five fixtures, one per documented failure
action.yml                         composite action: plan on PR, check on release
skills/                            the Agent Skills package
.github/workflows/checks.yml       tests, skill lint, instrumentation lint
```

## Commands

| Command | Does |
| - | - |
| `trial plan` | validate, scan code, diff against live (`--json` for CI) |
| `trial apply` | create flag, variants, metrics, experiment, and record the approval |
| `trial approve` | record an already-matching file as approved; prompts, writes no resources |
| `trial enroll` | start traffic, lock the flag |
| `trial simulate` | synthetic or live traffic |
| `trial readout` | lift, credible interval, win probability, decision |
| `trial promote` | ship the winner if the gate passes |
| `trial promote --check` | read-only gate: exit 0 promotable, 1 not. Writes nothing |
| `trial rollback` | restore control to 100% |
| `trial abort` | pause the experiment |
| `trial status` | flags and experiments |

Every write requires `--yes` or an interactive `y`.

## Licence

MIT.
