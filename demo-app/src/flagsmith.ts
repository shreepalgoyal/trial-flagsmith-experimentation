import flagsmith from "@flagsmith/flagsmith";

/**
 * Ember's Flagsmith wiring.
 *
 * Every experiment in this app resolves its variant through
 * `experimentValue()`, which calls `getExperimentFlag()` — the call that
 * records an exposure. Exposures are only counted for identities inside the
 * experiment's rollout, and only when the variation has a key, so nothing
 * here should be moved into a place where the visitor does not actually see
 * the change.
 */

const ENV_KEY = import.meta.env.VITE_FLAGSMITH_ENVIRONMENT_ID as string | undefined;
const API_URL =
  (import.meta.env.VITE_FLAGSMITH_API_URL as string | undefined) ??
  "http://localhost:8000/api/v1/";
const EVENTS_URL =
  (import.meta.env.VITE_FLAGSMITH_EVENTS_URL as string | undefined) ??
  "http://localhost:8000/api/";

let ready = false;

export function visitorId(): string {
  const key = "ember_visitor_id";
  let id = window.localStorage.getItem(key);
  if (!id) {
    id = `vis_${crypto.randomUUID()}`;
    window.localStorage.setItem(key, id);
  }
  return id;
}

export async function initFlagsmith(): Promise<boolean> {
  if (!ENV_KEY) {
    console.warn("[flagsmith] VITE_FLAGSMITH_ENVIRONMENT_ID is not set — running on fallbacks");
    return false;
  }
  try {
    await flagsmith.init({
      environmentID: ENV_KEY,
      enableEvents: true,
      api: API_URL,
      eventProcessorConfig: { eventsApiUrl: EVENTS_URL },
    });
    // Exposures and conversions are joined per identity, so identify before
    // the first experiment flag is evaluated.
    await flagsmith.identify(visitorId());
    ready = true;
  } catch (error) {
    console.warn("[flagsmith] init failed, falling back to control", error);
  }
  return ready;
}

/** Resolve a variation and record the exposure. */
export function experimentValue(feature: string, fallback: string): string {
  if (!ready) return fallback;
  try {
    const flag = flagsmith.getExperimentFlag(feature);
    const value = flag?.value;
    return typeof value === "string" && value.length > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

export function track(event: string, value?: number): void {
  if (!ready) return;
  try {
    flagsmith.trackEvent(event, value === undefined ? {} : { value });
  } catch {
    /* events never break the page */
  }
}

window.addEventListener("beforeunload", () => {
  if (ready) void flagsmith.flushEvents();
});
