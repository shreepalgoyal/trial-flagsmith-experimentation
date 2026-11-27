# Safety around production changes

## The autonomy split

| Action | Agent may | Needs a human |
| - | - | - |
| list, get, eval, readout, `plan`, `promote --check` | yes | no |
| create a flag, metric or experiment | no | yes |
| start an experiment (`enroll`) | no | yes |
| promote a winner (`promote`) | no | yes |
| roll back (`rollback`) | no | yes |
| pause (`abort`) | no | yes |

Read-only operations run unattended. Everything that changes who sees what
requires an explicit decision, because a wrong flag flip is an incident, not a
typo.

## The refusal contract

`promote` refuses when **any** of these hold:

- chance to win is below `decision.min_chance_to_win` (default 0.95)
- the 95% credible interval includes zero
- either arm has fewer than `decision.min_exposures_per_arm` exposures
- a `not_increase` guardrail rose by more than 10% relative

When the gate closes:

1. Report the reasons verbatim.
2. Do **not** retry with a lower threshold.
3. Do **not** edit the protocol to remove the guardrail.
4. Leave the experiment running and say what would change the answer (more
   traffic, or a decision that the current effect is enough).

Changing the threshold to get a pass is experiment hacking. It is the single
most damaging thing an agent can do here.

## Production-specific

- **A running experiment locks its flag.** Do not try to edit variants or
  allocations while it runs; use `abort` first.
- **Never run `trial rollback` in production without a human saying the word.**
  It restores control for 100% of identities immediately.
- **Prefer a small rollout for a first run.** `rollout: { percentage: 10 }`
  limits blast radius while the instrumentation is proven.
- **Events are irretrievable if dropped.** A variation without a key silently
  records nothing. `trial plan` blocks that before any traffic moves.

## What to leave behind

Every decision appends to `audit.jsonl`:

```json
{"ts":"2026-11-27T10:04:12Z","actor":"human","action":"promote","target":"pricing-billing-default","decision":"approved","reason":"operator approved shipping annual_first","detail":{"winner":"annual_first","lift":0.186}}
```

The trail answers "why does production look like this" months later. Write the
reason in words a person would say, not a status code.
