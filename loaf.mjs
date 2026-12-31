// what the longest tasks of a busy page-mode chart are made of
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { measure } from "./scripts/engine-worker-benchmark.mjs";
const server = await createServer({ configFile: false, logLevel: "error", cacheDir: "node_modules/.vite-harness", server: { host: "127.0.0.1", port: 0 } }); await server.listen();
const browser = await chromium.launch({ channel: "chromium", args: ["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader"] });
const start = browser.startTracing.bind(browser), stop = browser.stopTracing.bind(browser); let kept;
browser.startTracing = (page) => start(page, { categories: ["disabled-by-default-devtools.timeline", "blink.user_timing", "devtools.timeline", "blink", "cc", "toplevel", "gpu"] });
browser.stopTracing = async () => (kept = await stop());
const r = await measure(browser, server.resolvedUrls.local[0], { load: "heavy", charts: 1, mode: "page", gpu: "webgl2", seconds: 3, rate: 60, trades: 100, displayFrameMs: 16.7 });
console.log("LOAF", r.longFrames, r.longestTaskMs);
const events = JSON.parse(kept.toString()).traceEvents.filter((e) => e.ph === "X");
const tasks = events.filter((e) => e.name === "RunTask" && e.dur > 60000).sort((a, b) => b.dur - a.dur).slice(0, 3);
for (const task of tasks) {
  console.log("LOAF task", (task.dur / 1000).toFixed(1));
  for (const e of events.filter((e) => e.tid === task.tid && e.pid === task.pid && e !== task && e.ts >= task.ts && e.ts + e.dur <= task.ts + task.dur && e.dur > 3000).sort((a, b) => a.ts - b.ts).slice(0, 25)) console.log("LOAF   ", ((e.ts - task.ts) / 1000).toFixed(1), (e.dur / 1000).toFixed(1), e.name);
}
await browser.close(); await server.close();
