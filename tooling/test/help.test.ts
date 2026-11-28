/**
 * Asking for help must never do anything.
 *
 * Two real defects sit behind these tests. `trial promote --help` used to fall
 * through to `promote` and *execute* it, because help was matched only as a
 * command name; and `loadConfig()` ran before dispatch, so a fresh clone with no
 * `.env.local` could not read the help at all — it died on a missing API key.
 *
 * A gate that can be talked into acting by a documentation flag is the same
 * class of failure this project exists to catch, so the assertions here are
 * deliberately blunt: exit 0, no credentials required, and not one request
 * reaches the fake API. If a help path ever starts a run, the request counter
 * catches it even when the output happens to look like help.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
const PKG = path.resolve(import.meta.dirname, "..", "package.json");

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

/** Every credential the loader looks for, removed. */
const NO_CREDENTIALS: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(FLAGSMITH|TRIAL)_/.test(key)),
);

let requests = 0;
let server: Server;
let apiUrl = "";
let workdir = "";

async function run(args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", CLI, ...args],
      { cwd: workdir, encoding: "utf8", env, maxBuffer: 10 * 1024 * 1024 },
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

const SUBCOMMANDS = [
  "plan",
  "apply",
  "approve",
  "enroll",
  "simulate",
  "readout",
  "promote",
  "rollback",
  "abort",
  "status",
];

before(async () => {
  workdir = mkdtempSync(path.join(tmpdir(), "trial-help-"));
  server = createServer((_req, res) => {
    requests++;
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  apiUrl = `http://127.0.0.1:${address.port}`;
});

after(() => {
  server.close();
});

describe("help answers before anything else can run", () => {
  for (const args of [[], ["help"], ["--help"], ["-h"]]) {
    it(`trial ${args.join(" ") || "(no args)"} prints usage and exits 0 with no credentials`, async () => {
      const result = await run(args, NO_CREDENTIALS);
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      assert.match(output, /lifecycle/, output);
      assert.doesNotMatch(output, /No Flagsmith API key/, "help must not need a key");
    });
  }

  for (const command of SUBCOMMANDS) {
    it(`trial ${command} --help prints usage instead of running ${command}`, async () => {
      const result = await run([command, "--help"], NO_CREDENTIALS);
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 0, output);
      assert.match(output, /lifecycle/, output);
      assert.doesNotMatch(output, /unknown command/, output);
      // The specific regression: these are the words a promote that actually
      // ran writes. Help must not contain them.
      assert.doesNotMatch(output, /promotable|resuming|nothing to apply|unknown command/, output);
    });
  }

  it("sends no request at all, even with credentials and a reachable API", async () => {
    requests = 0;
    const result = await run(["promote", "--help"], {
      ...process.env,
      FLAGSMITH_API_URL: apiUrl,
      FLAGSMITH_API_KEY: "ser.notarealkey",
      TRIAL_ENVIRONMENT_KEY: "helptestenv0001",
      TRIAL_PROJECT: "1",
      NO_COLOR: "1",
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.equal(requests, 0, "help opened a connection to the API");
  });

  it("reports the version in package.json, not a hardcoded string", async () => {
    const { version } = JSON.parse(readFileSync(PKG, "utf8"));
    const short = await run(["--version"], NO_CREDENTIALS);
    assert.equal(short.status, 0, `${short.stdout}${short.stderr}`);
    assert.match(short.stdout, new RegExp(`trial ${version.replace(/\./g, "\\.")}`), short.stdout);

    const long = await run(["--help"], NO_CREDENTIALS);
    assert.match(long.stdout, new RegExp(`v${version.replace(/\./g, "\\.")}`), long.stdout);
  });
});
