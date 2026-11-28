/**
 * `trial promote --check` is the pipeline gate. It must be genuinely
 * read-only: a CI job cannot be allowed to send a refresh POST, start an
 * experiment, or leave a lock file behind.
 *
 * This test runs the real CLI against a fake Flagsmith API and asserts that
 * every request it received was a GET, and that the verdict arrives through the
 * exit code the action depends on.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadProtocol } from "../src/protocol.ts";
import { hashProtocol } from "../src/engine.ts";

const execFileAsync = promisify(execFile);

const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
const ENV_KEY = "trial-test-environment-key";

type Seen = { method: string; url: string };
let seen: Seen[] = [];
let server: Server;
let baseUrl = "";
let root = "";

const PROTOCOL = `apiVersion: trial/v1
name: pricing-billing-default
hypothesis: >
  Defaulting the pricing table to annual billing will increase checkout starts
  by at least 10% relative to a monthly default, within two weeks, without
  increasing the share of visitors who switch away from the default.
flag:
  name: pricing_billing_default
  control:
    value: monthly
  variants:
    - key: annual_first
      value: annual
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

function payload(control: number, variant: number) {
  const asOf = new Date().toISOString();
  return {
    results: {
      as_of: asOf,
      payload: {
        srm_p_value: null,
        metrics: [
          {
            metric_id: 1,
            variants: {
              control: { n: 12000, sum: control, sum_squares: control },
              annual_first: { n: 12000, sum: variant, sum_squares: variant },
            },
            inference: {
              annual_first: {
                chance_to_win: 0.998,
                lift: 0.201,
                ci_low: 0.065,
                ci_high: 0.337,
              },
            },
          },
          {
            metric_id: 3,
            variants: {
              control: { n: 12000, sum: 0, sum_squares: 0 },
              annual_first: { n: 12000, sum: 18, sum_squares: 18 },
            },
            inference: {},
          },
        ],
      },
    },
  };
}

/** Which split the next results request should report. */
let results = payload(523, 628);

function bodyFor(req: IncomingMessage): unknown {
  const url = req.url ?? "";
  if (url.endsWith(`/environments/${ENV_KEY}/experiments/`)) {
    return {
      results: [
        { id: 1, name: "pricing-billing-default", feature: { id: 2 }, status: "completed" },
      ],
    };
  }
  if (/\/experiments\/1\/$/.test(url)) {
    return {
      id: 1,
      name: "pricing-billing-default",
      status: "completed",
      metrics: [
        { metric: 1, metric_name: "checkout_started" },
        { metric: 3, metric_name: "billing_switched_away" },
      ],
    };
  }
  if (url.includes("/results/")) return results;
  if (url.includes("/exposures/")) {
    const counts = results.results.payload.metrics[0].variants;
    return {
      exposures: {
        payload: {
          timeseries: {
            points: [
              {
                new_identities: {
                  control: counts.control.n,
                  annual_first: counts.annual_first.n,
                },
              },
            ],
          },
        },
      },
    };
  }
  return {};
}

/** Write the committed approval record that a real checkout would carry. */
function writeApprovalRecord(protocolSource = PROTOCOL): void {
  const file = path.join(root, "experiments", "pricing-billing-default.yaml");
  writeFileSync(file, protocolSource);
  const hash = hashProtocol(loadProtocol(file));
  mkdirSync(path.join(root, "experiments", "approvals"), { recursive: true });
  writeFileSync(
    path.join(root, "experiments", "approvals", `pricing-billing-default.${ENV_KEY}.json`),
    JSON.stringify({ protocol: hash, name: "pricing-billing-default", environment: ENV_KEY }, null, 2),
  );
}

before(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "" });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(bodyFor(req)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;

  root = mkdtempSync(path.join(tmpdir(), "trial-check-"));
  mkdirSync(path.join(root, "experiments"), { recursive: true });
  writeApprovalRecord();
  writeFileSync(
    path.join(root, "trial.config.json"),
    JSON.stringify({ apiUrl: baseUrl, projectId: 1, environment: "Production" }),
  );
  writeFileSync(
    path.join(root, ".env.local"),
    `FLAGSMITH_API_URL=${baseUrl}\nFLAGSMITH_API_KEY=test-key-not-a-secret\n`,
  );
});

after(() => {
  server.close();
});

async function check(): Promise<{ status: number; stdout: string; stderr: string }> {
  seen = [];
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        CLI,
        "promote",
        "--check",
        "--json",
        "experiments/pricing-billing-default.yaml",
      ],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          TRIAL_ENVIRONMENT_KEY: ENV_KEY,
          TRIAL_PROJECT: "1",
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

describe("promote --check is read-only", () => {
  it("reads, never writes, and exits 0 when promotable", async () => {
    results = payload(523, 628);
    const run = await check();

    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const verdict = JSON.parse(run.stdout);
    assert.equal(verdict.promotable, true, JSON.stringify(verdict.reasons));
    assert.equal(verdict.winner, "annual_first");
    assert.equal(verdict.srm.source, "local");

    const writes = seen.filter((r) => r.method !== "GET");
    assert.deepEqual(writes, [], `check sent writes: ${JSON.stringify(writes)}`);
    assert.ok(seen.length > 0, "the CLI made no requests at all");
  });

  it("exits 1 and explains why when the split is skewed", async () => {
    const skewed = payload(523, 628);
    skewed.results.payload.metrics[0].variants.control.n = 15000;
    skewed.results.payload.metrics[0].variants.annual_first.n = 9000;
    results = skewed;

    const run = await check();
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    const verdict = JSON.parse(run.stdout);
    assert.equal(verdict.promotable, false);
    assert.match(verdict.reasons.join(" "), /sample ratio mismatch/);
    assert.deepEqual(seen.filter((r) => r.method !== "GET"), []);
  });

  it("leaves no lock file behind", async () => {
    results = payload(523, 628);
    await check();
    // A missing lock is fine (CI has none); a written one would be a mutation.
    assert.equal(existsSync(path.join(root, "experiments", ".locks")), false);
  });
});

/**
 * The fresh-checkout case. `experiments/.locks/` is local state and is never in
 * a clean clone, so the only evidence available to CI is the committed approval
 * record. These tests fail if that record is optional.
 */
describe("protocol integrity survives a fresh checkout", () => {
  it("verifies against the committed approval when no lock exists", async () => {
    assert.equal(existsSync(path.join(root, "experiments", ".locks")), false);
    results = payload(523, 628);
    const run = await check();
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(JSON.parse(run.stdout).promotable, true);
  });

  it("refuses a protocol edited after it was approved", async () => {
    const tampered = PROTOCOL.replace(
      "  min_chance_to_win: 0.95",
      "  min_chance_to_win: 0.10",
    );
    assert.notEqual(tampered, PROTOCOL);
    writeFileSync(path.join(root, "experiments", "pricing-billing-default.yaml"), tampered);

    results = payload(523, 628);
    const run = await check();
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    assert.match(`${run.stdout}${run.stderr}`, /changed since it was approved/);

    writeApprovalRecord(); // restore
  });

  it("refuses when there is no approval record at all", async () => {
    const approvals = path.join(root, "experiments", "approvals");
    const stash = mkdtempSync(path.join(tmpdir(), "trial-approvals-"));
    renameSync(approvals, path.join(stash, "approvals"));

    results = payload(523, 628);
    const run = await check();
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    assert.match(`${run.stdout}${run.stderr}`, /no approval record/);

    renameSync(path.join(stash, "approvals"), approvals);
  });

  it("refuses a corrupt approval rather than treating it as valid", async () => {
    const file = path.join(root, "experiments", "approvals", `pricing-billing-default.${ENV_KEY}.json`);
    writeFileSync(file, "{ not json");

    results = payload(523, 628);
    const run = await check();
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    assert.match(`${run.stdout}${run.stderr}`, /no approval record/);

    writeApprovalRecord();
  });
});
