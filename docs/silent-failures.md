# The five silent failures, each caught

Flagsmith's [Run an Experiment](https://docs.flagsmith.com/experimentation/run-an-experiment)
page lists five reasons an experiment records nothing. None of them raise an
error at runtime. You find out days later, when the results page is empty and
the traffic is spent.

Each one has a fixture in `examples/silent-failures/`, and each is caught before
any traffic moves:

```bash
./scripts/prove-silent-failures.sh
```

```
  ✓  01-unkeyed-variant         protocol unkeyed-variant: variant without a key
  ✓  02-event-name-mismatch     protocol event-name-mismatch: no code emits checkout_started
  ✓  03-no-identity             no identity before exposure
  ✓  04-cloud-events-url        self-hosted API but no events URL
  ✓  05-no-flush                script never flushes buffered events

  all five caught, none of them at runtime
```

## 01 · A variation with no key

Exposures are attributed by the variation's **label**. A variation created
without one looks correct in the dashboard and records nothing.

```
✖ protocol unkeyed-variant: variant without a key
    exposures are attributed by label; add key:
```

## 02 · An event name that does not match

Event names are case-sensitive and must match the metric exactly. `Checkout_Started`
and `checkout_started` are different events, and unmatched events are silently
ignored.

```
✖ protocol event-name-mismatch: no code emits checkout_started
    the metric stays at zero and the experiment never concludes
```

The check scans the source, so it fires on the code, not on the wish.

## 03 · No identity before the exposure

Exposures are joined to conversions per identity. Without one, the exposure is
skipped — and so is every conversion attributed to it.

```
✖ no identity before exposure
    exposures are joined to conversions per identity; without one the exposure
    is skipped. Call identify(id) or pass identifier=
```

## 04 · An events URL still pointing at Flagsmith Cloud

The SDK's default is Flagsmith Cloud. A self-hosted app that sets its **flags**
API to localhost but leaves events on the default sends them somewhere your
warehouse cannot see. Flags arrive; events vanish.

```
✖ self-hosted API but no events URL
    the SDK sends events to Flagsmith Cloud by default. Set
    eventProcessorConfig.eventsApiUrl to http://localhost:8000/api/
```

## 05 · Buffered events dropped on exit

SDKs batch events — ten seconds by default. A short-lived script or job that
exits without flushing loses the batch, with no error.

```
✖ script never flushes buffered events
    events are batched; a process that exits drops them. Call flushEvents()
    (JS) or close() (Java/Node) before exit
```

## Why this is a file, not a checklist

The linter is comment-aware. A comment saying *"the metric is
`checkout_started`"* does not convince it that the code emits the event — the
first version of this script did, which is how the comment-stripping was found.
A check that can be satisfied by prose is not a check.

The same rules run in three places:

| Where | Command |
| - | - |
| Locally, before a commit | `make lint` |
| Before creating an experiment | `trial plan` |
| In CI, on every pull request | the GitHub Action (`docs/ci.md`) |

One rule set, three enforcement points. The fixtures are the regression test for
the rules themselves: if a check regresses, `prove-silent-failures.sh` goes red.
