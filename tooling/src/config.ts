import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

export type Config = {
  apiUrl: string;
  token: string;
  projectId?: number;
  environment?: string;
  environmentKey?: string;
  root: string;
};

function parseEnvFile(file: string): Record<string, string> {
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

/** Walk up from cwd to find trial.config.json. */
export function findRoot(start = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, "trial.config.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadConfig(start = process.cwd()): Config {
  const root = findRoot(start) ?? path.resolve(start);
  const configPath = path.join(root, "trial.config.json");
  const file = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : {};

  // Local credentials take precedence over the environment, so a developer's
  // shell export cannot silently point a run at production.
  const envFile = parseEnvFile(path.join(root, ".env.local"));
  const pick = (...keys: string[]) => {
    for (const k of keys) if (envFile[k]) return envFile[k];
    for (const k of keys) if (process.env[k]) return process.env[k];
    return undefined;
  };

  const apiUrl = pick("FLAGSMITH_API_URL") ?? file.apiUrl ?? "http://localhost:8000";
  const token = pick("FLAGSMITH_API_KEY", "FLAGSMITH_TOKEN");
  if (!token) {
    throw new Error(
      `No Flagsmith API key found.\n` +
        `  Looked for FLAGSMITH_API_KEY in ${path.join(root, ".env.local")} and the environment.\n` +
        `  Run: node scripts/bootstrap.ts`,
    );
  }

  const environment = process.env.TRIAL_ENV ?? file.environment;

  return {
    apiUrl,
    token,
    projectId: Number(process.env.TRIAL_PROJECT ?? file.projectId) || undefined,
    environment,
    environmentKey: file.environmentKey,
    root,
  };
}
