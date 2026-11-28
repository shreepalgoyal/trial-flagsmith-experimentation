#!/usr/bin/env node
import { readdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createApi } from "./api.ts";
import { loadConfig, type Config } from "./config.ts";
import {
  apply,
  approvalRecord,
  diff,
  hasWork,
  hashProtocol,
  protocolDrift,
  readApproval,
  readLock,
  writeApproval,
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

/**
 * Flags that never take a value.
 *
 * Without this list every `--flag` swallows the next word, so the natural
 * `trial promote --check experiments/foo.yaml` reads the path as the value of
 * `--check`. Positional arguments then hold nothing, `protocols()` falls back
 * to "every file in experiments/", and the gate answers about a different
 * protocol than the caller named — while exiting 0. That is the exact class of
 * silent failure this tool exists to catch, so the list is explicit and a test
 * pins it.
 */
const BOOLEAN_FLAGS = new Set(["check", "json", "yes"]);

function parseArgs(argv: string[]): { flags: Flags; positional: string[] } {
  const flags: Flags = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const [key, inline] = arg.slice(2).split("=");
      if (inline !== undefined) flags[key] = inline;
      else if (BOOLEAN_FLAGS.has(key)) flags[key] = true;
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

/**
 * The YAML that was approved is the YAML that must run.
 *
 * Every lifecycle command calls this before it touches the instance. A changed
 * file means the approval no longer describes what would happen, so the safe
 * move is to stop and say so rather than to guess.
 *
 * Crucially, a *missing* approval is also a stop. Skipping the check when no
 * record exists would mean a fresh CI checkout — the place where a modified
 * YAML is most likely to arrive unannounced — silently gets no check at all.
 */
function requireUnchanged(
  config: Config,
  protocol: Protocol,
  envKey: string,
  lock: Record<string, any> | null,
): void {
  const { record, source } = approvalRecord(config, protocol, envKey, lock);

  if (!record) {
    throw new Error(
      `${protocol.name} has no approval record for this environment, so the file on disk cannot be\n` +
        `  shown to be the file that was approved.\n` +
        `  Run \`trial apply --yes\` and commit experiments/approvals/, or restore the approved version.`,
    );
  }

  const drift = protocolDrift(protocol, record);
  if (drift) {
    throw new Error(
      `${drift}\n` +
        `  the approval was granted for the file as it was (record: ${source}). Restore it, or run\n` +
        `  \`trial apply\` again so the change is reviewed before any traffic moves.`,
    );
  }
}

/** `plan` reports drift instead of throwing: it is the review step. */
function describeDrift(
  config: Config,
  protocol: Protocol,
  envKey: string,
  lock: Record<string, any> | null,
): string | null {
  const { record, source } = approvalRecord(config, protocol, envKey, lock);
  if (!record) return "no approval record — this protocol has not been approved in this environment";
  const drift = protocolDrift(protocol, record);
  if (!drift) return null;
  return `${drift} (record: ${source})`;
}

// ---------------------------------------------------------------- plan

async function cmdPlan(config: Config, files: string[], flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });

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
    const drift = describeDrift(config, protocol, envKey, lock);
    if (drift && !quiet) {
      console.log(`  ${ui.c.red("protocol changed")}  ${ui.c.dim(drift)}`);
      console.log(
        `  ${ui.c.dim("the approved file is not this file — re-approve it before any write")}\n`,
      );
    }
    if (lock && (lock.status === "promoted" || lock.status === "completed")) {
      if (!quiet) {
        console.log(
          `  ${ui.c.yellow("concluded")}  shipped ${ui.c.bold(String(lock.winner ?? "a winner"))} ${ui.c.dim(`on ${String(lock.promotedAt ?? "").slice(0, 10)}`)} — no changes proposed`,
        );
        console.log();
      }
      payload.push({ protocol: protocol.name, changes: [], concluded: true, findings, drift });
      continue;
    }

    const state = await resolveSafe(api, protocol, config, envKey);
    const changes = diff(protocol, state);
    if (!quiet) {
      console.log();
      showPlan(changes);
      console.log();
    }
    payload.push({ protocol: protocol.name, changes, findings, drift });
  }

  // `plan` is read-only, including locally: it does not append to the audit
  // trail, so a CI run leaves the workspace untouched.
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

    // `apply` is where an approval is granted, so a changed file is allowed
    // here — that is the re-approval path. What is not allowed is rewriting the
    // protocol underneath an experiment that is already collecting traffic.
    if (lock?.status === "running") {
      const { record } = approvalRecord(config, protocol, envKey, lock);
      const drift = record ? protocolDrift(protocol, record) : null;
      if (drift) {
        throw new Error(
          `${drift}\n` +
            `  ${protocol.name} is enrolled and collecting traffic. Run \`trial abort\` before changing it.`,
        );
      }
    }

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
      // Nothing to change on the instance. That is *not* the same as "this file
      // is approved", and conflating the two is how a changed protocol would
      // slip through: an edit that only touches a threshold, a guardrail or the
      // hypothesis produces an empty live diff, so a helpful auto-refresh would
      // re-approve it with nobody looking.
      //
      // So `apply` refuses here and points at `trial approve`, which is the one
      // command whose whole job is to record a decision, and which prompts.
      const existing = approvalRecord(config, protocol, envKey, lock);
      const drift = existing.record ? protocolDrift(protocol, existing.record) : null;

      if (!existing.record) {
        log.write({
          actor: "agent",
          action: "apply",
          target: protocol.name,
          decision: "refused",
          reason: "live resources match the file, but there is no approval record",
        });
        console.log(`  ${ui.c.red("not approved")}  ${protocol.name}`);
        console.log(
          `  ${ui.c.dim("·")} the live resources already match this file, so apply would write nothing —`,
        );
        console.log(
          `  ${ui.c.dim("·")} but no approval record exists, so the file cannot be shown to be approved.`,
        );
        console.log(
          `  ${ui.c.dim("→")} run \`trial approve ${file}\` (it prompts), then commit experiments/approvals/\n`,
        );
        return 1;
      }

      if (drift) {
        log.write({
          actor: "agent",
          action: "apply",
          target: protocol.name,
          decision: "refused",
          reason: `file changed since approval and the live instance already matches the new file: ${drift}`,
        });
        console.log(`  ${ui.c.red("not approved")}  ${drift}`);
        console.log(
          `  ${ui.c.dim("·")} the live resources already match the new file, so apply would write nothing —`,
        );
        console.log(
          `  ${ui.c.dim("·")} and the change would be approved silently if it did. Refusing instead.`,
        );
        console.log(
          `  ${ui.c.dim("→")} restore the approved file, or run \`trial approve ${file}\` to accept the change\n`,
        );
        return 1;
      }

      console.log(`  ${ui.c.green("✓")} already up to date\n`);
      continue;
    }

    const print = fingerprint(changes);

    // If a record exists and the file no longer matches it, say so *before* the
    // prompt. Applying is the re-approval path, but the person saying yes has to
    // know they are approving a change to the protocol, not just a resource
    // update — the live diff alone does not show a lowered threshold or a
    // removed guardrail.
    const previous = approvalRecord(config, protocol, envKey, lock);
    const pendingDrift = previous.record ? protocolDrift(protocol, previous.record) : null;
    if (pendingDrift) {
      console.log(`  ${ui.c.yellow("changed")}  ${pendingDrift}`);
      console.log(
        `  ${ui.c.dim("·")} you are re-approving the file as it is now, not the version that was approved\n`,
      );
    } else if (!previous.record) {
      console.log(`  ${ui.c.yellow("new")}  no approval record yet — this apply creates one\n`);
    }

    const approved = await confirm(`apply ${protocol.name} (${print})`, {
      yes: Boolean(flags.yes),
      nonInteractive: !isInteractive(),
    });

    log.write({
      actor: approved ? "human" : "agent",
      action: "apply",
      target: protocol.name,
      decision: approved ? "approved" : "refused",
      reason: approved
        ? pendingDrift
          ? `operator confirmed a protocol that changed since approval: ${pendingDrift}`
          : "operator confirmed"
        : "operator declined",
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

    // The committed record of what was approved. This is what a fresh checkout
    // checks the YAML against, so it is written here — at the moment a human
    // said yes — and belongs in version control with the protocol.
    writeApproval(config, protocol, envKey, {
      experimentId: applied.experiment!.id,
      featureId: applied.feature!.id,
      approvedBy: approver(),
      approvedVia: flags.yes ? "trial apply --yes" : "trial apply",
    });

    log.write({
      actor: "agent",
      action: "apply",
      target: protocol.name,
      decision: "applied",
      detail: { experimentId: applied.experiment!.id, featureId: applied.feature!.id },
    });

    console.log(`\n  ${ui.c.green("✓")} applied`);
    console.log(
      `  ${ui.c.dim("commit")}  experiments/approvals/${protocol.name}.${envKey}.json`,
    );
    console.log(`  ${ui.c.dim("→ next:")} trial enroll\n`);
  }
  return 0;
}

// -------------------------------------------------------------- approve

/** Self-reported, and only as trustworthy as the machine. The commit author is the real attribution. */
function approver(): string {
  return process.env.GIT_AUTHOR_NAME || process.env.USER || process.env.LOGNAME || "unknown";
}

/**
 * Record that a human accepted the file as it stands.
 *
 * This is the only command whose purpose is to write an approval record, and it
 * exists so that `apply` never has to guess. It refuses when the live instance
 * does not match the file — that is what `apply` is for — and it refuses to
 * re-approve a changed file underneath a running experiment.
 */
async function cmdApprove(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const protocol = loadProtocol(file);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const log = audit(config);
  const lock = await lockFor(api, config, protocol, envKey);

  // No `--json`: this is a decision, and the output is for the person making it.
  ui.header("trial · approve", `${protocol.name}  ${config.environment ?? envKey}`);

  const counts = showFindings([...validate(protocol), ...scanCode(protocol, config.root)]);
  if (counts.errors > 0) {
    ui.summary({ errors: counts.errors, warnings: counts.warnings });
    log.write({
      actor: "agent",
      action: "approve",
      target: protocol.name,
      decision: "refused",
      reason: `${counts.errors} validation errors`,
    });
    console.log(`  ${ui.c.red("not approved")} — the protocol is invalid\n`);
    return 1;
  }

  const state = await resolveSafe(api, protocol, config, envKey);
  const changes = diff(protocol, state);
  if (hasWork(changes)) {
    showPlan(changes);
    console.log(
      `\n  ${ui.c.red("not approved")} — the live instance does not match this file\n` +
        `  ${ui.c.dim("·")} approving it would claim a state that does not exist. Run \`trial apply\` first.\n`,
    );
    log.write({
      actor: "agent",
      action: "approve",
      target: protocol.name,
      decision: "refused",
      reason: "live instance does not match the protocol",
    });
    return 1;
  }

  const existing = approvalRecord(config, protocol, envKey, lock);
  const drift = existing.record ? protocolDrift(protocol, existing.record) : null;

  // The *file* is what this command maintains. The lock is a valid fallback for
  // the gate on the machine that ran `apply`, but it never travels, so it must
  // not satisfy `approve` — otherwise a fresh clone is told "already approved"
  // and the record that CI needs is never written.
  const onDisk = readApproval(config, protocol, envKey);
  const fileDrift = onDisk ? protocolDrift(protocol, onDisk) : null;

  // Approving a changed file while traffic is flowing is the exact bypass the
  // lock exists to prevent, so it needs an abort first even though nothing here
  // touches the instance.
  if (drift && lock?.status === "running") {
    log.write({
      actor: "agent",
      action: "approve",
      target: protocol.name,
      decision: "refused",
      reason: `drift while enrolled: ${drift}`,
    });
    throw new Error(
      `${drift}\n` +
        `  ${protocol.name} is enrolled and collecting traffic. Run \`trial abort\` before approving a change.`,
    );
  }

  // A concluded experiment is history. Re-approving an edited file here would
  // let the record be rewritten to match a protocol that never shipped, so the
  // change has to be a new experiment rather than a new approval.
  if (drift && lock?.status && lock.status !== "created") {
    log.write({
      actor: "agent",
      action: "approve",
      target: protocol.name,
      decision: "refused",
      reason: `drift after the experiment concluded (${lock.status}): ${drift}`,
    });
    throw new Error(
      `${drift}\n` +
        `  ${protocol.name} is already ${String(lock.status)}. The approved file is part of that record;\n` +
        `  a changed protocol is a new experiment, not a new approval.`,
    );
  }

  const hash = hashProtocol(protocol);

  if (onDisk && !fileDrift) {
    console.log(`  ${ui.c.green("✓")} already approved  ${ui.c.dim(hash.slice(0, 12))}`);
    console.log(
      `  ${ui.c.dim("record")}  experiments/approvals/${protocol.name}.${envKey}.json\n`,
    );
    return 0;
  }

  if (fileDrift) {
    console.log(`  ${ui.c.yellow("changed")}  ${fileDrift}`);
    console.log(
      `  ${ui.c.dim("·")} the live instance already matches the new file, so nothing will be written to it —`,
    );
    console.log(`  ${ui.c.dim("·")} this records the new content as approved\n`);
  }

  const approved = await confirm(
    `approve ${protocol.name} in ${config.environment ?? envKey} (${hash.slice(0, 12)})`,
    {
      yes: Boolean(flags.yes),
      nonInteractive: !isInteractive(),
      prompt: `Approve ${protocol.name} as it is on disk?`,
    },
  );

  log.write({
    actor: approved ? "human" : "agent",
    action: "approve",
    target: protocol.name,
    decision: approved ? "approved" : "refused",
    reason: approved
      ? fileDrift
        ? `re-approved after a change: ${fileDrift}`
        : "approval recorded for an unchanged protocol"
      : "operator declined",
    detail: { protocol: hash, environment: envKey, drift: fileDrift ?? null, source: onDisk ? "approval" : lock ? "lock" : "new" },
  });

  if (!approved) {
    console.log(`  ${ui.c.yellow("skipped")} — no record written\n`);
    return 1;
  }

  writeApproval(config, protocol, envKey, {
    experimentId: state.experiment?.id ?? lock?.experimentId ?? null,
    featureId: state.feature?.id ?? null,
    approvedBy: approver(),
    approvedVia: flags.yes ? "trial approve --yes" : "trial approve",
  });

  console.log(`  ${ui.c.green("✓")} approved  ${ui.c.dim(hash.slice(0, 12))}`);
  console.log(
    `  ${ui.c.dim("commit")}  experiments/approvals/${protocol.name}.${envKey}.json  ${ui.c.dim("— the record only has force once it is committed")}\n`,
  );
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
  requireUnchanged(config, protocol, envKey, lock);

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

  // A 200 is not proof. Read the status the instance actually reports, because
  // a draft experiment that failed to start records nothing and looks healthy.
  const status = (result?.status ?? (await api.getExperiment(envKey, lock.experimentId)).status) as string;
  if (status !== "running") {
    throw new Error(
      `Flagsmith reports the experiment as "${status}", not running — no traffic is being recorded`,
    );
  }

  writeLock(config, protocol, envKey, { ...lock, status: "running", startedAt: new Date().toISOString() });
  log.write({
    actor: "agent",
    action: "enroll",
    target: protocol.name,
    decision: "applied",
    detail: { status },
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
  requireUnchanged(config, protocol, envKey, lock);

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
  if (data.asOf) {
    const age = data.staleSeconds;
    const suffix =
      age === null ? "" : age < 3600 ? ` · ${Math.round(age / 60)}m old` : ` · ${(age / 3600).toFixed(1)}h old`;
    console.log(`  ${ui.c.dim(`as of ${data.asOf}${suffix}`)}`);
  }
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

  // Sample ratio mismatch. The test always runs: Flagsmith's own field is
  // `null` on this instance, so the p-value is computed from the exposure
  // counts and labelled when it is local.
  if (data.srm) {
    const p = data.srm.pValue;
    const threshold = protocol.decision?.srm_p_value_threshold ?? 0.001;
    const source = data.srmSource === "engine" ? "" : " · computed from exposure counts";
    if (p < threshold) {
      console.log(
        `  ${ui.c.red("SRM")}  split is skewed (p=${p.toFixed(4)})${source} — exposures did not divide as configured`,
      );
    } else {
      console.log(`  ${ui.c.dim(`SRM p=${p.toFixed(3)} — split looks healthy${source}`)}`);
    }
  } else {
    console.log(`  ${ui.c.yellow("SRM")}  no split evidence — promotion will be refused`);
  }

  const decision = decide(protocol, data);
  console.log();

  if (decision.promote) {
    ui.box(
      [
        `${ui.c.green("SHIP")}  ${decision.goalMetric!.treatment} beats control`,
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
  // `readout` is informational: the verdict is carried by `promote --check`.
  // A successful readout is exit 0 whether or not it recommends shipping.
  return 0;
}

// ------------------------------------------------------------- promote

async function cmdPromote(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);
  requireUnchanged(config, protocol, envKey, lock);

  const log = audit(config);
  const check = Boolean(flags.check);

  // `--check` is the read-only gate for CI and agents: no refresh, no write,
  // no prompt, no audit record. It reads the last computed result and reports
  // how old that result is, so a caller can tell a fresh verdict from a stale
  // one instead of being quietly handed either.
  //
  // The interactive path refreshes first, because a human is about to ship.
  let refresh: { refreshed: boolean; retryAfterSeconds: number | null; message: string } = {
    refreshed: false,
    retryAfterSeconds: null,
    message: "check is read-only; no refresh requested",
  };
  // Refreshing a closed experiment is pointless — the result is final — and a
  // re-run of `promote` on something already shipped should not mutate anything
  // at all. Check the status before spending a refresh.
  const early = check
    ? null
    : await api.getExperiment(envKey, lock.experimentId).catch(() => null);
  if (!check && early?.status !== "completed") {
    refresh = await requestRefresh(api, envKey, lock.experimentId);
    if (refresh.refreshed) {
      await new Promise((resolve) => setTimeout(resolve, 6000));
    }
  }

  const data = await readout(api, protocol, envKey, lock.experimentId);
  if (!data) {
    if (check) {
      const payload = {
        promotable: false,
        reasons: ["no results have been computed for this experiment yet"],
        experimentStatus: null,
        asOf: null,
        staleSeconds: null,
        srm: null,
      };
      if (flags.json) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`  ${ui.c.red("not promotable")}  ${protocol.name}`);
        console.log(`    ${ui.c.dim("·")} no results have been computed for this experiment yet`);
      }
      return 1;
    }
    throw new Error(
      "no results to decide on — the warehouse has no exposures for this experiment yet",
    );
  }

  const decision = decide(protocol, data);

  if (check) {
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            promotable: decision.promote,
            reasons: decision.reasons,
            winner: decision.goalMetric?.treatment ?? null,
            chanceToWin: decision.goalMetric?.inference?.chanceToWin ?? null,
            lift: decision.goalMetric?.inference?.lift ?? null,
            interval: decision.goalMetric?.inference?.interval ?? null,
            exposures: data.totalExposed,
            experimentStatus: data.status,
            asOf: data.asOf,
            staleSeconds: data.staleSeconds,
            srm: data.srm
              ? { pValue: data.srm.pValue, source: data.srmSource }
              : null,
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
      if (data.asOf) {
        console.log(
          `    ${ui.c.dim("evidence")} ${ui.c.dim(`${data.status} · as of ${data.asOf}`)}`,
        );
      }
    }
    return decision.promote ? 0 : 1;
  }

  ui.header("trial · promote", protocol.name);
  if (refresh.refreshed) {
    console.log(`  ${ui.c.dim("results refreshed just now")}`);
  } else if (refresh.retryAfterSeconds) {
    console.log(
      `  ${ui.c.dim(`cached — engine allows one refresh per 5 min (${refresh.retryAfterSeconds}s left)`)}`,
    );
  }
  if (data.asOf) console.log(`  ${ui.c.dim(`as of ${data.asOf}`)}`);
  console.log();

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
  const winnerValue = String(variant.value);

  // Resolve the live state before prompting. If a previous run already closed
  // the experiment, the question to answer is "is the flag right?", not "do you
  // want to ship?" — and the answer comes from the instance.
  const feature = await api.getFeature(config.projectId!, lock.featureId);
  const option = feature.multivariate_options?.find((o: any) => o.key === winner);
  if (!option) throw new Error(`variant ${winner} is missing from the flag`);

  const before = await inspectShipped(api, config, envKey, lock);

  if (before.experimentStatus === "created") {
    console.log(`  ${ui.c.red("not started")} — run \`trial enroll\` before promoting\n`);
    return 1;
  }
  if (before.experimentDecision === "control") {
    throw new Error(
      `the experiment is already closed with a control decision, so there is nothing to promote.\n` +
        `  The flag's base value is "${before.flagValue}". Run \`trial rollback\` to finish restoring control.`,
    );
  }
  if (before.experimentCompleted) {
    if (before.flagValue === winnerValue) {
      writeLock(config, protocol, envKey, {
        ...lock,
        status: "promoted",
        promotedAt: lock.promotedAt ?? new Date().toISOString(),
        winner,
      });
      console.log(
        `  ${ui.c.green("already shipped")}  ${protocol.name} is closed and the flag serves ${ui.c.bold(winnerValue)}`,
      );
      console.log(`  ${ui.c.dim("nothing to change")}\n`);
      return 0;
    }

    console.log(`  ${ui.c.yellow("resuming")}  the experiment is closed; finishing the flag update\n`);
    await convergeFlag(api, config, lock, winnerValue, winner);
    console.log(
      `  ${ui.c.green("✓")} shipped — the experiment was already closed; the flag now serves ${winnerValue}\n`,
    );
    return 0;
  }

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

  // The approval is not a licence to ship evidence from five minutes ago.
  // Re-read and re-decide immediately before the first write.
  const fresh = await readout(api, protocol, envKey, lock.experimentId);
  if (!fresh) throw new Error("results disappeared between approval and the write; nothing was changed");
  const recheck = decide(protocol, fresh);
  if (!recheck.promote || recheck.goalMetric?.treatment !== winner) {
    console.log(`  ${ui.c.red("refused after approval")} — the evidence changed\n`);
    for (const reason of recheck.reasons) console.log(`    ${ui.c.dim("·")} ${reason}`);
    log.write({
      actor: "agent",
      action: "promote",
      target: protocol.name,
      decision: "refused",
      reason: `evidence changed during approval: ${recheck.reasons.join("; ")}`,
    });
    console.log(`\n  ${ui.c.dim("nothing was changed. run trial promote again when the gate is open.")}\n`);
    return 1;
  }

  // `feature` and `option` were resolved before the prompt; re-read them here so
  // the write is based on the flag as it is now, not as it was before a human
  // spent time reading the plan.
  const liveFeature = await api.getFeature(config.projectId!, lock.featureId);
  const liveOption = liveFeature.multivariate_options?.find((o: any) => o.key === winner);
  if (!liveOption) throw new Error(`variant ${winner} disappeared from the flag; nothing was changed`);

  // Completing the experiment with `rollout_decision: variant` is Flagsmith's
  // own "roll the winner out" operation: it ends the split, applies the winning
  // value at 100% and releases the flag lock. Doing it by hand with a feature
  // PATCH leaves the experiment's rollout in place, which silently keeps
  // splitting traffic.
  try {
    await api.call(
      "POST",
      `/environments/${envKey}/experiments/${lock.experimentId}/complete/`,
      { rollout_decision: "variant", rollout_variant: liveOption.id },
    );
  } catch (error: any) {
    // A retry after a lost response is safe: the read-back below decides.
    const after = await api.getExperiment(envKey, lock.experimentId).catch(() => null);
    if (!after || after.status !== "completed") {
      throw new Error(
        `Flagsmith did not accept the rollout (${error?.message ?? error}) and the experiment is ` +
          `${after ? `still "${after.status}"` : "in an unknown state"}.\n` +
          `  Nothing was changed on the flag. Re-run \`trial promote\` — it converges from whatever state it finds.`,
      );
    }
  }

  // A 200 is not evidence. Read the state the instance reports back.
  const closed = await inspectShipped(api, config, envKey, lock);
  if (!closed.experimentCompleted) {
    throw new Error(
      `Flagsmith reports "${closed.experimentStatus}" after the completion request — the experiment is still ` +
        `splitting traffic. The flag was not touched. Re-run \`trial promote\`; it converges from this state.`,
    );
  }
  if (closed.experimentDecision && closed.experimentDecision !== "variant") {
    throw new Error(
      `Flagsmith closed the experiment with rollout_decision "${closed.experimentDecision}", not "variant" — ` +
        `the winner was not rolled out. The flag was not touched. Run \`trial rollback\` to restore control.`,
    );
  }
  if (closed.rolloutVariantId !== null && Number(closed.rolloutVariantId) !== Number(liveOption.id)) {
    throw new Error(
      `Flagsmith rolled out variant ${closed.rolloutVariantId}, not ${liveOption.id} (${winner}). ` +
        `The flag was not touched. Check the experiment before retrying.`,
    );
  }

  // The experiment applies the winner through its rollout, which leaves the
  // flag's base value on control. Setting it too means `flag list` and a fresh
  // SDK both read the same thing, so the shipped state is unambiguous.
  await convergeFlag(api, config, lock, winnerValue, winner);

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
    detail: { winner, value: winnerValue, rollout: 100 },
  });

  console.log(`  ${ui.c.green("✓")} shipped — the flag now serves ${winnerValue} to everyone\n`);
  console.log(`  ${ui.c.dim("rollback")}  trial rollback\n`);
  return 0;
}

type ShippedState = {
  experimentStatus: string;
  experimentCompleted: boolean;
  experimentDecision: string | null;
  rolloutVariantId: number | string | null;
  flagValue: string | null;
};

/**
 * Read, never assume.
 *
 * Promotion is two writes to two resources, so "did it work?" is a question
 * about the instance, not about the return value of either call.
 */
async function inspectShipped(
  api: ReturnType<typeof createApi>,
  config: Config,
  envKey: string,
  lock: Record<string, any>,
): Promise<ShippedState> {
  const experiment = await api.getExperiment(envKey, lock.experimentId);
  const feature = await api.getFeature(config.projectId!, lock.featureId);
  const rollout = experiment.rollout_variant;
  return {
    experimentStatus: String(experiment.status ?? ""),
    experimentCompleted: experiment.status === "completed",
    experimentDecision: experiment.rollout_decision ?? null,
    rolloutVariantId:
      rollout && typeof rollout === "object" ? (rollout.id ?? null) : (rollout ?? null),
    flagValue: feature.initial_value === undefined ? null : String(feature.initial_value),
  };
}

/**
 * Set the flag's base value and prove it.
 *
 * If the write lands but the read-back disagrees, the operator is told exactly
 * which half is done and which command finishes it — never "shipped".
 */
async function convergeFlag(
  api: ReturnType<typeof createApi>,
  config: Config,
  lock: Record<string, any>,
  value: string,
  label: string,
): Promise<void> {
  try {
    await api.updateFeature(config.projectId!, lock.featureId, { initial_value: value });
  } catch (error: any) {
    throw new Error(
      `the experiment is closed and its rollout serves ${value}, but the flag's base value could not be ` +
        `updated (${error?.message ?? error}).\n` +
        `  The experiment is already done, so this is safe to retry: run \`trial promote\` again to finish\n` +
        `  (${label}), or \`trial rollback\` to restore control.`,
    );
  }

  const after = await api.getFeature(config.projectId!, lock.featureId);
  if (String(after.initial_value) !== value) {
    throw new Error(
      `the flag's base value is "${after.initial_value}", not "${value}" after the update. ` +
        `The experiment is closed; run \`trial promote\` again to finish, or \`trial rollback\` to restore control.`,
    );
  }
}

// ------------------------------------------------------------ rollback

async function cmdRollback(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);
  requireUnchanged(config, protocol, envKey, lock);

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
  // success. Close the experiment with a control decision first — and if that
  // fails, stop. Continuing past it would be the exact false success this
  // project exists to prevent.
  const experiment = await api.getExperiment(envKey, lock.experimentId);
  let closedViaExperiment = false;
  if (experiment.status === "running" || experiment.status === "paused") {
    await api.call(
      "POST",
      `/environments/${envKey}/experiments/${lock.experimentId}/complete/`,
      { rollout_decision: "control" },
    );
    const closed = await api.getExperiment(envKey, lock.experimentId);
    if (closed.status !== "completed") {
      throw new Error(
        `Flagsmith reports "${closed.status}" after the rollback request — the experiment is still ` +
          `overriding the flag. Nothing further was changed.`,
      );
    }
    if (closed.rollout_decision && closed.rollout_decision !== "control") {
      throw new Error(
        `Flagsmith closed the experiment with rollout_decision "${closed.rollout_decision}", not "control". ` +
          `Nothing further was changed; check the flag before retrying.`,
      );
    }
    closedViaExperiment = true;
  }

  // Belt and braces: restore the base value and take the winner's weight to
  // zero, which also covers an experiment that was already completed.
  const feature = await api.getFeature(config.projectId!, lock.featureId);
  const winner = (lock.winner as string | undefined) ?? protocol.flag.variants[0]?.key;
  const option = feature.multivariate_options?.find((o: any) => o.key === winner);

  const controlValue = String(protocol.flag.control.value);
  const alreadyRestored =
    feature.initial_value !== undefined &&
    String(feature.initial_value) === controlValue &&
    (!option || Number(option.default_percentage_allocation) === 0) &&
    experiment.status === "completed";

  if (alreadyRestored) {
    writeLock(config, protocol, envKey, { ...lock, status: "rolled_back" });
    console.log(`  ${ui.c.green("already rolled back")}  control ${controlValue} is live and ${winner} carries 0%`);
    console.log(`  ${ui.c.dim("nothing to change")}\n`);
    return 0;
  }

  // Every step below is safe to repeat. A failure names the half that is done
  // and the command that finishes the other half — never "rolled back".
  if (option && Number(option.default_percentage_allocation) !== 0) {
    try {
      await api.updateMvOption(config.projectId!, lock.featureId, option.id, {
        id: option.id,
        feature: lock.featureId,
        type: option.type,
        string_value: option.string_value,
        key: option.key,
        default_percentage_allocation: 0,
      });
    } catch (error: any) {
      throw new Error(
        `the experiment is closed but ${winner}'s allocation could not be set to 0 ` +
          `(${error?.message ?? error}).\n  Re-run \`trial rollback\` — it is safe to repeat.`,
      );
    }
  }

  try {
    await api.updateFeature(config.projectId!, lock.featureId, { initial_value: controlValue });
  } catch (error: any) {
    throw new Error(
      `${winner} is at 0% but the flag's base value could not be set to control "${controlValue}" ` +
        `(${error?.message ?? error}).\n  Re-run \`trial rollback\` — it is safe to repeat.`,
    );
  }

  // Verify all of it, not just the last call.
  const restored = await api.getFeature(config.projectId!, lock.featureId);
  const restoredWinner = restored.multivariate_options?.find((o: any) => o.key === winner);
  const baseOk = String(restored.initial_value) === controlValue;
  const allocationOk = !restoredWinner || Number(restoredWinner.default_percentage_allocation) === 0;
  if (!baseOk || !allocationOk) {
    throw new Error(
      `rollback did not fully take: base value is "${restored.initial_value}" (want "${controlValue}") and ` +
        `${winner} carries ${restoredWinner?.default_percentage_allocation ?? "?"}% (want 0%).\n` +
        `  Re-run \`trial rollback\` — it is safe to repeat — or fix the flag in the dashboard.`,
    );
  }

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
      restored: controlValue,
      closedExperiment: closedViaExperiment,
      previousStatus: experiment.status,
    },
  });

  console.log(`  ${ui.c.green("✓")} rolled back — control is live for everyone\n`);
  if (experiment.status === "completed" && experiment.rollout_decision === "variant") {
    console.log(
      `  ${ui.c.dim(`note: the closed experiment still records rollout_decision="${experiment.rollout_decision}".`)}\\n` +
        `  ${ui.c.dim("The flag and the SDK now serve control; the experiment record is history and stays as it was.")}\\n`,
    );
  }
  return 0;
}

// --------------------------------------------------------------- abort

async function cmdAbort(config: Config, file: string, flags: Flags): Promise<number> {
  const envKey = requireEnv(config);
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  const protocol = loadProtocol(file);
  const lock = await lockFor(api, config, protocol, envKey);
  requireUnchanged(config, protocol, envKey, lock);

  const approved = await confirm("stop the experiment", {
    yes: Boolean(flags.yes),
    nonInteractive: !isInteractive(),
  });
  if (!approved) return 0;

  await api.call("POST", `/environments/${envKey}/experiments/${lock.experimentId}/pause/`, {});
  const after = await api.getExperiment(envKey, lock.experimentId);
  if (after.status !== "paused") {
    throw new Error(
      `Flagsmith reports "${after.status}" after the pause request — traffic may still be running`,
    );
  }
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

const VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"));
    return String(pkg.version ?? "unknown");
  } catch {
    return "unknown";
  }
})();

/**
 * Help answers before configuration is loaded, and that ordering is the point.
 *
 * Two defects made it necessary. Help was matched only as a command, so
 * `trial promote --help` fell through to promote and *executed* it — a tool
 * whose claim is "nothing mutates without a decision" must not mutate when
 * asked for documentation. And `loadConfig()` ran before dispatch, so a fresh
 * clone with no `.env.local` could not read the help at all: it died on a
 * missing API key, which is a bad first impression for a repo someone is
 * evaluating.
 *
 * Every spelling of the request now exits 0 with no credentials, no connection
 * and no write. A fake API counts requests in the test, and the version comes
 * from package.json so the help text cannot drift from the release again.
 */
function printHelp(): never {
  console.log(`  ${ui.c.bold("trial")}  ${ui.c.dim("experiment protocols as code for Flagsmith")}  ${ui.c.dim(`v${VERSION}`)}

  ${ui.c.dim("lifecycle")}
    trial plan      [file …]   validate, scan the code, diff against the live environment
    trial apply     [file …]   create the flag, variants, metrics and experiment   ${ui.c.dim("--yes")}
    trial approve              record that this file is the approved protocol      ${ui.c.dim("--yes")}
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
  ${ui.c.dim("read-only gate for CI")} trial promote --check`);
  process.exit(0);
}

function isHelpRequest(command: string | undefined, rest: string[]): boolean {
  if (command === undefined) return true;
  if (command === "help" || command === "--help" || command === "-h") return true;
  return rest.includes("--help") || rest.includes("-h");
}

// ---------------------------------------------------------------- main

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (isHelpRequest(command, rest)) printHelp();
  // Version answers before configuration for the same reason help does: a
  // reader checking what they installed should not need a key to ask.
  if (command === "--version" || command === "-v") {
    console.log(`trial ${VERSION}`);
    process.exit(0);
  }
  const { flags, positional } = parseArgs(rest);
  const config = loadConfig();

  switch (command) {
    case "plan":
      process.exit(await cmdPlan(config, protocols(config, positional), flags));
    case "apply":
      process.exit(await cmdApply(config, protocols(config, positional), flags));
    case "approve":
      process.exit(await cmdApprove(config, oneProtocol(config, positional), flags));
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
    default:
      console.error(`unknown command: ${command}`);
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(`\n  ${ui.c.red("error")}  ${error.message}\n`);
  process.exit(1);
});
