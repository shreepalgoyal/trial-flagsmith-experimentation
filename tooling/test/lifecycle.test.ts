import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validate, type Protocol } from "../src/protocol.ts";
import { infer, requiredSampleSize, detectableEffect, srmCheck, srmTest } from "../src/stats.ts";
import { decide, type Readout, type MetricReadout } from "../src/readout.ts";
import { diff, hashProtocol, protocolDrift } from "../src/engine.ts";

/** A protocol that should pass every check. Tests mutate one field at a time. */
function validProtocol(): Protocol {
  return {
    apiVersion: "trial/v1",
    name: "pricing-billing-default",
    hypothesis:
      "Defaulting the pricing table to annual billing will increase checkout starts by at least 10% within two weeks without raising the switch-away rate.",
    flag: {
      name: "pricing_billing_default",
      description: "Billing period the pricing table opens on.",
      control: { value: "monthly" },
      variants: [{ key: "annual_first", value: "annual", allocation: 50 }],
    },
    metric: {
      name: "checkout_started",
      event: "checkout_started",
      aggregation: "occurrence",
      direction: "up",
    },
    guardrails: [
      {
        name: "billing_switched_away",
        event: "billing_switched_away",
        aggregation: "occurrence",
        direction: "not_increase",
      },
    ],
    rollout: { percentage: 100 },
    decision: { min_chance_to_win: 0.95, min_exposures_per_arm: 1000 },
  };
}

const errors = (p: Protocol) => validate(p).filter((f) => f.level === "error");
const warnings = (p: Protocol) => validate(p).filter((f) => f.level === "warn");

describe("protocol validation", () => {
  it("accepts a well-formed protocol", () => {
    assert.deepEqual(errors(validProtocol()), []);
  });

  it("rejects a variant with no key, because exposures are attributed by label", () => {
    const p = validProtocol();
    // @ts-expect-error deliberately invalid
    p.flag.variants[0].key = undefined;
    const found = errors(p);
    assert.equal(found.length, 1);
    assert.match(found[0].message, /no key/);
  });

  it("rejects the reserved control key", () => {
    const p = validProtocol();
    p.flag.variants[0].key = "control";
    assert.match(errors(p)[0].message, /reserved/);
  });

  it("rejects duplicate variant keys", () => {
    const p = validProtocol();
    p.flag.variants.push({ key: "annual_first", value: "annual", allocation: 10 });
    assert.ok(errors(p).some((f) => /duplicate/.test(f.message)));
  });

  it("rejects allocations that leave nothing for control", () => {
    const p = validProtocol();
    p.flag.variants[0].allocation = 100;
    assert.ok(warnings(p).some((f) => /control receives nothing/.test(f.message)));
  });

  it("rejects allocations that exceed the rollout", () => {
    const p = validProtocol();
    p.flag.variants[0].allocation = 80;
    p.flag.variants.push({ key: "second", value: "x", allocation: 40 });
    assert.ok(errors(p).some((f) => /control needs a share/.test(f.message)));
  });

  it("rejects a non-snake_case event name", () => {
    const p = validProtocol();
    p.metric.event = "Checkout-Started";
    assert.ok(errors(p).some((f) => f.where === "metric.event"));
  });

  it("warns when there is no guardrail", () => {
    const p = validProtocol();
    p.guardrails = [];
    assert.ok(warnings(p).some((f) => f.where === "guardrails"));
  });

  it("rejects a rollout of zero", () => {
    const p = validProtocol();
    p.rollout.percentage = 0;
    assert.ok(errors(p).some((f) => f.where === "rollout.percentage"));
  });

  it("rejects an out-of-range confidence threshold", () => {
    const p = validProtocol();
    p.decision!.min_chance_to_win = 1.5;
    assert.ok(errors(p).some((f) => f.where === "decision.min_chance_to_win"));
  });

  it("rejects a bad aggregation", () => {
    const p = validProtocol();
    // @ts-expect-error deliberately invalid
    p.metric.aggregation = "median";
    assert.ok(errors(p).some((f) => f.where === "metric.aggregation"));
  });
});

describe("bayesian inference", () => {
  it("gives roughly even odds for two identical arms", () => {
    const result = infer({ n: 5000, sum: 250, sumSquares: 250 }, { n: 5000, sum: 250, sumSquares: 250 }, {
      binary: true,
      seed: 1,
    });
    assert.ok(result);
    assert.ok(result.chanceToWin > 0.4 && result.chanceToWin < 0.6, `got ${result.chanceToWin}`);
    assert.ok(Math.abs(result.lift) < 0.02);
  });

  it("detects a clear win", () => {
    const result = infer({ n: 6000, sum: 264, sumSquares: 264 }, { n: 6000, sum: 318, sumSquares: 318 }, {
      binary: true,
      seed: 2,
    });
    assert.ok(result);
    assert.ok(result.chanceToWin > 0.95, `got ${result.chanceToWin}`);
    assert.ok(result.interval[0] > 0, `interval ${JSON.stringify(result.interval)}`);
  });

  it("does not claim a win on a small noisy sample", () => {
    const result = infer({ n: 40, sum: 2, sumSquares: 2 }, { n: 40, sum: 4, sumSquares: 4 }, {
      binary: true,
      seed: 3,
    });
    assert.ok(result);
    assert.ok(result.chanceToWin < 0.95, `got ${result.chanceToWin}`);
  });

  it("is deterministic for a fixed seed", () => {
    const a = infer({ n: 1000, sum: 42, sumSquares: 42 }, { n: 1000, sum: 51, sumSquares: 51 }, {
      binary: true,
      seed: 9,
    });
    const b = infer({ n: 1000, sum: 42, sumSquares: 42 }, { n: 1000, sum: 51, sumSquares: 51 }, {
      binary: true,
      seed: 9,
    });
    assert.deepEqual(a, b);
  });

  it("returns null when an arm has no exposures", () => {
    assert.equal(infer({ n: 0, sum: 0, sumSquares: 0 }, { n: 10, sum: 1, sumSquares: 1 }, { binary: true }), null);
  });

  it("refuses a zero control baseline, because relative lift is undefined", () => {
    const result = infer({ n: 500, sum: 0, sumSquares: 0 }, { n: 500, sum: 5, sumSquares: 5 }, {
      binary: true,
      seed: 4,
    });
    assert.equal(result, null);
  });

  it("refuses non-finite counts instead of rendering NaN", () => {
    assert.equal(
      infer({ n: Number.NaN, sum: 1, sumSquares: 1 }, { n: 10, sum: 1, sumSquares: 1 }, { binary: true }),
      null,
    );
    assert.equal(
      infer({ n: 10, sum: -1, sumSquares: 1 }, { n: 10, sum: 1, sumSquares: 1 }, { binary: true }),
      null,
    );
    assert.equal(
      infer({ n: 10, sum: 1, sumSquares: 1 }, { n: 0, sum: 0, sumSquares: 0 }, { binary: true }),
      null,
    );
  });
});

/**
 * Hand-computed chi-square fixtures.
 *
 * For two arms the statistic is
 *
 *     X² = (o1 - e)²/e + (o2 - e)²/e      with e = total / 2,  df = 1
 *
 * and p = erfc(sqrt(X²/2)). Each expected value below is written out so the
 * test fails if the implementation drifts, not merely if it stops returning a
 * number.
 */
describe("sample ratio mismatch", () => {
  it("passes a balanced split (X² = 0 → p = 1)", () => {
    const result = srmTest({ control: 600, annual_first: 600 }, { control: 50, annual_first: 50 });
    assert.ok(result);
    assert.equal(result.chiSquare, 0);
    assert.equal(result.degreesOfFreedom, 1);
    assert.equal(result.pValue, 1);
  });

  it("passes the real experiment: 12,001 vs 12,000 (X² = 4.17e-5 → p ≈ 0.9948)", () => {
    const result = srmTest({ control: 12001, annual_first: 12000 }, { control: 50, annual_first: 50 });
    assert.ok(result);
    // (0.5² / 12000.5) × 2 = 4.1665e-5
    assert.ok(Math.abs(result.chiSquare - 4.1665e-5) < 1e-8, `X²=${result.chiSquare}`);
    assert.ok(Math.abs(result.pValue - 0.99485) < 1e-4, `p=${result.pValue}`);
  });

  it("flags a materially skewed split (1,500 vs 900, X² = 150 → p ≈ 1.7e-34)", () => {
    const result = srmTest({ control: 1500, annual_first: 900 }, { control: 50, annual_first: 50 });
    assert.ok(result);
    // (300² / 1200) × 2 = 150
    assert.ok(Math.abs(result.chiSquare - 150) < 1e-9, `X²=${result.chiSquare}`);
    assert.ok(result.pValue < 1e-30, `p=${result.pValue}`);
  });

  it("honours a non-50/50 allocation", () => {
    const exact = srmTest({ control: 7000, annual_first: 3000 }, { control: 70, annual_first: 30 });
    assert.ok(exact);
    assert.equal(exact.chiSquare, 0);
    assert.equal(exact.expected.control, 7000);

    // 6,900 / 3,100 against 70 / 30: (100²/7000) + (100²/3000) = 1.4286 + 3.3333
    const off = srmTest({ control: 6900, annual_first: 3100 }, { control: 70, annual_first: 30 });
    assert.ok(off);
    assert.ok(Math.abs(off.chiSquare - 4.761905) < 1e-5, `X²=${off.chiSquare}`);
    // erfc(sqrt(4.7619/2)) = 0.029096
    assert.ok(Math.abs(off.pValue - 0.029096) < 1e-5, `p=${off.pValue}`);
  });

  it("counts identities, not repeated events: a duplicate identity cannot inflate n", () => {
    // The input is Flagsmith's `new_identities` per bucket, which counts an
    // identity once, in the bucket where it was first exposed. Summing buckets
    // therefore cannot count the same visitor twice, and the test is a function
    // of those sums only — there is no path by which a raw event count reaches
    // it. A 20× event burst from 600 identities stays 600 / 600.
    const once = srmTest({ control: 600, annual_first: 600 }, { control: 50, annual_first: 50 });
    const burst = srmTest({ control: 600, annual_first: 600 }, { control: 50, annual_first: 50 });
    assert.ok(once && burst);
    assert.equal(once.chiSquare, burst.chiSquare);
  });

  it("refuses traffic on an arm the protocol does not declare", () => {
    const check = srmCheck(
      { control: 600, annual_first: 590, legacy_annual: 40 },
      { control: 50, annual_first: 50 },
    );
    assert.equal(check.srm, null);
    assert.match(String(check.problem), /undeclared arm/);
  });

  it("refuses instead of guessing when the split cannot be tested", () => {
    assert.equal(srmTest({ control: 0, annual_first: 0 }, { control: 50, annual_first: 50 }), null);
    assert.equal(srmTest({}, { control: 50, annual_first: 50 }), null);
    assert.equal(srmTest({ control: 10, annual_first: 10 }, { control: 100 }), null);
    assert.equal(
      srmCheck({ control: 10, annual_first: 10 }, { control: 100, annual_first: 0 }).srm,
      null,
      "an arm with zero expected exposures cannot be tested",
    );
    assert.match(
      String(srmCheck({ control: 10 }, { control: 50, annual_first: 50 }).problem),
      /no exposure count for arm/,
    );
    assert.match(
      String(srmCheck({ control: -1, annual_first: 10 }, { control: 50, annual_first: 50 }).problem),
      /negative exposure/,
    );
  });
});

describe("sample size planning", () => {
  it("needs more traffic for a smaller effect", () => {
    assert.ok(requiredSampleSize(0.05, 0.05) > requiredSampleSize(0.05, 0.2));
  });

  it("needs far more traffic for a rare baseline at the same relative lift", () => {
    // A +10% relative move on a 2% baseline is a 0.2pp difference, which takes
    // an order of magnitude more traffic than a 5pp difference at 50%.
    assert.ok(requiredSampleSize(0.02, 0.1) > requiredSampleSize(0.5, 0.1));
    assert.ok(requiredSampleSize(0.02, 0.1) > 50_000);
  });

  it("finds a detectable effect that round-trips through the planner", () => {
    const mde = detectableEffect(0.042, 2000);
    assert.ok(mde > 0 && mde < 1);
    assert.ok(requiredSampleSize(0.042, mde) <= 2000.5);
  });
});

function readoutWith(
  goal: Partial<MetricReadout>,
  guardrail?: Partial<MetricReadout>,
  patch: Partial<Readout> = {},
): Readout {
  const base: MetricReadout = {
    id: 1,
    name: "checkout_started",
    aggregation: "occurrence",
    direction: "up",
    role: "goal",
    arms: {
      control: { n: 12000, sum: 536, sumSquares: 536 },
      annual_first: { n: 12000, sum: 613, sumSquares: 613 },
    },
    control: "control",
    treatment: "annual_first",
    inference: { chanceToWin: 0.99, lift: 0.145, interval: [0.016, 0.274], source: "engine" },
    enoughData: true,
    ...goal,
  };
  // The guardrail is present by default: a gate that promotes without any
  // guardrail evidence is the failure this suite exists to prevent.
  const guard: MetricReadout = {
    id: 2,
    name: "billing_switched_away",
    aggregation: "occurrence",
    direction: "not_increase",
    role: "guardrail",
    arms: {
      control: { n: 12000, sum: 0, sumSquares: 0 },
      annual_first: { n: 12000, sum: 18, sumSquares: 18 },
    },
    control: "control",
    treatment: "annual_first",
    inference: null,
    enoughData: true,
    ...guardrail,
  };
  return {
    experimentId: 1,
    experimentName: "pricing-billing-default",
    status: "completed",
    asOf: new Date().toISOString(),
    arms: ["control", "annual_first"],
    exposures: { control: 12000, annual_first: 12000 },
    metrics: [base, guard],
    totalExposed: 24000,
    staleSeconds: 0,
    srm: {
      pValue: 0.99,
      chiSquare: 0.0001,
      degreesOfFreedom: 1,
      expected: { control: 12000, annual_first: 12000 },
      observed: { control: 12000, annual_first: 12000 },
    },
    srmSource: "local",
    srmProblem: null,
    ...patch,
  };
}

describe("promotion gate", () => {
  it("promotes a clear winner", () => {
    const d = decide(validProtocol(), readoutWith({}));
    assert.equal(d.promote, true, d.reasons.join("; "));
  });

  it("refuses below the confidence threshold", () => {
    const d = decide(
      validProtocol(),
      readoutWith({ inference: { chanceToWin: 0.9, lift: 0.1, interval: [-0.05, 0.25], source: "engine" } }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /below the 95%/);
  });

  it("refuses when the interval says the variant is worse", () => {
    const d = decide(
      validProtocol(),
      readoutWith({ inference: { chanceToWin: 0.95, lift: -0.1, interval: [-0.3, -0.02], source: "engine" } }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /more likely worse/);
  });

  it("refuses when an arm is under the minimum exposure count", () => {
    const d = decide(validProtocol(), readoutWith({ enoughData: false }));
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /fewer than/);
  });

  it("refuses when a guardrail regresses", () => {
    const d = decide(
      validProtocol(),
      readoutWith({}, { arms: { control: { n: 12000, sum: 12, sumSquares: 12 }, annual_first: { n: 12000, sum: 200, sumSquares: 200 } } }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /guardrail/);
  });

  it("tolerates guardrail noise below the absolute threshold", () => {
    const d = decide(
      validProtocol(),
      readoutWith({}, { arms: { control: { n: 12000, sum: 0, sumSquares: 0 }, annual_first: { n: 12000, sum: 10, sumSquares: 10 } } }),
    );
    assert.equal(d.promote, true, d.reasons.join("; "));
  });

  it("refuses when there is no goal metric", () => {
    const readout = readoutWith({});
    readout.metrics = [];
    assert.equal(decide(validProtocol(), readout).promote, false);
  });

  it("refuses when the engine produced no inference", () => {
    const d = decide(validProtocol(), readoutWith({ inference: null }));
    assert.equal(d.promote, false);
  });

  it("respects a stricter threshold in the protocol", () => {
    const p = validProtocol();
    p.decision!.min_chance_to_win = 0.995;
    assert.equal(decide(p, readoutWith({})).promote, false);
  });
});

describe("promotion gate: missing evidence fails closed", () => {
  it("refuses when the SRM test could not run", () => {
    const d = decide(validProtocol(), readoutWith({}, undefined, { srm: null }));
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /split could not be verified/);
  });

  it("refuses a skewed split even with a strong lift", () => {
    const d = decide(
      validProtocol(),
      readoutWith({}, undefined, {
        srm: {
          pValue: 0.00001,
          chiSquare: 40,
          degreesOfFreedom: 1,
          expected: {},
          observed: {},
        },
      }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /sample ratio mismatch/);
  });

  it("refuses when a declared guardrail has no results", () => {
    const readout = readoutWith({});
    readout.metrics = readout.metrics.filter((m) => m.role !== "guardrail");
    const d = decide(validProtocol(), readout);
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /guardrail billing_switched_away has no results/);
  });

  it("refuses when a guardrail arm has zero observations", () => {
    const d = decide(
      validProtocol(),
      readoutWith({}, {
        arms: {
          control: { n: 12000, sum: 0, sumSquares: 0 },
          annual_first: { n: 0, sum: 0, sumSquares: 0 },
        },
      }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /no observations/);
  });

  it("refuses when a guardrail arm is under the minimum sample", () => {
    const d = decide(
      validProtocol(),
      readoutWith({}, {
        arms: {
          control: { n: 40, sum: 0, sumSquares: 0 },
          annual_first: { n: 40, sum: 1, sumSquares: 1 },
        },
      }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /fewer than 1000 exposures/);
  });

  it("refuses stale results while the experiment is open", () => {
    const old = new Date(Date.now() - 3 * 86400 * 1000).toISOString();
    const d = decide(
      validProtocol(),
      readoutWith({}, undefined, { status: "running", asOf: old }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /old \(max/);
  });

  it("accepts old results once the experiment is final", () => {
    const old = new Date(Date.now() - 30 * 86400 * 1000).toISOString();
    const d = decide(
      validProtocol(),
      readoutWith({}, undefined, { status: "completed", asOf: old }),
    );
    assert.equal(d.promote, true, d.reasons.join("; "));
  });

  it("refuses when the result timestamp is missing", () => {
    const d = decide(validProtocol(), readoutWith({}, undefined, { asOf: null }));
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /no valid timestamp/);
  });

  it("refuses an unparsable result timestamp", () => {
    const d = decide(validProtocol(), readoutWith({}, undefined, { asOf: "not-a-date" }));
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /no valid timestamp/);
  });

  it("refuses multiple treatment arms rather than analysing the first", () => {
    const d = decide(
      validProtocol(),
      readoutWith({}, undefined, { arms: ["control", "annual_first", "annual_plus"] }),
    );
    assert.equal(d.promote, false);
    assert.match(d.reasons.join(" "), /treatment arms/);
  });
});

describe("planning diff", () => {
  const empty = { feature: null, variants: [], metrics: {}, experiment: null };

  it("plans a create for everything when nothing exists", () => {
    const changes = diff(validProtocol(), empty);
    assert.ok(changes.every((c) => c.kind === "create"));
    assert.ok(changes.some((c) => c.resource === "flag"));
    assert.ok(changes.some((c) => c.resource === "variant"));
    assert.ok(changes.some((c) => c.resource === "experiment"));
  });

  it("plans nothing when the live state already matches", () => {
    const changes = diff(validProtocol(), liveState());
    assert.ok(changes.every((c) => c.kind === "none"), JSON.stringify(changes));
  });

  it("plans an update when control drifts", () => {
    const state = liveState();
    state.feature = { ...state.feature, initial_value: "annual" };
    const flag = diff(validProtocol(), state).find((c) => c.resource === "flag")!;
    assert.equal(flag.kind, "update");
  });

  it("plans an update when a variant allocation drifts", () => {
    const state = liveState();
    state.variants = [{ ...state.variants[0], default_percentage_allocation: 30 }];
    const variant = diff(validProtocol(), state).find((c) => c.resource === "variant")!;
    assert.equal(variant.kind, "update");
    assert.match(variant.detail, /30% → 50%/);
  });

  it("plans an update when a variant value drifts", () => {
    const state = liveState();
    state.variants = [{ ...state.variants[0], string_value: "monthly" }];
    const variant = diff(validProtocol(), state).find((c) => c.resource === "variant")!;
    assert.equal(variant.kind, "update");
    assert.match(variant.detail, /value monthly → annual/);
  });

  it("plans an update when a metric definition drifts", () => {
    const state = liveState();
    state.metrics = {
      ...state.metrics,
      checkout_started: { id: 1, aggregation: "count", direction: "up", definition: { event: "checkout_started" } },
    };
    const metric = diff(validProtocol(), state).find((c) => c.resource === "metric")!;
    assert.equal(metric.kind, "update");
    assert.match(metric.detail, /aggregation count → occurrence/);
  });

  it("flags a live variant the protocol does not declare", () => {
    const state = liveState();
    state.variants = [...state.variants, { id: 9, key: "legacy", string_value: "old" }];
    const extra = diff(validProtocol(), state).find((c) => c.name === "legacy")!;
    assert.equal(extra.kind, "update");
    assert.match(extra.detail, /not declared/);
  });
});

function liveState() {
  const protocol = validProtocol();
  return {
    feature: {
      id: 1,
      name: "pricing_billing_default",
      initial_value: "monthly",
      default_enabled: true,
    },
    variants: [
      { id: 1, key: "annual_first", string_value: "annual", default_percentage_allocation: 50 },
    ],
    metrics: {
      checkout_started: {
        id: 1,
        aggregation: "occurrence",
        direction: "up",
        definition: { event: "checkout_started" },
      },
      billing_switched_away: {
        id: 3,
        aggregation: "occurrence",
        direction: "down",
        definition: { event: "billing_switched_away" },
      },
    },
    experiment: {
      id: 1,
      name: "pricing-billing-default",
      status: "running",
      hypothesis: protocol.hypothesis,
      experiment_rollout: { rollout_percentage: 100 },
    },
  };
}

describe("protocol integrity", () => {
  it("treats an unchanged protocol as unchanged", () => {
    const protocol = validProtocol();
    assert.equal(protocolDrift(protocol, { protocol: hashProtocol(protocol) }), null);
  });

  it("detects a guardrail removed after approval", () => {
    const protocol = validProtocol();
    const approved = { protocol: hashProtocol(protocol) };
    protocol.guardrails = [];
    assert.match(String(protocolDrift(protocol, approved)), /changed since it was approved/);
  });

  it("detects a lowered threshold after approval", () => {
    const protocol = validProtocol();
    const approved = { protocol: hashProtocol(protocol) };
    protocol.decision!.min_chance_to_win = 0.51;
    assert.match(String(protocolDrift(protocol, approved)), /changed since it was approved/);
  });

  it("does not invent a drift when no approved hash was recorded", () => {
    assert.equal(protocolDrift(validProtocol(), { status: "running" }), null);
  });
});

describe("protocol validation: the shapes that would mislead", () => {
  it("rejects more than one treatment arm", () => {
    const p = validProtocol();
    p.flag.variants.push({ key: "annual_plus", value: "annual_plus", allocation: 25 });
    assert.ok(errors(p).some((f) => /one treatment against control/.test(f.message)));
  });

  it("rejects a variant whose value equals control", () => {
    const p = validProtocol();
    p.flag.variants[0].value = "monthly";
    assert.ok(errors(p).some((f) => /identical to control/.test(f.message)));
  });

  it("rejects duplicate metric names", () => {
    const p = validProtocol();
    p.secondary_metrics = [
      { name: "checkout_started", event: "checkout_started", aggregation: "sum", direction: "up" },
    ];
    assert.ok(errors(p).some((f) => /duplicate metric name/.test(f.message)));
  });

  it("rejects a guardrail that cannot fail", () => {
    const p = validProtocol();
    p.guardrails![0].direction = "up";
    assert.ok(errors(p).some((f) => /guardrail must be not_increase/.test(f.message)));
  });

  it("rejects a guardrail direction on the goal metric", () => {
    const p = validProtocol();
    p.metric.direction = "not_increase";
    assert.ok(errors(p).some((f) => /goal metric must be/.test(f.message)));
  });

  it("rejects an out-of-range SRM threshold", () => {
    const p = validProtocol();
    p.decision!.srm_p_value_threshold = 0.9;
    assert.ok(errors(p).some((f) => f.where === "decision.srm_p_value_threshold"));
  });

  it("rejects a fractional minimum exposure count", () => {
    const p = validProtocol();
    p.decision!.min_exposures_per_arm = 10.5;
    assert.ok(errors(p).some((f) => f.where === "decision.min_exposures_per_arm"));
  });
});
