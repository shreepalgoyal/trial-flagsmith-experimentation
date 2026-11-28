# Safety around production changes

## The autonomy split

| Action | Agent may | Needs a human |
| - | - | - |
| list, get, eval, readout, `plan`, `promote --check` | yes | no |
| create a flag, metric or experiment | no | yes |
| record an approval (`trial approve`) | no | yes |
| start an experiment (`enroll`) | no | yes |
| promote a winner (`promote`) | no | yes |
| roll back (`rollback`) | no | yes |
| pause (`abort`) | no | yes |

Read-only operations run unattended. Everything that changes who sees what
requires an explicit decision, because a wrong flag flip is an incident, not a
typo.

## The refusal contract

`promote` and `promote --check` refuse when **any** of these hold. Missing
evidence is a refusal, never a pass:

| Check | Refuses when |
| - | - |
| effect | chance to win is below `decision.min_chance_to_win` (default 0.95) |
| interval | the 95% credible interval ends below zero |
| sample | either arm has fewer than `decision.min_exposures_per_arm` exposures |
| split | the SRM test is missing, or p is below `decision.srm_p_value_threshold` (default 0.001) |
| freshness | the timestamp is missing, or (while the experiment is open) the result is older than `decision.max_result_age_seconds` (default 24h) |
| guardrail | a declared guardrail has no results, an empty arm, too few exposures, or regressed past **both** its relative (10%) and absolute (0.5pp) tolerance |
| shape | more than one treatment arm is present |
| approval | the protocol changed after `apply`, or has no approval record |

A closed experiment (`completed`, `stopped`) is exempt from the freshness check
because its result is final and cannot go stale.

### Why the split test refuses

The sample-ratio-mismatch test is only meaningful on randomized identities:

- It counts the exposure series' `new_identities` — an identity is counted once,
  in the bucket where it was first exposed. Repeated exposure from the same
  visitor cannot inflate the sample.
- Expected counts come from the protocol's declared `allocation`; control gets
  the remainder. A 70/30 design is tested as 70/30, not as 50/50.
- If an arm received traffic the protocol does not declare, the test refuses.
  Dropping the undeclared arm would make the remaining split look healthy.
- If the exposure total disagrees with the goal metric's `n`, the split is
  reported as unverifiable — one of the two counts is not per-identity.

When the gate closes:

1. Report the reasons verbatim.
2. Do **not** retry with a lower threshold.
3. Do **not** edit the protocol to remove the guardrail.
4. Leave the experiment running and say what would change the answer (more
   traffic, or a decision that the current effect is enough).

Changing the threshold to get a pass is experiment hacking. It is the single
most damaging thing an agent can do here.

## When a write half-succeeds

`promote` is two writes: close the experiment, then set the flag's base value.
Either one can land alone, so both commands converge instead of restarting.

| What happened | What the tool says | What to do |
| - | - | - |
| both writes landed | `shipped` | nothing |
| experiment closed, flag write failed | names the half that is done | run `promote` again |
| closed and the flag is already right | `already shipped`, no writes sent | nothing |
| the API returned 200 but the value did not change | refuses; read-back disagrees | run `promote` again |
| the experiment is still open after the close request | stops; the flag is untouched | investigate, then retry |
| rollback cannot close the experiment | stops; nothing else is changed | investigate, then retry |

Repeating either command is safe. Never report success from an HTTP status —
only from a read-back of the flag and the experiment.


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

## Who may write an approval

`trial apply` and `trial approve` are the only writers of
`experiments/approvals/`. Both prompt, and both write an `audit.jsonl` entry
naming the decision. An agent may run `apply` only after the operator has read
the printed plan, and may run `approve` only when the operator asks for it.

`approve` refuses when the live instance does not match the file (run `apply`),
and when the file changed while the experiment is enrolled (run `abort` first).
It never writes to the instance, so it is safe from a production standpoint —
but it is still a decision, and a decision nobody asked for is one the operator
did not make.
