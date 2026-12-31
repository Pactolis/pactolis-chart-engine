import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { buildLiveChartData } from "./harness/liveChartData.mjs";
const server = await createServer({ configFile: false, logLevel: "error", server: { host: "127.0.0.1", port: 0 } }); await server.listen();
const browser = await chromium.launch({ channel: "chromium", args: ["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader"] });
const { bars, books } = buildLiveChartData();
for (const mode of ["page", "each"]) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
  await page.route(/\/history\?/, r => r.fulfill({ json: { ok: true, data: { bars }, meta: { schemaVersion: 1, generatedAt: Date.now(), footprint: { available: true, allowed: true, priceStep: 25 } } } }));
  await page.route(/heatmap\?/, r => { const q = new URL(r.request().url()).searchParams, f=+q.get("from"), t=+q.get("to"); return r.fulfill({ json: { ok: true, data: { schemaVersion: 1, generatedAt: Date.now(), base: "BTC", source: "single", resolution: "1h", bucketStep: 25, from: f, to: t, bars: books.filter(b => b.t >= f && b.t <= t) } } }); });
  await page.goto(server.resolvedUrls.local[0] + "harness/?gpu=webgl2");
  await page.evaluate(async ({ mode, price }) => {
    const { openCharts, busyChartState } = await import("/harness/engineCharts.ts");
    const [c] = openCharts({ mode, priceStep: 25, states: [await busyChartState("BINANCE_FUTURES:btcusdt")] });
    while (c.surface.status !== "ready" || c.root.querySelector("[data-testid=chart-hook]").getAttribute("data-history-loading") !== "false") await new Promise(r => setTimeout(r, 50));
    await c.probe("showHeatmap", 25); await c.probe("startTrades", { markets: ["BINANCE_FUTURES:btcusdt"], perSecond: 100, price });
    await new Promise(r => setTimeout(r, 2000)); await c.probe("stopMeasure"); await c.probe("settled"); await new Promise(r => setTimeout(r, 300));
  }, { mode, price: bars.at(-1).c });
  const b = (await page.screenshot({ type: "jpeg", quality: 60 })).toString("base64");
  for (let i = 0; i * 3000 < b.length; i++) console.log(`SHOT ${mode} ${i} ${b.slice(i * 3000, i * 3000 + 3000)}`);
}
await browser.close(); await server.close();
