import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { measure } from "./scripts/engine-worker-benchmark.mjs";
const RE = /drawing|DispatchFrame|PushFrame|PrepareFrame|ActivateFrame|DrawAndSwap$|FireAnimationFrame|DrawFrame$|FinalizeFrame|BeginFrame/;
const server = await createServer({ configFile: false, logLevel: "error", cacheDir: "node_modules/.vite-harness", server: { host: "127.0.0.1", port: 0 } }); await server.listen();
for (const channel of ["chromium", undefined]) {
  const browser = await chromium.launch({ channel, args: ["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader"] });
  const stop = browser.stopTracing.bind(browser); let kept; browser.stopTracing = async () => (kept = await stop());
  const r = await measure(browser, server.resolvedUrls.local[0], { load: "light", charts: 1, mode: "each", gpu: "canvas2d", seconds: 2, rate: 60, trades: 100, displayFrameMs: 16.7, viewport: { width: 480, height: 270 } });
  console.log("CH ==", process.argv[2], channel, "drawn", r.inputToDrawnP50.toFixed(1), "screen", r.inputToScreenP50?.toFixed(1));
  await browser.close();
}
await server.close();
