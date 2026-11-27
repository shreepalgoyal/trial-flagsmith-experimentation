# Protocol reference

An experiment is defined by one YAML file. `trial plan` validates it, `trial
apply` creates it, and the file stays in the repo as the record of what was
tested and why.

## Complete example

```yaml
apiVersion: trial/v1

name: pricing-billing-default          # slug; also the experiment name
description: Optional prose.
hypothesis: >
  One sentence naming the change, the metric, the expected magnitude and the
  timeframe. Written before data is seen.

flag:
  name: pricing_billing_default        # snake_case feature name
  description: Billing period the pricing table opens on.
  control:
    value: monthly                     # the arm everything is compared against
  variants:
    - key: annual_first                # required; `control` is reserved
      value: annual
      allocation: 50                   # percent of the rollout

metric:                                # exactly one primary goal metric
  name: checkout_started
  event: checkout_started              # must match the SDK call, case-sensitive
  aggregation: occurrence              # occurrence | count | sum | mean
  direction: up                        # up | down | informational

secondary_metrics: []                  # same shape as metric
guardrails:                            # should-not-regress metrics
  - name: billing_switched_away
    event: billing_switched_away
    aggregation: occurrence
    direction: not_increase

rollout:
  percentage: 100                      # share of identities that enter at all

decision:
  min_chance_to_win: 0.95              # gate for promote
  min_exposures_per_arm: 1000
  require_guardrails_clear: true

code:
  paths: [src]                         # scanned to confirm instrumentation
```

## Fields that catch people out

**`flag.variants[].key`** — required. Flagsmith attributes an exposure by the
variation's label. A variation created without one records nothing, and the
experiment stays empty forever.

**`metric.event`** — case-sensitive, and must match the string the SDK sends.
`Checkout_Started` and `checkout_started` are different events.

**`allocation`** — the percentages are of the traffic *inside* the rollout.
Control receives whatever the variants do not claim. One variant at 50 means
50/50; two variants at 30 each means 60/30/10 with control taking 10.

**`direction`** — `not_increase` and `not_decrease` mark a guardrail. `up` and
`down` set the metric's polarity, which is what the readout uses to decide
whether a change is good.

**`code.paths`** — without this, `trial plan` skips the instrumentation scan
and cannot tell you that nothing emits your event.

## Aggregations

| Kind | Per-identity meaning | Use for |
| - | - | - |
| `occurrence` | did it happen at least once (0/1) | signup, checkout, click |
| `count` | how many times | sessions, exports |
| `sum` | total of `value` | revenue |
| `mean` | average of `value` | order value |

## Sample size

`trial plan` prints the per-arm sample needed to detect a +15% relative change
at 80% power from a 4.2% baseline. Under-powered experiments produce
"inconclusive", which is not the same as "no effect".
