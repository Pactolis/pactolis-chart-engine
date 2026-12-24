import { expect, test, type Page } from "@playwright/test";

import { buildBars, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/**
 * CE#771 with a real mouse on a real chart. The pixel ratio matters: only a canvas small enough for the
 * annotation bitmaps reuses them, and reusing them hid the draft.
 */
test.use({ viewport: { width: 1200, height: 700 }, deviceScaleFactor: 1, launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

/** Resolves after the frame that paints everything the last input asked for. */
const painted = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Pixels of one surface that changed since the previous call for it. */
async function changedPixels(page: Page, surface: "annotation" | "interaction"): Promise<number> {
  await painted(page);
  return page.evaluate((name) => {
    const source = document.querySelector<HTMLCanvasElement>(`canvas[data-chart-surface="${name}"]`)!;
    const copy = document.createElement("canvas");
    copy.width = source.width;
    copy.height = source.height;
    const context = copy.getContext("2d", { willReadFrequently: true })!;
    context.drawImage(source, 0, 0);
    const next = new Uint32Array(context.getImageData(0, 0, copy.width, copy.height).data.buffer);
    const store = window as unknown as { __previous771?: Record<string, Uint32Array> };
    const previous = (store.__previous771 ??= {})[name];
    store.__previous771[name] = next;
    return previous ? next.reduce((count, pixel, index) => count + (pixel === previous[index] ? 0 : 1), 0) : 0;
  }, surface);
}

async function click(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
}

test("every multi-point tool previews the drawing before its next point is placed", async ({ page }) => {
  await installHistory(page, { bars: buildBars(120) });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", "120", { timeout: 30_000 });

  const tools = await page.evaluate(async () => {
    const { DRAWING_TOOLS } = await import("/src/features/drawings/toolRegistry.ts");
    const { loadExtendedDrawingTools } = await import("/src/features/drawings/extendedDrawingToolsLoader.ts");
    await loadExtendedDrawingTools();
    return DRAWING_TOOLS.filter((tool) => tool.pointsRequired > 1 && tool.type !== "brush")
      .map((tool) => ({ type: tool.type as string, points: tool.pointsRequired as number }));
  });
  expect(tools.length).toBeGreaterThan(20);

  const setTool = (type: string | null) => page.evaluate(async (tool) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const { drawings } = runtime.svc.getAnalysisContext();
    drawings.setTool(null);
    drawings.replace([]);
    drawings.setTool(tool);
    runtime.session.invalidate();
  }, type);

  for (const { type, points } of tools) {
    await test.step(type, async () => {
      await setTool(type);
      await click(page, 400, 400);
      await changedPixels(page, "annotation");
      await page.mouse.move(500, 350);
      expect(await changedPixels(page, "annotation"), `${type}: the preview appears`).toBeGreaterThan(0);
      await page.mouse.move(600, 300);
      expect(await changedPixels(page, "annotation"), `${type}: the preview follows the pointer`).toBeGreaterThan(0);
      if (points < 3) return;
      await click(page, 600, 300);
      await changedPixels(page, "annotation");
      await page.mouse.move(650, 450);
      expect(await changedPixels(page, "annotation"), `${type}: the third point follows the pointer`).toBeGreaterThan(0);
    });
  }

  await setTool(null);
  await page.mouse.move(700, 300);
  await changedPixels(page, "annotation");
  await page.mouse.move(705, 300);
  expect(await changedPixels(page, "annotation"), "a crosshair move alone leaves the annotations as they are").toBe(0);
});
