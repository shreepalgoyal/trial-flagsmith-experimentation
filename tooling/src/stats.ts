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
  if (control.n <= 0 || treatment.n <= 0) return null;

  const draws = options.draws ?? 20000;
  const rng = mulberry32(options.seed ?? 12345);

  const controlRate = control.sum / control.n;
  const treatmentRate = treatment.sum / treatment.n;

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
    lifts.push(c === 0 ? 0 : (t - c) / c);
  }

  lifts.sort((a, b) => a - b);
  const at = (q: number) => lifts[Math.min(lifts.length - 1, Math.floor(q * lifts.length))];

  return {
    chanceToWin: wins / draws,
    lift: controlRate === 0 ? 0 : (treatmentRate - controlRate) / controlRate,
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
