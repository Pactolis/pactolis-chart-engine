import { expect, test, type Page } from "@playwright/test";

import { buildBars, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/** CE#791 on a real chart: a press anywhere on a candle writes the point to the candle the HUD shows. */
test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const BARS = 24;
const SHARES = [0.1, 0.5, 0.9];
/** Every bar opens at its own price, so the HUD's "O" names the bar. */
const openOf = (bar: number): number => 60_100 + bar * 20;

async function openChart(page: Page, columns: number): Promise<void> {
  const bars = buildBars(BARS).map((bar, index) => {
    const o = openOf(index);
    // Bar 11 towers over its neighbours: its wick tips are the nearest levels beside it.
    return { ...bar, o, h: o + (index === 11 ? 600 : 60), l: o - (index === 11 ? 600 : 60), c: o + 30, v: 3, d: 1, cells: [[Math.floor(o / 10) * 10, 2, 1, 0, 0]] as typeof bar.cells };
  });
  await installHistory(page, { bars });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", String(BARS), { timeout: 30_000 });
  await page.evaluate(async (count) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view, session } = getChartRuntime("harness-chart")! as any;
    view.colWidth = view.area.width / count;
    view.offsetX = 0;
    session.invalidate();
  }, columns);
  await painted(page);
}

/** Resolves after the frame that paints everything the last input asked for. */
const painted = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Arms a price line with the given magnet and returns the page pixel at a share of a bar's column, on bar 11's upper wick tip. */
async function arm(page: Page, bar: number, share: number, magnetMode: "off" | "weak" | "strong"): Promise<{ x: number; y: number }> {
  return page.evaluate(async ({ bar, share, magnetMode, price }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { settings } = await import("/src/core/settings.ts");
    Object.assign(settings, { magnet: magnetMode !== "off", magnetMode: magnetMode === "strong" ? "strong" : "weak" });
    const runtime = getChartRuntime("harness-chart")! as any;
    const { drawings } = runtime.svc.getAnalysisContext();
    drawings.replace([]);
    drawings.setTool("horizontal");
    const canvas = document.querySelector('canvas[data-chart-surface="interaction"]')!.getBoundingClientRect();
    return { x: canvas.left + runtime.view.xOfIndex(bar) + share * runtime.view.colWidth, y: canvas.top + runtime.view.yOfPrice(price) };
  }, { bar, share, magnetMode, price: openOf(11) + 600 });
}

/** Bar of the only drawing's first point. */
const placedBar = (page: Page): Promise<number> => page.evaluate(async () => {
  const { getChartRuntime } = await import("/harness/chart.ts");
  const runtime = getChartRuntime("harness-chart")! as any;
  const { series } = runtime.pipeline;
  const drawings = runtime.svc.getAnalysisContext().drawings.list();
  return drawings.length === 1 ? (drawings[0].points[0].time - series.at(0).startTime) / series.config.intervalMs : -1;
});

test.describe("mouse", () => {
  test.use({ viewport: { width: 1200, height: 700 } });

  test("a click on a candle writes to the candle in the HUD, with the magnet off, weak and strong", async ({ page }) => {
    await openChart(page, BARS + 6);
    const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
    for (const magnet of ["off", "weak", "strong"] as const) for (const bar of [10, 11, 12]) for (const share of SHARES) {
      const at = await arm(page, bar, share, magnet);
      await page.mouse.move(at.x, at.y);
      await painted(page);
      await expect(hook).toHaveAttribute("data-hud", new RegExp(`O 60\\D?${openOf(bar) - 60_000}\\b`));
      await page.mouse.down();
      await page.mouse.up();
      expect(await placedBar(page), `magnet ${magnet}, bar ${bar} at ${share * 100}%`).toBe(bar);
    }
  });

  test("a click right of the last candle writes to that empty column's bar", async ({ page }) => {
    await openChart(page, BARS + 6);
    for (const bar of [BARS, BARS + 3]) for (const share of SHARES) {
      const at = await arm(page, bar, share, "off");
      await page.mouse.click(at.x, at.y);
      expect(await placedBar(page), `bar ${bar} at ${share * 100}%`).toBe(bar);
    }
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 700 }, deviceScaleFactor: 2 });

  test("a tap on a candle writes to that candle, with the magnet off and on", async ({ page }) => {
    await openChart(page, BARS + 2);
    for (const magnet of ["off", "weak", "strong"] as const) for (const share of SHARES) {
      const at = await arm(page, 10, share, magnet);
      await page.touchscreen.tap(at.x, at.y);
      await painted(page);
      expect(await placedBar(page), `magnet ${magnet} at ${share * 100}%`).toBe(10);
    }
  });
});
