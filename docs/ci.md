# Using Trial in CI

Two things you can gate a pipeline on:

- **`plan`** — validate the protocol against the code in the pull request, and
  diff it against the live environment. Fails on a broken experiment definition.
- **`check`** — read the experiment's decision and fail when it is not
  promotable. Writes nothing, prompts for nothing.

Both run from a fresh checkout with no local state. The experiment is resolved
by name from the environment, so a CI runner does not need the lock file that
`trial apply` writes locally.

## As a GitHub Action

The repository ships a composite action at `action.yml`.

```yaml
name: experiment

on: [pull_request]

jobs:
  plan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: shreepalgoyal/trial-flagsmith-experimentation@main
        with:
          command: plan
          api-url: ${{ vars.FLAGSMITH_API_URL }}
          api-key: ${{ secrets.FLAGSMITH_API_KEY }}
          environment-key: ${{ vars.FLAGSMITH_ENVIRONMENT_KEY }}
          project-id: ${{ vars.FLAGSMITH_PROJECT_ID }}
```

The step fails when the protocol has errors, so a pull request that adds a
metric nothing emits cannot merge.

## Gating a release on the decision

`check` answers with an exit code, so it needs no parsing:

| Exit | Meaning |
| - | - |
| `0` | promotable — safe to roll the winner out |
| `1` | not promotable — read the `reasons` array |

```yaml
      - name: Is the experiment conclusive?
        id: gate
        uses: shreepalgoyal/trial-flagsmith-experimentation@main
        with:
          command: check
          api-url: ${{ vars.FLAGSMITH_API_URL }}
          api-key: ${{ secrets.FLAGSMITH_API_KEY }}
          environment-key: ${{ vars.FLAGSMITH_ENVIRONMENT_KEY }}
          project-id: ${{ vars.FLAGSMITH_PROJECT_ID }}

      - name: Roll the winner out
        if: steps.gate.outputs.result != ''
        run: echo "gate passed — promote with a human in the loop"
```

The action sets `result` to the JSON verdict, so a later step can branch on
`chanceToWin` or `lift` without a second API call.

## Without the action

Any runner works; the CLI reads configuration from the environment.

```bash
export FLAGSMITH_API_URL=https://flagsmith.example.com
export FLAGSMITH_API_KEY=ser.xxxxxxxx
export TRIAL_ENVIRONMENT_KEY=<client-side environment key>
export TRIAL_PROJECT=1

node tooling/src/cli.ts plan --json          # exit 1 on validation errors
node tooling/src/cli.ts promote --check      # exit 1 when not promotable
```

`--json` makes both machine-readable. `NO_COLOR=1` keeps logs clean.

Both commands take an optional protocol path, and the file you name is the file
that gets gated: `promote --check experiments/checkout.yaml` answers about that
file, and a path that does not exist exits 1 instead of falling back to
`experiments/`. The action's `protocol` input is passed through the same way.

## Why gate on `check` rather than on a threshold you compute yourself

The rule lives in the protocol file, under version control:

```yaml
decision:
  min_chance_to_win: 0.95
  min_exposures_per_arm: 1000
  require_guardrails_clear: true
  srm_p_value_threshold: 0.001      # a skewed split blocks promotion
  max_result_age_seconds: 86400     # while the experiment is still open
  guardrail_absolute_tolerance: 0.005
  guardrail_relative_tolerance: 0.1
```

Changing the bar is a reviewed commit, not an environment variable someone
edits to get a green build. That is the whole point: an experiment that cannot
be talked into passing.

## Why `check` is genuinely read-only

`trial promote --check` sends **GET requests only**. It does not ask the engine
to recompute (that is a POST), does not prompt, does not write a lock file, and
does not append to `audit.jsonl`. `tooling/test/check-readonly.test.ts` runs the
real CLI against a fake API and fails if a single non-GET request is seen.

The cost of that guarantee is freshness: the verdict is computed from the last
result the engine produced. The JSON includes `asOf` and `staleSeconds`, and the
gate refuses when the result is older than `max_result_age_seconds` while the
experiment is still open. If you need fresh numbers in a pipeline, run
`trial readout` as a separate, explicit step — not inside the gate.

## Why a clean checkout can still verify the protocol

`experiments/.locks/` is local state: it caches the live experiment id and
status for one machine, and it is gitignored. A hash check against a missing
lock would protect only the person who ran `apply` — everyone else, including
CI, would evaluate a modified YAML with no check at all.

So the hash the gate trusts is written to **`experiments/approvals/`** and is
meant to be committed alongside the protocol, in the same pull request:

```json
{
  "protocol": "24adddb80c4c52f3dfbb0de029b263692337b0c36a610887bf0b719dcf9e06b4",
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

It is written by two commands and no others: `trial apply` (when it actually
changes the instance, after the operator confirms the printed plan) and
`trial approve` (when the instance already matches the file, after a prompt).
`apply` refuses to refresh a changed record as a side effect, because a lowered
threshold produces no resource diff and would otherwise be approved invisibly.

`approvedBy` is self-reported and the file is editable, so it is not a
signature. The record's force comes from landing in the same commit as the
protocol change — review the pair.

That gives four outcomes, all of them deliberate:

| Checkout state | Result |
| - | - |
| approval matches the YAML | gate runs |
| approval present, YAML edited | `changed since it was approved`, exit 1 |
| no approval at all | `has no approval record`, exit 1 |
| approval present but not valid JSON | treated as no approval, exit 1 |

`tooling/test/check-readonly.test.ts` covers all four by deleting, corrupting
and rewriting the record. The tests fail if the record ever becomes optional.

There is no second database, no remote metadata, and no migration: git is the
trust root, exactly as it is for a lockfile. The trade-off is explicit — a
person who approves an experiment locally *and does not commit the record* has
no durable approval, and the gate says so rather than guessing.
