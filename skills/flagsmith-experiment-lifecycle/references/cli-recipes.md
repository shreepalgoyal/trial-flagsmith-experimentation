# CLI recipes — small output, exact fields

Every read below is a real command against a live instance. The token column is
measured by `../scripts/token_log.py`, estimating 4 characters per token.

## Why this matters

A naive agent call is `flagsmith flag list --json`. On a project with 12 flags
that is ~1,900 tokens of descriptions, owners, UUIDs and code-reference counts
for a question that needed four fields.

## Flag state

```bash
# everything (naive)
flagsmith flag list --json

# what you actually need
flagsmith flag list --json --jq '[.[] | {f:.feature,e:.enabled,v:.value}]'
```

## Resolved context

`config --json` nests each value with its source, so unwrap it:

```bash
flagsmith config --json --jq '{p:.project.value,e:.environment.value}'
```

## One flag

```bash
flagsmith flag get pricing_billing_default --json \
  --jq '{f:.feature,e:.enabled,v:.value}'
```

## What an SDK would resolve for an identity

This is how you confirm bucketing without touching a browser:

```bash
flagsmith eval --identity sim42-00001 --json \
  --jq '{f:.feature,v:.value,r:.reason}'
```

## Gate a pipeline step on a flag

```bash
flagsmith eval canary-deploys --test && ./deploy.sh
```

Exits non-zero when the flag is off — no JSON parsing needed.

## Raw API through the CLI's credentials

Use this when a command does not exist yet. It still respects the CLI's auth,
including OIDC in CI.

Two rules, both learned by hitting them:

1. **The path includes `/api/v1/`.** Without it the CLI requests the SPA and
   returns an HTML page, which looks like data and is not.
2. **Address the environment by its key, not its numeric id.** The numeric id
   returns `403` for a credential that is otherwise admin.

```bash
ENV_KEY=$FLAGSMITH_ENVIRONMENT_KEY

flagsmith api /api/v1/environments/$ENV_KEY/experiments/ \
  --jq '{count, running: .status_counts.running}'
```

To find the keys and ids in a project:

```bash
flagsmith api /api/v1/environments/?project=1 \
  --jq '[.results[] | {id, name, key:.api_key}]'
```

## Experiments

The experiment endpoints are not CLI verbs yet, so go through the API endpoint
the CLI exposes:

```bash
flagsmith api /api/v1/environments/$ENV_KEY/experiments/ \
  --jq '[.results[] | {id,name,status}]'

flagsmith api /api/v1/environments/$ENV_KEY/experiments/$ID/results/ \
  --jq '.results.payload.metrics[0].variants'
```

Or use `trial promote --check --json`, which does the same read, decides, and
prints about 300 characters instead of the full payload.

## Rules of thumb

| Situation | Command |
| - | - |
| "which flags exist" | `flag list --json --jq '[.[] | .feature]'` |
| "what does user X see" | `eval --identity X --json --jq '{f,v,r}'` |
| "is this on" | `eval <flag> --test` |
| "what did the experiment do" | `trial promote --check --json` |
| "any endpoint" | `flagsmith api /api/v1/<path> --jq '…'` |

Always pass `--jq` on reads. It implies `--json` and cuts the payload to the
fields you named.
