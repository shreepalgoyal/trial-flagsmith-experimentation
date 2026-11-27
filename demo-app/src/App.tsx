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
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState("");
  const [signedUp, setSignedUp] = useState(false);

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
      // The conversion event. It fires on the click because that is the moment
      // the visitor commits to starting a trial — the form below completes the
      // funnel but does not change what the experiment measures.
      track("checkout_started", value);
      setStarted(plan);
      setSignedUp(false);
    },
    [billing],
  );

  const completeSignup = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      if (!started) return;
      const price = billing === "annual" ? started.annual : started.monthly;
      track("signup_completed", (price ?? 0) * (billing === "annual" ? 12 : 1));
      setSignedUp(true);
    },
    [started, billing],
  );

  const closeSignup = useCallback(() => {
    setStarted(null);
    setSignedUp(false);
    setEmail("");
    setCompany("");
  }, []);

  useEffect(() => {
    if (!started) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeSignup();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [started, closeSignup]);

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
          <a href="#how">How it works</a>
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

      <section className="how" id="how">
        <h2>How Ember works</h2>
        <div className="how-grid">
          <article>
            <span className="step">1</span>
            <h3>Connect a source</h3>
            <p>
              Point Ember at your product events. It reads the stream and does
              not write to your database.
            </p>
          </article>
          <article>
            <span className="step">2</span>
            <h3>Ask a question</h3>
            <p>
              "Which onboarding step loses the most people?" Ember turns it into
              a query and runs it overnight.
            </p>
          </article>
          <article>
            <span className="step">3</span>
            <h3>Get the answer Monday</h3>
            <p>
              One page: the finding, the evidence, and how confident it is. No
              dashboard to babysit.
            </p>
          </article>
        </div>
      </section>

      {started && (
        <div className="overlay" onClick={closeSignup}>
          <div
            className="sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="signup-title"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="sheet-close"
              onClick={closeSignup}
              aria-label="Close"
            >
              ×
            </button>

            {signedUp ? (
              <div className="sheet-done">
                <div className="tick" aria-hidden="true">
                  ✓
                </div>
                <h2 id="signup-title">You're in.</h2>
                <p>
                  {started.name} ·{" "}
                  {billing === "annual" ? "billed yearly" : "billed monthly"}.
                  We sent a confirmation to {email || "your inbox"}.
                </p>
                <button type="button" className="cta" onClick={closeSignup}>
                  Back to pricing
                </button>
              </div>
            ) : (
              <>
                <h2 id="signup-title">Start your {started.name} trial</h2>
                <p className="sheet-sub">
                  {started.monthly === 0
                    ? "Free forever. No card needed."
                    : `${billing === "annual" ? `$${started.annual}` : `$${started.monthly}`}/user per month · ${
                        billing === "annual" ? "billed yearly" : "billed monthly"
                      } · 14 days free`}
                </p>

                <form onSubmit={completeSignup}>
                  <label>
                    Work email
                    <input
                      type="email"
                      required
                      autoFocus
                      placeholder="you@company.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  <label>
                    Company
                    <input
                      type="text"
                      required
                      placeholder="Ember Labs"
                      value={company}
                      onChange={(e) => setCompany(e.target.value)}
                    />
                  </label>
                  <button type="submit" className="cta">
                    Create account
                  </button>
                  <p className="sheet-fine">
                    No card required. Cancel any time.
                  </p>
                </form>
              </>
            )}
          </div>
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
