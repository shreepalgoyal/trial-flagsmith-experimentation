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

## Why gate on `check` rather than on a threshold you compute yourself

The rule lives in the protocol file, under version control:

```yaml
decision:
  min_chance_to_win: 0.95
  min_exposures_per_arm: 1000
  require_guardrails_clear: true
```

Changing the bar is a reviewed commit, not an environment variable someone
edits to get a green build. That is the whole point: an experiment that cannot
be talked into passing.
