import { Flagsmith } from "@flagsmith/nodejs";
import type { Protocol } from "./protocol.ts";

export type SimulateOptions = {
  protocol: Protocol;
  environmentKey: string;
  apiUrl: string;
  users: number;
  trueLift: number;
  baseRate: number;
  guardrailRate: number;
  seed: number;
  prefix: string;
  /** Identities evaluated concurrently. Each is a real API round trip. */
  concurrency?: number;
};

/** Deterministic PRNG so a run can be reproduced from its seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export type SimulateResult = {
  identities: number;
  exposures: Record<string, number>;
  conversions: number;
  guardrails: number;
  elapsedMs: number;
};

/**
 * Drive synthetic identities through the real SDK, against the real
 * environment, so the warehouse receives genuine exposures and conversions.
 *
 * The conversion probability is a declared behavioural model: identities in a
 * treatment arm convert at `baseRate * (1 + trueLift)`. That is the ground
 * truth the readout is then asked to recover.
 */
export async function simulate(options: SimulateOptions): Promise<SimulateResult> {
  const started = Date.now();
  const client = new Flagsmith({
    environmentKey: options.environmentKey,
    apiUrl: `${options.apiUrl.replace(/\/$/, "")}/api/v1/`,
    enableEvents: true,
    eventProcessorConfig: {
      eventsApiUrl: `${options.apiUrl.replace(/\/$/, "")}/api/`,
      maxBuffer: 500,
      flushInterval: 0,
    },
  });

  const exposures: Record<string, number> = {};
  let conversions = 0;
  let guardrails = 0;
  const plans = [24, 48];

  const visit = async (i: number) => {
    const identifier = `${options.prefix}-${String(i).padStart(5, "0")}`;
    const flag = await client.getExperimentFlag(
      options.protocol.flag.name,
      identifier,
    );
    const value = String((flag as any)?.value ?? options.protocol.flag.control.value);
    exposures[value] = (exposures[value] ?? 0) + 1;

    const rng = mulberry32(hashString(`${options.seed}:${identifier}`));
    const isTreatment = value !== String(options.protocol.flag.control.value);
    const rate = isTreatment ? options.baseRate * (1 + options.trueLift) : options.baseRate;

    if (rng() < rate) {
      const plan = plans[Math.floor(rng() * plans.length)];
      const annualised = value === "annual" ? plan * 12 : plan;
      client.trackEvent(options.protocol.metric.event, {
        identifier,
        value: annualised,
      });
      conversions++;
    }

    if (isTreatment && rng() < options.guardrailRate) {
      const guardrail = options.protocol.guardrails?.[0];
      if (guardrail) {
        client.trackEvent(guardrail.event, { identifier });
        guardrails++;
      }
    }
  };

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 8, 32));
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, options.users) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= options.users) return;
      await visit(index);
      if (index > 0 && index % 500 === 0) await client.flushEvents();
    }
  });
  await Promise.all(workers);

  await client.flushEvents();

  return {
    identities: options.users,
    exposures,
    conversions,
    guardrails,
    elapsedMs: Date.now() - started,
  };
}
