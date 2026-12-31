import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { measure } from "./scripts/engine-worker-benchmark.mjs";
for (const iso of [true, false]) {
  const server = await createServer({ configFile: false, logLevel: "error", cacheDir: "node_modules/.vite-harness", server: { host: "127.0.0.1", port: 0, headers: iso ? { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } : {} } }); await server.listen();
  for (const channel of ["chromium", undefined]) {
    const browser = await chromium.launch({ channel, args: ["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader"] });
    for (const [mode, load, slowPage, gpu, seconds] of [["page","heavy",undefined,"webgl2",3],["page","heavy",undefined,"canvas2d",3],["each","light",{everyMs:250,forMs:120},"webgl2",3],["page","light",{everyMs:250,forMs:120},"webgl2",3]]) {
      try { const r = await measure(browser, server.resolvedUrls.local[0], { load, charts: 1, mode, gpu, seconds, rate: 60, trades: 100, displayFrameMs: 16.7, slowPage });
      console.log("LOAF", iso, channel ?? "shell", mode, load, gpu, slowPage ? "slow" : "", r.longFrames, r.longFrameBlockingMs.toFixed(0), "long", r.blockingMs.toFixed(0), r.longestTaskMs, "busy", r.mainBusy.toFixed(0)); } catch (e) { console.log("LOAF", iso, channel, mode, load, gpu, e.message.slice(0, 200)); }
    }
    await browser.close();
  }
  await server.close();
}
