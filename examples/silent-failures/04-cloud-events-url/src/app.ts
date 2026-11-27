// Failure 01: the app is fine. The variation is the problem — it has no key,
// so Flagsmith has no label to attribute the exposure to and silently drops it.
import flagsmith from "@flagsmith/flagsmith";

await flagsmith.init({
  environmentID: "SOME_KEY",
  enableEvents: true,
  api: "http://localhost:8000/api/v1/",
  // The bug: no eventsApiUrl. The SDK defaults to Flagsmith Cloud, so flags
  // come from localhost while events go to a warehouse we cannot see.
});

export async function render(id: string) {
  await flagsmith.identify(id);
  const flag = flagsmith.getExperimentFlag("pricing_billing_default");
  flagsmith.trackEvent("checkout_started");
  flagsmith.trackEvent("billing_switched_away");
  return flag;
}

window.addEventListener("beforeunload", () => {
  void flagsmith.flushEvents();
});
