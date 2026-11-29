import React from "react";
import { AbsoluteFill, Audio, Sequence, staticFile, useCurrentFrame } from "remotion";
import { Segments } from "./segments";
import { c } from "./theme";
import TIMING from "./timing.json";

const FPS = TIMING.fps;

// Extra air after the last word of each segment. The picture is never cut on a
// syllable: the voice finishes, then the screen changes.
const HOLD: Record<string, number> = {
  open: 0.5,
  dev: 0.7,
  weaken: 0.6,
  approve: 1.0,
  check: 1.0,
  fixtures: 0.8,
  yaml: 1.0,
  app: 0.6,
  readout: 1.2,
  refusals: 1.0,
  flagsmith: 0.9,
  verify: 0.8,
  skill: 0.9,
  token: 1.0,
  close: 1.6,
};

const windows = TIMING.segments.map((s, i) => {
  const next = TIMING.segments[i + 1] as (typeof TIMING.segments)[number] | undefined;
  const from = Math.max(0, Math.round((s.start - (i === 0 ? 0 : 0.1)) * FPS));
  const wantTo = Math.round((s.end + (HOLD[s.id] ?? 0.7)) * FPS);
  const to = next ? Math.min(wantTo, Math.round(next.start * FPS)) : wantTo;
  return { id: s.id, from, to: Math.max(to, from + 12) };
});

export const DURATION = windows[windows.length - 1].to + Math.round(0.5 * FPS);

const Backdrop: React.FC = () => (
  <AbsoluteFill style={{ background: c.bg }}>
    <AbsoluteFill
      style={{
        background:
          "radial-gradient(1200px 700px at 50% -10%, rgba(64,86,102,0.22), transparent 70%), radial-gradient(900px 600px at 50% 120%, rgba(24,36,44,0.35), transparent 70%)",
      }}
    />
    <AbsoluteFill
      style={{
        backgroundImage:
          "linear-gradient(rgba(255,255,255,0.015) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.015) 1px, transparent 1px)",
        backgroundSize: "64px 64px",
        maskImage: "radial-gradient(ellipse at 50% 50%, black, transparent 78%)",
        WebkitMaskImage: "radial-gradient(ellipse at 50% 50%, black, transparent 78%)",
      }}
    />
  </AbsoluteFill>
);

const Layer: React.FC<{ id: string; dur: number }> = ({ id, dur }) => {
  const frame = useCurrentFrame();
  const Seg = Segments[id];
  if (!Seg) return null;
  return <Seg t={frame / FPS} dur={dur} />;
};

export const Film: React.FC = () => (
  <AbsoluteFill style={{ background: c.bg }}>
    <Backdrop />

    {windows.map((w) => (
      <Sequence key={w.id} from={w.from} durationInFrames={w.to - w.from} name={w.id}>
        <Layer id={w.id} dur={(w.to - w.from) / FPS} />
      </Sequence>
    ))}

    {TIMING.lines.map((l) => (
      <Sequence
        key={l.id}
        from={Math.round(l.start * FPS)}
        durationInFrames={Math.round(l.dur * FPS) + 2}
        name={`vo:${l.id}`}
      >
        <Audio src={staticFile(l.file)} />
      </Sequence>
    ))}
  </AbsoluteFill>
);
