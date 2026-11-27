#!/usr/bin/env node
/**
 * Prove the stack can actually run an experiment.
 *
 * This is the `make verify` step: it checks the instance, the warehouse, the
 * seeded experiment, and that events are landing in the warehouse. Each check
 * either passes or prints exactly what to fix.
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { parseEnvFile } from "./env.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const env = parseEnvFile(path.join(ROOT, ".env.local"));
const API = (env.FLAGSMITH_API_URL ?? "http://localhost:8000").replace(/\/$/, "");
const KEY = env.FLAGSMITH_API_KEY;
const ENV_KEY = env.FLAGSMITH_ENVIRONMENT_KEY;

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

let failures = 0;

function pass(label: string, detail = "") {
  console.log(`  ${green("✓")} ${label}${detail ? `  ${dim(detail)}` : ""}`);
}

function fail(label: string, fix: string) {
  failures++;
  console.log(`  ${red("✖")} ${label}`);
  console.log(`      ${dim(fix)}`);
}

async function json(url: string, token?: string) {
  const res = await fetch(url, {
    headers: token ? { Authorization: `Api-Key ${token}` } : {},
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function main() {
  console.log(bold("\n  verify\n"));

  if (!existsSync(path.join(ROOT, ".env.local"))) {
    fail(".env.local missing", "run: make bootstrap");
    return;
  }

  // 1. instance + experimentation flag
  try {
    const { body } = await json(`${API}/version/`);
    if (body?.experimentation_enabled) {
      pass("experimentation enabled", `flagsmith ${body.image_tag}`);
    } else {
      fail(
        "experimentation disabled",
        "set EXPERIMENTATION_ENABLED=true on the API service and restart",
      );
    }
    pass("api reachable", API);
  } catch {
    fail("api unreachable", `start the stack: make up  (expected ${API})`);
    return;
  }

  // 2. warehouse connection on the bound environment
  try {
    const { body } = await json(
      `${API}/api/v1/environments/${ENV_KEY}/warehouse-connections/`,
      KEY,
    );
    const connection = Array.isArray(body) ? body[0] : body;
    if (connection?.status === "connected") {
      pass("warehouse connected", connection.warehouse_type);
    } else {
      fail(
        `warehouse ${connection?.status ?? "missing"}`,
        "run: make bootstrap   (connects the environment to the Flagsmith database)",
      );
    }
  } catch (error) {
    fail("warehouse check failed", String(error));
  }

  // 3. the seeded experiment
  let experimentId: number | null = null;
  try {
    const { body } = await json(
      `${API}/api/v1/environments/${ENV_KEY}/experiments/`,
      KEY,
    );
    const experiments = body?.results ?? body ?? [];
    if (experiments.length > 0) {
      experimentId = experiments[0].id;
      pass(
        "experiment seeded",
        `${experiments[0].name} · ${experiments[0].status}`,
      );
    } else {
      fail("no experiment", "run: make seed");
    }
  } catch (error) {
    fail("experiment check failed", String(error));
  }

  // 4. events are reaching the warehouse
  if (experimentId) {
    try {
      const readExposures = async () => {
        const { body } = await json(
          `${API}/api/v1/environments/${ENV_KEY}/experiments/${experimentId}/exposures/`,
          KEY,
        );
        const points = body?.exposures?.payload?.timeseries?.points ?? [];
        return points.reduce(
          (sum: number, point: any) =>
            sum +
            Object.values(point.new_identities ?? {}).reduce(
              (a: number, b: any) => a + Number(b),
              0,
            ),
          0,
        );
      };

      let total = await readExposures();

      // Exposures are a computed view. After a fresh seed the events are in the
      // warehouse but the view has not been built, so ask the engine to compute
      // it once before deciding the check failed.
      if (total === 0) {
        await fetch(
          `${API}/api/v1/environments/${ENV_KEY}/experiments/${experimentId}/exposures/refresh/`,
          { method: "POST", headers: { Authorization: `Api-Key ${KEY}`, "Content-Type": "application/json" }, body: "{}" },
        ).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 6000));
        total = await readExposures();
      }

      if (total > 0) {
        pass("exposures recorded", `${total} identities`);
      } else {
        fail(
          "no exposures yet",
          "run: make simulate   (results refresh at most once every 5 minutes)",
        );
      }
    } catch (error) {
      fail("exposure check failed", String(error));
    }
  }

  // 5. the official CLI is bound to the project
  const cliConfig = path.join(ROOT, "flagsmith.json");
  if (existsSync(cliConfig)) {
    pass("flagsmith CLI bound", "flagsmith.json");
  } else {
    fail("flagsmith.json missing", "run: make bootstrap");
  }

  console.log(
    failures === 0
      ? `\n  ${green("all checks passed")}\n`
      : `\n  ${red(`${failures} check(s) failed`)}\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main();
