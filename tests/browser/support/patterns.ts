import { expect, type CDPSession, type Page } from "@playwright/test";

import { buildBars, installHistory, openHarness } from "./history.js";

export type Point = { x: number; y: number };
/** Turning points of a path, as [bar, price]. */
export type Pivots = ReadonlyArray<readonly [number, number]>;

/** Resolves after the frame that paints everything the last input asked for. */
export const painted = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Bars that walk from pivot to pivot, so each pivot is its bar's high or low. */
function barsAlong(pivots: Pivots, count: number) {
  const [first, last] = [pivots[0]!, pivots[pivots.length - 1]!];
  const path: Pivots = [[0, (first[1] + pivots[1]![1]) / 2], ...pivots, [count - 1, (last[1] + first[1]) / 2]];
  const priceAt = (bar: number): number => {
    const next = path.findIndex(([index]) => index >= bar);
    if (next <= 0) return path[0]![1];
    const [fromBar, from] = path[next - 1]!;
    const [toBar, to] = path[next]!;
    return from + ((to - from) * (bar - fromBar)) / (toBar - fromBar);
  };
  return buildBars(count).map((bar, index) => {
    const o = Math.round(priceAt(Math.max(0, index - 0.5)));
    const c = Math.round(priceAt(Math.min(count - 1, index + 0.5)));
    const h = Math.round(Math.max(o, c, priceAt(index)));
    const l = Math.round(Math.min(o, c, priceAt(index)));
    return { ...bar, o, h, l, c, v: 3, d: 1, cells: [[Math.floor(l / 10) * 10, 2, 1, 0, 0]] as typeof bar.cells };
  });
}

/** Opens a chart whose bars follow `pivots`, with every bar in view, and returns where the pivots are on the page. */
export async function openPatternChart(page: Page, pivots: Pivots, count = 60): Promise<Point[]> {
  await installHistory(page, { bars: barsAlong(pivots, count) });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", String(count), { timeout: 30_000 });
  await page.evaluate(async (columns) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view, session } = getChartRuntime("harness-chart")! as any;
    view.colWidth = view.area.width / columns;
    view.offsetX = 0;
    session.invalidate();
  }, count + 8);
  await painted(page);
  return page.evaluate(async (points) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view } = getChartRuntime("harness-chart")! as any;
    const canvas = document.querySelector('canvas[data-chart-surface="interaction"]')!.getBoundingClientRect();
    return points.map(([bar, price]) => ({ x: canvas.left + view.xOfIndex(bar) + view.colWidth / 2, y: canvas.top + view.yOfPrice(price) }));
  }, pivots as Array<[number, number]>);
}

/** Calls a drawing manager method and repaints; returns what the method returned when that is plain data. */
export async function manager(page: Page, method: string, ...args: unknown[]): Promise<unknown> {
  const result = await page.evaluate(async ({ method, args }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const value = runtime.svc.getAnalysisContext().drawings[method](...args);
    runtime.session.invalidate();
    return value;
  }, { method, args });
  await painted(page);
  return result;
}

export async function nextLabel(page: Page): Promise<string | null | undefined> {
  return ((await manager(page, "getPlacementStatus")) as { nextLabel?: string | null } | null)?.nextLabel;
}

export async function click(page: Page, { x, y }: Point): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  await painted(page);
}

export async function tap(cdp: CDPSession, page: Page, { x, y }: Point): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 0, radiusX: 8, radiusY: 8, force: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await painted(page);
}
