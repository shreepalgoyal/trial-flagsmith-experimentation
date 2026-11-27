// Failure 01: the app is fine. The variation is the problem — it has no key,
// so Flagsmith has no label to attribute the exposure to and silently drops it.
import flagsmith from "@flagsmith/flagsmith";

await flagsmith.init({
  environmentID: "SOME_KEY",
  enableEvents: true,
  api: "http://localhost:8000/api/v1/",
  eventProcessorConfig: { eventsApiUrl: "http://localhost:8000/api/" },
});

export async function render(id: string) {
  await flagsmith.identify(id);
  const flag = flagsmith.getExperimentFlag("pricing_billing_default");
  // The bug: the metric is checkout_started (lowercase). This sends a different event.
  flagsmith.trackEvent("Checkout_Started");
  flagsmith.trackEvent("billing_switched_away");
  return flag;
}

window.addEventListener("beforeunload", () => {
  void flagsmith.flushEvents();
});
