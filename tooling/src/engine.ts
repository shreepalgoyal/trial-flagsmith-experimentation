import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Api, Json } from "./api.ts";
import type { Config } from "./config.ts";
import { metricsOf, type MetricSpec, type Protocol } from "./protocol.ts";

export type Resolved = {
  feature: Json | null;
  variants: Json[];
  metrics: Record<string, Json>;
  experiment: Json | null;
};

export type Change = {
  kind: "create" | "update" | "none";
  resource: string;
  name: string;
  detail: string;
};

const DIRECTION_TO_EXPECTED: Record<string, string | null> = {
  up: "increase",
  down: "decrease",
  not_increase: "not_increase",
  not_decrease: "not_decrease",
  informational: null,
};

export function slug(protocol: Protocol): string {
  return protocol.name;
}

/**
 * Locks are per environment. A protocol is meant to be run in Development and
 * then Production, and a single lock file would have the second environment
 * silently overwriting the first one's state.
 */
export function lockFile(config: Config, protocol: Protocol, envKey: string): string {
  const scope = envKey.slice(0, 8);
  return path.join(config.root, "experiments", ".locks", `${slug(protocol)}.${scope}.json`);
}

export function hashProtocol(protocol: Protocol): string {
  return createHash("sha256").update(JSON.stringify(protocol)).digest("hex");
}

export function readLock(config: Config, protocol: Protocol, envKey: string): Json | null {
  const file = lockFile(config, protocol, envKey);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

export function writeLock(
  config: Config,
  protocol: Protocol,
  envKey: string,
  extra: Json,
): void {
  const file = lockFile(config, protocol, envKey);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        protocol: hashProtocol(protocol),
        environment: config.environment ?? null,
        appliedAt: new Date().toISOString(),
        ...extra,
      },
      null,
      2,
    )}\n`,
  );
}

export async function resolve(
  api: Api,
  protocol: Protocol,
  projectId: number,
  envKey: string,
): Promise<Resolved> {
  const features = await api.listFeatures(projectId);
  const feature =
    features.find((f) => f.name === protocol.flag.name) ?? null;

  let variants: Json[] = [];
  if (feature) {
    const detail = await api.getFeature(projectId, feature.id);
    variants = detail.multivariate_options ?? [];
  }

  const metricsList = await api.listMetrics(envKey);
  const metrics: Record<string, Json> = {};
  for (const spec of metricsOf(protocol)) {
    const found = metricsList.find((m) => m.name === spec.name);
    if (found) metrics[spec.name] = found;
  }

  const experiments = await api.listExperiments(envKey);
  const experiment =
    experiments.find(
      (e) => e.name === protocol.name || e.feature === feature?.id,
    ) ?? null;

  return { feature, variants, metrics, experiment };
}

function variantKey(option: Json): string | null {
  return option.key ?? null;
}

function metricDetail(spec: MetricSpec): string {
  const arrow =
    spec.direction === "up"
      ? "↑"
      : spec.direction === "down"
        ? "↓"
        : spec.direction === "not_increase"
          ? "≤"
          : spec.direction === "not_decrease"
            ? "≥"
            : "·";
  return `${spec.aggregation} ${arrow} ${spec.event}`;
}

export function diff(protocol: Protocol, state: Resolved): Change[] {
  const changes: Change[] = [];

  // flag + control
  if (!state.feature) {
    changes.push({
      kind: "create",
      resource: "flag",
      name: protocol.flag.name,
      detail: `multivariate · control=${protocol.flag.control.value}`,
    });
  } else {
    const same = String(state.feature.initial_value) === String(protocol.flag.control.value);
    changes.push({
      kind: same ? "none" : "update",
      resource: "flag",
      name: protocol.flag.name,
      detail: same ? `control=${protocol.flag.control.value}` : `control ${state.feature.initial_value} → ${protocol.flag.control.value}`,
    });
  }

  // variants
  const liveVariants = new Set(state.variants.map(variantKey).filter(Boolean));
  for (const variant of protocol.flag.variants) {
    const exists = liveVariants.has(variant.key);
    const live = state.variants.find((v) => variantKey(v) === variant.key);
    const sameValue = live ? String(live.string_value) === String(variant.value) : false;
    changes.push({
      kind: !exists ? "create" : sameValue ? "none" : "update",
      resource: "variant",
      name: variant.key,
      detail: `${variant.value} · ${variant.allocation}%`,
    });
  }

  // metrics
  for (const spec of metricsOf(protocol)) {
    changes.push({
      kind: state.metrics[spec.name] ? "none" : "create",
      resource: "metric",
      name: spec.name,
      detail: metricDetail(spec),
    });
  }

  // experiment
  if (!state.experiment) {
    changes.push({
      kind: "create",
      resource: "experiment",
      name: protocol.name,
      detail: `${protocol.rollout.percentage}% rollout · primary=${protocol.metric.name}`,
    });
  } else {
    changes.push({
      kind: "none",
      resource: "experiment",
      name: protocol.name,
      detail: `status=${state.experiment.status}`,
    });
  }

  return changes;
}

export function hasWork(changes: Change[]): boolean {
  return changes.some((change) => change.kind !== "none");
}

export async function apply(
  api: Api,
  protocol: Protocol,
  projectId: number,
  envKey: string,
  state: Resolved,
  log: (line: string) => void,
): Promise<Resolved> {
  let feature = state.feature;

  if (!feature) {
    feature = await api.createFeature(projectId, {
      name: protocol.flag.name,
      type: "MULTIVARIATE",
      description: protocol.flag.description ?? protocol.description ?? "",
      default_enabled: true,
      initial_value: String(protocol.flag.control.value),
    });
    log(`created flag ${protocol.flag.name} #${feature!.id}`);
  } else if (String(feature.initial_value) !== String(protocol.flag.control.value)) {
    feature = await api.updateFeature(projectId, feature.id, {
      initial_value: String(protocol.flag.control.value),
    });
    log(`updated control value on ${protocol.flag.name}`);
  }

  const featureId = feature!.id as number;

  // variants
  const variants = [...state.variants];
  for (const variant of protocol.flag.variants) {
    const existing = variants.find((v) => variantKey(v) === variant.key);
    if (!existing) {
      const created = await api.createMvOption(projectId, featureId, {
        key: variant.key,
        string_value: String(variant.value),
        default_percentage_allocation: variant.allocation,
      });
      variants.push(created);
      log(`created variant ${variant.key}=${variant.value}`);
    }
  }

  // metrics
  const metrics = { ...state.metrics };
  for (const spec of metricsOf(protocol)) {
    if (metrics[spec.name]) continue;
    const direction =
      spec.direction === "not_increase"
        ? "down"
        : spec.direction === "not_decrease"
          ? "up"
          : spec.direction === "informational"
            ? "informational"
            : spec.direction;
    const created = await api.createMetric(envKey, {
      name: spec.name,
      description: spec.description ?? `${spec.aggregation} of ${spec.event}`,
      aggregation: spec.aggregation,
      direction,
      definition: { version: 1, event: spec.event },
    });
    metrics[spec.name] = created;
    log(`created metric ${spec.name} (${spec.aggregation})`);
  }

  // experiment
  let experiment = state.experiment;
  if (!experiment) {
    const attached = metricsOf(protocol)
      .map((spec) => {
        const expected = DIRECTION_TO_EXPECTED[spec.direction];
        if (!expected) return null;
        return { metric: metrics[spec.name].id, expected_direction: expected };
      })
      .filter(Boolean);

    const allocations = protocol.flag.variants.map((variant) => {
      const option = variants.find((v) => variantKey(v) === variant.key)!;
      return {
        multivariate_feature_option: option.id,
        percentage_allocation: variant.allocation,
      };
    });

    experiment = await api.createExperiment(envKey, {
      feature: featureId,
      name: protocol.name,
      hypothesis: protocol.hypothesis,
      metrics: attached,
      experiment_rollout: {
        enabled: true,
        rollout_percentage: protocol.rollout.percentage,
        feature_state_value: {
          type: "string",
          value: String(protocol.flag.control.value),
        },
        multivariate_feature_state_values: allocations,
      },
    });
    log(`created experiment ${protocol.name} (not started)`);
  }

  return { feature, variants, metrics, experiment };
}
