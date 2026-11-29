import React from "react";
import { AbsoluteFill, interpolate } from "remotion";
import { Browser, Callout } from "./components/Browser";
import { Caption } from "./components/Caption";
import { FileView } from "./components/FileView";
import { Slate } from "./components/Slate";
import { mix, row, schedule, Terminal } from "./components/Terminal";
import { c, mono, sans } from "./theme";

export type SegProps = { t: number; dur: number };

const Stage: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>{children}</AbsoluteFill>
);

/** Draw the `trial readout` recommendation box so the borders always line up. */
const boxRow = (inner: string, W = 39) => mix({ t: "  │", tone: "ok" }, { t: inner.padEnd(W), tone: "out" }, { t: "│", tone: "ok" });
const BOX = {
  top: row("ok", `  ╭${"─".repeat(39)}╮`),
  title: boxRow(` recommendation ${"─".repeat(39 - 17)} `),
  ship: boxRow(" SHIP  annual_first beats control"),
  chance: boxRow(" chance to win 99.8%  ·  lift +20.1%"),
  ci: boxRow(" 95% CI 6.5% … 33.7%"),
  bottom: row("ok", `  ╰${"─".repeat(39)}╯`),
};

// ---------------------------------------------------------------- beat 1

const DEV_ROWS = schedule([
  { ...row("cmd", "TRIAL_ENVIRONMENT_KEY=$FLAGSMITH_DEVELOPMENT_ENVIRONMENT_KEY \\"), cmd: true },
  { ...row("cmd", "TRIAL_ENV=Development trial promote --check"), cmd: true, noPrompt: true },
  row("out", ""),
  mix({ t: "  not promotable", tone: "err" }, { t: "  pricing-billing-default", tone: "out" }),
  row("dim", "    · guardrail billing_switched_away rose 3.10% vs 0.00% on control"),
  row("out", "    win 97.5%  lift +31.2%"),
  row("dim", "    evidence running · as of 2026-11-28T22:05:36.531458Z"),
  row("out", ""),
  { ...row("cmd", 'echo "exit=$?"'), cmd: true },
  row("exit", "exit=1"),
]);

const WEAKEN_ROWS = schedule([
  { ...row("cmd", "cp experiments/pricing-billing-default.yaml /tmp/weaker.yaml"), cmd: true },
  { ...row("cmd", "sed -i '' 's/min_chance_to_win: 0.95/min_chance_to_win: 0.60/' /tmp/weaker.yaml"), cmd: true },
  { ...row("cmd", "trial approve /tmp/weaker.yaml"), cmd: true },
  row("out", ""),
  row("head", "  trial · approve  pricing-billing-default  Production"),
  row("dim", "  ────────────────────────────"),
  mix({ t: "  ✓", tone: "ok" }, { t: " protocol is valid", tone: "out" }),
  row("out", ""),
  mix(
    { t: "  error", tone: "err" },
    { t: "  pricing-billing-default changed since it was approved (24adddb80c4c → c51a965cc142)", tone: "out" },
  ),
  row("out", "  pricing-billing-default is already promoted. The approved file is part of that record;"),
  row("out", "  a changed protocol is a new experiment, not a new approval."),
  row("out", ""),
  { ...row("cmd", 'echo "exit=$?"'), cmd: true },
  row("exit", "exit=1"),
], { cps: 110, enter: 0.28, lineGap: 0.06 });

const APPROVE_ROWS = schedule([
  { ...row("cmd", "./scripts/record-prep.sh on"), cmd: true },
  mix({ t: "  ✓", tone: "ok" }, { t: " armed for recording", tone: "out" }),
  row("out", ""),
  { ...row("cmd", "trial approve"), cmd: true },
  row("head", "  trial · approve  pricing-billing-default  Production"),
  row("dim", "  ────────────────────────────"),
  mix({ t: "  ✓", tone: "ok" }, { t: " protocol is valid", tone: "out" }),
  mix(
    { t: "  Approve pricing-billing-default as it is on disk?", tone: "head" },
    { t: "  [y/N] ", tone: "dim" },
    { t: "y", tone: "cmd" },
  ),
  row("out", ""),
  mix({ t: "  ✓", tone: "ok" }, { t: " approved  ", tone: "out" }, { t: "24adddb80c4c", tone: "dim" }),
  mix(
    { t: "  commit  ", tone: "dim" },
    { t: "experiments/approvals/pricing-billing-default.QoSMGXChKA82BSFzF5oZyr.json", tone: "out" },
    { t: "  — the record only has force once it is committed", tone: "dim" },
  ),
]);

const CHECK_ROWS = schedule([
  { ...row("cmd", "trial promote --check"), cmd: true },
  row("out", ""),
  mix({ t: "  promotable", tone: "ok" }, { t: "  pricing-billing-default", tone: "out" }),
  row("out", "    win 99.8%  lift +20.1%"),
  row("dim", "    evidence completed · as of 2026-11-27T13:00:06.335849Z"),
  row("out", ""),
  { ...row("cmd", 'echo "exit=$?"'), cmd: true },
  row("exit", "exit=0"),
]);

// ---------------------------------------------------------------- beat 2

const FIXTURE_ROWS = schedule(
  [
    { ...row("cmd", "./scripts/prove-silent-failures.sh"), cmd: true },
    row("out", ""),
    row("head", "  five documented silent failures, each caught"),
    row("dim", "  fixture → detection"),
    row("out", ""),
    mix({ t: "  ✓  ", tone: "ok" }, { t: "01-unkeyed-variant        ", tone: "out" }, { t: "protocol unkeyed-variant: variant without a key", tone: "dim" }),
    mix({ t: "  ✓  ", tone: "ok" }, { t: "02-event-name-mismatch    ", tone: "out" }, { t: "protocol event-name-mismatch: no code emits checkout_started", tone: "dim" }),
    mix({ t: "  ✓  ", tone: "ok" }, { t: "03-no-identity            ", tone: "out" }, { t: "no identity before exposure", tone: "dim" }),
    mix({ t: "  ✓  ", tone: "ok" }, { t: "04-cloud-events-url        ", tone: "out" }, { t: "self-hosted API but no events URL", tone: "dim" }),
    mix({ t: "  ✓  ", tone: "ok" }, { t: "05-no-flush                ", tone: "out" }, { t: "script never flushes buffered events", tone: "dim" }),
    row("out", ""),
    mix({ t: "  all five caught, none of them at runtime", tone: "ok" }),
  ],
  { lineGap: 0.12 },
);

// ---------------------------------------------------------------- beat 5

const READOUT_ROWS = schedule(
  [
    { ...row("cmd", "trial readout"), cmd: true },
    row("out", ""),
    mix({ t: "  trial · readout", tone: "head" }, { t: "  pricing-billing-default  ", tone: "dim" }, { t: "◼ completed", tone: "dim" }),
    row("dim", "  ────────────────────────────"),
    row("dim", "  as of 2026-11-27T13:00:06.335849Z · 45.0h old"),
    row("out", ""),
    row("out", "  enrolled  24,001  control 12,001  annual_first 12,000"),
    row("out", ""),
    row("dim", "  role   metric                 control  variant    lift       95% CI    win"),
    row("dim", "  ─────  ─────────────────────  ───────  ───────  ──────  ───────────  ─────"),
    mix({ t: "  goal   checkout_started         4.36%    5.23%  ", tone: "out" }, { t: "+20.1%  6.5 … 33.7%  99.8%", tone: "ok" }),
    row("out", "  guard  billing_switched_away    0.00%    0.15%       —            —  clear"),
    row("out", ""),
    row("out", "  secondary  revenue 18,864 → 265,536"),
    row("dim", "  SRM p=0.995 — split looks healthy · computed from exposure counts"),
    row("out", ""),
    BOX.top,
    BOX.title,
    BOX.ship,
    BOX.chance,
    BOX.ci,
    BOX.bottom,
  ],
  { lineGap: 0.1 },
);

const REFUSAL_ROWS = schedule(
  [
    { ...row("cmd", `grep '"decision":"refused"' docs/evidence/audit-sample.jsonl | head -3`), cmd: true },
    row("out", ""),
    ...["10:25:43", "10:27:04", "10:27:09"].map((ts) => ({
      wrap: true,
      parts: [
        { t: `{"ts":"2026-11-27T${ts}.`, tone: "dim" as const },
        { t: `"actor":"agent","action":"readout","target":"pricing-billing-default",`, tone: "dim" as const },
        { t: `"decision":"refused",`, tone: "err" as const },
        { t: `"reason":"chance to win 90.2% is below the 95% threshold"`, tone: "err" as const },
        { t: `,"detail":{"chanceToWin":0.9024…,"lift":0.1079…,"source":"cached"}}`, tone: "dim" as const },
      ],
    })),
  ],
  { lineGap: 0.18, cps: 90 },
);

// ---------------------------------------------------------------- beat 7

const VERIFY_ROWS = schedule(
  [
    { ...row("cmd", "make verify"), cmd: true },
    row("out", ""),
    row("head", "  verify"),
    row("out", ""),
    mix({ t: "  ✓ experimentation enabled  ", tone: "ok" }, { t: "flagsmith 2.295.2", tone: "dim" }),
    mix({ t: "  ✓ api reachable  ", tone: "ok" }, { t: "http://localhost:8000", tone: "dim" }),
    mix({ t: "  ✓ warehouse connected  ", tone: "ok" }, { t: "postgres", tone: "dim" }),
    mix({ t: "  ✓ experiment seeded  ", tone: "ok" }, { t: "pricing-billing-default · completed", tone: "dim" }),
    mix({ t: "  ✓ exposures recorded  ", tone: "ok" }, { t: "24001 identities", tone: "dim" }),
    mix({ t: "  ✓ flagsmith CLI bound  ", tone: "ok" }, { t: "flagsmith.json", tone: "dim" }),
    row("out", ""),
    mix({ t: "  all checks passed", tone: "ok" }),
  ],
  { lineGap: 0.1 },
);

const TOKEN_ROWS = schedule(
  [
    { ...row("cmd", "python3 skills/flagsmith-experiment-lifecycle/scripts/token_log.py workflow"), cmd: true },
    row("out", ""),
    mix({ t: "  workflow cost", tone: "head" }, { t: "  read-only steps an agent runs", tone: "dim" }),
    row("out", ""),
    row("dim", "  step                  full   skill"),
    row("dim", "  ----------------------------------"),
    row("out", "  flag inventory         780     168"),
    row("out", "  experiment results     355     101"),
    row("out", "  protocol vs live      2147      63"),
    row("dim", "  ----------------------------------"),
    row("out", "  total                 3282     332"),
    row("out", ""),
    mix({ t: "  90% less", tone: "ok" }, { t: " (estimate, chars/4)", tone: "dim" }),
  ],
  { lineGap: 0.09 },
);

// ---------------------------------------------------------------- beats 4 / 6

const APP_CALLOUTS: Callout[] = [
  { x: 41.6, y: 40.2, w: 16.8, h: 5.0, label: "toggle", at: 3.2, tone: "pass" },
  { x: 41.3, y: 67.6, w: 7.9, h: 5.7, label: "price", at: 5.4, tone: "pass" },
  { x: 0.9, y: 94.0, w: 21.6, h: 3.8, label: "chip", at: 8.2, tone: "dim" },
  { x: 40.5, y: 74.1, w: 18.3, h: 5.3, label: "cta", at: 13.0, tone: "pass" },
];

const FS_CALLOUTS: Callout[] = [
  { x: 21.0, y: 27.6, w: 73.6, h: 8.8, label: "winner", at: 2.2, tone: "pass" },
  { x: 71.2, y: 40.2, w: 23.4, h: 5.9, label: "rollout", at: 5.4, tone: "pass" },
  { x: 21.0, y: 59.1, w: 73.6, h: 7.5, label: "results", at: 7.6, tone: "dim" },
];

// ---------------------------------------------------------------- exports

export const Segments: Record<string, React.FC<SegProps>> = {
  open: ({ t }) => <Slate t={t} />,

  dev: ({ t }) => (
    <Stage>
      <Terminal rows={DEV_ROWS} t={t} aside={{ text: "development", tone: "fail" }} />
      <Caption label="refusal" tone="fail" at={4.2} text="Chance to win 97.5% — above the 95% gate — and it still refuses. A guardrail moved." />
    </Stage>
  ),

  weaken: ({ t }) => (
    <Stage>
      <Terminal rows={WEAKEN_ROWS} t={t} fontSize={18} lineHeight={29} aside={{ text: "weaker file", tone: "fail" }} />
      <Caption label="same gate" tone="fail" at={4.6} text="The protocol is valid, and still refused: it changed after it was approved." />
    </Stage>
  ),

  approve: ({ t }) => (
    <Stage>
      <Terminal rows={APPROVE_ROWS} t={t} fontSize={18} lineHeight={29} aside={{ text: "human approval", tone: "pass" }} />
      <Caption label="the one write on camera" tone="pass" at={5.2} text="One file in this repo. Nothing is sent to Flagsmith." />
    </Stage>
  ),

  check: ({ t }) => (
    <Stage>
      <Terminal rows={CHECK_ROWS} t={t} aside={{ text: "read-only", tone: "pass" }} />
      <Caption label="still read-only" tone="pass" at={3.4} text="A passing check is permission, not a deployment." />
    </Stage>
  ),

  fixtures: ({ t }) => (
    <Stage>
      <Terminal rows={FIXTURE_ROWS} t={t} fontSize={17} lineHeight={27} title="zsh — fixture harness" />
      <Caption label="before any traffic moves" tone="pass" at={9.5} text="Five documented ways an experiment silently records nothing. All five caught at setup, not at runtime." />
    </Stage>
  ),

  yaml: ({ t, dur }) => (
    <Stage>
      <FileView
        lines={YAML_LINES}
        t={t}
        dur={dur}
        title="experiments/pricing-billing-default.yaml"
        highlight={[45, 48]}
        highlightAt={dur * 0.62}
      />
      <Caption label="the protocol" at={1.4} text="Hypothesis, flag, keyed variants, goal metric, guardrail, decision. One file, reviewed like code." />
    </Stage>
  ),

  app: ({ t }) => (
    <Stage>
      <Browser image="shots/app.png" url="localhost:5173 — Ember pricing" t={t} callouts={APP_CALLOUTS} width={1400} />
      <Caption
        label="the app under test"
        tone="pass"
        at={2.4}
        text="Served by Flagsmith: annual_first for this session, and the checkout behind it is what the experiment counts."
      />
    </Stage>
  ),

  readout: ({ t, dur }) => (
    <Stage>
      <Terminal rows={READOUT_ROWS} t={t} width={1620} fontSize={17} lineHeight={26} aside={{ text: "completed", tone: "pass" }} />
      <GroundTruthCard t={t} at={dur * 0.55} />
      <Caption label="synthetic · real pipeline" tone="pass" at={dur * 0.15} text="24,001 generated identities at a declared 18% lift, through the real Flagsmith SDK and analytics pipeline." />
    </Stage>
  ),

  refusals: ({ t }) => (
    <Stage>
      <Terminal rows={REFUSAL_ROWS} t={t} fontSize={15} lineHeight={23} title="audit log — refusals" aside={{ text: "before", tone: "dim" }} />
      <Caption label="the gate did not move" tone="fail" at={3.4} text="Earlier, at 90.2%, the gate refused three times. The threshold never moved to make the demo work." />
    </Stage>
  ),

  flagsmith: ({ t }) => (
    <Stage>
      <Browser
        image="shots/flagsmith.png"
        url="localhost:8000 — Flagsmith · pricing-billing-default"
        t={t}
        callouts={FS_CALLOUTS}
        width={1400}
      />
      <Caption
        label="flagsmith's own engine"
        tone="pass"
        at={3.0}
        text="The same experiment, read by Flagsmith: over 99%, and annual_first already rolled out to everyone."
      />
    </Stage>
  ),

  verify: ({ t }) => (
    <Stage>
      <Terminal rows={VERIFY_ROWS} t={t} aside={{ text: "six checks", tone: "pass" }} />
      <Caption label="the stack is real" at={4.0} text="A self-hosted Flagsmith, a warehouse, a seeded experiment, and 24,001 recorded exposures." />
    </Stage>
  ),

  token: ({ t }) => (
    <Stage>
      <Terminal rows={TOKEN_ROWS} t={t} fontSize={18} lineHeight={28} aside={{ text: "agent skill", tone: "pass" }} />
      <Caption label="agent cost" at={6.5} text="The skill replaces full JSON dumps with trimmed reads. Labelled an estimate, because it is one." />
    </Stage>
  ),

  skill: ({ t, dur }) => (
    <Stage>
      <FileView
        lines={SKILL_LINES}
        t={t}
        dur={dur}
        title="skills/flagsmith-experiment-lifecycle/SKILL.md"
        width={1500}
        viewport={790}
        fontSize={17}
        lineHeight={24}
        highlight={[27, 28]}
        highlightAt={1.2}
        scroll={false}
      />
      <Caption
        label="the agent skill"
        tone="pass"
        at={1.0}
        text="Progressive disclosure: the rules first, then two jobs that must not be confused."
      />
    </Stage>
  ),

  close: ({ t }) => <Close t={t} />,
};

// ---------------------------------------------------------------- parts

const GroundTruthCard: React.FC<{ t: number; at: number }> = ({ t, at }) => {
  const p = interpolate(t, [at, at + 0.6], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return (
    <div
      style={{
        position: "absolute",
        right: 96,
        bottom: 150,
        width: 560,
        background: "rgba(10,13,16,0.94)",
        border: "1px solid rgba(59,214,155,0.35)",
        borderRadius: 12,
        padding: "22px 26px",
        opacity: p,
        transform: `translateY(${(1 - p) * 12}px)`,
        boxShadow: "0 24px 60px rgba(0,0,0,0.5)",
      }}
    >
      <div style={{ fontFamily: sans, fontSize: 12, letterSpacing: 2.2, textTransform: "uppercase", color: c.inkDim, marginBottom: 16 }}>
        ground truth, not customers
      </div>
      {[
        ["planted", "4.200% → 4.956%", "+18.0%", c.amber],
        ["recovered", "4.36%  → 5.23%", "+20.1%", c.pass],
      ].map(([a, b, d, col]) => (
        <div key={a} style={{ display: "flex", alignItems: "baseline", gap: 14, marginBottom: 10, fontFamily: mono }}>
          <span style={{ fontSize: 14, color: c.inkDim, width: 92 }}>{a}</span>
          <span style={{ fontSize: 21, color: c.ink }}>{b}</span>
          <span style={{ fontSize: 17, color: col as string, marginLeft: "auto" }}>{d}</span>
        </div>
      ))}
      <div style={{ fontFamily: mono, fontSize: 14, color: c.inkDim, marginTop: 12, paddingTop: 12, borderTop: "1px solid rgba(255,255,255,0.08)" }}>
        95% CI 6.5 … 33.7% — contains the planted 18%
      </div>
    </div>
  );
};

const Close: React.FC<{ t: number }> = ({ t }) => {
  const lines = [
    { text: "Experiments as files.", at: 0.5 },
    { text: "A gate on every write.", at: 1.9 },
    { text: "A refusal when the data doesn't support the claim.", at: 3.3 },
  ];
  return (
    <AbsoluteFill style={{ justifyContent: "center", paddingLeft: 150 }}>
      <div style={{ fontFamily: sans, fontSize: 54, lineHeight: "74px", letterSpacing: -1.2 }}>
        {lines.map((l) => {
          const p = interpolate(t, [l.at, l.at + 0.5], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
          return (
            <div key={l.text} style={{ opacity: p, transform: `translateY(${(1 - p) * 14}px)`, color: c.ink }}>
              {l.text}
            </div>
          );
        })}
      </div>
      <div
        style={{
          marginTop: 54,
          fontFamily: mono,
          fontSize: 20,
          color: c.inkDim,
          opacity: interpolate(t, [6.0, 6.6], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }),
        }}
      >
        github.com/shreepalgoyal/trial-flagsmith-experimentation
      </div>
    </AbsoluteFill>
  );
};

// Verbatim from skills/flagsmith-experiment-lifecycle/SKILL.md, less the long
// description wrap and the "When to use this" list.
const SKILL_LINES = [
  "---",
  "name: flagsmith-experiment-lifecycle",
  "description: Run a complete Flagsmith experiment lifecycle from an agent —",
  "  validate the protocol, create the multivariate flag, metric and experiment,",
  "  enrol traffic, read the Bayesian readout, and ship the winner behind a",
  "  human approval gate.",
  "allowed-tools: Bash Read Write",
  "---",
  "",
  "# Flagsmith experiment lifecycle",
  "",
  "## The rules that matter",
  "",
  "1. **Never start traffic without approval.** `apply` and `enroll` create and",
  "   start an experiment. Ask the operator, show them the plan, then use `--yes`.",
  "2. **Never promote below 95%.** The gate refuses. Report the refusal; do not",
  "   work around it.",
  "3. **Event names are case-sensitive and must match the metric exactly.** A",
  "   typo records nothing, silently.",
  "4. **Variations need a key.** An unkeyed variation drops every exposure.",
  "5. **Keep output small.** Use `--json --jq` on every read. See",
  "   `references/cli-recipes.md`.",
  "",
  "## Which job is this?",
  "",
  "| The question | Do this | Writes? |",
  "| - | - | - |",
  '| "Which variant won?" / "Is this recording anything?" / "Can we ship?" | **audit** — the read-only path below | no |',
  '| "Set up an A/B test for X" / "Roll the winner out" | **run** — the full workflow | yes, at gates |',
];

// The protocol as it is on disk. Kept verbatim: this file is the beat.
const YAML_LINES = [
  "apiVersion: trial/v1",
  "",
  "name: pricing-billing-default",
  "description: >",
  "  Default the pricing table to annual billing instead of monthly, to test",
  "  whether an annual-first default increases checkout starts.",
  "",
  "hypothesis: >",
  "  Defaulting the pricing table to annual billing will increase checkout starts",
  "  by at least 10% relative to a monthly default, within two weeks, without",
  "  increasing the share of visitors who switch away from the default.",
  "",
  "flag:",
  "  name: pricing_billing_default",
  "  description: Billing period the pricing table opens on.",
  "  control:",
  "    value: monthly",
  "  variants:",
  "    - key: annual_first",
  "      value: annual",
  "      allocation: 50",
  "",
  "metric:",
  "  name: checkout_started",
  "  event: checkout_started",
  "  aggregation: occurrence",
  "  direction: up",
  "",
  "secondary_metrics:",
  "  - name: revenue",
  "    event: checkout_started",
  "    aggregation: sum",
  "    direction: up",
  "    description: Annualised USD value of the plan the visitor chose.",
  "",
  "guardrails:",
  "  - name: billing_switched_away",
  "    event: billing_switched_away",
  "    aggregation: occurrence",
  "    direction: not_increase",
  "    description: Visitors who move away from the default billing period.",
  "",
  "rollout:",
  "  percentage: 100",
  "",
  "decision:",
  "  min_chance_to_win: 0.95",
  "  min_exposures_per_arm: 1000",
  "  require_guardrails_clear: true",
  "",
  "code:",
  "  paths:",
  "    - demo-app/src",
];
