import { useCallback, useEffect, useMemo, useState } from "react";
import { experimentValue, initFlagsmith, remoteConfig, track } from "./flagsmith";

type Billing = "monthly" | "annual";

type Copy = {
  eyebrow: string;
  headline: string;
  sub: string;
};

const DEFAULT_COPY: Copy = {
  eyebrow: "Pricing",
  headline: "Predictable pricing for teams that ship.",
  sub: "Every plan includes experiment readouts, so you can find out what works before you commit the quarter.",
};

type Plan = {
  id: string;
  name: string;
  tagline: string;
  monthly: number | null;
  annual: number | null;
  featured?: boolean;
  features: string[];
};

const PLANS: Plan[] = [
  {
    id: "starter",
    name: "Starter",
    tagline: "For side projects and first experiments.",
    monthly: 0,
    annual: 0,
    features: ["1 workspace", "500 tracked events / month", "7-day history"],
  },
  {
    id: "team",
    name: "Team",
    tagline: "For product teams shipping every week.",
    monthly: 24,
    annual: 19,
    featured: true,
    features: [
      "Unlimited workspaces",
      "250k tracked events / month",
      "12-month history",
      "Experiment readouts",
      "Slack digests",
    ],
  },
  {
    id: "scale",
    name: "Scale",
    tagline: "For teams with real traffic and real audits.",
    monthly: 48,
    annual: 38,
    features: [
      "Everything in Team",
      "5M tracked events / month",
      "SSO + audit log",
      "Warehouse sync",
      "Priority support",
    ],
  },
];

const fmt = (n: number) => (n === 0 ? "Free" : `$${n}`);

export default function App() {
  const [billing, setBilling] = useState<Billing | null>(null);
  const [defaultBilling, setDefaultBilling] = useState<Billing>("monthly");
  const [variant, setVariant] = useState<string>("control");
  const [started, setStarted] = useState<Plan | null>(null);
  const [copy, setCopy] = useState<Copy>(DEFAULT_COPY);

  const debug = useMemo(
    () => new URLSearchParams(window.location.search).get("debug") === "1",
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await initFlagsmith();
      if (cancelled) return;
      // Resolving the experiment flag here records the exposure, at the point
      // the visitor actually sees the pricing table.
      const value = experimentValue("pricing_billing_default", "monthly");
      const resolved: Billing = value === "annual" ? "annual" : "monthly";
      setVariant(value === "annual" ? "annual_first" : "control");
      setDefaultBilling(resolved);
      setBilling(resolved);
      // Plain remote config, no experiment attached: the headline lives in
      // Flagsmith so copy changes do not need a deploy.
      setCopy(remoteConfig<Copy>("pricing_hero", DEFAULT_COPY));
      track("pricing_viewed");
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const chooseBilling = useCallback(
    (next: Billing) => {
      setBilling(next);
      track("billing_toggled");
      // Guardrail: friction from the default the experiment picked.
      if (next !== defaultBilling) track("billing_switched_away");
    },
    [defaultBilling],
  );

  const startTrial = useCallback(
    (plan: Plan) => {
      const price = billing === "annual" ? plan.annual : plan.monthly;
      const value = (price ?? 0) * (billing === "annual" ? 12 : 1);
      track("checkout_started", value);
      setStarted(plan);
    },
    [billing],
  );

  if (billing === null) {
    return (
      <main className="page">
        <div className="skeleton" aria-busy="true" aria-label="Loading pricing" />
      </main>
    );
  }

  return (
    <main className="page">
      <header className="nav">
        <div className="brand">
          <span className="spark" aria-hidden="true" />
          Ember
        </div>
        <nav>
          <a href="#pricing">Pricing</a>
          <a href="#docs">Docs</a>
          <a className="nav-cta" href="#pricing">
            Start free
          </a>
        </nav>
      </header>

      <section className="hero">
        <p className="eyebrow">{copy.eyebrow}</p>
        <h1>{copy.headline}</h1>
        <p className="sub">{copy.sub}</p>

        <div className="toggle" role="group" aria-label="Billing period">
          <button
            type="button"
            aria-pressed={billing === "monthly"}
            className={billing === "monthly" ? "on" : ""}
            onClick={() => chooseBilling("monthly")}
          >
            Monthly
          </button>
          <button
            type="button"
            aria-pressed={billing === "annual"}
            className={billing === "annual" ? "on" : ""}
            onClick={() => chooseBilling("annual")}
          >
            Annual <span className="save">save 20%</span>
          </button>
        </div>
      </section>

      <section className="plans" id="pricing">
        {PLANS.map((plan) => {
          const price = billing === "annual" ? plan.annual : plan.monthly;
          return (
            <article
              key={plan.id}
              className={`plan${plan.featured ? " featured" : ""}`}
            >
              {plan.featured && <span className="badge">Most popular</span>}
              <h2>{plan.name}</h2>
              <p className="tagline">{plan.tagline}</p>
              <p className="price">
                {fmt(price ?? 0)}
                {plan.monthly !== 0 && (
                  <span className="per">
                    /user
                    <br />
                    per month
                  </span>
                )}
              </p>
              {billing === "annual" && plan.monthly !== 0 && (
                <p className="billed">billed yearly</p>
              )}
              <button
                type="button"
                className="cta"
                onClick={() => startTrial(plan)}
                data-plan={plan.id}
              >
                Start free trial
              </button>
              <ul>
                {plan.features.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </article>
          );
        })}
      </section>

      {started && (
        <div className="toast" role="status">
          <strong>Trial started on {started.name}.</strong>
          <span>
            {billing === "annual" ? "Billed yearly." : "Billed monthly."} You can
            cancel any time.
          </span>
          <button type="button" onClick={() => setStarted(null)}>
            Dismiss
          </button>
        </div>
      )}

      <footer>
        <span>Ember Labs</span>
        <span className="fine">
          Pricing page instrumented with Flagsmith Experimentation
        </span>
      </footer>

      {debug && (
        <aside className="debug">
          <span className="dot" />
          flag <code>pricing_billing_default</code> →{" "}
          <code>{variant}</code>
        </aside>
      )}
    </main>
  );
}
