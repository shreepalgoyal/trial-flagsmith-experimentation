import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validate, type Protocol } from "../src/protocol.ts";
import { infer, requiredSampleSize, detectableEffect } from "../src/stats.ts";
import { decide, type Readout, type MetricReadout } from "../src/readout.ts";
import { diff } from "../src/engine.ts";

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

  it("handles a zero control rate without dividing by zero", () => {
    const result = infer({ n: 500, sum: 0, sumSquares: 0 }, { n: 500, sum: 5, sumSquares: 5 }, {
      binary: true,
      seed: 4,
    });
    assert.ok(result);
    assert.ok(Number.isFinite(result.chanceToWin));
    assert.ok(Number.isFinite(result.lift));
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

function readoutWith(goal: Partial<MetricReadout>, guardrail?: Partial<MetricReadout>): Readout {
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
  const metrics: MetricReadout[] = [base];
  if (guardrail) {
    metrics.push({
      id: 2,
      name: "billing_switched_away",
      aggregation: "occurrence",
      direction: "not_increase",
      role: "guardrail",
      arms: {
        control: { n: 12000, sum: 0, sumSquares: 0 },
        annual_first: { n: 12000, sum: 22, sumSquares: 22 },
      },
      control: "control",
      treatment: "annual_first",
      inference: null,
      enoughData: true,
      ...guardrail,
    });
  }
  return {
    experimentId: 1,
    experimentName: "pricing-billing-default",
    status: "completed",
    asOf: new Date().toISOString(),
    arms: ["control", "annual_first"],
    exposures: { control: 12000, annual_first: 12000 },
    metrics,
    totalExposed: 24000,
    staleSeconds: 0,
    srmPValue: 0.5,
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
    const changes = diff(validProtocol(), {
      feature: { id: 1, name: "pricing_billing_default", initial_value: "monthly" },
      variants: [{ id: 1, key: "annual_first", string_value: "annual" }],
      metrics: {
        checkout_started: { id: 1 },
        revenue: { id: 2 },
        billing_switched_away: { id: 3 },
      },
      experiment: { id: 1, name: "pricing-billing-default", status: "running" },
    });
    assert.ok(changes.every((c) => c.kind === "none"), JSON.stringify(changes));
  });

  it("plans an update when control drifts", () => {
    const changes = diff(validProtocol(), {
      feature: { id: 1, name: "pricing_billing_default", initial_value: "annual" },
      variants: [{ id: 1, key: "annual_first", string_value: "annual" }],
      metrics: {
        checkout_started: { id: 1 },
        revenue: { id: 2 },
        billing_switched_away: { id: 3 },
      },
      experiment: { id: 1, name: "pricing-billing-default", status: "running" },
    });
    const flag = changes.find((c) => c.resource === "flag")!;
    assert.equal(flag.kind, "update");
  });
});
