/**
 * Promotion and rollback are two writes to two resources, so the interesting
 * cases are the ones where the first lands and the second does not.
 *
 * These tests run the real CLI against a stateful fake Flagsmith instance with
 * a fault switch on each endpoint. They assert three things every time:
 *
 *   1. a partial write is never reported as success;
 *   2. the error names the half that is done and the command that finishes it;
 *   3. re-running converges, because every step is safe to repeat.
 *
 * This is not a substitute for running against a real instance — the API shapes
 * are ours, not Flagsmith's. It is the closest check that can be made without
 * mutating the competition environment.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadProtocol } from "../src/protocol.ts";
import { hashProtocol } from "../src/engine.ts";

const execFileAsync = promisify(execFile);
const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
const ENV_KEY = "recoverytestenv01";
const PROJECT = 1;
const FEATURE_ID = 2;
const EXPERIMENT_ID = 1;
const CONTROL = "monthly";
const WINNER_VALUE = "annual";

const PROTOCOL = `apiVersion: trial/v1
name: recovery-check
hypothesis: >
  Defaulting the pricing table to annual billing increases checkout starts
  without raising the share of visitors who switch away from the default.
flag:
  name: pricing_billing_default
  control:
    value: ${CONTROL}
  variants:
    - key: annual_first
      value: ${WINNER_VALUE}
      allocation: 50
metric:
  name: checkout_started
  event: checkout_started
  aggregation: occurrence
  direction: up
guardrails:
  - name: billing_switched_away
    event: billing_switched_away
    aggregation: occurrence
    direction: not_increase
rollout:
  percentage: 100
decision:
  min_chance_to_win: 0.95
  min_exposures_per_arm: 1000
`;

type Experiment = {
  id: number;
  name: string;
  status: string;
  rollout_decision: string | null;
  rollout_variant: number | null;
  feature: number;
};

type Feature = {
  id: number;
  name: string;
  initial_value: string;
  default_enabled: boolean;
  multivariate_options: Array<{
    id: number;
    key: string;
    string_value: string;
    type: string;
    default_percentage_allocation: number;
  }>;
};

type Faults = {
  /** POST complete/ answers 500 and changes nothing. */
  completeFails: boolean;
  /** POST complete/ answers 500 but *does* close the experiment (lost response). */
  completeLosesResponse: boolean;
  /** PATCH feature answers 500. */
  flagFails: boolean;
  /** PATCH feature answers 200 and changes nothing (silent no-op). */
  flagNoop: boolean;
};

let server: Server;
let baseUrl = "";
let root = "";
let experiment: Experiment;
let feature: Feature;
let faults: Faults;
let writes: string[] = [];

function freshState(): void {
  experiment = {
    id: EXPERIMENT_ID,
    name: "recovery-check",
    status: "running",
    rollout_decision: null,
    rollout_variant: null,
    feature: FEATURE_ID,
  };
  feature = {
    id: FEATURE_ID,
    name: "pricing_billing_default",
    initial_value: CONTROL,
    default_enabled: true,
    multivariate_options: [
      {
        id: 11,
        key: "annual_first",
        string_value: WINNER_VALUE,
        type: "unicode",
        default_percentage_allocation: 50,
      },
    ],
  };
  faults = {
    completeFails: false,
    completeLosesResponse: false,
    flagFails: false,
    flagNoop: false,
  };
  writes = [];
}

/** A readout that clears every gate: 4.36% → 5.23%, guardrail clear. */
function results() {
  return {
    results: {
      as_of: new Date().toISOString(),
      payload: {
        srm_p_value: null,
        metrics: [
          {
            metric_id: 1,
            variants: {
              control: { n: 12001, sum: 523, sum_squares: 523 },
              annual_first: { n: 12000, sum: 628, sum_squares: 628 },
            },
            inference: {
              annual_first: { chance_to_win: 0.998, lift: 0.2008, ci_low: 0.065, ci_high: 0.337 },
            },
          },
          {
            metric_id: 3,
            variants: {
              control: { n: 12001, sum: 0, sum_squares: 0 },
              annual_first: { n: 12000, sum: 18, sum_squares: 18 },
            },
            inference: {},
          },
        ],
      },
    },
  };
}

function experimentBody() {
  return {
    ...experiment,
    hypothesis: "Defaulting the pricing table to annual billing increases checkout starts without raising the share of visitors who switch away from the default.",
    metrics: [
      { metric: 1, metric_name: "checkout_started" },
      { metric: 3, metric_name: "billing_switched_away" },
    ],
    experiment_rollout: { enabled: true, rollout_percentage: 100 },
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function handle(req: IncomingMessage, res: ServerResponse, raw: string): void {
  const url = req.url ?? "";
  const method = req.method ?? "";
  if (method !== "GET") writes.push(`${method} ${url}`);

  // Refresh endpoints: answer 429 so the CLI does not sleep six seconds. The
  // gate reads the cached result either way.
  if (url.includes("/results/refresh/") || url.includes("/exposures/refresh/")) {
    return send(res, 429, { detail: "Expected available in 240 seconds" });
  }

  if (method === "POST" && url.endsWith(`/experiments/${EXPERIMENT_ID}/complete/`)) {
    const body = raw ? JSON.parse(raw) : {};
    if (faults.completeFails) {
      return send(res, 500, { detail: "upstream timeout" });
    }
    experiment.status = "completed";
    experiment.rollout_decision = body.rollout_decision ?? "variant";
    experiment.rollout_variant =
      body.rollout_decision === "control" ? null : (body.rollout_variant ?? 11);
    if (faults.completeLosesResponse) {
      return send(res, 500, { detail: "connection reset after commit" });
    }
    return send(res, 200, experimentBody());
  }

  if (method === "PATCH" && url.endsWith(`/projects/${PROJECT}/features/${FEATURE_ID}/`)) {
    if (faults.flagFails) return send(res, 500, { detail: "write rejected" });
    const body = raw ? JSON.parse(raw) : {};
    if (!faults.flagNoop && body.initial_value !== undefined) {
      feature.initial_value = String(body.initial_value);
    }
    return send(res, 200, feature);
  }

  if (method === "PUT" && url.includes("/mv-options/")) {
    const body = raw ? JSON.parse(raw) : {};
    const target = feature.multivariate_options.find((o) => o.id === 11);
    if (target && body.default_percentage_allocation !== undefined) {
      target.default_percentage_allocation = Number(body.default_percentage_allocation);
    }
    return send(res, 200, target);
  }

  if (url.endsWith(`/environments/${ENV_KEY}/experiments/`)) {
    return send(res, 200, { results: [experimentBody()] });
  }
  if (url.includes(`/environments/${ENV_KEY}/experiments/${EXPERIMENT_ID}/results/`)) {
    return send(res, 200, results());
  }
  if (url.includes(`/environments/${ENV_KEY}/experiments/${EXPERIMENT_ID}/exposures/`)) {
    return send(res, 200, {
      exposures: {
        payload: {
          timeseries: {
            points: [{ new_identities: { control: 12001, annual_first: 12000 } }],
          },
        },
      },
    });
  }
  if (url.includes(`/environments/${ENV_KEY}/experiments/${EXPERIMENT_ID}/`)) {
    return send(res, 200, experimentBody());
  }
  if (url.includes(`/projects/${PROJECT}/features/${FEATURE_ID}/`)) {
    return send(res, 200, feature);
  }
  if (url.includes(`/projects/${PROJECT}/features/`)) {
    // The list endpoint must carry the fields `diff` reads, because `resolve`
    // takes the feature from here and only fetches variants separately.
    return send(res, 200, {
      results: [{ ...feature, multivariate_options: undefined }],
    });
  }
  if (url.includes("/experiment-metrics/")) {
    return send(res, 200, {
      results: [
        { id: 1, name: "checkout_started", aggregation: "occurrence", direction: "up" },
        { id: 3, name: "billing_switched_away", aggregation: "occurrence", direction: "down" },
      ],
    });
  }
  return send(res, 200, {});
}

type Run = { status: number; stdout: string; stderr: string };

async function run(...args: string[]): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", CLI, ...args],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          TRIAL_ENVIRONMENT_KEY: ENV_KEY,
          TRIAL_PROJECT: String(PROJECT),
          NO_COLOR: "1",
        },
      },
    );
    return { status: 0, stdout, stderr };
  } catch (error: any) {
    return {
      status: typeof error?.code === "number" ? error.code : 1,
      stdout: String(error?.stdout ?? ""),
      stderr: String(error?.stderr ?? ""),
    };
  }
}

const promote = () => run("promote", "--yes", "experiments/recovery-check.yaml");
const rollback = () => run("rollback", "--yes", "experiments/recovery-check.yaml");

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => handle(req, res, raw));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;

  root = mkdtempSync(path.join(tmpdir(), "trial-recovery-"));
  mkdirSync(path.join(root, "experiments", "approvals"), { recursive: true });
  const file = path.join(root, "experiments", "recovery-check.yaml");
  writeFileSync(file, PROTOCOL);
  writeFileSync(
    path.join(root, "experiments", "approvals", `recovery-check.${ENV_KEY}.json`),
    JSON.stringify({ protocol: hashProtocol(loadProtocol(file)), environment: ENV_KEY }),
  );
  writeFileSync(
    path.join(root, "trial.config.json"),
    JSON.stringify({ apiUrl: baseUrl, projectId: PROJECT, environment: "Development" }),
  );
  writeFileSync(
    path.join(root, ".env.local"),
    `FLAGSMITH_API_URL=${baseUrl}\nFLAGSMITH_API_KEY=test-key-not-a-secret\n`,
  );
});

after(() => server.close());
beforeEach(freshState);

describe("approval: explicit, never a side effect", () => {
  it("refuses to re-approve a changed file just because there is nothing to write", async () => {
    // A threshold edit changes no live resource, so the diff is empty. If apply
    // "helpfully" refreshed the record here, a lowered gate would become the
    // approved gate with nobody looking. It must refuse instead.
    const file = path.join(root, "experiments", "recovery-check.yaml");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("min_chance_to_win: 0.95", "min_chance_to_win: 0.50"));

    const approvedBefore = readFileSync(
      path.join(root, "experiments", "approvals", `recovery-check.${ENV_KEY}.json`),
      "utf8",
    );

    const applied = await run("apply", "--yes", "experiments/recovery-check.yaml");
    assert.equal(applied.status, 1, `${applied.stdout}\n${applied.stderr}`);
    assert.match(`${applied.stdout}${applied.stderr}`, /changed since it was approved/);

    const approvedAfter = readFileSync(
      path.join(root, "experiments", "approvals", `recovery-check.${ENV_KEY}.json`),
      "utf8",
    );
    assert.equal(approvedAfter, approvedBefore, "apply rewrote the approval record");
    assert.deepEqual(writes, [], `apply wrote to the instance: ${JSON.stringify(writes)}`);

    writeFileSync(file, original);
  });

  it("refuses to re-approve a changed file after the experiment has concluded", async () => {
    const file = path.join(root, "experiments", "recovery-check.yaml");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("min_chance_to_win: 0.95", "min_chance_to_win: 0.50"));

    experiment.status = "completed";
    experiment.rollout_decision = "variant";

    const approved = await run("approve", "--yes", "experiments/recovery-check.yaml");
    assert.equal(approved.status, 1, `${approved.stdout}\n${approved.stderr}`);
    assert.match(
      `${approved.stdout}${approved.stderr}`,
      /new experiment, not a new approval/,
    );

    writeFileSync(file, original);
  });

  it("refuses to record an approval without a terminal or --yes", async () => {
    rmSync(path.join(root, "experiments", "approvals"), { recursive: true, force: true });

    const approved = await run("approve", "experiments/recovery-check.yaml");
    assert.notEqual(approved.status, 0, `${approved.stdout}\n${approved.stderr}`);
    assert.match(`${approved.stdout}${approved.stderr}`, /no TTY and no --yes flag/);
    assert.equal(
      existsSync(path.join(root, "experiments", "approvals", `recovery-check.${ENV_KEY}.json`)),
      false,
      "an unattended run wrote an approval",
    );
  });

  it("refuses when the record is missing, and `approve` writes it without touching the instance", async () => {
    rmSync(path.join(root, "experiments", "approvals"), { recursive: true, force: true });

    const gate = await run("promote", "--check", "--json", "experiments/recovery-check.yaml");
    assert.equal(gate.status, 1, "the gate must refuse with no record");
    assert.match(`${gate.stdout}${gate.stderr}`, /no approval record/);

    const applied = await run("apply", "--yes", "experiments/recovery-check.yaml");
    assert.equal(applied.status, 1, `${applied.stdout}\n${applied.stderr}`);
    assert.match(applied.stdout, /not approved/);
    assert.match(applied.stdout, /trial approve/);
    assert.equal(
      existsSync(path.join(root, "experiments", "approvals", `recovery-check.${ENV_KEY}.json`)),
      false,
      "apply created an approval record without being asked",
    );

    const approved = await run("approve", "--yes", "experiments/recovery-check.yaml");
    assert.equal(approved.status, 0, `${approved.stdout}\n${approved.stderr}`);
    assert.match(approved.stdout, /approved  [0-9a-f]{12}/);

    // Approval is a local decision: it must not write to the instance.
    assert.deepEqual(writes, [], `approve wrote to the instance: ${JSON.stringify(writes)}`);

    const record = JSON.parse(
      readFileSync(
        path.join(root, "experiments", "approvals", `recovery-check.${ENV_KEY}.json`),
        "utf8",
      ),
    );
    assert.equal(record.protocol, hashProtocol(loadProtocol(path.join(root, "experiments", "recovery-check.yaml"))));
    assert.equal(record.environment, ENV_KEY);
    assert.ok(record.approvedAt, "the record has no timestamp");
    assert.ok(record.approvedBy, "the record names no approver");

    const after = await run("promote", "--check", "--json", "experiments/recovery-check.yaml");
    assert.equal(after.status, 0, `${after.stdout}\n${after.stderr}`);
    assert.equal(JSON.parse(after.stdout).promotable, true);
  });
});

describe("promote: partial failure", () => {
  it("ships cleanly when both writes succeed", async () => {
    const run1 = await promote();
    assert.equal(run1.status, 0, `${run1.stdout}\n${run1.stderr}`);
    assert.equal(experiment.status, "completed");
    assert.equal(experiment.rollout_decision, "variant");
    assert.equal(feature.initial_value, WINNER_VALUE);
    assert.match(run1.stdout, /shipped/);
  });

  it("refuses to claim success when the experiment will not close", async () => {
    faults.completeFails = true;
    const run1 = await promote();

    assert.notEqual(run1.status, 0, run1.stdout);
    assert.equal(experiment.status, "running", "the split is still live");
    assert.equal(feature.initial_value, CONTROL, "the flag must not be touched");
    assert.match(`${run1.stdout}${run1.stderr}`, /did not accept the rollout/);
    assert.match(`${run1.stdout}${run1.stderr}`, /still "running"/);
    // And the flag write never happened.
    assert.equal(writes.filter((w) => w.includes("/features/")).length, 0);
  });

  it("recovers when the close succeeded but the response was lost", async () => {
    faults.completeLosesResponse = true;
    const run1 = await promote();

    // The instance is closed, so the read-back proves it and the run proceeds.
    assert.equal(run1.status, 0, `${run1.stdout}\n${run1.stderr}`);
    assert.equal(experiment.status, "completed");
    assert.equal(feature.initial_value, WINNER_VALUE);
  });

  it("reports which half is done when the flag write fails", async () => {
    faults.flagFails = true;
    const run1 = await promote();

    assert.notEqual(run1.status, 0, run1.stdout);
    assert.equal(experiment.status, "completed", "the experiment really closed");
    assert.equal(feature.initial_value, CONTROL, "the flag still serves control");
    assert.match(`${run1.stdout}${run1.stderr}`, /flag's base value could not be updated/);
    assert.match(`${run1.stdout}${run1.stderr}`, /trial promote.*again to finish/s);
    assert.doesNotMatch(`${run1.stdout}${run1.stderr}`, /✓ shipped/);
  });

  it("converges on a retry after the flag write failed", async () => {
    faults.flagFails = true;
    const failed = await promote();
    assert.notEqual(failed.status, 0);

    faults.flagFails = false;
    const retried = await promote();
    assert.equal(retried.status, 0, `${retried.stdout}\n${retried.stderr}`);
    assert.match(retried.stdout, /resuming|already shipped/);
    assert.equal(feature.initial_value, WINNER_VALUE);
    assert.equal(experiment.status, "completed");
  });

  it("does not believe a 200 when the flag value did not change", async () => {
    faults.flagNoop = true;
    const run1 = await promote();

    assert.notEqual(run1.status, 0, run1.stdout);
    assert.equal(feature.initial_value, CONTROL);
    assert.match(`${run1.stdout}${run1.stderr}`, /base value is "monthly", not "annual"/);
    assert.doesNotMatch(`${run1.stdout}${run1.stderr}`, /✓ shipped/);
  });

  it("is idempotent once shipped", async () => {
    const first = await promote();
    assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);
    const writesAfterFirst = writes.length;

    writes = [];
    const second = await promote();
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.match(second.stdout, /already shipped/);
    assert.deepEqual(writes, [], "a second promote must send no writes");
    assert.ok(writesAfterFirst > 0, "the first run did write");
  });

  it("refuses to promote an experiment closed with a control decision", async () => {
    faults.completeFails = false;
    experiment.status = "completed";
    experiment.rollout_decision = "control";

    const run1 = await promote();
    assert.notEqual(run1.status, 0, run1.stdout);
    assert.match(`${run1.stdout}${run1.stderr}`, /control decision/);
    assert.equal(feature.initial_value, CONTROL);
  });
});

describe("rollback: partial failure", () => {
  async function ship(): Promise<void> {
    const shipped = await promote();
    assert.equal(shipped.status, 0, `${shipped.stdout}${shipped.stderr}`);
    writes = [];
  }

  it("restores control and takes the winner to 0%", async () => {
    await ship();
    const run1 = await rollback();
    assert.equal(run1.status, 0, `${run1.stdout}\n${run1.stderr}`);
    assert.equal(feature.initial_value, CONTROL);
    assert.equal(feature.multivariate_options[0].default_percentage_allocation, 0);
    assert.match(run1.stdout, /rolled back/);
  });

  it("stops rather than reporting success when the experiment will not close", async () => {
    experiment.status = "running";
    faults.completeFails = true;

    const run1 = await rollback();
    assert.notEqual(run1.status, 0, run1.stdout);
    assert.equal(experiment.status, "running");
    // Nothing was written to the flag while the split is still live.
    assert.equal(feature.multivariate_options[0].default_percentage_allocation, 50);
    assert.equal(feature.initial_value, CONTROL);
    assert.match(`${run1.stdout}${run1.stderr}`, /upstream timeout|did not|still/i);
  });

  it("names the remaining gap when the flag write fails, and retries cleanly", async () => {
    await ship();
    faults.flagFails = true;
    const failed = await rollback();
    assert.notEqual(failed.status, 0, failed.stdout);
    assert.match(`${failed.stdout}${failed.stderr}`, /trial rollback.*safe to repeat/s);

    faults.flagFails = false;
    const retried = await rollback();
    assert.equal(retried.status, 0, `${retried.stdout}\n${retried.stderr}`);
    assert.equal(feature.initial_value, CONTROL);
    assert.equal(feature.multivariate_options[0].default_percentage_allocation, 0);
  });

  it("is idempotent once rolled back", async () => {
    await ship();
    const first = await rollback();
    assert.equal(first.status, 0, `${first.stdout}${first.stderr}`);

    writes = [];
    const second = await rollback();
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.match(second.stdout, /already rolled back/);
    assert.deepEqual(writes, [], "a second rollback must send no writes");
  });
});

/**
 * `promote --check <file>` is the one invocation a CI job writes, and it was
 * the one invocation that did not read the file it was given: the parser let
 * `--check` swallow the path, so the positional list came back empty, the
 * command fell through to "every file in experiments/" and gated the protocol
 * that happened to be there — reporting a green verdict while exiting 0.
 *
 * The weakened copy lives outside `experiments/` on purpose. Inside it, the
 * fallback would have found two protocols and failed loudly, which would hide
 * the bug behind a different error.
 */
describe("the file you name is the file that is gated", () => {
  it("gates the protocol after --check instead of falling back to experiments/", async () => {
    const alt = path.join(root, "alt");
    mkdirSync(alt, { recursive: true });
    const weakened = path.join(alt, "recovery-check.yaml");
    writeFileSync(weakened, PROTOCOL.replace("min_chance_to_win: 0.95", "min_chance_to_win: 0.60"));

    const result = await run("promote", "--check", "alt/recovery-check.yaml");
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, `a lowered threshold must not be promotable:\n${output}`);
    assert.match(output, /changed since it was approved/, output);
  });

  it("refuses a path that does not exist instead of gating a different file", async () => {
    const result = await run("promote", "--check", "alt/not-a-protocol.yaml");
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, /ENOENT/, output);
  });
});
