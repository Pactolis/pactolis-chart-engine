import { expect, test, type CDPSession, type Page } from "@playwright/test";

import { buildBars, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/** CE#785 on a real chart: the harmonic tools placed, resumed and edited with a mouse, and placed with a finger. */
test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const BARS = 60;
/** Bars whose highs and lows turn at a rising Gartley: X, A, B, C, D as [bar, price]. */
const GARTLEY: ReadonlyArray<readonly [number, number]> = [[8, 60_000], [18, 61_000], [27, 60_382], [36, 60_774], [46, 60_214]];

type Point = { x: number; y: number };
type Pattern = { type: string; points: number; name: string | null };

function gartleyBars() {
  const path: ReadonlyArray<readonly [number, number]> = [[0, 60_300], ...GARTLEY, [BARS - 1, 60_700]];
  const priceAt = (bar: number): number => {
    const next = path.findIndex(([index]) => index >= bar);
    if (next <= 0) return path[0]![1];
    const [fromBar, from] = path[next - 1]!;
    const [toBar, to] = path[next]!;
    return from + ((to - from) * (bar - fromBar)) / (toBar - fromBar);
  };
  return buildBars(BARS).map((bar, index) => {
    const o = Math.round(priceAt(Math.max(0, index - 0.5)));
    const c = Math.round(priceAt(Math.min(BARS - 1, index + 0.5)));
    const h = Math.round(Math.max(o, c, priceAt(index)));
    const l = Math.round(Math.min(o, c, priceAt(index)));
    return { ...bar, o, h, l, c, v: 3, d: 1, cells: [[Math.floor(l / 10) * 10, 2, 1, 0, 0]] as typeof bar.cells };
  });
}

async function openChart(page: Page): Promise<Point[]> {
  await installHistory(page, { bars: gartleyBars() });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&type=candlestick");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", String(BARS), { timeout: 30_000 });
  // Every bar fits, on a phone too, with a few empty bars on the right.
  await page.evaluate(async (columns) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view, session } = getChartRuntime("harness-chart")! as any;
    view.colWidth = view.area.width / columns;
    view.offsetX = 0;
    session.invalidate();
  }, BARS + 8);
  await painted(page);
  return page.evaluate(async (pivots) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { view } = getChartRuntime("harness-chart")! as any;
    const canvas = document.querySelector('canvas[data-chart-surface="interaction"]')!.getBoundingClientRect();
    return pivots.map(([bar, price]) => ({ x: canvas.left + view.xOfIndex(bar) + view.colWidth / 2, y: canvas.top + view.yOfPrice(price) }));
  }, GARTLEY as Array<[number, number]>);
}

/** Resolves after the frame that paints everything the last input asked for. */
const painted = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Calls a drawing manager method and repaints; returns what the method returned when that is plain data. */
async function manager(page: Page, method: string, ...args: unknown[]): Promise<unknown> {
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

async function patterns(page: Page): Promise<Pattern[]> {
  return page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { loadExtendedDrawingTools } = await import("/src/features/drawings/extendedDrawingToolsLoader.ts");
    const { matchHarmonicPattern } = await loadExtendedDrawingTools();
    const { drawings } = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext();
    return drawings.list().map((drawing: any) => ({ type: drawing.type, points: drawing.points.length, name: matchHarmonicPattern(drawing.points) }));
  });
}

const shot = async (page: Page, name: string): Promise<void> => {
  await manager(page, "hasDraft");
  await page.waitForTimeout(400);
  await page.screenshot({ path: `test-results/shots-785/${name}.png` });
};

const nextLabel = async (page: Page): Promise<string | null | undefined> =>
  ((await manager(page, "getPlacementStatus")) as { nextLabel?: string | null } | null)?.nextLabel;

test.describe("mouse", () => {
  test.use({ viewport: { width: 1200, height: 700 } });

  async function click(page: Page, { x, y }: Point): Promise<void> {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await painted(page);
  }

  test("XABCD is placed with clicks, resumed for its last point, and renamed by dragging it", async ({ page }) => {
    const pivots = await openChart(page);
    const last = pivots[4]!;
    await manager(page, "setTool", "harmonic-xabcd");
    for (const [index, pivot] of pivots.slice(0, 4).entries()) {
      await click(page, pivot);
      await expect.poll(() => nextLabel(page)).toBe("ABCD"[index]);
    }
    await page.mouse.move(last.x - 30, last.y - 60);
    await shot(page, "zones");
    expect(await manager(page, "finishDraft")).toBe(true);
    expect(await patterns(page)).toEqual([{ type: "harmonic-xabcd", points: 4, name: null }]);

    const id = ((await manager(page, "list")) as Array<{ id: string }>)[0]!.id;
    expect(await manager(page, "resumeDraft", id)).toBe(true);
    await page.mouse.move(last.x - 30, last.y - 60);
    await painted(page);
    await page.keyboard.press("Escape");
    expect(await manager(page, "hasDraft")).toBe(false);
    expect(await patterns(page)).toEqual([{ type: "harmonic-xabcd", points: 4, name: null }]);

    expect(await manager(page, "resumeDraft", id)).toBe(true);
    await click(page, last);
    expect(await manager(page, "hasDraft")).toBe(false);
    expect(await patterns(page)).toEqual([{ type: "harmonic-xabcd", points: 5, name: "gartley" }]);
    await page.mouse.move(20, 20);
    await shot(page, "gartley-selected");
    await manager(page, "clearSelection");
    await shot(page, "gartley");
    await page.evaluate(async () => {
      const { getChartRuntime } = await import("/harness/chart.ts");
      const { drawings } = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext();
      (window as any).__kept = drawings.list();
      drawings.updateWithHistory(drawings.list()[0].id, { harmonicPattern: "bat" });
    });
    await shot(page, "chosen-bat");
    await page.evaluate(async () => {
      const { getChartRuntime } = await import("/harness/chart.ts");
      const { drawings } = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext();
      drawings.undo();
      const kept = (window as any).__kept;
      drawings.replace([{ ...kept[0], type: "polyline", showLabel: false }]);
    });
    await shot(page, "before-polyline");
    await page.evaluate(async () => {
      const { getChartRuntime } = await import("/harness/chart.ts");
      const { drawings } = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext();
      const kept = (window as any).__kept;
      drawings.replace([{ ...kept[0], points: kept[0].points.slice(0, 4) }]);
      drawings.resumeDraft(kept[0].id);
    });
    await click(page, last);
    await manager(page, "undo");
    expect(await patterns(page)).toEqual([{ type: "harmonic-xabcd", points: 4, name: null }]);
    await manager(page, "redo");

    // From AD/XA 0.786 down to 0.9, past Gartley's tolerance and inside no pattern B at 0.618 allows.
    await manager(page, "select", id);
    await page.mouse.move(last.x, last.y);
    await page.mouse.down();
    await page.mouse.move(last.x, last.y + (pivots[0]!.y - pivots[1]!.y) * 0.114, { steps: 5 });
    await page.mouse.up();
    expect(await patterns(page)).toEqual([{ type: "harmonic-xabcd", points: 5, name: null }]);
  });

  test("a double-click on the last point finishes without adding it again", async ({ page }) => {
    const pivots = await openChart(page);
    await manager(page, "setTool", "harmonic-abcd");
    for (const pivot of pivots.slice(1, 3)) await click(page, pivot);
    await page.mouse.dblclick(pivots[3]!.x, pivots[3]!.y);
    expect(await manager(page, "hasDraft")).toBe(false);
    expect(await patterns(page)).toEqual([{ type: "harmonic-abcd", points: 3, name: null }]);
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 700 }, deviceScaleFactor: 2 });

  async function tap(cdp: CDPSession, page: Page, { x, y }: Point): Promise<void> {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 0, radiusX: 8, radiusY: 8, force: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await painted(page);
  }

  test("both tools are placed with taps and finish on their last point", async ({ page }) => {
    const pivots = await openChart(page);
    const cdp = await page.context().newCDPSession(page);
    await manager(page, "setTool", "harmonic-xabcd");
    for (const [index, pivot] of pivots.entries()) {
      await tap(cdp, page, pivot);
      if (index < 4) await expect.poll(() => nextLabel(page)).toBe("ABCD"[index]);
    }
    expect(await manager(page, "hasDraft")).toBe(false);
    expect(await patterns(page)).toEqual([{ type: "harmonic-xabcd", points: 5, name: "gartley" }]);

    await shot(page, "phone-xabcd");
    await manager(page, "replace", []);
    await manager(page, "setTool", "harmonic-abcd");
    for (const pivot of pivots.slice(1)) await tap(cdp, page, pivot);
    expect(await manager(page, "hasDraft")).toBe(false);
    expect(await patterns(page)).toEqual([{ type: "harmonic-abcd", points: 4, name: null }]);
    await shot(page, "phone-abcd");
  });
});
