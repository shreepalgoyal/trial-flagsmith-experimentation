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
      if (
        typeof variant.allocation !== "number" ||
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
  const metric = protocol.metric;
  if (!metric?.name) error("metric.name", "primary metric is required");
  if (!metric?.event) {
    error("metric.event", "metric needs an event name");
  } else if (!SNAKE.test(metric.event)) {
    error("metric.event", `${metric.event} is not snake_case — event names are case-sensitive`);
  }
  if (metric?.aggregation && !AGGREGATIONS.includes(metric.aggregation)) {
    error("metric.aggregation", `expected one of ${AGGREGATIONS.join(", ")}`);
  }
  if (metric?.direction && !DIRECTIONS.includes(metric.direction)) {
    error("metric.direction", `expected one of ${DIRECTIONS.join(", ")}`);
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
  if (typeof rollout !== "number" || rollout <= 0 || rollout > 100) {
    error("rollout.percentage", "rollout must be between 1 and 100");
  }
  const decision = protocol.decision ?? {};
  if (decision.min_chance_to_win !== undefined) {
    if (decision.min_chance_to_win < 0.5 || decision.min_chance_to_win > 0.999) {
      error("decision.min_chance_to_win", "must be between 0.5 and 0.999");
    }
  }
  if (
    decision.min_exposures_per_arm !== undefined &&
    decision.min_exposures_per_arm < 1
  ) {
    error("decision.min_exposures_per_arm", "must be at least 1");
  }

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
 * This is the check that turns "the experiment recorded nothing" into a
 * build-time error.
 */
export function scanCode(protocol: Protocol, root: string): Finding[] {
  const findings: Finding[] = [];
  const paths = protocol.code?.paths ?? [];
  if (paths.length === 0) return findings;

  const files = paths
    .map((p) => path.resolve(root, p))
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

  const haystack = files.map((f) => readFileSync(f, "utf8")).join("\n");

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
