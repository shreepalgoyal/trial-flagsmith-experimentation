import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export type MetricSpec = {
  name: string;
  event: string;
  aggregation: "occurrence" | "count" | "sum" | "mean";
  direction: "up" | "down" | "informational" | "not_increase" | "not_decrease";
  description?: string;
};

export type VariantSpec = {
  key: string;
  value: string | number | boolean;
  allocation: number;
};

export type Protocol = {
  apiVersion: string;
  name: string;
  description?: string;
  hypothesis: string;
  flag: {
    name: string;
    description?: string;
    control: { value: string | number | boolean };
    variants: VariantSpec[];
  };
  metric: MetricSpec;
  secondary_metrics?: MetricSpec[];
  guardrails?: MetricSpec[];
  rollout: { percentage: number };
  decision?: {
    min_chance_to_win?: number;
    min_exposures_per_arm?: number;
    require_guardrails_clear?: boolean;
    /** p-value below which a sample-ratio mismatch blocks promotion. */
    srm_p_value_threshold?: number;
    /** Maximum age of a result set while the experiment is still open. */
    max_result_age_seconds?: number;
    /** Absolute rise a guardrail may show before it counts as a regression. */
    guardrail_absolute_tolerance?: number;
    /** Relative rise a guardrail may show before it counts as a regression. */
    guardrail_relative_tolerance?: number;
    /** Pre-declared business target. Reported, never used as the gate. */
    target_lift?: number;
  };
  code?: { paths?: string[] };
};

export type Finding = {
  level: "error" | "warn";
  where: string;
  message: string;
  hint?: string;
};

const SNAKE = /^[a-z][a-z0-9_]*$/;
const AGGREGATIONS = ["occurrence", "count", "sum", "mean"];
const DIRECTIONS = ["up", "down", "informational", "not_increase", "not_decrease"];

export function loadProtocol(file: string): Protocol {
  const raw = readFileSync(file, "utf8");
  const doc = parseYaml(raw) as Protocol;
  return doc;
}

export function metricsOf(protocol: Protocol): MetricSpec[] {
  return [
    protocol.metric,
    ...(protocol.secondary_metrics ?? []),
    ...(protocol.guardrails ?? []),
  ].filter(Boolean);
}

/**
 * Static validation. These are the checks that catch the failures Flagsmith
 * documents as silent: an unkeyed variation, an event name no code emits, a
 * metric direction nobody declared.
 */
export function validate(protocol: Protocol): Finding[] {
  const findings: Finding[] = [];
  const error = (where: string, message: string, hint?: string) =>
    findings.push({ level: "error", where, message, hint });
  const warn = (where: string, message: string, hint?: string) =>
    findings.push({ level: "warn", where, message, hint });

  if (protocol.apiVersion !== "trial/v1") {
    error("apiVersion", `expected trial/v1, got ${protocol.apiVersion}`);
  }
  if (!protocol.name) {
    error("name", "protocol needs a name");
  } else if (!SNAKE.test(protocol.name.replace(/-/g, "_"))) {
    error("name", "name must be a slug: lowercase letters, digits, dashes");
  }
  if (!protocol.hypothesis || protocol.hypothesis.trim().length < 12) {
    error("hypothesis", "a hypothesis is required — write it before you see data");
  } else if (protocol.hypothesis.trim().length < 40) {
    warn(
      "hypothesis",
      "hypothesis is thin",
      "name the change, the metric, the magnitude and the timeframe",
    );
  }

  // --- flag -------------------------------------------------------------
  const flag = protocol.flag;
  if (!flag?.name) {
    error("flag.name", "flag name is required");
  } else if (!SNAKE.test(flag.name)) {
    error("flag.name", `${flag.name} is not snake_case`);
  }
  if (flag?.control?.value === undefined) {
    error("flag.control.value", "control needs a value — it is the arm you compare against");
  }
  if (!Array.isArray(flag?.variants) || flag.variants.length === 0) {
    error("flag.variants", "an experiment needs at least one variant");
  } else {
    if (flag.variants.length > 1) {
      error(
        "flag.variants",
        `${flag.variants.length} treatment variants — Trial compares one treatment against control`,
        "split the experiment into one protocol per variant; analysing only the first would be a silent error",
      );
    }
    const seen = new Set<string>();
    let total = 0;
    for (const [index, variant] of flag.variants.entries()) {
      const where = `flag.variants[${index}]`;
      if (!variant.key) {
        error(
          where,
          "variant has no key — Flagsmith attributes exposures by label, so it will record nothing",
          "add `key:` to this variant",
        );
      } else if (variant.key === "control") {
        error(where, "`control` is a reserved variant key");
      } else if (!SNAKE.test(variant.key)) {
        error(where, `${variant.key} is not snake_case`);
      } else if (seen.has(variant.key)) {
        error(where, `duplicate variant key ${variant.key}`);
      }
      seen.add(variant.key ?? "");
      if (variant.value === undefined) error(where, "variant needs a value");
      if (variant.value === flag.control?.value) {
        error(where, "variant value is identical to control — nothing changes for visitors");
      }
      if (
        typeof variant.allocation !== "number" ||
        !Number.isFinite(variant.allocation) ||
        variant.allocation <= 0 ||
        variant.allocation > 100
      ) {
        error(where, "allocation must be a percentage between 1 and 100");
      } else {
        total += variant.allocation;
      }
    }
    if (total > 100) {
      error(
        "flag.variants",
        `allocations add up to ${total}% — control needs a share too`,
      );
    }
    if (total === 100) {
      warn(
        "flag.variants",
        "variants take 100% of the rollout, so control receives nothing",
        "leave part of the split for control",
      );
    }
  }

  // --- metrics ----------------------------------------------------------
  const allMetrics = [protocol.metric, ...(protocol.secondary_metrics ?? []), ...(protocol.guardrails ?? [])]
    .filter(Boolean);
  const metricNames = new Set<string>();
  for (const [index, spec] of allMetrics.entries()) {
    const where = index === 0 ? "metric" : `metrics[${index - 1}]`;
    if (!spec.name) {
      error(`${where}.name`, "every metric needs a name");
      continue;
    }
    if (metricNames.has(spec.name)) {
      error(`${where}.name`, `duplicate metric name ${spec.name}`);
    }
    metricNames.add(spec.name);
    if (!spec.event) {
      error(`${where}.event`, "metric needs an event name");
    } else if (!SNAKE.test(spec.event)) {
      error(`${where}.event`, `${spec.event} is not snake_case — event names are case-sensitive`);
    }
    if (!spec.aggregation || !AGGREGATIONS.includes(spec.aggregation)) {
      error(`${where}.aggregation`, `expected one of ${AGGREGATIONS.join(", ")}`);
    }
    if (!spec.direction || !DIRECTIONS.includes(spec.direction)) {
      error(`${where}.direction`, `expected one of ${DIRECTIONS.join(", ")}`);
    }
  }

  const metric = protocol.metric;
  if (!metric?.name) error("metric.name", "primary metric is required");
  if (metric?.direction === "not_increase" || metric?.direction === "not_decrease") {
    error(
      "metric.direction",
      "the goal metric must be up, down or informational — guardrail directions gate a shipment, they do not measure one",
    );
  }
  for (const [index, guardrail] of (protocol.guardrails ?? []).entries()) {
    if (!guardrail?.name) continue;
    if (guardrail.direction !== "not_increase" && guardrail.direction !== "not_decrease") {
      error(
        `guardrails[${index}].direction`,
        "a guardrail must be not_increase or not_decrease — otherwise it cannot fail",
      );
    }
    if (guardrail.aggregation === "sum" || guardrail.aggregation === "mean") {
      warn(
        `guardrails[${index}].aggregation`,
        "a summed or averaged guardrail is compared as a rate here",
        "use occurrence for a share of visitors",
      );
    }
  }
  if (!protocol.guardrails || protocol.guardrails.length === 0) {
    warn(
      "guardrails",
      "no guardrail metric",
      "a win that breaks something else is not a win",
    );
  }

  // --- rollout / decision ----------------------------------------------
  const rollout = protocol.rollout?.percentage;
  if (typeof rollout !== "number" || !Number.isFinite(rollout) || rollout <= 0 || rollout > 100) {
    error("rollout.percentage", "rollout must be between 1 and 100");
  }
  const decision = protocol.decision ?? {};
  if (decision.min_chance_to_win !== undefined) {
    if (
      !Number.isFinite(decision.min_chance_to_win) ||
      decision.min_chance_to_win < 0.5 ||
      decision.min_chance_to_win > 0.999
    ) {
      error("decision.min_chance_to_win", "must be between 0.5 and 0.999");
    }
  }
  if (decision.min_exposures_per_arm !== undefined) {
    if (
      !Number.isInteger(decision.min_exposures_per_arm) ||
      decision.min_exposures_per_arm < 1
    ) {
      error("decision.min_exposures_per_arm", "must be a whole number, at least 1");
    }
  }
  if (decision.srm_p_value_threshold !== undefined) {
    if (
      !Number.isFinite(decision.srm_p_value_threshold) ||
      decision.srm_p_value_threshold <= 0 ||
      decision.srm_p_value_threshold >= 0.5
    ) {
      error("decision.srm_p_value_threshold", "must be greater than 0 and below 0.5");
    }
  }
  if (decision.max_result_age_seconds !== undefined) {
    if (
      !Number.isFinite(decision.max_result_age_seconds) ||
      decision.max_result_age_seconds <= 0
    ) {
      error("decision.max_result_age_seconds", "must be a positive number of seconds");
    }
  }
  if (decision.guardrail_absolute_tolerance !== undefined) {
    if (
      !Number.isFinite(decision.guardrail_absolute_tolerance) ||
      decision.guardrail_absolute_tolerance <= 0 ||
      decision.guardrail_absolute_tolerance >= 1
    ) {
      error("decision.guardrail_absolute_tolerance", "must be a share between 0 and 1 (0.005 = half a point)");
    }
  }
  if (decision.guardrail_relative_tolerance !== undefined) {
    if (
      !Number.isFinite(decision.guardrail_relative_tolerance) ||
      decision.guardrail_relative_tolerance <= 0
    ) {
      error("decision.guardrail_relative_tolerance", "must be greater than 0 (0.1 = a 10% relative rise)");
    }
  }
  if (decision.target_lift !== undefined) {
    if (!Number.isFinite(decision.target_lift) || decision.target_lift <= 0) {
      error("decision.target_lift", "must be a positive relative lift (0.1 = +10%)");
    }
  }

  // --- code ------------------------------------------------------------
  // Existence is checked in `scanCode`, which knows the repository root; here
  // a path relative to the caller's cwd would be a false positive.

  return findings;
}

function walk(dir: string, files: string[] = [], depth = 0): string[] {
  if (depth > 8) return files;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (["node_modules", "dist", "build", ".git", ".next", "coverage"].includes(entry)) {
      continue;
    }
    const full = path.join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walk(full, files, depth + 1);
    else if (/\.(ts|tsx|js|jsx|py|go|rb|java|kt|swift|dart|php|html)$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Cross-check the protocol against the code that is supposed to emit it.
 *
 * This is a **static source check**, not proof of runtime behaviour: a string
 * in a file is evidence that the identifier exists, not evidence that the code
 * path runs. It catches the failure that matters — an event name that no file
 * mentions at all — before traffic moves, which is earlier than any runtime
 * check could.
 *
 * Comments are stripped first so that a commented-out call or a TODO does not
 * pass the check.
 */
export function scanCode(protocol: Protocol, root: string): Finding[] {
  const findings: Finding[] = [];
  const paths = protocol.code?.paths ?? [];
  if (paths.length === 0) return findings;

  const roots = paths.map((p) => path.resolve(root, p));
  for (const [index, resolved] of roots.entries()) {
    if (!existsSync(resolved)) {
      findings.push({
        level: "error",
        where: `code.paths[${index}]`,
        message: `${paths[index]} does not exist, so the scan proves nothing`,
        hint: "point it at the directory that emits the events",
      });
    }
  }

  const files = roots
    .filter((p) => existsSync(p))
    .flatMap((p) => (statSync(p).isDirectory() ? walk(p) : [p]));

  if (files.length === 0) {
    findings.push({
      level: "warn",
      where: "code.paths",
      message: "no source files found to scan",
      hint: "point code.paths at the directory that emits your events",
    });
    return findings;
  }

  const haystack = files.map((f) => stripComments(readFileSync(f, "utf8"))).join("\n");

  for (const metric of metricsOf(protocol)) {
    if (!haystack.includes(metric.event)) {
      findings.push({
        level: "error",
        where: `metric ${metric.name}`,
        message: `no code emits the event "${metric.event}"`,
        hint: "the metric will stay at zero and the experiment will never conclude",
      });
    }
  }

  if (!haystack.includes(protocol.flag.name)) {
    findings.push({
      level: "error",
      where: "flag",
      message: `no code reads the flag "${protocol.flag.name}"`,
      hint: "the flag exists but nothing renders it, so nobody is exposed",
    });
  }

  if (!/getExperimentFlag|get_experiment_flag|getExperimentFlags/.test(haystack)) {
    findings.push({
      level: "warn",
      where: "flag",
      message: "no exposure-recording call found",
      hint: "plain flag reads do not record exposures; use getExperimentFlag()",
    });
  }

  return findings;
}

/** Remove comments so a disabled call cannot satisfy a check. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1")
    .replace(/^[ \t]*#[^\n]*/gm, "");
}
