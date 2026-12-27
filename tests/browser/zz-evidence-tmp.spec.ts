import { execSync, spawn, type ChildProcess } from "node:child_process";
import { test, type Page } from "@playwright/test";
import { buildBars, FUNCTIONAL_WEBGL_ARGS, INTERVAL_MS, installHistory } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

// Temporary: prints before/after pictures into the job log; removed in the next commit.
test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS), viewport: { width: 1000, height: 520 } });
let base: ChildProcess | undefined;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  execSync("test -d /tmp/ce-base/node_modules || (git fetch --depth 1 origin main && git worktree add --force /tmp/ce-base FETCH_HEAD && ln -s \"$PWD/node_modules\" /tmp/ce-base/node_modules)", { stdio: "inherit" });
  base = spawn("node", ["./node_modules/vite/bin/vite.js", "--configLoader", "native", "--port", "4174", "--strictPort"], { cwd: "/tmp/ce-base", stdio: "inherit" });
  for (let i = 0; i < 60; i++) {
    if (await fetch("http://127.0.0.1:4174/harness/").then((r) => r.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
});
test.afterAll(() => { base?.kill(); });

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(() => requestAnimationFrame(() => resolve()), 700)));
  const data = (await page.screenshot()).toString("base64");
  for (let i = 0; i * 6000 < data.length; i++) console.log(`SHOT ${name} ${i} ${data.slice(i * 6000, (i + 1) * 6000)}`);
}
async function open(page: Page, port: number, search: string): Promise<void> {
  await page.goto(`http://127.0.0.1:${port}/harness/${search}`);
  await page.waitForFunction(() => (window as any).__chartHarnessReady === true);
  await page.waitForFunction(() => Number(document.querySelector('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])')?.getAttribute("data-series-len")) > 0, undefined, { timeout: 30_000 });
}
async function columns(page: Page, count: number): Promise<void> {
  await page.evaluate(async (n) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view, session } = getChartRuntime("harness-chart")! as any;
    view.colWidth = view.area.width / n; view.offsetX = 0; session.invalidate();
  }, count);
}

for (const [side, port] of [["once", 4174], ["sonra", 4173]] as const) {
  test(`814 ${side}`, async ({ page }) => {
    const bars = buildBars(24).map((bar, i) => ({ ...bar, o: 60_000 + (i % 7) * 40, h: 60_260 + (i % 7) * 40, l: 59_840 + (i % 7) * 40, c: 60_120 + (i % 5) * 40 }));
    await installHistory(page, { bars });
    await open(page, port, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
    await columns(page, 30);
    await page.evaluate(async ({ first, interval }) => {
      const { getChartRuntime } = await import("/harness/chart.ts");
      const { drawings } = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext();
      const make = (id: string, type: string, bar: number, price: number, extra = {}) => ({ id, type, points: [{ time: first + bar * interval, price }], color: "#ffd54a", lineWidth: 2, locked: false, visible: true, market: "BINANCE_FUTURES:btcusdt", ...extra });
      drawings.addDrawingsBatch([make("h", "horizontal", 4, 60_330), make("v", "anchored-vwap", 6, 60_100), make("t", "text", 12, 60_420, { text: "Not" })]);
    }, { first: bars[0]!.t, interval: INTERVAL_MS });
    await shoot(page, `814-${side}`);
  });

  test(`804 ${side}`, async ({ page }) => {
    const bars = buildBars(10).map((bar, i) => ({ ...bar, o: 60_000 + (i % 4) * 30, h: 60_200 + (i % 4) * 30, l: 59_900 + (i % 4) * 30, c: 60_110 + (i % 3) * 30, cells: [] }));
    await installHistory(page, { bars });
    await open(page, port, "?chart=BINANCE_FUTURES:ondousdt&timeframe=15m&type=footprint&priceStep=10");
    await page.evaluate(async ({ first, interval }) => {
      const { getChartRuntime } = await import("/harness/chart.ts");
      const allow = await import("/src/core/syncAllowlist.ts") as any;
      const runtime = getChartRuntime("harness-chart")! as any;
      allow.setHostFootprintSupport?.("BINANCE_FUTURES:ondousdt", true);
      runtime.applyHostFootprintCells?.({
        market: "BINANCE_FUTURES:ondousdt", intervalMs: interval, priceStep: 10,
        bars: [9, 8, 7, 5].map((i) => ({ startTime: first + i * interval, cells: Array.from({ length: 30 }, (_, k) => ({ priceBin: 59_900 + (i % 4) * 30 + k * 10, buyVol: 1 + ((k * 5 + i) % 9), sellVol: 1 + ((k * 3 + i) % 7), count: 2 })) })),
      });
    }, { first: bars[0]!.t, interval: INTERVAL_MS });
    await columns(page, 10);
    await shoot(page, `804-${side}`);
  });
}
