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

## Workflow

### 1. Establish state

Read what exists before proposing anything. Three cheap calls:

```bash
flagsmith config --json --jq '{p:.project.value,e:.environment.value}'
flagsmith flag list --json --jq '[.[] | {f:.feature,e:.enabled,v:.value}]'
trial status
```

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

`plan` checks the flag is read in code, every metric event is actually emitted,
variations are keyed, allocations leave room for control, and a guardrail
exists. It exits non-zero on errors.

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

### 6. Ship or hold

```bash
trial promote --yes       # refuses below 95% confidence
trial rollback --yes      # restore control to 100%
```

In CI or any unattended context, use the read-only gate instead. It writes
nothing, prompts for nothing, and communicates through the exit code:

```bash
trial promote --check --json    # exit 0 promotable, 1 not
```

The gate refuses promotion when the chance to win is under 95%, the interval
says the variant is worse, either arm is under the minimum exposure count, or a
guardrail moved the wrong way. When it refuses, report the reasons verbatim and
leave the experiment running.

`trial rollback` closes a running experiment with a control decision before
restoring the flag. Editing the flag alone does not work: a live experiment
overrides the feature's base value, so the treatment stays live while the tool
reports success.

## Reporting back

Give the operator the decision and the evidence, not a transcript:

```
pricing-billing-default · 2,400 enrolled (control 1,180 / annual_first 1,220)
goal   checkout_started   4.15% → 4.92%   +18.6%   95% CI 3.1 … 35.9   win 96.4%
guard  billing_switched_away  0.9% → 1.1%  (within tolerance)
verdict: SHIP annual_first
```

## Progressive disclosure

Load these only when the step needs them:

- `references/cli-recipes.md` — the `--json --jq` expressions, with token costs
- `references/safety.md` — production guardrails and the refusal contract
- `references/protocol-schema.md` — every field in the protocol file
- `scripts/lint_setup.py` — standalone check of a repo's instrumentation
- `scripts/token_log.py` — measure your own token usage against a baseline
