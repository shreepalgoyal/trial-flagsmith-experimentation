import React, { useEffect, useState } from "react";
import { continueRender, delayRender, staticFile } from "remotion";

const CSS = `
@font-face {
  font-family: "Geist";
  src: url("${staticFile("fonts/Geist-Variable.woff2")}") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
@font-face {
  font-family: "Geist Mono";
  src: url("${staticFile("fonts/GeistMono-Variable.woff2")}") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: block;
}
`;

let began = false;

export const Fonts: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [handle] = useState(() => delayRender("Loading Geist"));
  useEffect(() => {
    if (began) {
      continueRender(handle);
      return;
    }
    began = true;
    const run = async () => {
      await Promise.all([
        document.fonts.load('400 16px "Geist"'),
        document.fonts.load('500 16px "Geist"'),
        document.fonts.load('600 16px "Geist"'),
        document.fonts.load('400 16px "Geist Mono"'),
        document.fonts.load('500 16px "Geist Mono"'),
      ]);
      continueRender(handle);
    };
    run().catch(() => continueRender(handle));
  }, [handle]);

  return (
    <>
      <style>{CSS}</style>
      {children}
    </>
  );
};
