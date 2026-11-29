import React from "react";
import { c, mono, sans } from "../theme";

/** Fade only: the row keeps its space, so nothing shifts when the next line lands. */
const fade = (t: number, at: number, dur = 0.55) => Math.max(0, Math.min(1, (t - at) / dur));

/**
 * The opening slate. Not a title card: it is the experiment's own ground truth,
 * the two rates the narration is about to name, and it says out loud that the
 * traffic was synthetic.
 */
export const Slate: React.FC<{ t: number }> = ({ t }) => {
  const line = (label: string, mid: string, right: string, at: number, accent?: string) => (
    <div
      style={{
        display: "flex",
        alignItems: "baseline",
        padding: "24px 0",
        borderTop: "1px solid rgba(255,255,255,0.07)",
        opacity: fade(t, at),
      }}
    >
      <div style={{ width: 210, fontFamily: sans, fontSize: 19, letterSpacing: 0.4, color: c.inkDim }}>{label}</div>
      <div style={{ fontFamily: mono, fontSize: 40, color: accent ?? c.ink, letterSpacing: -0.5 }}>{mid}</div>
      <div style={{ fontFamily: mono, fontSize: 26, color: accent ?? c.inkSoft, marginLeft: 40 }}>{right}</div>
    </div>
  );

  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ width: 1330, opacity: fade(t, 0.1, 0.8) }}>
        <div
          style={{
            fontFamily: sans,
            fontSize: 13,
            letterSpacing: 2.4,
            textTransform: "uppercase",
            color: c.inkDim,
            marginBottom: 26,
          }}
        >
          synthetic traffic · planted effect · recovered by Trial
        </div>

        <div
          style={{
            fontFamily: sans,
            fontSize: 56,
            lineHeight: "68px",
            letterSpacing: -1.4,
            color: c.ink,
            marginBottom: 44,
          }}
        >
          Trial is an experiment safety tool
          <br />
          <span style={{ color: c.inkSoft }}>for Flagsmith.</span>
        </div>

        {line("planted", "4.200%  →  4.956%", "+18.0%", 4.5, c.amber)}
        {line("recovered", "4.36%  →  5.23%", "+20.1%", 9.2, c.pass)}
        {line("95% interval", "6.5 … 33.7%", "contains 18.0%", 11.4)}

        <div
          style={{
            marginTop: 34,
            fontFamily: sans,
            fontSize: 18,
            color: c.inkFaint,
            lineHeight: "26px",
            height: 52,
            opacity: fade(t, 12.0),
          }}
        >
          24,001 generated identities through the real Flagsmith SDK and analytics pipeline.
          <br />
          The interval is the engine&rsquo;s, not the simulator&rsquo;s.
        </div>
      </div>
    </div>
  );
};
