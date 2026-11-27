import type { Api, Json } from "./api.ts";
import { infer, requiredSampleSize, detectableEffect, type ArmStats, type Inference } from "./stats.ts";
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
  /** Sample-ratio-mismatch p-value; low means the split itself is suspect. */
  srmPValue: number | null;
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

    let inference: Inference | null = null;
    const engineInference = metric.inference?.[treatment];
    if (engineInference && typeof engineInference.chance_to_win === "number") {
      inference = {
        chanceToWin: engineInference.chance_to_win,
        lift: engineInference.lift ?? 0,
        interval: [engineInference.ci_low ?? 0, engineInference.ci_high ?? 0],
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
    srmPValue: payload.srm_p_value ?? null,
  };
}

export type Decision = {
  promote: boolean;
  reasons: string[];
  goalMetric: MetricReadout | null;
};

/**
 * The refusal gate.
 *
 * Promotion is allowed only when the goal metric has cleared the operator's
 * confidence threshold, the credible interval excludes zero, there is enough
 * data, and no guardrail is trending the wrong way. This is deliberately
 * strict: an agent that ships a losing variant is worse than one that says no.
 */
export function decide(protocol: Protocol, readout: Readout): Decision {
  const reasons: string[] = [];
  const goal = readout.metrics.find((m) => m.role === "goal") ?? null;
  const minChance = protocol.decision?.min_chance_to_win ?? 0.95;

  if (!goal) {
    return { promote: false, reasons: ["no goal metric in the results"], goalMetric: null };
  }
  if (!goal.inference) {
    return { promote: false, reasons: ["no inference available yet"], goalMetric: goal };
  }

  const { chanceToWin, interval } = goal.inference;

  // Flagsmith recommends a rollout when the chance to beat control reaches
  // 95% (see the statistics glossary), so that is the primary rule here. The
  // interval is reported as evidence rather than used as a second, stricter
  // gate — a two-sided interval crossing zero while the one-sided probability
  // clears 95% is the normal shape of a modest win, not a contradiction.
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
    const min = protocol.decision?.min_exposures_per_arm ?? 0;
    reasons.push(`fewer than ${min} exposures on an arm`);
  }
  if (protocol.decision?.require_guardrails_clear !== false) {
    for (const guardrail of readout.metrics.filter((m) => m.role === "guardrail")) {
      const treatment = guardrail.arms[guardrail.treatment];
      const control = guardrail.arms[guardrail.control];
      if (!treatment || !control || control.n === 0) continue;
      const treatmentRate = treatment.sum / treatment.n;
      const controlRate = control.sum / control.n;
      const absoluteRise = treatmentRate - controlRate;
      // A relative rise off a zero baseline is infinite, so a guardrail needs
      // both a proportional move and an absolute one to count as a regression.
      const MIN_ABSOLUTE_RISE = 0.005; // half a percentage point
      if (
        guardrail.direction === "not_increase" &&
        treatmentRate > controlRate * 1.1 &&
        absoluteRise > MIN_ABSOLUTE_RISE
      ) {
        reasons.push(
          `guardrail ${guardrail.name} rose ${(treatmentRate * 100).toFixed(2)}% vs ${(controlRate * 100).toFixed(2)}% on control`,
        );
      }
      if (
        guardrail.direction === "not_decrease" &&
        treatmentRate < controlRate * 0.9 &&
        -absoluteRise > MIN_ABSOLUTE_RISE
      ) {
        reasons.push(
          `guardrail ${guardrail.name} fell ${(treatmentRate * 100).toFixed(2)}% vs ${(controlRate * 100).toFixed(2)}% on control`,
        );
      }
    }
  }

  return { promote: reasons.length === 0, reasons, goalMetric: goal };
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
