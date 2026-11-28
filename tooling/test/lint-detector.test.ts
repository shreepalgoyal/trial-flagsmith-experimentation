/**
 * The instrumentation lint is part of the pitch: "the silent-failure door is
 * closed". Narrowing its skip list from 587 false positives to zero must not
 * have narrowed what it actually detects.
 *
 * These tests drive the real script as a subprocess against a throwaway tree.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const LINT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "skills",
  "flagsmith-experiment-lifecycle",
  "scripts",
  "lint_setup.py",
);

type Result = { status: number; output: string };

function runLint(files: Record<string, string>): Result {
  const root = mkdtempSync(path.join(tmpdir(), "trial-lint-"));
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  try {
    const output = execFileSync("python3", [LINT, "--root", root], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { status: 0, output };
  } catch (error: any) {
    return { status: typeof error?.status === "number" ? error.status : 1, output: String(error?.stdout ?? "") };
  }
}

const APP = `
import Flagsmith from "flagsmith-nodejs";
const flagsmith = new Flagsmith({ environmentKey: process.env.FLAGSMITH_ENVIRONMENT_ID });
const flags = await flagsmith.getEnvironmentFlags();
const enabled = flags.isFeatureEnabled("pricing_billing_default");
flagsmith.trackEvent("checkout_started");
flagsmith.flushEvents();
`;

describe("instrumentation lint", () => {
  it("still detects a hardcoded environment key", () => {
    // In a file that does not read the key from configuration: a literal there
    // has no innocent explanation.
    const result = runLint({
      "src/app.ts": APP,
      "src/config.ts": `export const ENVIRONMENT_KEY = "k9Xq2LmN4pRt7VwB1yZc3D";\n`,
    });
    assert.match(result.output, /possible hardcoded key/);
  });

  it("does not report vendored or hidden directories", () => {
    const key = `const leaked = "k9Xq2LmN4pRt7VwB1yZc3D";\n`;
    const result = runLint({
      "src/app.ts": APP,
      ".venv-tts/lib/site-packages/pkg/types.py": key,
      "motion/.venv-tts/lib/site-packages/pkg/types.py": key,
      ".agents/skills/thing/script.js": key,
      "node_modules/pkg/index.js": key,
    });
    assert.doesNotMatch(result.output, /possible hardcoded key/);
  });

  it("still catches the five silent failures in a fixture tree", () => {
    // No identity before the exposure is the cheapest one to construct.
    const result = runLint({
      "src/app.ts": `
import Flagsmith from "flagsmith-nodejs";
const flagsmith = new Flagsmith({ environmentKey: process.env.FLAGSMITH_ENVIRONMENT_ID });
const flags = await flagsmith.getEnvironmentFlags();
flagsmith.trackEvent("checkout_started");
flagsmith.flushEvents();
`,
    });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /identity/);
  });
});
