import { expect, test, type Page } from "@playwright/test";

import { buildBars, FUNCTIONAL_WEBGL_ARGS, INTERVAL_MS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/** CE#804 on a real chart: the host gives cells part by part, a bar still waiting for its cells is a normal candle. */
test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS), viewport: { width: 1200, height: 700 } });

const MARKET = "BINANCE_FUTURES:ondousdt";
const BARS = 8;
const STEP = 10;

const painted = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Widest unbroken coloured run on the row through the middle of the bar's body, as a share of the bar's column. */
async function bodyShare(page: Page, bar: number): Promise<number> {
  const at = await page.evaluate(async (index) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view, pipeline } = getChartRuntime("harness-chart")! as any;
    const { open, close } = pipeline.series.at(index);
    const canvas = document.querySelector('canvas[data-chart-surface="interaction"]')!.getBoundingClientRect();
    return { x: canvas.left + view.xOfIndex(index), y: canvas.top + view.yOfPrice((open + close) / 2), width: view.colWidth };
  }, bar);
  const png = await page.screenshot({ clip: { x: Math.round(at.x), y: Math.round(at.y), width: Math.floor(at.width), height: 1 } });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, 1);
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, 1);
    let run = 0;
    let widest = 0;
    for (let x = 0; x < bitmap.width; x++) {
      const [r, g, b] = [data[x * 4]!, data[x * 4 + 1]!, data[x * 4 + 2]!];
      run = Math.max(r, g, b) - Math.min(r, g, b) > 60 ? run + 1 : 0;
      widest = Math.max(widest, run);
    }
    return widest / bitmap.width;
  }, png.toString("base64"));
}

test("host cells arrive in parts, and the bars still waiting stay normal candles", async ({ page }) => {
  const bars = buildBars(BARS).map((bar, i) => ({ ...bar, o: 60_000 + i * 20, h: 60_200 + i * 20, l: 59_900 + i * 20, c: 60_100 + i * 20, cells: [] }));
  const { historyRequests } = await installHistory(page, { bars });
  await openHarness(page, `?chart=${MARKET}&timeframe=15m&type=footprint&priceStep=${STEP}`);
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", String(BARS), { timeout: 30_000 });

  const chartType = () => page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    return getChartRuntime("harness-chart")!.getState().chartType;
  });
  expect(await chartType(), "nobody supplies cells yet").toBe("candlestick");

  const support = (provided: boolean) => page.evaluate(async ({ market, provided }) => {
    const { setHostFootprintSupport } = await import("/src/core/syncAllowlist.ts");
    setHostFootprintSupport(market, provided);
  }, { market: MARKET, provided });
  await support(true);
  expect(await chartType(), "the chart's own choice comes back").toBe("footprint");

  await page.evaluate(async (count) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view, session } = getChartRuntime("harness-chart")! as any;
    view.colWidth = view.area.width / count;
    view.offsetX = 0;
    session.invalidate();
  }, BARS);
  await painted(page);

  const requests = historyRequests.length;
  const give = (indexes: number[]) => page.evaluate(async ({ market, indexes, first, interval, step }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")!;
    const before = (runtime as any).view.offsetX;
    const result = runtime.applyHostFootprintCells!({
      market, intervalMs: interval, priceStep: step,
      bars: indexes.map((i) => ({
        startTime: first + i * interval,
        cells: Array.from({ length: 30 }, (_, k) => ({ priceBin: 59_900 + i * 20 + k * step, buyVol: 1 + ((k + i) % 5), sellVol: 1 + ((k * 3 + i) % 4), count: 2 })),
      })),
    });
    return { ...result, moved: (runtime as any).view.offsetX - before, waiting: runtime.getHostFootprintGaps!().length };
  }, { market: MARKET, indexes, first: bars[0]!.t, interval: INTERVAL_MS, step: STEP });

  expect(await give([7, 6])).toEqual({ applied: 2, rejected: [], stale: false, moved: 0, waiting: 6 });
  expect(await give([4])).toEqual({ applied: 1, rejected: [], stale: false, moved: 0, waiting: 5 });
  await painted(page);
  for (const bar of [1, 2, 3, 5]) expect(await bodyShare(page, bar), `bar ${bar} waits for its cells`).toBeGreaterThan(0.5);
  expect(historyRequests.length, "the engine asked nobody for cells").toBe(requests);

  await support(false);
  await painted(page);
  expect(await chartType()).toBe("candlestick");
  expect(await bodyShare(page, 6), "a supplied bar is a candle again").toBeGreaterThan(0.5);
});
