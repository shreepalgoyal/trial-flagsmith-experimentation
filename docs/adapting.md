# Adapting Trial to your own app

The demo app is a fixture, not the product. This is the path from cloning the
repo to running an experiment on your feature, in five steps. It takes about
twenty minutes, most of which is the Docker image pull.

## 1. Bring up the stack

```bash
make up
```

That gives you a self-hosted Flagsmith with experimentation enabled, a
connected warehouse, an organisation, a project, and a seeded example
experiment. `make verify` proves the path works before you change anything.

If you already have Flagsmith Cloud, skip this and set two variables instead:

```bash
FLAGSMITH_API_URL=https://api.flagsmith.com
FLAGSMITH_API_KEY=<organisation API key>
```

## 2. Point Trial at your project

Either re-run bootstrap against your instance, or write `trial.config.json`
by hand:

```json
{
  "apiUrl": "http://localhost:8000",
  "projectId": 3,
  "environment": "Production",
  "environmentKey": "<client-side environment key>"
}
```

`environmentKey` is the SDK key the app already uses. `projectId` is the
numeric id in the dashboard URL.

## 3. Write the protocol

Copy `experiments/pricing-billing-default.yaml` and change four things:

| Field | Set it to |
| - | - |
| `name` | your experiment slug |
| `flag.name` | the flag your code will read |
| `flag.variants` | the variant you want to test, with a `key` |
| `metric.event` | the event your app already sends |

Point `code.paths` at the directory that renders the feature, so `trial plan`
can check that the flag and the event are actually used.

```bash
trial plan          # exits non-zero if the instrumentation is wrong
```

This is the step worth the setup. It catches an unkeyed variation, an event
name nothing emits, and a flag nothing reads — before any traffic moves.

## 4. Instrument your app

Two calls, at the point the user sees the change:

```ts
// record the exposure
const variant = flagsmith.getExperimentFlag("your_flag");

// record the conversion when it happens
flagsmith.trackEvent("your_event");
```

Requirements that cause silent failures if missed:

- `enableEvents: true` at init (or `enable_events=True` in Python)
- the visitor identified before the experiment flag is read
- on self-hosted, `eventProcessorConfig.eventsApiUrl` pointing at your instance
- every variation given a `key`

`trial plan` checks the first, third and fourth. The linter in
`skills/flagsmith-experiment-lifecycle/scripts/lint_setup.py` checks all four
from source, without credentials.

## 5. Run it

```bash
trial apply --yes     # create flag, variants, metrics, experiment
trial enroll --yes    # start traffic; the flag locks
trial readout         # lift, credible interval, chance to win
trial promote --yes   # ship the winner, above the gate
```

In CI, replace the last two with a gate that cannot write:

```bash
trial promote --check     # exit 0 when promotable, 1 when not
```

## What you keep

- `experiments/*.yaml` — the record of what was tested and why
- `audit.jsonl` — who approved what, with reasons
- `.locks/*.json` — the link between a protocol and the live flag/experiment

Deleting a lock file starts a fresh experiment from the same protocol.

## Adapting the compose file

The stack in `docker-compose.yml` stores events in the Flagsmith database. That
is documented as an evaluation setup: events share the database that serves
flags, so under real traffic they compete with flag evaluation.

For production, point the environment at ClickHouse or Databricks in
**Environment Settings › Warehouse**, and set each SDK's events URL to your
ingestion service. Nothing in the protocol file changes — only where the events
land.
