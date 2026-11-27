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

```bash
flagsmith api /environments/$ENV/experiments/ \
  --jq '{count, running: .status_counts.running}'
```

## Change a flag (needs approval, see safety.md)

```bash
flagsmith flag disable payments_v2 --json --jq '{f:.feature,e:.enabled}'
flagsmith flag update pricing_billing_default --weight annual_first=100 --json
```

## Experiments

The experiment endpoints are not CLI verbs yet, so go through the API endpoint
the CLI exposes:

```bash
flagsmith api /environments/$ENV/experiments/ \
  --jq '[.results[] | {id,name,status}]'

flagsmith api /environments/$ENV/experiments/$ID/results/ \
  --jq '.results.payload.metrics[0].variants'
```

Or use `trial readout`, which does the same read and computes the decision in
one call — cheaper than three `flagsmith api` round trips.

## Rules of thumb

| Situation | Command |
| - | - |
| "which flags exist" | `flag list --json --jq '[.[] | .feature]'` |
| "what does user X see" | `eval --identity X --json --jq '{f,v,r}'` |
| "is this on" | `eval <flag> --test` |
| "what did the experiment do" | `trial readout --json` |
| "any endpoint" | `flagsmith api <path> --jq '…'` |

Always pass `--jq` on reads. It implies `--json` and cuts the payload to the
fields you named.
