import type { Api, Json } from "./api.ts";
import {
  infer,
  requiredSampleSize,
  detectableEffect,
  srmCheck,
  type ArmStats,
  type Inference,
  type Srm,
} from "./stats.ts";
import type { Protocol } from "./protocol.ts";

export type MetricReadout = {
  id: number;
  name: string;
  aggregation: string;
  direction: string;
  role: "goal" | "secondary" | "guardrail";
  arms: Record<string, ArmStats>;
  control: string;
  treatment: string;
  inference: Inference | null;
  enoughData: boolean;
};

export type Readout = {
  experimentId: number;
  experimentName: string;
  status: string;
  asOf: string | null;
  arms: string[];
  exposures: Record<string, number>;
  metrics: MetricReadout[];
  totalExposed: number;
  staleSeconds: number | null;
  /** Sample-ratio-mismatch test; null means the split could not be verified. */
  srm: Srm | null;
  srmSource: "engine" | "local" | null;
  /** Why the split could not be verified, when `srm` is null. */
  srmProblem: string | null;
};

export type RefreshOutcome = {
  refreshed: boolean;
  retryAfterSeconds: number | null;
  message: string;
};

/** Ask the engine to recompute. It allows one refresh per five minutes. */
export async function requestRefresh(
  api: Api,
  envKey: string,
  experimentId: number,
): Promise<RefreshOutcome> {
  try {
    await api.call(
      "POST",
      `/environments/${envKey}/experiments/${experimentId}/results/refresh/`,
      {},
    );
    await api.call(
      "POST",
      `/environments/${envKey}/experiments/${experimentId}/exposures/refresh/`,
      {},
    );
    return { refreshed: true, retryAfterSeconds: null, message: "refreshed" };
  } catch (error: any) {
    const body = String(error?.body ?? "");
    const match = body.match(/Expected available in (\d+) seconds/) ?? body.match(/(\d+) seconds/);
    if (error?.status === 429) {
      return {
        refreshed: false,
        retryAfterSeconds: match ? Number(match[1]) : null,
        message: "a refresh was requested recently",
      };
    }
    return {
      refreshed: false,
      retryAfterSeconds: null,
      message: error?.message ?? String(error),
    };
  }
}

function roleOf(protocol: Protocol, metricName: string): MetricReadout["role"] {
  if (metricName === protocol.metric.name) return "goal";
  if ((protocol.guardrails ?? []).some((g) => g.name === metricName)) return "guardrail";
  return "secondary";
}

export async function readout(
  api: Api,
  protocol: Protocol,
  envKey: string,
  experimentId: number,
): Promise<Readout | null> {
  const experiment = await api.getExperiment(envKey, experimentId);

  // The engine computes asynchronously. On a large seed the first computation
  // can outlast the caller's patience, so poll rather than report "no results"
  // about data that is sitting right there.
  let results: any = null;
  let exposurePayload: any = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    results = await api.call(
      "GET",
      `/environments/${envKey}/experiments/${experimentId}/results/`,
    );
    exposurePayload = await api.call(
      "GET",
      `/environments/${envKey}/experiments/${experimentId}/exposures/`,
    );
    if (results?.results?.payload?.metrics?.length) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  const payload = results?.results?.payload;
  if (!payload?.metrics?.length) return null;

  // Metric id → name, from the experiment's attached metrics.
  const names = new Map<number, string>();
  for (const attached of experiment.metrics ?? []) {
    names.set(attached.metric, attached.metric_name);
  }

  const arms = [...new Set(payload.metrics.flatMap((m: Json) => Object.keys(m.variants)))] as string[];
  const controlVariant = arms.includes("control") ? "control" : arms[0];
  const treatmentVariants = arms.filter((a) => a !== controlVariant);

  const exposures: Record<string, number> = {};
  for (const point of exposurePayload?.exposures?.payload?.timeseries?.points ?? []) {
    for (const [variant, count] of Object.entries(point.new_identities ?? {})) {
      exposures[variant] = (exposures[variant] ?? 0) + Number(count);
    }
  }

  const metricReadouts: MetricReadout[] = [];
  for (const metric of payload.metrics) {
    const name = names.get(metric.metric_id) ?? `metric_${metric.metric_id}`;
    const armsStats: Record<string, ArmStats> = {};
    for (const [variant, stats] of Object.entries(metric.variants ?? {})) {
      const s = stats as Json;
      armsStats[variant] = {
        n: Number(s.n ?? 0),
        sum: Number(s.sum ?? 0),
        sumSquares: Number(s.sum_squares ?? 0),
      };
    }

    const treatment = treatmentVariants[0] ?? controlVariant;
    const controlStats = armsStats[controlVariant];
    const treatmentStats = armsStats[treatment];

    // The engine is authoritative when it returns a complete inference. A
    // partial one (a win probability with no interval, a NaN lift) is not
    // evidence, so it is discarded rather than padded with zeros.
    let inference: Inference | null = null;
    const engineInference = metric.inference?.[treatment];
    const engineNumbers = [
      engineInference?.chance_to_win,
      engineInference?.lift,
      engineInference?.ci_low,
      engineInference?.ci_high,
    ];
    if (engineNumbers.every((n) => typeof n === "number" && Number.isFinite(n))) {
      inference = {
        chanceToWin: engineInference.chance_to_win,
        lift: engineInference.lift,
        interval: [engineInference.ci_low, engineInference.ci_high],
        source: "engine",
      };
    } else if (controlStats && treatmentStats) {
      const spec = [protocol.metric, ...(protocol.secondary_metrics ?? []), ...(protocol.guardrails ?? [])].find(
        (s) => s && s.name === name,
      );
      inference = infer(controlStats, treatmentStats, {
        binary: (spec?.aggregation ?? "occurrence") === "occurrence",
      });
    }

    const minExposures = protocol.decision?.min_exposures_per_arm ?? 0;
    const enoughData =
      (controlStats?.n ?? 0) >= minExposures && (treatmentStats?.n ?? 0) >= minExposures;

    metricReadouts.push({
      id: metric.metric_id,
      name,
      aggregation:
        [protocol.metric, ...(protocol.secondary_metrics ?? []), ...(protocol.guardrails ?? [])].find(
          (s) => s && s.name === name,
        )?.aggregation ?? "occurrence",
      direction:
        [protocol.metric, ...(protocol.secondary_metrics ?? []), ...(protocol.guardrails ?? [])].find(
          (s) => s && s.name === name,
        )?.direction ?? "up",
      role: roleOf(protocol, name),
      arms: armsStats,
      control: controlVariant,
      treatment,
      inference,
      enoughData,
    });
  }

  const asOf = results?.results?.as_of ?? null;
  const staleSeconds = asOf ? Math.round((Date.now() - new Date(asOf).getTime()) / 1000) : null;

  // SRM: trust the engine when it actually returns a number, otherwise compute
  // the same chi-square test from the exposure counts. A missing p-value is
  // never treated as a healthy split — see `decide`.
  const allocation: Record<string, number> = {};
  const declared = protocol.flag.variants.reduce((sum, v) => sum + v.allocation, 0);
  allocation[controlVariant] = Math.max(0, 100 - declared);
  for (const variant of protocol.flag.variants) allocation[variant.key] = variant.allocation;

  // The exposure series and the goal metric's `n` are two independent counts of
  // the same population. If they disagree, one of them is wrong and the split
  // test would be measuring the wrong denominator — so that is a refusal, not a
  // footnote. In particular this catches raw event counts leaking into a test
  // that is supposed to count randomized identities.
  let consistency: string | null = null;
  const goalMetric = metricReadouts.find((m) => m.role === "goal");
  if (goalMetric) {
    const exposureTotal = Object.values(exposures).reduce((a, b) => a + b, 0);
    const metricTotal = Object.values(goalMetric.arms).reduce((sum, arm) => sum + (arm.n ?? 0), 0);
    if (exposureTotal > 0 && metricTotal > 0 && exposureTotal !== metricTotal) {
      consistency =
        `the exposure series counts ${exposureTotal} identities but the goal metric counts ${metricTotal} — ` +
        `one of them is not a per-identity count, so the split cannot be verified`;
    }
  }

  const check = srmCheck(exposures, allocation);
  const engineSrm = payload.srm_p_value;
  let srm: Srm | null = null;
  let srmSource: "engine" | "local" | null = null;
  let srmProblem: string | null = consistency ?? check.problem;

  if (typeof engineSrm === "number" && Number.isFinite(engineSrm) && !consistency) {
    srm = {
      pValue: engineSrm,
      chiSquare: check.srm?.chiSquare ?? 0,
      degreesOfFreedom: check.srm?.degreesOfFreedom ?? Math.max(1, arms.length - 1),
      expected: check.srm?.expected ?? {},
      observed: check.srm?.observed ?? exposures,
    };
    srmSource = "engine";
    srmProblem = null;
  } else if (check.srm && !consistency) {
    srm = check.srm;
    srmSource = "local";
    srmProblem = null;
  }

  return {
    experimentId,
    experimentName: experiment.name,
    status: experiment.status,
    asOf,
    arms,
    exposures,
    metrics: metricReadouts,
    totalExposed: Object.values(exposures).reduce((a, b) => a + b, 0),
    staleSeconds,
    srm,
    srmSource,
    srmProblem,
  };
}

export type Decision = {
  promote: boolean;
  reasons: string[];
  goalMetric: MetricReadout | null;
};

/** Results stop changing once the experiment is closed, so age cannot hurt them. */
const FINAL_STATUSES = new Set(["completed", "stopped", "stopped_for_maintenance"]);
const DEFAULT_MAX_RESULT_AGE_SECONDS = 86_400;
const DEFAULT_SRM_THRESHOLD = 0.001;
const DEFAULT_GUARDRAIL_ABSOLUTE = 0.005;
const DEFAULT_GUARDRAIL_RELATIVE = 0.1;

/**
 * The refusal gate.
 *
 * Promotion is allowed only when every one of these holds:
 *
 *   - there is exactly one treatment arm, so the comparison is unambiguous
 *   - the goal metric has a complete inference from a trustworthy source
 *   - the chance to win clears the protocol's threshold
 *   - the credible interval does not point at the variant being worse
 *   - both arms clear the minimum exposure count
 *   - the sample-ratio-mismatch test ran and found the split healthy
 *   - the results are current (or the experiment is closed and final)
 *   - every declared guardrail has enough observations and has not regressed
 *
 * Any missing evidence is a refusal, not a pass. An agent that ships a losing
 * variant is worse than one that says no, so this function is deliberately
 * paranoid: it cannot be talked out of a missing guardrail or a stale result.
 */
export function decide(protocol: Protocol, readout: Readout, now = Date.now()): Decision {
  const reasons: string[] = [];
  const goal = readout.metrics.find((m) => m.role === "goal") ?? null;
  const decision = protocol.decision ?? {};
  const minChance = decision.min_chance_to_win ?? 0.95;
  const minExposures = decision.min_exposures_per_arm ?? 0;

  // --- experiment shape ------------------------------------------------
  const controlArm = goal?.control ?? "control";
  const treatmentArms = readout.arms.filter((arm) => arm !== controlArm);
  if (treatmentArms.length > 1) {
    reasons.push(
      `${treatmentArms.length} treatment arms (${treatmentArms.join(", ")}) — Trial compares one treatment at a time`,
    );
  }

  if (!goal) {
    return { promote: false, reasons: ["no goal metric in the results"], goalMetric: null };
  }
  if (!goal.inference) {
    return { promote: false, reasons: ["no inference available yet"], goalMetric: goal };
  }

  const { chanceToWin, interval } = goal.inference;

  // --- the effect ------------------------------------------------------
  if (chanceToWin < minChance) {
    reasons.push(
      `chance to win ${(chanceToWin * 100).toFixed(1)}% is below the ${(minChance * 100).toFixed(0)}% threshold`,
    );
  }
  if (interval[1] < 0) {
    reasons.push(
      `the variant is more likely worse than control (95% CI up to ${(interval[1] * 100).toFixed(1)}%)`,
    );
  }
  if (!goal.enoughData) {
    reasons.push(`fewer than ${minExposures} exposures on an arm`);
  }

  // --- the split -------------------------------------------------------
  const srmThreshold = decision.srm_p_value_threshold ?? DEFAULT_SRM_THRESHOLD;
  if (!readout.srm) {
    reasons.push(
      readout.srmProblem
        ? `the exposure split could not be verified: ${readout.srmProblem}`
        : "the exposure split could not be verified (no SRM test)",
    );
  } else if (readout.srm.pValue < srmThreshold) {
    reasons.push(
      `sample ratio mismatch: p=${readout.srm.pValue.toFixed(4)} is below ${srmThreshold} — the arms did not receive the declared allocation`,
    );
  }

  // --- freshness -------------------------------------------------------
  const maxAge = decision.max_result_age_seconds ?? DEFAULT_MAX_RESULT_AGE_SECONDS;
  const stamped = readout.asOf ? Date.parse(readout.asOf) : Number.NaN;
  if (!Number.isFinite(stamped)) {
    reasons.push("results carry no valid timestamp, so freshness cannot be checked");
  } else if (!FINAL_STATUSES.has(readout.status)) {
    const ageSeconds = Math.max(0, Math.round((now - stamped) / 1000));
    if (ageSeconds > maxAge) {
      reasons.push(
        `results are ${formatAge(ageSeconds)} old (max ${formatAge(maxAge)} while the experiment is ${readout.status}) — run \`trial readout\` to refresh`,
      );
    }
  }

  // --- guardrails ------------------------------------------------------
  if (decision.require_guardrails_clear !== false) {
    for (const spec of protocol.guardrails ?? []) {
      const guardrail = readout.metrics.find((m) => m.name === spec.name);
      if (!guardrail) {
        reasons.push(`guardrail ${spec.name} has no results — cannot verify`);
        continue;
      }

      const treatment = guardrail.arms[guardrail.treatment];
      const control = guardrail.arms[guardrail.control];
      if (!treatment || !control) {
        reasons.push(`guardrail ${spec.name} is missing an arm — cannot verify`);
        continue;
      }
      if (
        !Number.isFinite(treatment.n) ||
        !Number.isFinite(control.n) ||
        !Number.isFinite(treatment.sum) ||
        !Number.isFinite(control.sum)
      ) {
        reasons.push(`guardrail ${spec.name} has invalid counts — cannot verify`);
        continue;
      }
      if (treatment.n <= 0 || control.n <= 0) {
        reasons.push(
          `guardrail ${spec.name} has no observations on ${treatment.n <= 0 ? guardrail.treatment : guardrail.control}`,
        );
        continue;
      }
      if (control.n < minExposures || treatment.n < minExposures) {
        reasons.push(
          `guardrail ${spec.name} has fewer than ${minExposures} exposures on an arm`,
        );
        continue;
      }

      const treatmentRate = treatment.sum / treatment.n;
      const controlRate = control.sum / control.n;
      const absoluteRise = treatmentRate - controlRate;
      const absoluteTolerance = decision.guardrail_absolute_tolerance ?? DEFAULT_GUARDRAIL_ABSOLUTE;
      const relativeTolerance = decision.guardrail_relative_tolerance ?? DEFAULT_GUARDRAIL_RELATIVE;

      // A relative rise off a zero baseline is infinite, so a regression must
      // clear both a proportional and an absolute bar. Both are declared in the
      // protocol; neither is a magic number buried in this function.
      if (
        spec.direction === "not_increase" &&
        absoluteRise > absoluteTolerance &&
        treatmentRate > controlRate * (1 + relativeTolerance)
      ) {
        reasons.push(
          `guardrail ${spec.name} rose ${(treatmentRate * 100).toFixed(2)}% vs ${(controlRate * 100).toFixed(2)}% on control`,
        );
      }
      if (
        spec.direction === "not_decrease" &&
        -absoluteRise > absoluteTolerance &&
        controlRate > treatmentRate * (1 + relativeTolerance)
      ) {
        reasons.push(
          `guardrail ${spec.name} fell ${(treatmentRate * 100).toFixed(2)}% vs ${(controlRate * 100).toFixed(2)}% on control`,
        );
      }
    }
  }

  return { promote: reasons.length === 0, reasons, goalMetric: goal };
}

function formatAge(seconds: number): string {
  if (seconds < 120) return `${Math.round(seconds)}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`;
  if (seconds < 172800) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}

export function planningSummary(protocol: Protocol) {
  const baseline = 0.042;
  const target = 0.15;
  const perArm = requiredSampleSize(baseline, target);
  return {
    baseline,
    target,
    perArm,
    mde: detectableEffect(baseline, 1200),
  };
}
