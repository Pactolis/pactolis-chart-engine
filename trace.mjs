import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { measure } from "./scripts/engine-worker-benchmark.mjs";
mkdirSync("traces", { recursive: true });
const server = await createServer({ configFile: false, logLevel: "error", cacheDir: "node_modules/.vite-harness", server: { host: "127.0.0.1", port: 0 } }); await server.listen();
for (const gpu of ["webgl2", "canvas2d"]) for (const [mode, charts] of [["page", 1], ["each", 1], ["shared", 4]]) {
  const browser = await chromium.launch({ channel: "chromium", args: ["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader"] });
  const start = browser.startTracing.bind(browser), stop = browser.stopTracing.bind(browser); let kept;
  browser.startTracing = (page) => start(page, { categories: ["disabled-by-default-devtools.timeline", "blink.user_timing", "devtools.timeline", "blink", "cc", "viz", "benchmark", "graphics.pipeline", "input", "latencyInfo", "gpu", "disabled-by-default-viz.surface_id_flow"] });
  browser.stopTracing = async () => (kept = await stop());
  try {
    const r = await measure(browser, server.resolvedUrls.local[0], { load: "light", charts, mode, gpu, seconds: 2, rate: 60, trades: 100, displayFrameMs: 16.7, viewport: { width: 640, height: 400 } });
    console.log("T", gpu, mode, charts, r.inputToPaintP50.toFixed(1), r.inputToPaintP95.toFixed(1));
    writeFileSync(`traces/${gpu}-${mode}-${charts}.json.gz`, gzipSync(kept));
  } catch (e) { console.log("T FAIL", gpu, mode, e.message.slice(0, 300)); }
  await browser.close();
}
await server.close();
