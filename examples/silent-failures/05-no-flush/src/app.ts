// Failure 05: a short-lived script. Events are batched, and the process exits
// before the buffer is sent, so every event is dropped without an error.
import { Flagsmith } from "@flagsmith/nodejs";

const client = new Flagsmith({
  environmentKey: "SOME_KEY",
  apiUrl: "http://localhost:8000/api/v1/",
  enableEvents: true,
  eventProcessorConfig: { eventsApiUrl: "http://localhost:8000/api/" },
});

const flag = await client.getExperimentFlag("pricing_billing_default", "user-1");
client.trackEvent("checkout_started", { identifier: "user-1" });
client.trackEvent("billing_switched_away", { identifier: "user-1" });

// The bug: the process exits before the buffer is sent.
export default flag;
