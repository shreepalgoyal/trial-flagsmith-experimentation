import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import { c, sans } from "../theme";

/**
 * A lower-third that names what the screen just proved. Sits in the flow under
 * the terminal, so the composition is always balanced rather than pinned to the
 * bottom of the frame.
 */
export const Caption: React.FC<{
  label: string;
  text: string;
  at?: number;
  tone?: "pass" | "fail" | "dim";
}> = ({ label, text, at = 0, tone = "dim" }) => {
  const frame = useCurrentFrame();
  const t = frame / 30;
  const p = interpolate(t, [at, at + 0.5], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const rule = tone === "pass" ? c.pass : tone === "fail" ? c.fail : "rgba(255,255,255,0.22)";
  return (
    <div
      style={{
        width: 1760,
        marginTop: 52,
        opacity: p,
        transform: `translateY(${(1 - p) * 8}px)`,
        fontFamily: sans,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 9 }}>
        <div style={{ width: 42, height: 2, background: rule }} />
        <div
          style={{
            fontSize: 12,
            letterSpacing: 2.2,
            textTransform: "uppercase",
            color: tone === "pass" ? c.pass : tone === "fail" ? c.fail : c.inkDim,
          }}
        >
          {label}
        </div>
      </div>
      <div style={{ fontSize: 22, lineHeight: "30px", color: c.inkSoft, letterSpacing: -0.1 }}>{text}</div>
    </div>
  );
};
