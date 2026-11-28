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
  srm_p_value_threshold: 0.001         # a skewed split blocks promotion
  max_result_age_seconds: 86400        # while the experiment is still open
  guardrail_absolute_tolerance: 0.005  # half a percentage point
  guardrail_relative_tolerance: 0.1    # plus a 10% relative rise
  target_lift: 0.1                     # business target, reported not used as the gate

code:
  paths: [src]                         # scanned to confirm instrumentation
```

## Fields that catch people out

**Exactly one treatment variant.** Trial compares one treatment against
control. Two treatment arms are rejected at validation rather than silently
analysing the first one — split them into separate protocols instead.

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

## What `plan` compares

The diff is not a summary. Anything it reports as `update` is a change `apply`
will actually make:

- variant `string_value` and `default_percentage_allocation`
- the flag's control (`initial_value`) and `default_enabled`
- metric `aggregation`, `direction` and `definition.event`
- the experiment's `hypothesis` and `rollout_percentage`

A variant that exists live but is not declared in the protocol is reported, and
`apply` refuses to delete it. Removing a variation changes who sees what, so
that has to be somebody's explicit decision rather than a side effect of an
apply.
