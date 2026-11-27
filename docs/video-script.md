# Video script — 2:55

One video for all four tracks. The form has a single field, so each track gets
one labelled beat. Say the track name only in the voiceover, never on screen.

**This script never changes any state.** Every command is read-only, so a take
cannot break halfway. That is deliberate: the gate is demonstrated, not
performed.

Read at a normal pace. If you run long, cut Beat 7.

## Pre-flight (2 minutes)

```bash
cd ~/Desktop/Coding/FlagsmithHackathon
export PATH="$PWD/bin:$PATH"
set -a; . ./.env.local; set +a
```

Terminal: 16pt+ font, dark theme, clear scrollback.

Open in this order so tab-switching is predictable:

1. Terminal — repo root
2. Browser — `http://localhost:5173/?debug=1`
3. Browser — `http://localhost:8000/project/1/environment/$FLAGSMITH_ENVIRONMENT_KEY/experiments/1`
   (log in as `admin@example.com` / `TrialDevPassword123!`)

Confirm both gate outcomes before you hit record:

```bash
trial promote --check; echo "exit=$?"
# promotable · win 99.8% · exit=0

TRIAL_ENVIRONMENT_KEY=$FLAGSMITH_DEVELOPMENT_ENVIRONMENT_KEY TRIAL_ENV=Development \
  trial promote --check; echo "exit=$?"
# not promotable · guardrail · exit=1
```

If either differs, record anyway and read the numbers on screen.

---

## Beat 1 · Hook — the same command, two answers (0:00–0:18) · Track 02

**Screen:** terminal.

```bash
TRIAL_ENVIRONMENT_KEY=$FLAGSMITH_DEVELOPMENT_ENVIRONMENT_KEY TRIAL_ENV=Development \
  trial promote --check; echo "exit=$?"
```

Then, without clearing:

```bash
trial promote --check; echo "exit=$?"
```

**Say:**
> "Same command, two experiments. The first has a ninety-seven percent chance of
> winning, and it refused — because a guardrail moved. Exit code one. The second
> is clear, so it says promotable. That refusal is the product."

**Do:** point at `guardrail` then at `exit=0` / `exit=1`.

---

## Beat 2 · The problem (0:18–0:45) · Track 02

**Screen:** terminal.

```bash
./scripts/prove-silent-failures.sh
```

**Say:**
> "Flagsmith documents five ways an experiment records nothing. No error, no
> alert — you find out days later with the traffic already spent. I wrote a
> fixture for each, and the tool catches all five before any traffic moves."

**Do:** let the five ticks land. Don't scroll.

---

## Beat 3 · What it is (0:45–1:10) · Track 01

**Screen:** the protocol file.

```bash
cat experiments/pricing-billing-default.yaml
```

**Say:**
> "Trial is an experiment as a file: the hypothesis, the flag and its keyed
> variants, the goal metric, a guardrail, and the threshold at which we're
> allowed to ship. Everything else derives from it, and it gets reviewed in a
> pull request."

**Do:** scroll to `guardrails:` and `decision:`. Pause there.

---

## Beat 4 · Flagsmith doing real work (1:10–1:40) · Track 01

**Screen:** `http://localhost:5173/?debug=1`.

**Say:**
> "This is the app under test. A multivariate flag decides which billing period
> each visitor sees first. Bucketing is deterministic on the visitor id, so the
> page never flips."

**Do:** reload twice. Point at the variant chip bottom-left.

**Say:** *"And this is the conversion the experiment counts."*

**Do:** click **Start free trial** → type an email and company → **Create
account**. Let "You're in." sit for a beat.

**Say:**
> "Every one of those visits is an exposure, and that click is a conversion event
> in the same warehouse Flagsmith reads."

---

## Beat 5 · The result (1:40–2:10) · Track 01

**Screen:** terminal.

```bash
trial readout
```

**Say:**
> "Twenty-four thousand identities, split fifty-fifty. Four point three six to
> five point two three percent. Plus twenty percent lift, the interval excludes
> zero, ninety-nine point eight percent chance to win, guardrail clear."

**Do:** pause on the table, then on the recommendation box.

**Say:**
> "It was not always this clear. At ninety percent it refused three times — the
> gate doesn't move to make a demo work."

```bash
grep '"decision":"refused"' docs/evidence/audit-sample.jsonl | head -3
```

**Do:** let the three lines sit. Two seconds.

---

## Beat 6 · The dashboard (2:10–2:25) · Track 01, 03

**Screen:** the experiment page in the browser.

**Say:**
> "Flagsmith's own engine agrees: ninety-nine percent winner probability, and
> the flag is already rolled out to everyone. Self-hosted, with experimentation
> on, and the warehouse connected to its own database."

**Do:** point at the winner banner, then the "rolled out to everyone" box.

---

## Beat 7 · Measured (2:25–2:45) · Tracks 03, 04

**Screen:** terminal.

```bash
make verify
```

**Say:** *"Six checks that prove the stack can actually run an experiment."*

```bash
python3 skills/flagsmith-experiment-lifecycle/scripts/token_log.py workflow
```

**Say:**
> "And the agent skill that drives all of this reads ninety percent fewer tokens
> than raw API dumps. Measured on every run, not estimated."

---

## Beat 8 · Close (2:45–2:55)

**Screen:** the repo page.

**Say:**
> "Trial. Experiments as files, gates on every write, and a refusal when the data
> doesn't support the claim."

---

## Numbers to say

Read them off the screen. These are what the repo currently produces:

| | |
| - | - |
| Development result | **97.5%** chance to win, guardrail **+3.10%**, `exit=1` |
| Production result | **promotable**, 99.8%, `exit=0` |
| Identities | 24,001 · 12,001 / 12,000 |
| Rates | 4.36% → 5.23% |
| Lift | **+20.1%** |
| Credible interval | **+6.5% … +33.7%** |
| Guardrail | clear, 0.00% → 0.15% |
| Earlier refusals | 3, at 90.2% |
| Token saving | 2,908 → 283 (**90%**) |

## Editing notes

- **Never** fast-forward through Beat 1. Slow down for it.
- Cut between beats; jump-cut inside Beat 7 if `make verify` takes six seconds.
- No music, no intro card. The first eighteen seconds decide whether a judge
  keeps watching.
- If you fumble a command, cut back to the prompt rather than re-running it —
  the terminal is not the subject, the verdict is.

## Mistakes to avoid

| Don't | Do |
| - | - |
| Explain the architecture | Show a refusal and a result |
| Read the README aloud | Point at what's on screen |
| Run `trial apply` on camera | It is idempotent — it will just say "already concluded" |
| Say "simulated traffic" apologetically | Say "24,001 identities, here's the result" |
| Go past 3:00 | Cut Beat 7 |
