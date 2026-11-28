---
name: flagsmith-experiment-lifecycle
description: Run a complete Flagsmith experiment lifecycle from an agent — validate the protocol, create the multivariate flag, metric and experiment, enrol traffic, read the Bayesian readout, and ship the winner behind a human approval gate. Use when asked to set up, run, analyse, or conclude a Flagsmith A/B test or experimentation rollout, or when a feature change should be proven with a measured experiment rather than a plain flag.
license: MIT
compatibility: Requires the Flagsmith CLI v2 or newer (brew install Flagsmith/tap/flagsmith), Node.js 22.6+, and a Flagsmith instance with a connected warehouse. Works against Flagsmith Cloud and self-hosted.
metadata:
  author: trial
  version: "1.0"
allowed-tools: Bash Read Write
---

# Flagsmith experiment lifecycle

Take an experiment from a written hypothesis to a shipped winner. The whole job,
not one command.

## When to use this

- "Set up an A/B test for X"
- "Which variant won?"
- "Roll the winner out"
- "Is this experiment actually recording anything?"

Skip it for plain feature toggles — `flagsmith flag enable` is enough there.

## The rules that matter

1. **Never start traffic without approval.** `apply` and `enroll` create and
   start an experiment. Ask the operator, show them the plan, then use `--yes`.
2. **Never promote below 95%.** The gate refuses. Report the refusal; do not
   work around it.
3. **Event names are case-sensitive and must match the metric exactly.** A
   typo records nothing, silently.
4. **Variations need a key.** An unkeyed variation drops every exposure.
5. **Keep output small.** Use `--json --jq` on every read. See
   `references/cli-recipes.md`.

## Which job is this?

Two different jobs get confused, and confusing them is how an agent starts
traffic nobody asked for.

| The question | Do this | Writes? |
| - | - | - |
| "Which variant won?" / "Is this recording anything?" / "Can we ship?" | **audit** — the read-only path below | no |
| "Set up an A/B test for X" / "Roll the winner out" | **run** — the full workflow | yes, at gates |

## Audit an existing experiment (read-only)

```bash
trial status                                   # flags in the bound environment
trial promote --check --json                   # the decision, as JSON
trial readout                                  # detail when --check is not enough
```

`promote --check` writes nothing and prompts for nothing. It reports through
its **exit code**: `0` means promotable, `1` means not. A non-zero exit is a
verdict, not a command failure — read the `reasons` array.

Everything below is the write path. Only take it when the operator asked for it.

## Bind the environment first

Every command acts on one environment. Pick it before anything else, or you
will read Production while believing you are in Development.

```bash
# this is the client-side SDK key, not the numeric id
export TRIAL_ENVIRONMENT_KEY=<environment key>
export TRIAL_ENV=Development          # label only, for the header
```

Resolution order: `TRIAL_ENVIRONMENT_KEY`, then `environmentKey` in
`trial.config.json`. `trial status`, `plan`, `apply`, `enroll`, `readout`,
`promote` and `rollback` all honour it.

Locks are per environment, so the same protocol can run in Development and
Production without one overwriting the other.

### 1. Establish state

Read what exists before proposing anything.

```bash
flagsmith config --json --jq '{p:.project.value,e:.environment.value}'
flagsmith flag list --json --jq '[.[] | {f:.feature,e:.enabled,v:.value}]'
trial status
```

`trial status` prints a human table on purpose — it is the one step where a
person reads along with you. Everything else uses `--json`.

Do not list every flag in full JSON. The trimmed form is ~78% smaller on a
ten-flag project, and ~90% smaller for a whole inspection run.

### 2. Write the protocol, then validate

The experiment is a file, not a sequence of clicks, so it can be reviewed and
re-run. Create `experiments/<slug>.yaml`:

```yaml
apiVersion: trial/v1
name: pricing-billing-default
hypothesis: >
  Defaulting the pricing table to annual billing will increase checkout starts
  by at least 10% relative to a monthly default, within two weeks, without
  increasing the share of visitors who switch away from the default.
flag:
  name: pricing_billing_default
  control: { value: monthly }
  variants:
    - { key: annual_first, value: annual, allocation: 50 }
metric:
  name: checkout_started
  event: checkout_started
  aggregation: occurrence
  direction: up
guardrails:
  - name: billing_switched_away
    event: billing_switched_away
    aggregation: occurrence
    direction: not_increase
rollout: { percentage: 100 }
decision:
  min_chance_to_win: 0.95
  min_exposures_per_arm: 1000
code:
  paths: [src]
```

Then validate. This is the step that catches silent failures before they cost
a week:

```bash
trial plan experiments/pricing-billing-default.yaml
```

A clean run lists what it actually checked, so "clean" never means "nothing
ran":

```
✓ 1 variant keyed · 3 source files scanned · flag read found · 2 events emitted · guardrail set
```

`plan` with no file argument behaves the same but validates every protocol in
`experiments/`, and additionally diffs each against the live environment. Use a
file when you want one experiment checked; use no argument before `apply`.

The code scan is a **static source check**, not proof of runtime behaviour: it
proves the identifiers exist and are not commented out. It cannot prove the call
runs, or runs after the identity is set. A clean scan closes the silent-failure
door; it does not prove the experiment records.

The diff is not advisory — anything reported as `update` is something `apply`
will change, and `apply` refuses to delete a live variant the protocol does not
declare. See `references/protocol-schema.md`.

### 3. Create it (approval gate)

```bash
trial apply --yes        # only after the operator approves the printed plan
```

Creates the multivariate flag, the keyed variation, the metrics, and the
experiment in `created` state. Nothing is serving traffic yet.

### 4. Enrol traffic (approval gate)

```bash
trial enroll --yes
```

Starts the experiment. **The flag locks** — that is intentional, so the thing
being measured cannot change mid-test.

For a self-hosted demo without real users, drive synthetic identities through
the real SDK. Declare the effect you expect so the readout can be checked
against it:

```bash
trial simulate --mode=synthetic --users 2400 --true-lift 0.18 --seed 42
```

### 5. Read out

```bash
trial readout            # add --json for the machine-readable form
```

Reports exposures per arm, the metric per arm, lift, the 95% credible interval,
and the chance to win. The engine allows **one refresh every five minutes**;
`readout` reports the cached `as of` time and the seconds remaining rather than
failing.

It also runs the **sample-ratio-mismatch** test. Flagsmith's payload can return
`srm_p_value: null`; Trial then computes the chi-square test and labels it
`computed from exposure counts`. A null p-value, or one below
`decision.srm_p_value_threshold` (default 0.001), blocks promotion.

It counts randomized identities, not events, and uses the declared allocation.
Missing evidence, undeclared traffic, and a mismatch between the exposure count
and the goal metric's `n` all make it refuse rather than guess.

### Protocol immutability

`apply` writes a SHA-256 of the protocol to **two** places, and they do different
jobs:

- `experiments/.locks/<name>.<env-key>.json` — local state, gitignored. Caches
  the experiment id, feature id and status for this machine.
- `experiments/approvals/<name>.<env-key>.json` — **committed**. This is the
  record a fresh checkout checks the YAML against.

Two commands write the committed record, and no others: `apply`, after the
operator confirms the plan it prints, and `approve`, whose only job is to record
a decision when the instance already matches the file. `approve` prompts and
writes to `audit.jsonl`; treat it as a human gate, never as a way to clear a
refusal.

`apply` refuses to refresh a changed record as a side effect. A lowered
threshold, a removed guardrail or an edited hypothesis changes no live resource,
so the diff is empty — auto-refreshing there would approve the change with
nobody looking. If `apply` says the instance already matches but the file is not
approved, run `trial approve` and let the operator decide.

Every later command compares the file on disk with that hash and refuses on a
mismatch (`changed since it was approved (24adddb80c4c → 91ff2e10a3b7)`).

A checkout with **no** record is also a refusal, not a pass. `.locks/` never
travels, so a check that skips when the lock is missing protects only the
machine that ran `apply`. Commit `experiments/approvals/` with the protocol. The
record is not a signature: `approvedBy` is self-reported, so its force is that it
lands in the same commit as the protocol change.

### 6. Ship or hold

```bash
trial promote --yes       # refuses below 95% confidence
trial rollback --yes      # restore control to 100%
```

In CI or any unattended context, use the read-only gate instead. It writes
nothing, prompts for nothing, sends no refresh request, and communicates through
the exit code:

```bash
trial promote --check --json    # exit 0 promotable, 1 not
```

The gate has eight independent refusal reasons — effect, interval, sample,
split, freshness, guardrails, shape and approval. All eight are listed in
`references/safety.md`; missing evidence is a refusal, not a pass.

When it refuses, report the reasons verbatim and leave the experiment running.
Never "fix" a refusal by editing the protocol, lowering a threshold, or
re-running until the numbers look better. If the reason is staleness while the
experiment is open, run `trial readout` to recompute, wait out the five-minute
rate limit, then check again.

`trial rollback` closes a running experiment with a control decision before
restoring the flag. Editing the flag alone does not work: a live experiment
overrides the feature's base value, so the treatment stays live while the tool
reports success. If closing the experiment fails, rollback stops and says so —
it does not continue and claim success.

### Partial failures converge; they are not re-run from scratch

Promotion is two writes — close the experiment, then set the flag's base value —
so either one can land alone. Both commands are **safe to repeat** and report
the state they found: `shipped`, `already shipped`, `resuming`, or an error
naming the half that is done. Every write is followed by a read-back; a 200 is
not evidence. The full state table is in `references/safety.md`.

## Reporting back

Give the operator the decision and the evidence, not a transcript:

```
pricing-billing-default · 2,400 enrolled (control 1,180 / annual_first 1,220)
goal   checkout_started   4.15% → 4.92%   +18.6%   95% CI 3.1 … 35.9   win 96.4%
guard  billing_switched_away  0.9% → 1.1%  (within tolerance)
verdict: SHIP annual_first
```

## Exit codes

An agent that reads exit codes wrong will either retry a refusal or ignore a
failure.

| Command | 0 | 1 |
| - | - | - |
| `plan` | valid, nothing blocking | validation or instrumentation error |
| `promote --check` | promotable | not promotable (read `reasons`) |
| `apply` / `enroll` / `promote` / `rollback` | applied, or declined by the operator | refused, invalid, or approval unavailable |
| `readout` | results present | no results yet |

`promote --check` returning 1 is a **verdict**, not a fault. Do not retry it;
report the reasons.

## Progressive disclosure

Load these only when the step needs them:

- `references/cli-recipes.md` — the `--json --jq` expressions, with token costs
- `references/safety.md` — production guardrails and the refusal contract
- `references/protocol-schema.md` — every field in the protocol file
- `scripts/lint_setup.py` — standalone check of a repo's instrumentation
- `scripts/token_log.py` — measure your own token usage against a baseline
