// Capture the two real surfaces the film cuts to.
//
//   node tools/shots.mjs
//
// Nothing here is faked: these are screenshots of the running stack, taken so
// the film can cut to a browser without a screen recorder. Beat 4 (the app
// under test) and Beat 6 (Flagsmith's own dashboard) are the only two beats
// that are not terminal output.

import { chromium } from "../../motion/node_modules/playwright-core/index.mjs";
import { mkdirSync } from "node:fs";
import path from "node:path";

const EXE =
  process.env.HOME +
  "/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

const OUT = path.resolve("public/shots");
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: EXE, headless: true });

// ---- Beat 4: the demo app, debug chip on --------------------------------
{
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 2,
  });
  await page.goto("http://localhost:5173/?debug=1", { waitUntil: "networkidle" });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: path.join(OUT, "app.png") });
  console.log("app.png");
  await page.close();
}

// ---- Beat 6: Flagsmith's experiment page --------------------------------
{
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 2,
  });
  await page.goto("http://localhost:8000/", { waitUntil: "domcontentloaded" });
  const email = page.locator('input[name="email"], input[type="email"]').first();
  await email.waitFor({ state: "visible", timeout: 30000 });
  await email.fill("admin@example.com");
  await page.fill('input[name="password"], input[type="password"]', "TrialDevPassword123!");
  await page.click('button[type="submit"]');
  await page.waitForTimeout(6000);
  await page.goto(
    "http://localhost:8000/project/1/environment/QoSMGXChKA82BSFzF5oZyr/experiments/1",
    { waitUntil: "domcontentloaded" },
  );
  await page.waitForTimeout(7000);
  await page.screenshot({ path: path.join(OUT, "flagsmith.png") });
  console.log("flagsmith.png");
  await page.close();
}

await browser.close();
