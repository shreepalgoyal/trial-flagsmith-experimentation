#!/usr/bin/env node
/**
 * Bootstrap a local Flagsmith instance for the Trial demo.
 *
 * Idempotent: safe to run repeatedly. Creates the admin user (only when the
 * instance has none), an organisation, a project, two environments, connects
 * both environments to the Flagsmith database warehouse, and mints an
 * organisation API key for the CLI.
 *
 * Writes:
 *   .env.local                tooling credentials (gitignored)
 *   flagsmith.env  CLI credentials, chmod 600 (gitignored)
 *   trial.config.json         project + environment binding for `trial`
 */
import { writeFileSync, existsSync, chmodSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = (process.env.FLAGSMITH_API_URL ?? "http://localhost:8000").replace(/\/$/, "");
const API = `${BASE}/api/v1`;

const ADMIN_EMAIL = process.env.TRIAL_ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.TRIAL_ADMIN_PASSWORD ?? "TrialDevPassword123!";
const ORG_NAME = "Trial";
const PROJECT_NAME = "Ember";
const ENVIRONMENTS = ["Development", "Production"];

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

type Json = Record<string, any>;

async function api(
  endpoint: string,
  options: { method?: string; body?: Json; token?: string } = {},
): Promise<any> {
  const res = await fetch(`${API}${endpoint}`, {
    method: options.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(options.token ? { Authorization: `Token ${options.token}` } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${options.method ?? "GET"} ${endpoint} → ${res.status}\n${text.slice(0, 800)}`);
  }
  return text ? JSON.parse(text) : null;
}

/** Flagsmith paginates some list endpoints and not others. */
function asList(payload: any): Json[] {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  return [];
}

async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  process.stdout.write(`  ${label} `);
  try {
    const value = await fn();
    console.log(c.green("done"));
    return value;
  } catch (error) {
    console.log(c.red("failed"));
    throw error;
  }
}

async function main() {
  console.log(c.bold("\nTrial · bootstrap\n"));

  const version = await step("check instance", async () => {
    const res = await fetch(`${BASE}/version/`);
    if (!res.ok) throw new Error(`instance not reachable at ${BASE}`);
    return (await res.json()) as Json;
  });
  if (!version.experimentation_enabled) {
    console.log(c.red("\nExperimentation is disabled on this instance."));
    console.log(c.dim("  Set EXPERIMENTATION_ENABLED=true on the API and restart.\n"));
    process.exit(1);
  }
  console.log(c.dim(`  flagsmith ${version.image_tag} · experimentation on · enterprise=${version.is_enterprise}`));

  let token: string;
  if (!version.self_hosted_data?.has_users) {
    token = await step("create admin user", async () => {
      const user = await api("/auth/users/", {
        method: "POST",
        body: {
          email: ADMIN_EMAIL,
          password: ADMIN_PASSWORD,
          re_password: ADMIN_PASSWORD,
          first_name: "Trial",
          last_name: "Admin",
          superuser: true,
        },
      });
      return user.key as string;
    });
  } else {
    token = await step("log in", async () => {
      const user = await api("/auth/login/", {
        method: "POST",
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      return user.key as string;
    });
  }

  const org = await step(`ensure organisation "${ORG_NAME}"`, async () => {
    const list = asList(await api("/organisations/", { token }));
    const found = list.find((o: Json) => o.name === ORG_NAME);
    if (found) return found;
    return api("/organisations/", { method: "POST", token, body: { name: ORG_NAME } });
  });

  const project = await step(`ensure project "${PROJECT_NAME}"`, async () => {
    const list = asList(await api("/projects/", { token }));
    const found = list.find((p: Json) => p.name === PROJECT_NAME);
    if (found) return found;
    return api("/projects/", {
      method: "POST",
      token,
      body: { name: PROJECT_NAME, organisation: org.id },
    });
  });

  const environments: Json[] = [];
  for (const name of ENVIRONMENTS) {
    const env = await step(`ensure environment "${name}"`, async () => {
      const list = asList(await api(`/environments/?project=${project.id}`, { token }));
      const found = list.find((e: Json) => e.name === name);
      if (found) return found;
      return api("/environments/", {
        method: "POST",
        token,
        body: { name, project: project.id },
      });
    });
    environments.push(env);

    const warehouse = await step(`  connect warehouse (${name})`, async () => {
      const existing = await api(`/environments/${env.api_key}/warehouse-connections/`, { token });
      const connection = Array.isArray(existing) ? existing[0] : existing;
      if (connection?.status === "connected") return connection;
      return api(`/environments/${env.api_key}/warehouse-connections/`, {
        method: "POST",
        token,
        body: {
          warehouse_type: "postgres",
          config: { source: "flagsmith_database" },
        },
      });
    });
    if (warehouse?.status !== "connected") {
      throw new Error(`warehouse for ${name} is ${warehouse?.status ?? "unknown"}`);
    }
    env.warehouse = warehouse;
  }

  const envFile = path.join(ROOT, "flagsmith.env");
  const existingCliKey = existsSync(envFile)
    ? readFileSync(envFile, "utf8").match(/FLAGSMITH_API_KEY_localhost_8000="?([^"\n]+)"?/)?.[1]
    : undefined;

  // A key on disk can belong to a database that no longer exists — `down -v`
  // leaves the file behind unless it was cleaned. Verify before trusting it,
  // or the next command fails with a 401 that looks like a permissions problem.
  let reusableKey: string | undefined;
  if (existingCliKey) {
    try {
      const check = await fetch(`${API}/organisations/`, {
        headers: { Authorization: `Api-Key ${existingCliKey}` },
      });
      if (check.ok) reusableKey = existingCliKey;
    } catch {
      /* unreachable instance: do not reuse */
    }
    if (!reusableKey) console.log(c.dim("  stale API key on disk, minting a new one"));
  }

  const cliKey =
    reusableKey ??
    (await step("mint organisation API key", async () => {
      const key = await api(`/organisations/${org.id}/master-api-keys/`, {
        method: "POST",
        token,
        body: { name: "Trial CLI", is_admin: true },
      });
      return key.key as string;
    }));

  const production = environments.find((e) => e.name === "Production")!;
  const development = environments.find((e) => e.name === "Development")!;

  await step("write credential files", async () => {
    writeFileSync(
      envFile,
      `# Generated by scripts/bootstrap.ts — do not commit\nexport FLAGSMITH_API_URL=${BASE}\nexport FLAGSMITH_API_KEY_localhost_8000="${cliKey}"\n`,
    );
    chmodSync(envFile, 0o600);

    writeFileSync(
      path.join(ROOT, ".env.local"),
      [
        "# Generated by scripts/bootstrap.ts — do not commit",
        `FLAGSMITH_API_URL=${BASE}`,
        `FLAGSMITH_API_KEY=${cliKey}`,
        `FLAGSMITH_ORG_ID=${org.id}`,
        `FLAGSMITH_PROJECT_ID=${project.id}`,
        `FLAGSMITH_ENVIRONMENT_KEY=${production.api_key}`,
        `FLAGSMITH_DEVELOPMENT_ENVIRONMENT_KEY=${development.api_key}`,
        `FLAGSMITH_DEMO_EMAIL=${ADMIN_EMAIL}`,
        `FLAGSMITH_DEMO_PASSWORD=${ADMIN_PASSWORD}`,
        "",
      ].join("\n"),
    );
  });

  await step("write trial.config.json", async () => {
    writeFileSync(
      path.join(ROOT, "trial.config.json"),
      `${JSON.stringify(
        {
          apiUrl: BASE,
          organisationId: org.id,
          projectId: project.id,
          environment: "Production",
          environmentKey: production.api_key,
        },
        null,
        2,
      )}\n`,
    );
  });

  // A plausible flag inventory for the project. Two jobs: the dashboard looks
  // like a real product when a judge browses it, and the token benchmark has a
  // representative number of flags to measure against on a fresh instance.
  const DEMO_FLAGS: Array<{
    name: string;
    description: string;
    enabled: boolean;
    value: string | null;
  }> = [
    {
      name: "onboarding_quiz_v2",
      description: "Ask three questions before the first dashboard.",
      enabled: true,
      value: "quiz",
    },
    {
      name: "dashboard_sample_data",
      description: "Pre-fill a new workspace with sample charts.",
      enabled: false,
      value: null,
    },
    {
      name: "exports_csv_beta",
      description: "Download any chart as CSV.",
      enabled: true,
      value: "on",
    },
    {
      name: "dark_mode_default",
      description: "Open the app in dark mode for new accounts.",
      enabled: true,
      value: "dark",
    },
    {
      name: "checkout_paypal_button",
      description: "Show PayPal next to card at checkout.",
      enabled: false,
      value: null,
    },
    {
      name: "slack_digest_weekly",
      description: "Monday summary posted to a Slack channel.",
      enabled: false,
      value: null,
    },
    {
      name: "sso_google_workspace",
      description: "Google Workspace single sign-on for enterprise plans.",
      enabled: false,
      value: null,
    },
    {
      name: "warehouse_sync_v2",
      description: "Nightly sync to a customer warehouse.",
      enabled: false,
      value: null,
    },
  ];

  await step("seed the project's other flags", async () => {
    const existing = asList(
      await api(`/projects/${project.id}/features/?page_size=200`, { token }),
    );
    const present = new Set(existing.map((f: any) => f.name));
    for (const flag of DEMO_FLAGS) {
      if (present.has(flag.name)) continue;
      await api(`/projects/${project.id}/features/`, {
        method: "POST",
        token,
        body: {
          name: flag.name,
          type: "STANDARD",
          description: flag.description,
          default_enabled: flag.enabled,
          initial_value: flag.value,
        },
      });
    }
  });

  // Bind the official Flagsmith CLI so `flagsmith flag list` works with no setup.
  await step("bind the flagsmith CLI", async () => {
    writeFileSync(
      path.join(ROOT, "flagsmith.json"),
      `${JSON.stringify({ project: Number(project.id), environment: production.api_key }, null, 2)}\n`,
    );
  });

  // A plain remote-config flag, unrelated to the experiment: the pricing page
  // reads its headline from here so copy changes need no deploy. Seeding it
  // makes the demo self-contained and shows flags doing work beyond the test.
  await step("seed remote-config flag pricing_hero", async () => {
    const features = asList(await api(`/projects/${project.id}/features/?page_size=200`, { token }));
    if (features.some((f) => f.name === "pricing_hero")) return;
    await api(`/projects/${project.id}/features/`, {
      method: "POST",
      token,
      body: {
        name: "pricing_hero",
        type: "STANDARD",
        description: "Hero copy for the pricing page, as JSON. Remote config, not an experiment.",
        default_enabled: true,
        initial_value: JSON.stringify({
          eyebrow: "Pricing",
          headline: "Predictable pricing for\nteams that ship.",
          sub: "Every plan includes experiment readouts, so you can find out what works before you commit the quarter.",
        }),
      },
    });
  });

  // Point the demo app at this instance.
  await step("write demo-app/.env.local", async () => {
    writeFileSync(
      path.join(ROOT, "demo-app", ".env.local"),
      [
        `VITE_FLAGSMITH_ENVIRONMENT_ID=${production.api_key}`,
        `VITE_FLAGSMITH_API_URL=${BASE}/api/v1/`,
        `VITE_FLAGSMITH_EVENTS_URL=${BASE}/api/`,
        "",
      ].join("\n"),
    );
  });

  console.log(c.bold("\nReady.\n"));
  console.log(`  dashboard   ${BASE}`);
  console.log(`  login       ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
  console.log(`  project     ${PROJECT_NAME} (${project.id})`);
  console.log(`  env key     ${production.api_key} ${c.dim("(Production, client-side)")}`);
  console.log(`  CLI key     ${cliKey.slice(0, 12)}…  ${c.dim("in flagsmith.env")}`);
  console.log(c.dim("\n  next: node tooling/src/cli.ts apply --yes   (creates the demo flag, metrics and experiment)\n"));
}

main().catch((error) => {
  console.error(`\n${c.red("bootstrap failed")}\n${error.message}\n`);
  process.exit(1);
});
