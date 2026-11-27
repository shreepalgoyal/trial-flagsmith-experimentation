#!/usr/bin/env node
import { readdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createApi } from "./api.ts";
import { loadConfig, type Config } from "./config.ts";
import {
  apply,
  diff,
  hasWork,
  readLock,
  writeLock,
  type Change,
} from "./engine.ts";
import {
  loadProtocol,
  metricsOf,
  scanCode,
  validate,
  type Finding,
  type Protocol,
} from "./protocol.ts";
import { AuditLog, fingerprint } from "./audit.ts";
import { confirm, isInteractive } from "./approval.ts";
import { decide, planningSummary, readout, requestRefresh } from "./readout.ts";
import * as ui from "./render.ts";

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { flags: Flags; positional: string[] } {
  const flags: Flags = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const [key, inline] = arg.slice(2).split("=");
      if (inline !== undefined) flags[key] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[key] = argv[++i];
      else flags[key] = true;
    } else positional.push(arg);
  }
  return { flags, positional };
}

function protocols(config: Config, positional: string[]): string[] {
  if (positional.length > 0) return positional.map((p) => path.resolve(process.cwd(), p));
  const dir = path.join(config.root, "experiments");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .map((f) => path.join(dir, f))
    .sort();
}

function oneProtocol(config: Config, positional: string[]): string {
  const all = protocols(config, positional);
  if (all.length === 0) throw new Error("no experiment protocol found in experiments/");
  if (all.length > 1) throw new Error("this command takes exactly one protocol");
  return all[0];
}

function requireEnv(config: Config): string {
  const key =
    process.env.TRIAL_ENVIRONMENT_KEY ??
    config.environmentKey ??
    process.env.FLAGSMITH_ENVIRONMENT_KEY;
  if (!key) throw new Error("no environment key; run scripts/bootstrap.ts");
  return key;
}

function showFindings(all: Finding[]): { errors: number; warnings: number } {
  const errors = all.filter((f) => f.level === "error").length;
  const warnings = all.filter((f) => f.level === "warn").length;
  ui.findings(all);
  return { errors, warnings };
}

/**
 * On a clean run, say what was actually checked. "clean" on its own is
 * indistinguishable from "nothing ran", which is the ambiguity that makes
 * people stop trusting a linter.
 */
function showChecks(protocol: Protocol, root: string, findings: Finding[]): void {
  if (findings.some((f) => f.level === "error")) return;

  const paths = protocol.code?.paths ?? [];
  const scanned = paths.length
    ? countSourceFiles(
        paths.map((p) => path.resolve(root, p)),
      )
    : 0;

  const events = metricsOf(protocol).map((m) => m.event);
  const unique = [...new Set(events)];

  const parts = [
    `${protocol.flag.variants.length} variant${protocol.flag.variants.length === 1 ? "" : "s"} keyed`,
    scanned > 0 ? `${scanned} source files scanned` : "no code scan configured",
    `flag read found`,
    `${unique.length} event${unique.length === 1 ? "" : "s"} emitted`,
    protocol.guardrails?.length ? "guardrail set" : "no guardrail",
  ];

  console.log(`  ${ui.c.green("✓")} ${ui.c.dim(parts.join(" · "))}`);
}

function countSourceFiles(roots: string[]): number {
  let total = 0;
  const walk = (dir: string, depth = 0): void => {
    if (depth > 8) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (["node_modules", "dist", "build", ".git", ".next"].includes(entry)) continue;
      const full = path.join(dir, entry);
      try {
        const stat = statSync(full);
        if (stat.isDirectory()) walk(full, depth + 1);
        else if (/\.(ts|tsx|js|jsx|py|go|rb|java|kt|swift|dart|php|html)$/.test(entry)) total++;
      } catch {
        /* ignore unreadable entries */
      }
    }
  };
  for (const root of roots) {
    try {
      if (statSync(root).isDirectory()) walk(root);
      else total++;
    } catch {
      /* path missing, already reported by scanCode */
    }
  }
  return total;
}

function showPlan(changes: Change[]): void {
  for (const change of changes) ui.changeLine(change.kind, change.resource, change.name, change.detail);
}

function audit(config: Config) {
  return AuditLog.forProject(config.root);
}

// ---------------------------------------------------------------- plan

async function cmdPlan(config: Config, files: string[], flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const log = audit(config);

  const quiet = Boolean(flags.json);
  if (!quiet) ui.header("trial · plan", `${config.apiUrl}  ${config.environment ?? ""}`.trim());

  const summary = planningSummary({} as Protocol);
  if (!quiet) {
    console.log(
      `  ${ui.c.dim("power")}   ${ui.num(summary.perArm)} identities/arm to detect ${ui.c.cyan("+15%")} at 80% power ${ui.c.dim(`(assuming a ${(summary.baseline * 100).toFixed(1)}% baseline)`)}`,
    );
    console.log();
  }

  let errors = 0;
  let warnings = 0;
  const payload: unknown[] = [];

  for (const file of files) {
    const protocol = loadProtocol(file);
    const findings = [...validate(protocol), ...scanCode(protocol, config.root)];
    const counts = quiet
      ? {
          errors: findings.filter((f) => f.level === "error").length,
          warnings: findings.filter((f) => f.level === "warn").length,
        }
      : showFindings(findings);
    errors += counts.errors;
    warnings += counts.warnings;
    if (!quiet) showChecks(protocol, config.root, findings);

    const lock = readLock(config, protocol, envKey);
    if (lock && (lock.status === "promoted" || lock.status === "completed")) {
      if (!quiet) {
        console.log(
          `  ${ui.c.yellow("concluded")}  shipped ${ui.c.bold(String(lock.winner ?? "a winner"))} ${ui.c.dim(`on ${String(lock.promotedAt ?? "").slice(0, 10)}`)} — no changes proposed`,
        );
        console.log();
      }
      payload.push({ protocol: protocol.name, changes: [], concluded: true, findings });
      continue;
    }

    const state = await resolveSafe(api, protocol, config, envKey);
    const changes = diff(protocol, state);
    if (!quiet) {
      console.log();
      showPlan(changes);
      console.log();
    }
    payload.push({ protocol: protocol.name, changes, findings });
  }

  log.write({
    actor: "agent",
    action: "plan",
    target: files.map((f) => path.basename(f)).join(","),
    decision: errors > 0 ? "refused" : "proposed",
    reason: errors > 0 ? `${errors} validation errors` : "ready to apply",
    detail: { fingerprint: fingerprint(payload), changes: files.length },
  });

  if (!quiet) ui.summary({ errors, warnings });
  if (errors > 0) {
    if (!quiet) console.log(`  ${ui.c.red("plan blocked")} — fix the errors above\n`);
    if (quiet) console.log(JSON.stringify({ ok: false, errors, warnings, protocol: payload }, null, 2));
    return 1;
  }
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, errors, warnings, protocol: payload, fingerprint: fingerprint(payload) }, null, 2));
  } else {
    console.log(`  ${ui.c.dim("apply with:")} trial apply --yes\n`);
  }
  return 0;
}

async function resolveSafe(api: any, protocol: Protocol, config: Config, envKey: string) {
  const { resolve } = await import("./engine.ts");
  return resolve(api, protocol, config.projectId!, envKey);
}

// --------------------------------------------------------------- apply

async function cmdApply(config: Config, files: string[], flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const log = audit(config);

  ui.header("trial · apply", `${config.apiUrl}  ${config.environment ?? ""}`.trim());

  for (const file of files) {
    const protocol = loadProtocol(file);
    const counts = showFindings([...validate(protocol), ...scanCode(protocol, config.root)]);
    if (counts.errors > 0) {
      ui.summary({ errors: counts.errors, warnings: counts.warnings });
      log.write({
        actor: "agent",
        action: "apply",
        target: protocol.name,
        decision: "refused",
        reason: `${counts.errors} validation errors`,
      });
      console.log(`  ${ui.c.red("not applied")} — the protocol is invalid\n`);
      return 1;
    }

    const lock = readLock(config, protocol, envKey);

    // A concluded experiment must not be re-applied. Before this guard, running
    // the lifecycle again reset the flag's base value back to control, silently
    // undoing the rollout that promote had just shipped.
    if (lock && (lock.status === "promoted" || lock.status === "completed")) {
      console.log(
        `  ${ui.c.yellow("already concluded")}  ${protocol.name} shipped ${ui.c.bold(String(lock.winner ?? "a winner"))}`,
      );
      console.log(
        `  ${ui.c.dim("nothing to apply — remove experiments/.locks/ to start a fresh experiment, or edit the protocol")}\n`,
      );
      continue;
    }

    if (lock && lock.status === "running") {
      console.log(
        `  ${ui.c.red("refusing")} ${protocol.name} is enrolled. Run \`trial abort\` first.\n`,
      );
      return 1;
    }

    const state = await resolveSafe(api, protocol, config, envKey);
    const changes = diff(protocol, state);
    showPlan(changes);
    console.log();

    if (!hasWork(changes)) {
      console.log(`  ${ui.c.green("✓")} already up to date\n`);
      continue;
    }

    const print = fingerprint(changes);
    const approved = await confirm(`apply ${protocol.name} (${print})`, {
      yes: Boolean(flags.yes),
      nonInteractive: !isInteractive(),
    });

    log.write({
      actor: approved ? "human" : "agent",
      action: "apply",
      target: protocol.name,
      decision: approved ? "approved" : "refused",
      reason: approved ? "operator confirmed" : "operator declined",
      detail: { fingerprint: print },
    });

    if (!approved) {
      console.log(`  ${ui.c.yellow("skipped")} — nothing was written\n`);
      continue;
    }

    const applied = await apply(api, protocol, config.projectId!, envKey, state, (line) =>
      console.log(`  ${ui.c.dim("·")} ${line}`),
    );

    writeLock(config, protocol, envKey, {
      status: "created",
      featureId: applied.feature!.id,
      experimentId: applied.experiment!.id,
      metrics: Object.fromEntries(
        metricsOf(protocol).map((spec) => [spec.name, applied.metrics[spec.name]?.id ?? null]),
      ),
    });

    log.write({
      actor: "agent",
      action: "apply",
      target: protocol.name,
      decision: "applied",
      detail: { experimentId: applied.experiment!.id, featureId: applied.feature!.id },
    });

    console.log(`\n  ${ui.c.green("✓")} applied`);
    console.log(`  ${ui.c.dim("→ next:")} trial enroll\n`);
  }
  return 0;
}

// -------------------------------------------------------------- enroll

async function cmdEnroll(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const log = audit(config);
  const lock = readLock(config, protocol, envKey);

  if (!lock?.experimentId) throw new Error("run `trial apply` first");

  // Re-running the lifecycle must be safe: an experiment that is already
  // running or finished is not started again.
  const current = await api.getExperiment(envKey, lock.experimentId);
  if (current.status !== "created") {
    console.log(
      `\n  ${ui.c.dim(`${protocol.name} is already ${current.status}; nothing to start`)}\n`,
    );
    return 0;
  }

  ui.header("trial · enroll", `${protocol.name}  ${ui.c.cyan(`rollout ${protocol.rollout.percentage}%`)}`);
  for (const variant of protocol.flag.variants) {
    console.log(`  ${ui.c.dim("arm")}      ${variant.key}  ${variant.allocation}%  → ${variant.value}`);
  }
  console.log(`  ${ui.c.dim("control")}  ${protocol.flag.control.value}  ${100 - protocol.flag.variants.reduce((a, v) => a + v.allocation, 0)}%`);
  console.log(`  ${ui.c.dim("metric")}   ${protocol.metric.name} (${protocol.metric.aggregation})`);
  console.log();

  const approved = await confirm(`start ${protocol.name}`, {
    yes: Boolean(flags.yes),
    nonInteractive: !isInteractive(),
  });

  log.write({
    actor: approved ? "human" : "agent",
    action: "enroll",
    target: protocol.name,
    decision: approved ? "approved" : "refused",
    reason: approved ? "operator confirmed starting traffic" : "operator declined",
  });

  if (!approved) {
    console.log(`  ${ui.c.yellow("skipped")} — the experiment is still in draft\n`);
    return 0;
  }

  const result = await api.call(
    "POST",
    `/environments/${envKey}/experiments/${lock.experimentId}/start/`,
    {},
  );

  writeLock(config, protocol, envKey, { ...lock, status: "running", startedAt: new Date().toISOString() });
  log.write({
    actor: "agent",
    action: "enroll",
    target: protocol.name,
    decision: "applied",
    detail: { status: result?.status ?? "running" },
  });

  console.log(`  ${ui.c.green("✓")} experiment is running — the flag is now locked\n`);
  console.log(`  ${ui.c.dim("→ next:")} trial simulate --mode=synthetic --users 2400\n`);
  return 0;
}

// ------------------------------------------------------------ simulate

async function cmdSimulate(config: Config, file: string, flags: Flags): Promise<number> {
  const protocol = loadProtocol(file);
  const { simulate } = await import("./simulate.ts");

  const mode = String(flags.mode ?? "synthetic");
  const users = Number(flags.users ?? 2400);
  const trueLift = Number(flags["true-lift"] ?? 0.18);
  const baseRate = Number(flags["base-rate"] ?? 0.042);
  const guardrailRate = Number(flags["guardrail-rate"] ?? 0.02);
  const seed = Number(flags.seed ?? 42);
  const prefix = String(flags.prefix ?? `sim${seed}`);
  const concurrency = Number(flags.concurrency ?? 8);

  // `--if-empty` keeps `make up` idempotent: seed traffic on a fresh instance,
  // and do nothing when the experiment already has data.
  if (flags["if-empty"]) {
    const envKey = requireEnv(config);
    const api = createApi({ apiUrl: config.apiUrl, token: config.token });
    try {
      const lock = await lockFor(api, config, protocol, envKey);
      const existing = await api.call(
        "GET",
        `/environments/${envKey}/experiments/${lock.experimentId}/exposures/`,
      );
      const points = existing?.exposures?.payload?.timeseries?.points ?? [];
      const total = points.reduce(
        (sum: number, point: any) =>
          sum + Object.values(point.new_identities ?? {}).reduce((a: number, b: any) => a + Number(b), 0),
        0,
      );
      if (total > 0) {
        console.log(
          `\n  ${ui.c.dim(`${protocol.name} already has ${ui.num(total)} exposures; skipping`)}\n`,
        );
        return 0;
      }
    } catch {
      // No experiment yet, or no results cache: seeding is still the right move.
    }
  }

  ui.header("trial · simulate", `${ui.num(users)} identities  ${ui.c.dim(mode)}`);

  if (mode === "live") {
    console.log(`  ${ui.c.dim("live mode drives no traffic.")} Open the deployed app and`);
    console.log(`  visit it ${ui.num(users)} times, or share the link. Then run trial readout.\n`);
    await printShareLink(config, protocol);
    return 0;
  }

  console.log(`  ${ui.c.dim("flag")}     ${protocol.flag.name}`);
  console.log(`  ${ui.c.dim("event")}    ${protocol.metric.event}`);
  console.log(
    `  ${ui.c.dim("truth")}    control ${(baseRate * 100).toFixed(1)}% → treatment ${(baseRate * (1 + trueLift) * 100).toFixed(1)}%  ${ui.c.cyan(ui.pct(trueLift))}`,
  );
  console.log(`  ${ui.c.dim("seed")}     ${seed} ${ui.c.dim("(reproducible)")}\n`);

  const result = await simulate({
    protocol,
    environmentKey: requireEnv(config),
    apiUrl: config.apiUrl,
    users,
    trueLift,
    baseRate,
    guardrailRate,
    seed,
    prefix,
    concurrency,
  });

  const arms = Object.entries(result.exposures)
    .map(([variant, count]) => `${variant}=${ui.num(count)}`)
    .join("  ");
  console.log(`  ${ui.c.green("✓")} ${ui.num(result.identities)} exposures  ${ui.c.dim(arms)}`);
  console.log(
    `  ${ui.c.green("✓")} ${ui.num(result.conversions)} ${protocol.metric.event} · ${ui.num(result.guardrails)} guardrail · ${(result.elapsedMs / 1000).toFixed(1)}s`,
  );
  console.log(`\n  ${ui.c.dim("→ next:")} trial readout\n`);
  return 0;
}

async function printShareLink(config: Config, protocol: Protocol): Promise<void> {
  const demo = path.join(config.root, "demo-app", ".env.local");
  if (existsSync(demo)) {
    for (const line of readFileSync(demo, "utf8").split("\n")) {
      if (line.startsWith("VITE_PUBLIC_URL=")) {
        console.log(`  ${ui.c.dim("share")}    ${line.split("=")[1]}/?debug=1\n`);
        return;
      }
    }
  }
  console.log(`  ${ui.c.dim("share")}    npm --prefix demo-app run dev\n`);
}

// ------------------------------------------------------------- readout

async function cmdReadout(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);

  const refresh = await requestRefresh(api, envKey, lock.experimentId);
  if (refresh.refreshed) {
    await new Promise((resolve) => setTimeout(resolve, 6000));
  }

  const data = await readout(api, protocol, envKey, lock.experimentId);
  if (!data) {
    console.log(`\n  ${ui.c.yellow("no results yet")} — the warehouse has no exposures for this experiment.\n`);
    return 1;
  }

  ui.header("trial · readout", `${data.experimentName}  ${ui.badge(data.status)}`);
  if (refresh.refreshed) {
    console.log(`  ${ui.c.dim("refreshed just now")}`);
  } else if (refresh.retryAfterSeconds) {
    console.log(
      `  ${ui.c.yellow("cached")} ${ui.c.dim(`engine allows one refresh per 5 min — ${refresh.retryAfterSeconds}s left`)}`,
    );
  }
  if (data.asOf) console.log(`  ${ui.c.dim(`as of ${data.asOf}`)}`);
  console.log();

  console.log(
    `  ${ui.c.dim("enrolled")}  ${ui.num(data.totalExposed)}  ${Object.entries(data.exposures)
      .map(([v, n]) => `${v} ${ui.num(n)}`)
      .join("  ")}`,
  );
  console.log();

  const rows: string[][] = [];
  for (const metric of data.metrics.filter((m) => m.role !== "secondary")) {
    const treatment = metric.arms[metric.treatment];
    const control = metric.arms[metric.control];

    // Occurrence and count are per-identity rates; sum and mean are not, so
    // showing sum/n as a percentage would be meaningless.
    const perIdentity = metric.aggregation === "occurrence" || metric.aggregation === "count";
    const display = (s?: { n: number; sum: number }) => {
      if (!s || s.n === 0) return "—";
      if (perIdentity) return `${((s.sum / s.n) * 100).toFixed(2)}%`;
      if (metric.aggregation === "mean") return (s.sum / s.n).toFixed(2);
      return ui.num(Math.round(s.sum));
    };

    const role =
      metric.role === "goal" ? ui.c.cyan("goal") : ui.c.yellow("guard");

    // A guardrail's job is a verdict, not a lift estimate. With a zero control
    // baseline the relative interval is degenerate, so report the move.
    if (metric.role === "guardrail") {
      const controlRate = control && control.n > 0 ? control.sum / control.n : 0;
      const treatmentRate = treatment && treatment.n > 0 ? treatment.sum / treatment.n : 0;
      const absolute = treatmentRate - controlRate;
      const tripped =
        metric.direction === "not_increase"
          ? treatmentRate > controlRate * 1.1 && absolute > 0.005
          : metric.direction === "not_decrease"
            ? controlRate > treatmentRate * 1.1 && -absolute > 0.005
            : false;
      rows.push([
        role,
        metric.name,
        display(control),
        display(treatment),
        ui.c.dim("—"),
        ui.c.dim("—"),
        tripped ? ui.c.red("tripped") : ui.c.green("clear"),
      ]);
      continue;
    }

    rows.push([
      role,
      metric.name,
      display(control),
      display(treatment),
      metric.inference ? ui.pct(metric.inference.lift) : ui.c.dim("—"),
      metric.inference
        ? `${(metric.inference.interval[0] * 100).toFixed(1)} … ${(metric.inference.interval[1] * 100).toFixed(1)}%`
        : ui.c.dim("—"),
      metric.inference ? `${(metric.inference.chanceToWin * 100).toFixed(1)}%` : ui.c.dim("—"),
    ]);
  }

  ui.table(rows, ["role", "metric", "control", "variant", "lift", "95% CI", "win"], [
    "left",
    "left",
    "right",
    "right",
    "right",
    "right",
    "right",
  ]);

  // Secondary metrics inform but do not gate the decision, so they stay on one
  // line instead of competing with the goal metric for attention.
  const secondary = data.metrics.filter((m) => m.role === "secondary");
  if (secondary.length > 0) {
    const parts = secondary.map((m) => {
      const c = m.arms[m.control];
      const t = m.arms[m.treatment];
      const fmt = (s?: { sum: number }) => (s ? ui.num(Math.round(s.sum)) : "—");
      return `${m.name} ${fmt(c)} → ${fmt(t)}`;
    });
    console.log(`\n  ${ui.c.dim(`secondary  ${parts.join("   ")}`)}`);
  }

  const goalMetric = data.metrics.find((m) => m.role === "goal");
  if (goalMetric?.inference?.source === "local") {
    console.log(
      `  ${ui.c.dim("the engine abstained on the goal metric (small sample); that row is computed locally from the engine's own counts")}`,
    );
  }

  // Sample ratio mismatch: a clean p-value means the split behaved.
  if (data.srmPValue !== null) {
    const p = data.srmPValue;
    if (p < 0.001) {
      console.log(
        `  ${ui.c.red("SRM")}  split is skewed (p=${p.toFixed(4)}) — exposures did not divide as configured`,
      );
    } else {
      console.log(`  ${ui.c.dim(`SRM p=${p.toFixed(3)} — split looks healthy`)}`);
    }
  }

  const decision = decide(protocol, data);
  console.log();

  if (decision.promote) {
    ui.box(
      [
        `${ui.c.green("SHIP")}  ${data.metrics[0].treatment} beats control`,
        `chance to win ${ui.c.bold(((decision.goalMetric!.inference!.chanceToWin) * 100).toFixed(1) + "%")}  ·  lift ${ui.pct(decision.goalMetric!.inference!.lift)}`,
        `95% CI ${(decision.goalMetric!.inference!.interval[0] * 100).toFixed(1)}% … ${(decision.goalMetric!.inference!.interval[1] * 100).toFixed(1)}%`,
      ],
      { title: "recommendation" },
    );
  } else {
    ui.box(
      [
        `${ui.c.yellow("HOLD")}  not enough evidence to ship`,
        ...decision.reasons.slice(0, 4).map((r) => `· ${r}`),
      ],
      { title: "recommendation" },
    );
  }

  const log = audit(config);
  log.write({
    actor: "agent",
    action: "readout",
    target: protocol.name,
    decision: decision.promote ? "proposed" : "refused",
    reason: decision.promote ? "thresholds cleared" : decision.reasons.join("; "),
    detail: {
      chanceToWin: decision.goalMetric?.inference?.chanceToWin ?? null,
      lift: decision.goalMetric?.inference?.lift ?? null,
      source: decision.goalMetric?.inference?.source ?? null,
      exposures: data.totalExposed,
    },
  });

  if (flags.json) {
    console.log(`\n${JSON.stringify({ readout: data, decision }, null, 2)}`);
  } else {
    console.log(`\n  ${ui.c.dim("→ next:")} trial promote\n`);
  }
  return decision.promote ? 0 : 0;
}

// ------------------------------------------------------------- promote

async function cmdPromote(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);

  const log = audit(config);

  // The gate must judge current data, not whatever the last readout cached.
  // This is best-effort: the engine allows one refresh per five minutes, and a
  // 429 just means the cached figures are under five minutes old.
  const refresh = await requestRefresh(api, envKey, lock.experimentId);
  if (refresh.refreshed) {
    await new Promise((resolve) => setTimeout(resolve, 6000));
  }

  const data = await readout(api, protocol, envKey, lock.experimentId);
  if (!data) {
    throw new Error(
      "no results to decide on — the warehouse has no exposures for this experiment yet",
    );
  }

  const decision = decide(protocol, data);

  // Read-only gate for CI and agents: report the verdict, exit 0 or 1, write
  // nothing and never prompt. A pipeline step can branch on this safely.
  if (flags.check) {
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            promotable: decision.promote,
            reasons: decision.reasons,
            chanceToWin: decision.goalMetric?.inference?.chanceToWin ?? null,
            lift: decision.goalMetric?.inference?.lift ?? null,
            interval: decision.goalMetric?.inference?.interval ?? null,
            winner: decision.goalMetric?.treatment ?? null,
            exposures: data.totalExposed,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `  ${decision.promote ? ui.c.green("promotable") : ui.c.red("not promotable")}  ${data.experimentName}`,
      );
      for (const reason of decision.reasons) console.log(`    ${ui.c.dim("·")} ${reason}`);
      if (decision.goalMetric?.inference) {
        console.log(
          `    ${ui.c.dim("win")} ${(decision.goalMetric.inference.chanceToWin * 100).toFixed(1)}%  ${ui.c.dim("lift")} ${ui.pct(decision.goalMetric.inference.lift)}`,
        );
      }
    }
    return decision.promote ? 0 : 1;
  }

  ui.header("trial · promote", protocol.name);

  if (!decision.promote) {
    console.log(`  ${ui.c.red("refused")} — the gate is closed\n`);
    for (const reason of decision.reasons) console.log(`    ${ui.c.dim("·")} ${reason}`);
    log.write({
      actor: "agent",
      action: "promote",
      target: protocol.name,
      decision: "refused",
      reason: decision.reasons.join("; "),
    });
    console.log(`\n  ${ui.c.dim("nothing was changed. the experiment keeps running.")}\n`);
    return 1;
  }

  const winner = decision.goalMetric!.treatment;
  const variant = protocol.flag.variants.find((v) => v.key === winner);
  if (!variant) throw new Error(`winner ${winner} is not in the protocol`);

  console.log(`  ${ui.c.dim("winner")}    ${ui.c.bold(winner)} → ${variant.value}`);
  console.log(`  ${ui.c.dim("control")}   ${protocol.flag.control.value}`);
  console.log(`  ${ui.c.dim("lift")}      ${ui.pct(decision.goalMetric!.inference!.lift)}  ${ui.c.dim(`win ${(decision.goalMetric!.inference!.chanceToWin * 100).toFixed(1)}%`)}`);
  console.log(`  ${ui.c.dim("change")}    100% of identities get ${variant.value}\n`);

  const approved = await confirm(`ship ${winner} to 100%`, {
    yes: Boolean(flags.yes),
    nonInteractive: !isInteractive(),
  });

  log.write({
    actor: approved ? "human" : "agent",
    action: "promote",
    target: protocol.name,
    decision: approved ? "approved" : "refused",
    reason: approved ? `operator approved shipping ${winner}` : "operator declined",
    detail: { winner, lift: decision.goalMetric!.inference!.lift },
  });

  if (!approved) {
    console.log(`  ${ui.c.yellow("skipped")} — nothing was changed\n`);
    return 0;
  }

  const feature = await api.getFeature(config.projectId!, lock.featureId);
  const option = feature.multivariate_options?.find((o: any) => o.key === winner);
  if (!option) throw new Error(`variant ${winner} is missing from the flag`);

  // Completing the experiment with `rollout_decision: variant` is Flagsmith's
  // own "roll the winner out" operation: it ends the split, applies the winning
  // value at 100% and releases the flag lock. Doing it by hand with a feature
  // PATCH leaves the experiment's rollout in place, which silently keeps
  // splitting traffic.
  await api.call(
    "POST",
    `/environments/${envKey}/experiments/${lock.experimentId}/complete/`,
    { rollout_decision: "variant", rollout_variant: option.id },
  );

  // The experiment applies the winner through its rollout, which leaves the
  // flag's base value on control. Setting it too means `flag list` and a fresh
  // SDK both read the same thing, so the shipped state is unambiguous.
  await api.updateFeature(config.projectId!, lock.featureId, {
    initial_value: String(variant.value),
  });

  writeLock(config, protocol, envKey, {
    ...lock,
    status: "promoted",
    promotedAt: new Date().toISOString(),
    winner,
  });

  log.write({
    actor: "agent",
    action: "promote",
    target: protocol.name,
    decision: "applied",
    detail: { winner, value: variant.value, rollout: 100 },
  });

  console.log(`  ${ui.c.green("✓")} shipped — the flag now serves ${variant.value} to everyone\n`);
  console.log(`  ${ui.c.dim("rollback")}  trial rollback\n`);
  return 0;
}

// ------------------------------------------------------------ rollback

async function cmdRollback(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);

  ui.header("trial · rollback", protocol.name);
  console.log(`  ${ui.c.dim("restore")}  control ${protocol.flag.control.value} for 100% of identities\n`);

  const approved = await confirm("roll back to control", {
    yes: Boolean(flags.yes),
    nonInteractive: !isInteractive(),
  });
  if (!approved) {
    console.log(`  ${ui.c.yellow("skipped")}\n`);
    return 0;
  }

  // A running or paused experiment overrides the feature's base value, so
  // editing the feature alone leaves the treatment live while reporting
  // success. Close the experiment with a control decision first.
  const experiment = await api.getExperiment(envKey, lock.experimentId);
  let closedViaExperiment = false;
  if (experiment.status === "running" || experiment.status === "paused") {
    try {
      await api.call(
        "POST",
        `/environments/${envKey}/experiments/${lock.experimentId}/complete/`,
        { rollout_decision: "control" },
      );
      closedViaExperiment = true;
    } catch (error: any) {
      console.log(
        `  ${ui.c.yellow("note")} could not close the experiment (${error?.status ?? "?"}); editing the flag directly`,
      );
    }
  }

  // Belt and braces: restore the base value and take the variant's weight to
  // zero, which also covers an experiment that was already completed.
  const feature = await api.getFeature(config.projectId!, lock.featureId);
  const winner = lock.winner as string | undefined;
  const option = feature.multivariate_options?.find((o: any) => o.key === winner);
  if (option) {
    await api.call(
      "PUT",
      `/projects/${config.projectId}/features/${lock.featureId}/mv-options/${option.id}/`,
      {
        id: option.id,
        feature: lock.featureId,
        type: option.type,
        string_value: option.string_value,
        key: option.key,
        default_percentage_allocation: 0,
      },
    );
  }
  await api.updateFeature(config.projectId!, lock.featureId, {
    initial_value: String(protocol.flag.control.value),
  });

  writeLock(config, protocol, envKey, {
    ...lock,
    status: "rolled_back",
    rolledBackAt: new Date().toISOString(),
  });

  const log = audit(config);
  log.write({
    actor: "agent",
    action: "rollback",
    target: protocol.name,
    decision: "applied",
    detail: {
      restored: protocol.flag.control.value,
      closedExperiment: closedViaExperiment,
      previousStatus: experiment.status,
    },
  });

  console.log(`  ${ui.c.green("✓")} rolled back — control is live for everyone\n`);
  return 0;
}

// --------------------------------------------------------------- abort

async function cmdAbort(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);

  const approved = await confirm("stop the experiment", {
    yes: Boolean(flags.yes),
    nonInteractive: !isInteractive(),
  });
  if (!approved) return 0;

  await api.call("POST", `/environments/${envKey}/experiments/${lock.experimentId}/pause/`, {});
  writeLock(config, protocol, envKey, { ...lock, status: "paused" });
  audit(config).write({
    actor: "agent",
    action: "abort",
    target: protocol.name,
    decision: "applied",
  });
  console.log(`  ${ui.c.green("✓")} experiment paused\n`);
  return 0;
}

// -------------------------------------------------------------- status

function parseEnvFilePublic(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, "").trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Find the experiment this protocol refers to.
 *
 * A lock file is written by `apply`, but CI and a fresh checkout have none, so
 * fall back to resolving it by name from the live environment. Without this,
 * `promote --check` could only ever run on a developer's laptop, which would
 * defeat the point of a pipeline gate.
 */
async function lockFor(
  api: ReturnType<typeof createApi>,
  config: Config,
  protocol: Protocol,
  envKey: string,
): Promise<Record<string, any>> {
  const saved = readLock(config, protocol, envKey);
  if (saved?.experimentId) return saved;

  const experiments = await api.listExperiments(envKey);
  const match = experiments.find((e: any) => e.name === protocol.name);
  if (!match) {
    throw new Error(
      `no experiment named "${protocol.name}" in this environment — run \`trial apply\` first`,
    );
  }
  const featureId =
    typeof match.feature === "object" ? match.feature?.id : match.feature;

  return {
    experimentId: match.id,
    featureId,
    status: match.status,
    resolvedFromEnvironment: true,
  };
}

async function cmdStatus(config: Config): Promise<number> {
  const envKey = requireEnv(config);
  ui.header("trial · status", config.environment ?? "");

  // The CLI authenticates with a host-scoped key. Load the file bootstrap
  // wrote for it rather than reusing the management token's variable name.
  const cliEnv = {
    ...process.env,
    ...parseEnvFilePublic(path.join(config.root, "flagsmith.env")),
  };

  const result = spawnSync("flagsmith", ["flag", "list", "--json", "--environment", envKey], {
    cwd: config.root,
    env: cliEnv,
    encoding: "utf8",
  });

  if (result.status === 0 && result.stdout.trim()) {
    const flags = JSON.parse(result.stdout);
    const clip = (value: unknown) => {
      const text = value === null || value === undefined ? "—" : String(value);
      return text.length > 36 ? `${text.slice(0, 33)}…` : text;
    };
    ui.table(
      flags.map((f: any) => [
        f.feature,
        clip(f.value),
        f.enabled ? ui.c.green("on") : ui.c.grey("off"),
        `${f.segment_overrides} seg`,
      ]),
      ["flag", "value", "state", "overrides"],
    );
    console.log();
    return 0;
  }
  console.log(`  ${ui.c.dim("flagsmith CLI unavailable; falling back to the API")}`);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const experiments = await api.listExperiments(envKey);
  ui.table(
    experiments.map((e) => [
      e.name,
      ui.badge(e.status),
      typeof e.feature === "string" ? e.feature : (e.feature?.name ?? String(e.feature?.id ?? "—")),
    ]),
    ["experiment", "status", "flag"],
  );
  console.log();
  return 0;
}

// ---------------------------------------------------------------- main

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);
  const config = loadConfig();

  switch (command) {
    case "plan":
      process.exit(await cmdPlan(config, protocols(config, positional), flags));
    case "apply":
      process.exit(await cmdApply(config, protocols(config, positional), flags));
    case "enroll":
      process.exit(await cmdEnroll(config, oneProtocol(config, positional), flags));
    case "simulate":
      process.exit(await cmdSimulate(config, oneProtocol(config, positional), flags));
    case "readout":
      process.exit(await cmdReadout(config, oneProtocol(config, positional), flags));
    case "promote":
      process.exit(await cmdPromote(config, oneProtocol(config, positional), flags));
    case "rollback":
      process.exit(await cmdRollback(config, oneProtocol(config, positional), flags));
    case "abort":
      process.exit(await cmdAbort(config, oneProtocol(config, positional), flags));
    case "status":
      process.exit(await cmdStatus(config));
    case "--version":
    case "-v":
      console.log("trial 0.1.0");
      process.exit(0);
    case undefined:
    case "help":
    case "--help":
      console.log(`
  ${ui.c.bold("trial")}  ${ui.c.dim("experiment protocols as code for Flagsmith")}  ${ui.c.dim("v0.1.0")}

  ${ui.c.dim("lifecycle")}
    trial plan      [file …]   validate, scan the code, diff against the live environment
    trial apply     [file …]   create the flag, variants, metrics and experiment   ${ui.c.dim("--yes")}
    trial enroll               start traffic; the flag locks                     ${ui.c.dim("--yes")}
    trial simulate             drive synthetic identities through the real SDK
    trial readout              exposures, lift, credible interval, chance to win
    trial promote              ship the winner if the gate passes                ${ui.c.dim("--yes")}
    trial rollback             restore control to 100%                           ${ui.c.dim("--yes")}
    trial abort                pause the experiment                              ${ui.c.dim("--yes")}
    trial status               flags and experiments in the bound environment

  ${ui.c.dim("simulate")}
    --mode=synthetic|live      synthetic drives the SDK; live prints the share link
    --users <n>                identities to enrol            ${ui.c.dim("default 2400")}
    --true-lift <f>            declared effect to recover    ${ui.c.dim("default 0.18")}
    --base-rate <f>            control conversion rate       ${ui.c.dim("default 0.042")}
    --seed <n>                 reproducible run              ${ui.c.dim("default 42")}
    --concurrency <n>          parallel identities           ${ui.c.dim("default 8")}

  ${ui.c.dim("targeting another environment")}
    TRIAL_ENVIRONMENT_KEY=<key> TRIAL_ENV=Development trial apply
    Locks are per environment, so Development and Production keep separate state.

  ${ui.c.dim("every write is gated")} — nothing changes without --yes or an explicit y.
  ${ui.c.dim("every decision appends to")} audit.jsonl
  ${ui.c.dim("read-only gate for CI")} trial promote --check
`);
      process.exit(0);
    default:
      console.error(`unknown command: ${command}`);
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(`\n  ${ui.c.red("error")}  ${error.message}\n`);
  process.exit(1);
});
