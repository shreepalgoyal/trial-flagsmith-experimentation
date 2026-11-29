import React from "react";
import { Composition } from "remotion";
import { DURATION, Film } from "./Film";
import { Fonts } from "./components/Fonts";

const Wrapped: React.FC = () => (
  <Fonts>
    <Film />
  </Fonts>
);

export const RemotionRoot: React.FC = () => (
  <Composition id="TrialDemo" component={Wrapped} durationInFrames={DURATION} fps={30} width={1920} height={1080} />
);
