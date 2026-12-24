import { expect, test, type Page } from "@playwright/test";
import { buildBars, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });
const BARS = 22;
const PIVOTS: ReadonlyArray<readonly [number, number]> = [[3, 60_000], [8, 60_900], [12, 60_350], [18, 61_200]];
function bars() {
  const path = [[0, 60_300], ...PIVOTS, [BARS - 1, 60_800]] as Array<[number, number]>;
  const at = (bar: number): number => {
    const next = path.findIndex(([index]) => index >= bar);
    if (next <= 0) return path[0]![1];
    const [a, from] = path[next - 1]!;
    const [b, to] = path[next]!;
    return from + ((to - from) * (bar - a)) / (b - a);
  };
  return buildBars(BARS).map((bar, i) => {
    const o = Math.round(at(Math.max(0, i - 0.5)));
    const c = Math.round(at(Math.min(BARS - 1, i + 0.5)));
    return { ...bar, o, c, h: Math.round(Math.max(o, c, at(i))), l: Math.round(Math.min(o, c, at(i))), v: 3, d: 1, cells: [[Math.floor(c / 10) * 10, 2, 1, 0, 0]] as typeof bar.cells };
  });
}
async function scene(page: Page, name: string, before: boolean, touch: boolean): Promise<void> {
  if (before) {
    for (const file of ["features/chart/ChartMagnetController", "features/chart/ChartInputController", "features/drawings/drawingGestures"]) {
      await page.route(new RegExp(`/src/${file}\\.ts`), (route) => route.continue({ url: `http://127.0.0.1:4173/src/${file}.before.ts` }));
    }
  }
  await installHistory(page, { bars: bars() });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
  await expect(page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])')).toHaveAttribute("data-series-len", String(BARS), { timeout: 30_000 });
  const points = await page.evaluate(async ({ pivots, columns }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const { view, session } = runtime;
    view.colWidth = view.area.width / columns;
    view.offsetX = 0;
    session.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 300));
    runtime.svc.getAnalysisContext().drawings.setTool("polyline");
    const canvas = document.querySelector('canvas[data-chart-surface="interaction"]')!.getBoundingClientRect();
    return pivots.map(([bar, price]) => ({ x: canvas.left + view.xOfIndex(bar) + 0.75 * view.colWidth, y: canvas.top + view.yOfPrice(price) }));
  }, { pivots: PIVOTS as unknown as Array<[number, number]>, columns: BARS + 3 });
  for (const point of points) {
    if (touch) await page.touchscreen.tap(point.x, point.y); else await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(500);
  }
  const placed = await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const { drawings } = runtime.svc.getAnalysisContext();
    drawings.finishDraft();
    runtime.session.invalidate();
    const { series } = runtime.pipeline;
    return drawings.list()[0].points.map((point: any) => (point.time - series.at(0).startTime) / series.config.intervalMs);
  });
  await page.waitForTimeout(500);
  console.log(`PLACED ${name} ${JSON.stringify(placed)}`);
  console.log(`SHOT ${name}.png ${(await page.screenshot()).toString("base64")}`);
}
for (const before of [true, false]) {
  const name = before ? "before" : "after";
  test.describe(name, () => {
    test.describe("desktop", () => {
      test.use({ viewport: { width: 1000, height: 560 } });
      test("shot", ({ page }) => scene(page, `${name}-desktop`, before, false));
    });
    test.describe("phone", () => {
      test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 600 }, deviceScaleFactor: 2 });
      test("shot", ({ page }) => scene(page, `${name}-phone`, before, true));
    });
  });
}
