import React from "react";
import { c, mono } from "../theme";

const KEY = "#8FB6C9";

const renderLine = (text: string) => {
  if (!text.trim()) return <span> </span>;
  if (text.trimStart().startsWith("#")) return <span style={{ color: c.inkFaint }}>{text}</span>;
  const m = text.match(/^(\s*-?\s*)([A-Za-z_][\w.]*)(:)(.*)$/);
  if (m) {
    return (
      <>
        <span style={{ color: c.inkDim }}>{m[1]}</span>
        <span style={{ color: KEY }}>{m[2]}</span>
        <span style={{ color: c.inkFaint }}>{m[3]}</span>
        <span style={{ color: c.inkSoft }}>{m[4]}</span>
      </>
    );
  }
  return <span style={{ color: c.inkSoft }}>{text}</span>;
};

export const FileView: React.FC<{
  lines: string[];
  t: number;
  dur: number;
  title: string;
  width?: number;
  viewport?: number;
  fontSize?: number;
  lineHeight?: number;
  highlight?: [number, number];
  highlightAt?: number;
  scroll?: boolean;
}> = ({
  lines,
  t,
  dur,
  title,
  width = 1500,
  viewport = 800,
  fontSize = 22,
  lineHeight = 28,
  highlight,
  highlightAt = 0,
  scroll = true,
}) => {
  const contentH = lines.length * lineHeight;
  const maxScroll = Math.max(0, contentH - viewport + 40);
  const p = Math.max(0, Math.min(1, t / Math.max(0.1, dur * 0.78)));
  const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
  const offset = scroll ? maxScroll * eased : 0;
  const hlOn = highlight && t >= highlightAt;

  return (
    <div
      style={{
        width,
        background: c.win,
        border: `1px solid ${c.winEdge}`,
        borderRadius: 16,
        boxShadow: "0 40px 90px rgba(0,0,0,0.55)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          height: 44,
          background: c.bar,
          borderBottom: "1px solid rgba(255,255,255,0.06)",
          display: "flex",
          alignItems: "center",
          padding: "0 18px",
          fontFamily: mono,
          fontSize: 13,
          color: c.inkDim,
        }}
      >
        <span style={{ color: c.inkFaint, marginRight: 10 }}>❯</span>
        {title}
      </div>

      <div style={{ height: viewport, overflow: "hidden", position: "relative" }}>
        <div
          style={{
            transform: `translateY(${-offset}px)`,
            padding: "22px 0 40px",
            fontFamily: mono,
            fontSize,
            lineHeight: `${lineHeight}px`,
            whiteSpace: "pre",
          }}
        >
          {lines.map((l, i) => {
            const inHl = hlOn && highlight && i >= highlight[0] && i <= highlight[1];
            return (
              <div
                key={i}
                style={{
                  display: "flex",
                  background: inHl ? "rgba(59,214,155,0.16)" : "transparent",
                  borderLeft: `2px solid ${inHl ? c.pass : "transparent"}`,
                }}
              >
                <div style={{ width: 62, textAlign: "right", paddingRight: 18, color: c.inkFaint, flexShrink: 0 }}>
                  {i + 1}
                </div>
                <div>{renderLine(l)}</div>
              </div>
            );
          })}
        </div>
        <div
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            background: "linear-gradient(to bottom, rgba(11,14,17,0.9) 0px, transparent 26px, transparent calc(100% - 26px), rgba(11,14,17,0.9) 100%)",
          }}
        />
      </div>
    </div>
  );
};
