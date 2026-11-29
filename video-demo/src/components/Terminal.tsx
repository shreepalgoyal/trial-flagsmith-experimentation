import React from "react";
import { c, mono } from "../theme";

export type Tone = "out" | "dim" | "ok" | "err" | "exit" | "head" | "cmd" | "amber";

export type Part = { t: string; tone?: Tone };
export type Row = { parts: Part[]; wrap?: boolean };

export type Staged = Row & { at: number; cmd?: boolean; cps?: number; noPrompt?: boolean };

export const row = (tone: Tone, text: string): Row => ({ parts: [{ t: text, tone }] });
export const mix = (...parts: Part[]): Row => ({ parts });

const TONE_COLOR: Record<Tone, string> = {
  out: c.inkSoft,
  dim: c.inkDim,
  ok: c.pass,
  err: c.fail,
  exit: c.inkDim,
  head: c.ink,
  cmd: c.ink,
  amber: c.amber,
};

/**
 * Turn a list of rows into timed rows. A command is typed at `cps`; everything
 * after it is a real terminal: printed a beat later, then dumped line by line.
 */
export function schedule(
  items: (Row & { cmd?: boolean; hold?: number; noPrompt?: boolean })[],
  opts: { start?: number; cps?: number; enter?: number; lineGap?: number } = {},
): Staged[] {
  const { start = 0.35, cps = 62, enter = 0.45, lineGap = 0.075 } = opts;
  let cursor = start;
  const out: Staged[] = [];
  for (const item of items) {
    if (item.cmd) {
      const text = item.parts.map((p) => p.t).join("");
      const typeDur = Math.max(0.55, Math.min(3.2, text.length / cps));
      out.push({ ...item, at: cursor, cps });
      cursor += typeDur + enter;
    } else {
      out.push({ ...item, at: cursor });
      cursor += (item.hold ?? lineGap);
    }
  }
  return out;
}

export const caretOn = (t: number) => Math.floor(t * 1.8) % 2 === 0;

export const Prompt: React.FC<{ size: number }> = ({ size }) => (
  <span style={{ color: c.cyan }}>{"❯ "}</span>
);

export const Terminal: React.FC<{
  rows: Staged[];
  t: number;
  title?: string;
  aside?: { text: string; tone: "pass" | "fail" | "dim" };
  width?: number;
  height?: number | null;
  fontSize?: number;
  lineHeight?: number;
  style?: React.CSSProperties;
}> = ({ rows, t, title = "zsh — 140×40", aside, width = 1760, height = null, fontSize = 20, lineHeight = 31, style }) => {
  const visible = rows.filter((r) => t >= r.at);
  const lastIndex = rows.findIndex((r) => r === visible[visible.length - 1]);

  return (
    <div
      style={{
        width,
        background: c.win,
        border: `1px solid ${c.winEdge}`,
        borderRadius: 16,
        boxShadow: "0 40px 90px rgba(0,0,0,0.55), 0 2px 0 rgba(255,255,255,0.04) inset",
        overflow: "hidden",
        fontFamily: mono,
        ...style,
      }}
    >
      <div
        style={{
          height: 44,
          background: c.bar,
          borderBottom: `1px solid rgba(255,255,255,0.06)`,
          display: "flex",
          alignItems: "center",
          padding: "0 18px",
          position: "relative",
        }}
      >
        {["#F0564A", "#E9B44C", "#43C463"].map((col) => (
          <div key={col} style={{ width: 12, height: 12, borderRadius: 6, background: col, marginRight: 8, opacity: 0.85 }} />
        ))}
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            textAlign: "center",
            fontSize: 13,
            letterSpacing: 0.2,
            color: c.inkDim,
          }}
        >
          {title}
        </div>
        {aside ? (
          <div
            style={{
              marginLeft: "auto",
              fontSize: 12,
              letterSpacing: 1.4,
              textTransform: "uppercase",
              color: aside.tone === "pass" ? c.pass : aside.tone === "fail" ? c.fail : c.inkDim,
              border: `1px solid ${aside.tone === "pass" ? "rgba(59,214,155,0.35)" : aside.tone === "fail" ? "rgba(240,90,79,0.35)" : "rgba(255,255,255,0.12)"}`,
              borderRadius: 999,
              padding: "4px 12px",
              position: "relative",
              zIndex: 2,
            }}
          >
            {aside.text}
          </div>
        ) : null}
      </div>

      <div style={{ padding: "26px 40px 34px", minHeight: height ?? Math.max(420, Math.min(660, rows.length * lineHeight + 74)), fontSize, lineHeight: `${lineHeight}px`, whiteSpace: "pre" }}>
        {visible.map((r, i) => {
          const local = t - r.at;
          const cmdText = r.parts.map((p) => p.t).join("");
          const typed = r.cmd ? Math.floor(Math.min(1, local * (r.cps ?? 62)) * cmdText.length) : Infinity;
          const typing = r.cmd && typed < cmdText.length;
          const isLast = i === lastIndex;
          return (
            <div
              key={i}
              style={{
                height: r.wrap ? undefined : lineHeight,
                whiteSpace: r.wrap ? "pre-wrap" : "pre",
                overflowWrap: "anywhere",
              }}
            >
              {r.cmd && !r.noPrompt ? <Prompt size={fontSize} /> : null}
              {r.cmd ? (
                <span style={{ color: c.ink }}>{cmdText.slice(0, typed)}</span>
              ) : (
                r.parts.map((p, j) => (
                  <span key={j} style={{ color: TONE_COLOR[p.tone ?? "out"], fontWeight: p.tone === "head" ? 600 : 400 }}>
                    {p.t}
                  </span>
                ))
              )}
              {isLast && caretOn(t) ? (
                <span
                  style={{
                    display: "inline-block",
                    width: fontSize * 0.52,
                    height: fontSize * 1.05,
                    background: c.ink,
                    opacity: 0.75,
                    verticalAlign: "text-bottom",
                    marginLeft: 2,
                    transform: "translateY(2px)",
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
};
