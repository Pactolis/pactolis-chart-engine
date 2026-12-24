import { expect, test, type Page } from "@playwright/test";

import { buildBars, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/** CE#768 with a real mouse on a real chart: grabbing handles, moving bodies, cursors, the magnet and a shared drawing store. */
test.use({ viewport: { width: 1200, height: 700 }, launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

type Point = { x: number; y: number };

async function openChart(page: Page): Promise<void> {
  await installHistory(page, { bars: buildBars(120) });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", "120", { timeout: 30_000 });
}

/** Replaces the drawings with one of `type` whose anchors sit at the given pixels, unselected; returns the anchors' real pixels. */
async function place(page: Page, type: string, points: Point[]): Promise<Point[]> {
  await page.evaluate(async ({ type, points }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const { drawings } = runtime.svc.getAnalysisContext();
    drawings.replace([{
      schemaVersion: 2, id: "d", type, color: "#4aa3ff", lineWidth: 1.5, locked: false, visible: true, market: runtime.state.market,
      points: points.map(({ x, y }) => runtime.screenToDrawingPoint(x, y)),
    }]);
    drawings.setMarket(runtime.state.market);
    drawings.clearSelection();
    runtime.session.invalidate();
  }, { type, points });
  return anchors(page);
}

const anchors = (page: Page): Promise<Point[]> => page.evaluate(async () => {
  const { getChartRuntime } = await import("/harness/chart.ts");
  const runtime = getChartRuntime("harness-chart")! as any;
  const series = runtime.pipeline.series;
  return runtime.svc.getAnalysisContext().drawings.list()[0].points.map((point: { time: number; price: number }) => ({
    x: runtime.view.xOfIndex(series.indexOfTime(point.time)) + runtime.view.colWidth / 2,
    y: runtime.view.yOfPrice(point.price),
  }));
});

const cursor = (page: Page): Promise<string> =>
  page.evaluate(() => document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="interaction"]')!.style.cursor);

async function drag(page: Page, from: Point, dx: number, dy: number): Promise<{ hover: string; held: string }> {
  await page.mouse.move(from.x, from.y);
  const hover = await cursor(page);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 5 });
  const held = await cursor(page);
  await page.mouse.up();
  return { hover, held };
}

function expectNear(actual: Point, expected: Point, column = 0): void {
  expect(Math.abs(actual.x - expected.x)).toBeLessThanOrEqual(column + 0.01);
  expect(Math.abs(actual.y - expected.y)).toBeLessThanOrEqual(0.01);
}

test("the mouse grabs handles from their edge, moves bodies whole, and sees the matching cursor", async ({ page }) => {
  await openChart(page);
  const half = 1200 / 120 / 2;

  let [a, b] = await place(page, "trend", [{ x: 300, y: 400 }, { x: 600, y: 300 }]) as [Point, Point];
  expect(await drag(page, { x: (a.x + b.x) / 2, y: 350 }, 40, 20)).toEqual({ hover: "move", held: "move" });
  let [movedA, movedB] = await anchors(page) as [Point, Point];
  expectNear(movedA, { x: a.x + 40, y: a.y + 20 }, half);
  expect(movedB.x - b.x).toBeCloseTo(movedA.x - a.x, 3);
  expect(movedB.y - b.y).toBeCloseTo(20, 3);

  // 6px off the handle and 1px of travel: the anchor follows by 1px instead of jumping under the pointer.
  expect(await drag(page, { x: movedA.x, y: movedA.y + 6 }, 1, 1)).toEqual({ hover: "grab", held: "grabbing" });
  const [nudged] = await anchors(page) as [Point, Point];
  expectNear(nudged, { x: movedA.x, y: movedA.y + 1 });

  [a, b] = await place(page, "rectangle", [{ x: 300, y: 200 }, { x: 600, y: 400 }]) as [Point, Point];
  expect(await drag(page, { x: 450, y: 300 }, 40, 20)).toEqual({ hover: "move", held: "move" });
  [movedA, movedB] = await anchors(page) as [Point, Point];
  expect(movedB.x - movedA.x).toBeCloseTo(b.x - a.x, 3);
  expect(movedB.y - movedA.y).toBeCloseTo(b.y - a.y, 3);

  // The corner without an anchor, then the bottom side.
  expect((await drag(page, { x: movedB.x + 5, y: movedA.y - 5 }, 0, -30)).hover).toBe("nesw-resize");
  const [cornerA, cornerB] = await anchors(page) as [Point, Point];
  expectNear(cornerA, { x: movedA.x, y: movedA.y - 30 });
  expectNear(cornerB, movedB);
  expect((await drag(page, { x: (cornerA.x + cornerB.x) / 2, y: cornerB.y + 8 }, 25, 30)).hover).toBe("ns-resize");
  const [sideA, sideB] = await anchors(page) as [Point, Point];
  expectNear(sideA, cornerA);
  expectNear(sideB, { x: cornerB.x, y: cornerB.y + 30 });

  await page.mouse.move(900, 600);
  expect(await cursor(page)).toBe("default");
});

test("a press uses the pressed chart's geometry when another chart painted last", async ({ page }) => {
  await openChart(page);
  const [a, b] = await place(page, "trend", [{ x: 300, y: 400 }, { x: 600, y: 300 }]) as [Point, Point];
  await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const { drawings } = runtime.svc.getAnalysisContext();
    const other = Object.create(runtime.view, { xOfIndex: { value: () => -500 }, yOfPrice: { value: () => -500 } });
    const press = drawings.setMarket.bind(drawings);
    // Runs right before every press: what a second, live chart on the same drawing store leaves behind.
    drawings.setMarket = (market: string) => {
      drawings.setHitTestContext(other, { indexForTime: () => 0, timeForIndex: () => 0 });
      press(market);
    };
  });
  await drag(page, a, 0, 30);
  const [movedA, movedB] = await anchors(page) as [Point, Point];
  expectNear(movedA, { x: a.x, y: a.y + 30 });
  expectNear(movedB, b);
});

test("the magnet still snaps a dragged handle and a price line, but not a whole drawing", async ({ page }) => {
  await openChart(page);
  const setMagnet = (on: boolean) => page.evaluate(async (magnet) => {
    const { settings } = await import("/src/core/settings.ts");
    Object.assign(settings, { magnet, magnetMode: "strong" });
  }, on);
  const priceAndBar = () => page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    const point = runtime.svc.getAnalysisContext().drawings.list()[0].points[0];
    const bar = runtime.pipeline.series.at(runtime.pipeline.series.indexOfTime(point.time));
    return { price: point.price, ohlc: [bar.open, bar.high, bar.low, bar.close] };
  });

  let [a, b] = await place(page, "trend", [{ x: 300, y: 400 }, { x: 600, y: 300 }]) as [Point, Point];
  await setMagnet(true);
  await drag(page, a, 40, -30);
  const handle = await priceAndBar();
  expect(handle.ohlc).toContain(handle.price);

  // A price line snaps to the bar under the pointer, wherever its own handle sits. The strong magnet may also
  // pick the bar's POC, so the expected price is what the magnet gives there on a chart without drawings.
  const snapped = await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")! as any;
    runtime.svc.getAnalysisContext().drawings.replace([]);
    return { magnet: runtime.screenToDrawingPoint(710, 325).price, raw: runtime.view.priceOfY(325) };
  });
  expect(snapped.magnet).not.toBe(snapped.raw);
  await setMagnet(false);
  await place(page, "horizontal", [{ x: 500, y: 300 }, { x: 500, y: 300 }]);
  await setMagnet(true);
  await drag(page, { x: 700, y: 300 }, 10, 25);
  expect((await priceAndBar()).price).toBe(snapped.magnet);

  await setMagnet(false);
  [a, b] = await place(page, "trend", [{ x: 300, y: 400 }, { x: 600, y: 300 }]) as [Point, Point];
  await setMagnet(true);
  await drag(page, { x: (a.x + b.x) / 2, y: 350 }, 0, 17);
  const [movedA] = await anchors(page) as [Point, Point];
  expectNear(movedA, { x: a.x, y: a.y + 17 });
});
