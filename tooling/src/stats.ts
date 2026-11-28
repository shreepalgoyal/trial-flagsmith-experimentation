/**
 * Bayesian readout maths.
 *
 * Flagsmith computes the authoritative inference in its own engine and returns
 * it with the results payload. This module only runs when the engine abstains
 * (`inference: null`, which happens on very small samples), so a readout can
 * still show its working instead of printing a dash. Every number it produces
 * is labelled `local` in the output so nobody mistakes it for the engine's.
 */

export type ArmStats = {
  /** Identities exposed on this arm. */
  n: number;
  /** Sum of the metric across those identities. */
  sum: number;
  /** Sum of squared values, used for variance of non-binary metrics. */
  sumSquares: number;
};

export type Inference = {
  /** Probability this arm beats control. */
  chanceToWin: number;
  /** Relative lift vs control, as a fraction (0.18 = +18%). */
  lift: number;
  /** 95% credible interval for the lift. */
  interval: [number, number];
  source: "engine" | "local";
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Marsaglia-Tsang gamma sampler, used to build beta draws. */
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    const u = rng();
    return sampleGamma(1 + shape, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = gaussian(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

function gaussian(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function sampleBeta(alpha: number, beta: number, rng: () => number): number {
  const x = sampleGamma(alpha, rng);
  const y = sampleGamma(beta, rng);
  return x / (x + y);
}

export type ComputeOptions = {
  /** Treat the metric as a 0/1 per-identity outcome (occurrence). */
  binary: boolean;
  draws?: number;
  seed?: number;
};

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** A well-formed arm needs a positive count and finite, non-negative sums. */
function usable(arm: ArmStats): boolean {
  return (
    finite(arm.n) &&
    finite(arm.sum) &&
    finite(arm.sumSquares) &&
    arm.n > 0 &&
    arm.sum >= 0 &&
    arm.sumSquares >= 0
  );
}

/**
 * Estimate `treatment` against `control`.
 *
 * Binary metrics use a Beta(1 + conversions, 1 + non-conversions) posterior,
 * which is the standard Beta-Binomial conjugate model. Continuous metrics use
 * a normal approximation on the per-identity mean.
 */
export function infer(
  control: ArmStats,
  treatment: ArmStats,
  options: ComputeOptions,
): Inference | null {
  // Untrusted input fails closed. A dashboard that renders "NaN%" is bad; one
  // that recommends shipping because of it is worse.
  if (!usable(control) || !usable(treatment)) return null;

  const controlRate = control.sum / control.n;
  const treatmentRate = treatment.sum / treatment.n;

  // A relative lift off a zero baseline is undefined (infinity, not a number).
  // Refuse rather than report 0% — the guardrail path compares absolute rates
  // and does not need this function.
  if (controlRate <= 0) return null;

  const draws = options.draws ?? 20000;
  const rng = mulberry32(options.seed ?? 12345);

  let wins = 0;
  const lifts: number[] = [];

  for (let i = 0; i < draws; i++) {
    let c: number;
    let t: number;

    if (options.binary) {
      const cConversions = Math.min(control.sum, control.n);
      const tConversions = Math.min(treatment.sum, treatment.n);
      c = sampleBeta(1 + cConversions, 1 + control.n - cConversions, rng);
      t = sampleBeta(1 + tConversions, 1 + treatment.n - tConversions, rng);
    } else {
      const cVar = Math.max(
        0,
        control.n > 1
          ? (control.sumSquares - (control.sum * control.sum) / control.n) /
              (control.n - 1)
          : 0,
      );
      const tVar = Math.max(
        0,
        treatment.n > 1
          ? (treatment.sumSquares - (treatment.sum * treatment.sum) / treatment.n) /
              (treatment.n - 1)
          : 0,
      );
      const cSe = Math.sqrt(cVar / control.n);
      const tSe = Math.sqrt(tVar / treatment.n);
      c = controlRate + cSe * gaussian(rng);
      t = treatmentRate + tSe * gaussian(rng);
    }

    if (t > c) wins++;
    if (c > 0) lifts.push((t - c) / c);
  }

  if (lifts.length === 0) return null;

  lifts.sort((a, b) => a - b);
  const at = (q: number) => lifts[Math.min(lifts.length - 1, Math.floor(q * lifts.length))];

  return {
    chanceToWin: wins / draws,
    lift: (treatmentRate - controlRate) / controlRate,
    interval: [at(0.025), at(0.975)],
    source: "local",
  };
}

/** Sample size per arm for a two-proportion test at 80% power, alpha 0.05. */
export function requiredSampleSize(
  baseline: number,
  relativeLift: number,
  power = 0.8,
  alpha = 0.05,
): number {
  const p1 = baseline;
  const p2 = Math.min(0.999, baseline * (1 + relativeLift));
  const zAlpha = 1.959963984540054; // two-sided 0.05
  const zPower = 0.8416212335729143; // 80%
  const pBar = (p1 + p2) / 2;
  const numerator =
    zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) +
    zPower * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  const n = (numerator * numerator) / ((p2 - p1) * (p2 - p1));
  return Math.ceil(n);
}

/** Minimal detectable relative effect for a given per-arm sample size. */
export function detectableEffect(baseline: number, perArm: number): number {
  let low = 0.001;
  let high = 2;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (requiredSampleSize(baseline, mid) <= perArm) high = mid;
    else low = mid;
  }
  return high;
}

/**
 * Sample-ratio-mismatch test.
 *
 * A chi-square goodness-of-fit against the allocation the protocol declared.
 * A low p-value means the arms did not receive the traffic they were meant to,
 * which invalidates every downstream comparison no matter how good the lift
 * looks.
 *
 * Flagsmith exposes `srm_p_value` in its results payload. It is `null` on the
 * instance this repo seeds, so the same test is computed here from the
 * exposure counts and labelled `local` — a displayed-but-unpopulated SRM field
 * is exactly the silent failure this project exists to catch.
 */
export type Srm = {
  pValue: number;
  chiSquare: number;
  degreesOfFreedom: number;
  expected: Record<string, number>;
  observed: Record<string, number>;
};

export type SrmCheck = {
  srm: Srm | null;
  /** Why the test could not run. Null when `srm` is present. */
  problem: string | null;
};

/**
 * Compare observed exposure counts against the protocol's declared allocation.
 *
 * `allocation` is the percentage each variant should receive; control gets the
 * remainder. This is a chi-square goodness-of-fit test with `arms - 1` degrees
 * of freedom, which is correct for the one-treatment shape Trial supports.
 *
 * The inputs are identity counts, not event counts: Flagsmith's exposure
 * timeseries reports `new_identities` per bucket — the number of identities
 * whose *first* exposure landed in that bucket — so summing buckets counts each
 * randomized identity once. A repeated exposure from the same visitor cannot
 * inflate the sample, which is the property that makes a ratio test meaningful.
 *
 * Everything that would silently produce a number from bad input returns a
 * problem instead: a missing arm, an undeclared arm, negative or non-finite
 * counts, or an expected count of zero.
 */
export function srmCheck(
  observed: Record<string, number>,
  allocation: Record<string, number>,
): SrmCheck {
  const arms = Object.keys(allocation);
  if (arms.length < 2) {
    return { srm: null, problem: `split test needs 2+ declared arms, found ${arms.length}` };
  }

  // An arm that received traffic but is not in the protocol means the live
  // experiment is not the experiment the protocol describes. Excluding it would
  // make the remaining arms look well balanced.
  const undeclared = Object.keys(observed).filter((arm) => !(arm in allocation) && (observed[arm] ?? 0) > 0);
  if (undeclared.length > 0) {
    return {
      srm: null,
      problem: `traffic reached undeclared arm(s) ${undeclared.join(", ")} — the protocol does not describe this experiment`,
    };
  }

  const counts: Record<string, number> = {};
  for (const arm of arms) {
    const value = observed[arm];
    if (!finite(value)) {
      return { srm: null, problem: `no exposure count for arm ${arm}` };
    }
    if (value < 0) {
      return { srm: null, problem: `negative exposure count for arm ${arm}` };
    }
    counts[arm] = value;
  }

  const total = arms.reduce((sum, arm) => sum + counts[arm], 0);
  if (total <= 0) {
    return { srm: null, problem: "no exposures recorded yet" };
  }

  const declaredTotal = arms.reduce((sum, arm) => sum + (allocation[arm] ?? 0), 0);
  if (!finite(declaredTotal) || declaredTotal <= 0) {
    return { srm: null, problem: "the declared allocation does not sum to a positive number" };
  }

  let chiSquare = 0;
  const expected: Record<string, number> = {};
  for (const arm of arms) {
    const share = allocation[arm] / declaredTotal;
    const want = total * share;
    if (!(want > 0)) {
      return { srm: null, problem: `declared allocation gives arm ${arm} zero expected exposures` };
    }
    expected[arm] = want;
    chiSquare += ((counts[arm] - want) ** 2) / want;
  }

  const df = arms.length - 1;
  const pValue = gammaQ(df / 2, chiSquare / 2);
  if (!finite(pValue)) {
    return { srm: null, problem: "the split test produced a non-finite p-value" };
  }

  return {
    srm: {
      pValue: Math.min(1, Math.max(0, pValue)),
      chiSquare,
      degreesOfFreedom: df,
      expected,
      observed: counts,
    },
    problem: null,
  };
}

/** Backwards-compatible form: the test result, or null when it cannot run. */
export function srmTest(
  observed: Record<string, number>,
  allocation: Record<string, number>,
): Srm | null {
  return srmCheck(observed, allocation).srm;
}

/** Regularized upper incomplete gamma Q(a, x), Numerical Recipes 6.2. */
function gammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  if (x < a + 1) {
    // Series for P(a, x).
    let sum = 1 / a;
    let term = sum;
    for (let n = 0; n < 500; n++) {
      term *= x / (a + n + 1);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-14) break;
    }
    return 1 - sum * Math.exp(-x + a * Math.log(x) - logGamma(a));
  }
  // Continued fraction for Q(a, x).
  const tiny = 1e-300;
  let b = x + 1 - a;
  let c = 1 / tiny;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < 1e-14) break;
  }
  return h * Math.exp(-x + a * Math.log(x) - logGamma(a));
}

function logGamma(x: number): number {
  // Lanczos, g = 7, n = 9.
  const cof = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let acc = cof[0];
  for (let i = 1; i < 9; i++) acc += cof[i] / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(acc);
}
