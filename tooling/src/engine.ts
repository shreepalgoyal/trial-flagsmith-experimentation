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
 *
 * The full environment key is in the filename: two keys can share a prefix,
 * and a collision would hand one environment's approval to another.
 */
export function lockFile(config: Config, protocol: Protocol, envKey: string): string {
  return path.join(config.root, "experiments", ".locks", `${slug(protocol)}.${envKey}.json`);
}

export function hashProtocol(protocol: Protocol): string {
  return createHash("sha256").update(JSON.stringify(protocol)).digest("hex");
}

/**
 * Has the approved protocol been edited since it was applied?
 *
 * The hash is written at `apply` time and re-checked before every lifecycle
 * operation. Without this, an agent could remove a guardrail or lower the
 * threshold in the YAML while an experiment is running and reuse the approval
 * that was granted for a stricter protocol.
 *
 * Returns null when there is nothing to compare (no lock, or a lock from an
 * older release that predates the record), and an explanation when it drifted.
 */export function protocolDrift(protocol: Protocol, lock: Json | null): string | null {
  if (!lock?.protocol) return null;
  const current = hashProtocol(protocol);
  if (current === lock.protocol) return null;
  return (
    `${protocol.name} changed since it was approved ` +
    `(${String(lock.protocol).slice(0, 12)} → ${current.slice(0, 12)})`
  );
}

/**
 * The approval record, and why it is not the lock file.
 *
 * `experiments/.locks/` is local state: it caches the live experiment id and
 * status for one machine. It is gitignored, so a fresh CI checkout has none —
 * and a hash check that silently skips when the lock is missing protects
 * exactly the one person who already ran `apply`. Everyone else gets an
 * unverified protocol.
 *
 * So the hash that the gate trusts is written to `experiments/approvals/` and
 * is meant to be **committed**. It travels with the YAML in the same pull
 * request, which is the point: the diff shows the protocol change and the
 * approval change together. Git is the trust root; there is no second database.
 */
export function approvalFile(config: Config, protocol: Protocol, envKey: string): string {
  return path.join(config.root, "experiments", "approvals", `${slug(protocol)}.${envKey}.json`);
}

export function readApproval(config: Config, protocol: Protocol, envKey: string): Json | null {
  const file = approvalFile(config, protocol, envKey);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // A corrupt approval is not an approval.
    return null;
  }
}

export function writeApproval(
  config: Config,
  protocol: Protocol,
  envKey: string,
  extra: Json,
): void {
  const file = approvalFile(config, protocol, envKey);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        protocol: hashProtocol(protocol),
        name: slug(protocol),
        environment: envKey,
        environmentLabel: config.environment ?? null,
        approvedAt: new Date().toISOString(),
        ...extra,
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * The record the gate compares against: the committed approval first, then the
 * local lock as a fallback for a working copy that has not committed yet.
 *
 * Returns null when neither exists, which the caller must treat as "this
 * protocol has never been approved here" — never as "unchanged".
 */
export function approvalRecord(
  config: Config,
  protocol: Protocol,
  envKey: string,
  lock: Json | null,
): { record: Json | null; source: "approval" | "lock" | null } {
  const approval = readApproval(config, protocol, envKey);
  if (approval?.protocol) return { record: approval, source: "approval" };
  if (lock?.protocol) return { record: lock, source: "lock" };
  return { record: null, source: null };
}

export function readLock(config: Config, protocol: Protocol, envKey: string): Json | null {
  const file = lockFile(config, protocol, envKey);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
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

const normalizeDirection = (value: unknown): string =>
  value === "increase" ? "up" : value === "decrease" ? "down" : String(value ?? "");

/** The protocol's guardrail directions map onto the API's up/down vocabulary. */
const apiDirection = (spec: MetricSpec): string =>
  spec.direction === "not_increase"
    ? "down"
    : spec.direction === "not_decrease"
      ? "up"
      : spec.direction;

const sameText = (a: unknown, b: unknown): boolean =>
  String(a ?? "").replace(/\s+/g, " ").trim() === String(b ?? "").replace(/\s+/g, " ").trim();

/** Allocation is a float over the wire and a whole number in the protocol. */
const sameAllocation = (a: unknown, b: unknown): boolean =>
  Number.isFinite(Number(a)) && Math.abs(Number(a) - Number(b)) < 1e-6;

function liveRollout(experiment: Json | null): number | null {
  const value = experiment?.experiment_rollout?.rollout_percentage;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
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
    const disabled = state.feature.default_enabled === false;
    changes.push({
      kind: same && !disabled ? "none" : "update",
      resource: "flag",
      name: protocol.flag.name,
      detail: !same
        ? `control ${state.feature.initial_value} → ${protocol.flag.control.value}`
        : disabled
          ? "flag is disabled"
          : `control=${protocol.flag.control.value}`,
    });
  }

  // variants: value, allocation, and anything live that the protocol forgot
  for (const variant of protocol.flag.variants) {
    const live = state.variants.find((v) => variantKey(v) === variant.key);
    if (!live) {
      changes.push({
        kind: "create",
        resource: "variant",
        name: variant.key,
        detail: `${variant.value} · ${variant.allocation}%`,
      });
      continue;
    }
    const drift: string[] = [];
    if (String(live.string_value) !== String(variant.value)) {
      drift.push(`value ${live.string_value} → ${variant.value}`);
    }
    if (!sameAllocation(live.default_percentage_allocation, variant.allocation)) {
      drift.push(`allocation ${live.default_percentage_allocation}% → ${variant.allocation}%`);
    }
    changes.push({
      kind: drift.length ? "update" : "none",
      resource: "variant",
      name: variant.key,
      detail: drift.length ? drift.join(" · ") : `${variant.value} · ${variant.allocation}%`,
    });
  }
  for (const live of state.variants) {
    const key = variantKey(live);
    if (!key) continue;
    if (!protocol.flag.variants.some((v) => v.key === key)) {
      changes.push({
        kind: "update",
        resource: "variant",
        name: key,
        detail: "live variant is not declared in the protocol — Trial will not delete it",
      });
    }
  }

  // metrics: definition, not just existence
  for (const spec of metricsOf(protocol)) {
    const live = state.metrics[spec.name];
    if (!live) {
      changes.push({
        kind: "create",
        resource: "metric",
        name: spec.name,
        detail: metricDetail(spec),
      });
      continue;
    }
    const drift: string[] = [];
    if (live.aggregation !== spec.aggregation) {
      drift.push(`aggregation ${live.aggregation} → ${spec.aggregation}`);
    }
    if (normalizeDirection(live.direction) !== apiDirection(spec)) {
      drift.push(`direction ${live.direction} → ${apiDirection(spec)}`);
    }
    const liveEvent = live.definition?.event;
    if (liveEvent && liveEvent !== spec.event) {
      drift.push(`event ${liveEvent} → ${spec.event}`);
    }
    changes.push({
      kind: drift.length ? "update" : "none",
      resource: "metric",
      name: spec.name,
      detail: drift.length ? drift.join(" · ") : metricDetail(spec),
    });
  }

  // experiment: hypothesis and rollout, when the live object still holds them
  if (!state.experiment) {
    changes.push({
      kind: "create",
      resource: "experiment",
      name: protocol.name,
      detail: `${protocol.rollout.percentage}% rollout · primary=${protocol.metric.name}`,
    });
  } else {
    const drift: string[] = [];
    if (!sameText(state.experiment.hypothesis, protocol.hypothesis)) {
      drift.push("hypothesis changed");
    }
    const rollout = liveRollout(state.experiment);
    if (rollout !== null && rollout !== protocol.rollout.percentage) {
      drift.push(`rollout ${rollout}% → ${protocol.rollout.percentage}%`);
    }
    changes.push({
      kind: drift.length ? "update" : "none",
      resource: "experiment",
      name: protocol.name,
      detail: drift.length ? drift.join(" · ") : `status=${state.experiment.status}`,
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
  // Refuse before the first write if the live flag holds something the
  // protocol does not describe. Removing a variation automatically would
  // change who sees what without anyone approving that specific change.
  const orphans = state.variants
    .map(variantKey)
    .filter((key): key is string => Boolean(key))
    .filter((key) => !protocol.flag.variants.some((v) => v.key === key));
  if (orphans.length > 0) {
    throw new Error(
      `the live flag has undeclared variants (${orphans.join(", ")}); ` +
        `add them to ${protocol.name} or remove them deliberately before applying`,
    );
  }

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
  } else {
    const patch: Json = {};
    if (String(feature.initial_value) !== String(protocol.flag.control.value)) {
      patch.initial_value = String(protocol.flag.control.value);
    }
    if (feature.default_enabled === false) patch.default_enabled = true;
    if (Object.keys(patch).length > 0) {
      feature = await api.updateFeature(projectId, feature.id, patch);
      log(`updated ${protocol.flag.name} (${Object.keys(patch).join(", ")})`);
    }
  }

  const featureId = feature!.id as number;

  // variants: create what is missing, update what drifted
  const variants = [...state.variants];
  for (const variant of protocol.flag.variants) {
    const index = variants.findIndex((v) => variantKey(v) === variant.key);
    if (index === -1) {
      const created = await api.createMvOption(projectId, featureId, {
        key: variant.key,
        string_value: String(variant.value),
        default_percentage_allocation: variant.allocation,
      });
      variants.push(created);
      log(`created variant ${variant.key}=${variant.value}`);
      continue;
    }

    const live = variants[index];
    const valueDrift = String(live.string_value) !== String(variant.value);
    const allocationDrift = !sameAllocation(
      live.default_percentage_allocation,
      variant.allocation,
    );
    if (!valueDrift && !allocationDrift) continue;

    const updated = await api.updateMvOption(projectId, featureId, live.id, {
      id: live.id,
      feature: featureId,
      type: live.type ?? "unicode",
      key: live.key ?? variant.key,
      string_value: String(variant.value),
      default_percentage_allocation: variant.allocation,
    });
    variants[index] = updated ?? { ...live, string_value: String(variant.value), default_percentage_allocation: variant.allocation };
    log(
      `updated variant ${variant.key} → ${variant.value} at ${variant.allocation}%` +
        `${valueDrift ? " (value changed)" : ""}${allocationDrift ? " (allocation changed)" : ""}`,
    );
  }

  // metrics: create what is missing, update what drifted
  const metrics = { ...state.metrics };
  for (const spec of metricsOf(protocol)) {
    const direction = apiDirection(spec);
    const existing = metrics[spec.name];
    if (!existing) {
      metrics[spec.name] = await api.createMetric(envKey, {
        name: spec.name,
        description: spec.description ?? `${spec.aggregation} of ${spec.event}`,
        aggregation: spec.aggregation,
        direction,
        definition: { version: 1, event: spec.event },
      });
      log(`created metric ${spec.name} (${spec.aggregation})`);
      continue;
    }

    const drift =
      existing.aggregation !== spec.aggregation ||
      normalizeDirection(existing.direction) !== direction ||
      (existing.definition?.event && existing.definition.event !== spec.event);
    if (!drift) continue;

    metrics[spec.name] = await api.updateMetric(envKey, existing.id, {
      name: spec.name,
      aggregation: spec.aggregation,
      direction,
      definition: { version: 1, event: spec.event },
    });
    log(`updated metric ${spec.name} (${spec.aggregation} ${direction})`);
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
  } else {
    const patch: Json = {};
    if (!sameText(experiment.hypothesis, protocol.hypothesis)) {
      patch.hypothesis = protocol.hypothesis.trim();
    }
    const rollout = liveRollout(experiment);
    if (rollout !== null && rollout !== protocol.rollout.percentage) {
      patch.experiment_rollout = {
        ...(experiment.experiment_rollout ?? {}),
        rollout_percentage: protocol.rollout.percentage,
      };
    }
    if (Object.keys(patch).length > 0) {
      experiment = await api.updateExperiment(envKey, experiment.id, patch);
      log(`updated experiment ${protocol.name} (${Object.keys(patch).join(", ")})`);
    }
  }

  return { feature, variants, metrics, experiment };
}
