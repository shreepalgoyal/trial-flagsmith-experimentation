import React from "react";
import { Img, staticFile } from "remotion";
import { c, mono, sans } from "../theme";

export type Callout = {
  x: number; // % of content width
  y: number; // % of content height
  w: number;
  h: number;
  label: string;
  at: number;
  tone?: "pass" | "dim" | "fail";
  place?: "above" | "below";
};

const ease = (t: number, at: number, dur = 0.5) => Math.max(0, Math.min(1, (t - at) / dur));

export const Browser: React.FC<{
  image: string;
  url: string;
  t: number;
  callouts?: Callout[];
  width?: number;
}> = ({ image, url, t, callouts = [], width = 1580 }) => {
  const contentH = Math.round((width * 1000) / 1600);

  return (
    <div
      style={{
        width,
        borderRadius: 14,
        overflow: "hidden",
        background: "#0E1216",
        border: `1px solid ${c.winEdge}`,
        boxShadow: "0 40px 100px rgba(0,0,0,0.6)",
      }}
    >
      <div
        style={{
          height: 52,
          background: "#12161A",
          borderBottom: "1px solid rgba(255,255,255,0.07)",
          display: "flex",
          alignItems: "center",
          padding: "0 18px",
          gap: 8,
        }}
      >
        {["#F0564A", "#E9B44C", "#43C463"].map((col) => (
          <div key={col} style={{ width: 11, height: 11, borderRadius: 6, background: col, opacity: 0.8 }} />
        ))}
        <div
          style={{
            marginLeft: 18,
            height: 30,
            flex: 1,
            background: "#0A0D10",
            border: "1px solid rgba(255,255,255,0.06)",
            borderRadius: 8,
            display: "flex",
            alignItems: "center",
            padding: "0 14px",
            fontFamily: mono,
            fontSize: 13,
            color: c.inkDim,
          }}
        >
          {url}
        </div>
      </div>

      <div style={{ position: "relative", height: contentH, background: "#fff" }}>
        <Img src={staticFile(image)} style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "top" }} />

        {callouts.map((k) => {
          const p = ease(t, k.at);
          const tone = k.tone === "pass" ? c.pass : k.tone === "fail" ? c.fail : "rgba(255,255,255,0.55)";
          return (
            <div
              key={k.label}
              style={{
                position: "absolute",
                left: `${k.x}%`,
                top: `${k.y}%`,
                width: `${k.w}%`,
                height: `${k.h}%`,
                border: `2px solid ${tone}`,
                borderRadius: 8,
                opacity: p * 0.95,
                boxShadow: `0 0 0 4px ${k.tone === "pass" ? "rgba(59,214,155,0.14)" : "rgba(255,255,255,0.06)"}`,
              }}
            />
          );
        })}
      </div>
    </div>
  );
};
