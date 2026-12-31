import { expect, test, type Page } from "@playwright/test";

import { buildBars, FUNCTIONAL_WEBGL_ARGS, INTERVAL_MS, installHistory, openHarness, PRICE_STEP } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/**
 * CE #851 on a real chart with real input: with `smoothPriceAutoScale` on, the automatic price axis
 * glides to its new range after a pan or zoom. Every frame is recorded on the page, with the axis each surface was drawn with.
 */
test.use({ viewport: { width: 1000, height: 600 }, launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const MARKET = "BINANCE_FUTURES:btcusdt";
const BARS = 200;
const WICK = 100;
const PLOT_Y = 250;

interface Frame { readonly gpu: number; readonly annotation: number; readonly interaction: number; readonly at: number }
interface Watch { frames: Frame[]; target(): number; axis(): number; trade?(price: number): void }
declare global { interface Window { __axis851: Watch } }

/** Quiet bars and one long wick, which waits just left of the plot. */
async function open(page: Page, search = "&smoothaxis=1"): Promise<void> {
  // They end in the open bar, so that a trade made now belongs to it.
  const last = Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS;
  const bars = buildBars(BARS).map((bar, i) => {
    const open = 60_000 + 40 * Math.sin(i / 3);
    return {
      ...bar, t: last - (BARS - 1 - i) * INTERVAL_MS, o: open, c: open + 20, cells: [],
      h: i === WICK ? 64_000 : open + 60, l: i === WICK ? 57_000 : open - 40,
    };
  });
  await installHistory(page, { bars });
  // One hour asks for bars of its own; the same prices will do.
  const hour = 4 * INTERVAL_MS;
  const hourEnd = Math.floor(last / hour) * hour;
  await page.route(/\/history\?.*interval=3600000/, (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ ok: true, data: { bars: bars.map((bar, i) => ({ ...bar, t: hourEnd - (BARS - 1 - i) * hour })) } }),
  }));
  await openHarness(page, `?chart=${MARKET}&timeframe=15m&type=candlestick&priceStep=${PRICE_STEP}${search}`);
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", String(BARS), { timeout: 30_000 });
  await expect(hook).toHaveAttribute("data-history-loading", "false", { timeout: 30_000 });
  await page.evaluate(async (wick) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { View } = await import("/src/core/engine/view.ts");
    const { ChartAutoFit } = await import("/src/features/chart/ChartAutoFit.ts");
    const chart = getChartRuntime("harness-chart")! as any;
    const { view, session, pipeline } = chart;
    const series = pipeline.series;
    chart.setVisibleTimeRange({ from: series.timeOfIndex(wick + 2), to: series.timeOfIndex(wick + 52) });
    const frames: Frame[] = [];
    let current: { gpu?: number; annotation?: number; interaction?: number } = {};
    for (const [name, part] of [["gpu", session.renderer], ["annotation", session.annotationRenderer], ["interaction", session.interactionRenderer]] as const) {
      const render = part.render;
      part.render = function (...args: unknown[]) {
        current[name] = view.priceTop;
        return render.apply(this, args);
      };
    }
    const draw = session.renderDirtySurfaces;
    session.renderDirtySurfaces = function () {
      current = {};
      draw.call(this);
      if (current.gpu !== undefined) frames.push({ ...current, at: performance.now() } as Frame);
    };
    window.__axis851 = {
      frames,
      axis: () => view.priceTop,
      // What an immediate fit of the bars on screen would give.
      target: () => {
        const other = new View();
        other.area = { ...view.area };
        other.colWidth = view.colWidth;
        other.offsetX = view.offsetX;
        other.setScaleMode(view.priceScaleMode);
        new ChartAutoFit({ view: other, pipeline, renderer: session.renderer.autoscaleRange ? session.renderer : chart.renderer } as never).fitToData();
        return other.priceTop;
      },
    };
  }, WICK);
  await quiet(page);
}

/** Waits until the chart has drawn everything, then forgets the frames so far. */
async function quiet(page: Page): Promise<Frame[]> {
  return page.evaluate(async () => {
    const { frames } = window.__axis851;
    for (let still = 0; still < 20;) {
      const before = frames.length;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      still = frames.length === before ? still + 1 : 0;
    }
    return frames.splice(0);
  });
}

const axis = (page: Page) => page.evaluate(() => ({ axis: window.__axis851.axis(), target: window.__axis851.target() }));

/** The wheel deltas are chosen so that one event brings the wick in, or takes it out again. */
const pan = async (page: Page, deltaX: number): Promise<void> => {
  await page.mouse.move(500, PLOT_Y);
  await page.mouse.wheel(deltaX, 0);
};
const WICK_IN = -120;
const WICK_OUT = 120;

for (const gpu of ["webgl2", "canvas2d"]) {
  test(`a wick glides in fast and out slowly, on one axis per frame, and nothing is drawn afterwards (${gpu})`, async ({ page }) => {
    await open(page, `&smoothaxis=1&gpu=${gpu}`);
    const calm = (await axis(page)).axis;
    await pan(page, WICK_IN);
    const entering = await quiet(page);
    const wide = await axis(page);
    expect(wide.axis).toBe(wide.target);
    expect(wide.axis).toBeGreaterThan(calm + 1000);
    await pan(page, WICK_OUT);
    const leaving = await quiet(page);
    const back = await axis(page);
    expect(back.axis).toBe(back.target);
    expect(back.axis).toBeCloseTo(calm, 6);

    for (const [frames, direction, final] of [[entering, 1, wide.axis], [leaving, -1, back.axis]] as const) {
      expect(frames.length).toBeGreaterThan(3);
      for (const [i, frame] of frames.entries()) {
        expect(frame.annotation).toBe(frame.gpu);
        expect(frame.interaction).toBe(frame.gpu);
        if (i > 0) expect((frame.gpu - frames[i - 1]!.gpu) * direction).toBeGreaterThanOrEqual(0);
      }
      expect(frames.at(-1)!.gpu).toBe(final);
      expect(frames[0]!.gpu, "the first frame does not jump to the end").not.toBe(final);
    }
    const took = (frames: readonly Frame[]) => frames.at(-1)!.at - frames[0]!.at;
    expect(took(leaving)).toBeGreaterThan(took(entering));
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => window.__axis851.frames.length), "idle").toBe(0);
  });
}

for (const [name, search, prepare] of [
  ["reduced motion", "&smoothaxis=1", (page: Page) => page.emulateMedia({ reducedMotion: "reduce" })],
  ["smoothPriceAutoScale left at its default", "", async () => undefined],
] as const) {
  test(`${name}: the axis arrives with the pan itself`, async ({ page }) => {
    await prepare(page);
    await open(page, search);
    await pan(page, WICK_IN);
    const frames = await quiet(page);
    const { axis: now, target } = await axis(page);
    expect(now).toBe(target);
    expect(new Set(frames.map((frame) => frame.gpu))).toEqual(new Set([target]));
  });
}

test("a live price move is applied at once, and during a glide it renews the target", async ({ page }) => {
  await open(page);
  await page.evaluate(async (market) => {
    const { harnessChart } = await import("/harness/chart.ts");
    let id = 0;
    // The series takes a jump this big only once three trades in a row confirm it.
    window.__axis851.trade = (price) => {
      for (let i = 0; i < 3; i++) {
        const now = Date.now();
        harnessChart!.services.pushTrade(market, { id: String(++id), time: now, price, qty: 1, isBuy: true, liquidation: false, market, source: "live", receivedAt: now });
      }
    };
  }, MARKET);
  await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    (getChartRuntime("harness-chart") as any).goLatest();
  });
  await quiet(page);
  await page.evaluate(() => window.__axis851.trade!(61_000));
  const live = await quiet(page);
  const settled = await axis(page);
  expect(settled.axis).toBe(settled.target);
  expect(settled.axis, "the trade is on the chart").toBeGreaterThan(61_000);
  expect(new Set(live.map((frame) => frame.gpu)).size, "no steps in between").toBe(1);

  // Zoom out until the wick is in view, and let the price break out before the axis has moved.
  const during = await page.evaluate((y) => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="interaction"]')!;
    const start = window.__axis851.axis();
    for (let i = 0; i < 12; i++) canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, clientX: 800, clientY: y, bubbles: true, cancelable: true }));
    const wick = window.__axis851.target();
    window.__axis851.trade!(66_000);
    return { start, wick, axis: window.__axis851.axis() };
  }, PLOT_Y);
  expect(during.wick, "the wick is in view").toBeGreaterThan(during.start + 1000);
  // A target within a quarter pixel is taken at once, so the first wheel steps may move the axis that little.
  expect(Math.abs(during.axis - during.start), "neither the zoom nor the trade moved the axis yet").toBeLessThan(1);
  const steps = await quiet(page);
  const both = await axis(page);
  expect(both.axis).toBe(both.target);
  expect(both.axis).toBeGreaterThan(during.wick + 1000);
  expect(new Set(steps.map((frame) => frame.gpu)).size, "it glided there").toBeGreaterThan(3);
  for (const [i, step] of steps.slice(1).entries()) expect(step.gpu).toBeGreaterThanOrEqual(steps[i]!.gpu);
});

test("a drawing placed during a glide lands on the price under the pointer", async ({ page }) => {
  await open(page);
  await pan(page, WICK_IN);
  const placed = await page.evaluate(async (y) => {
    const { getChartRuntime, harnessChart } = await import("/harness/chart.ts");
    const chart = getChartRuntime("harness-chart")! as any;
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="interaction"]')!;
    const drawings = harnessChart!.services.drawings as any;
    drawings.setTool("horizontal");
    const init = { clientX: 500, clientY: y, button: 0, buttons: 1, pointerId: 1, bubbles: true, cancelable: true };
    canvas.dispatchEvent(new PointerEvent("pointerdown", init));
    const at = chart.view.priceOfY(y);
    canvas.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
    return { at, price: drawings.listCurrent().at(-1).points[0].price, axis: window.__axis851.axis(), target: window.__axis851.target() };
  }, PLOT_Y);
  expect(placed.axis, "the glide ended before the point was read").toBe(placed.target);
  expect(Math.abs(placed.price - placed.at)).toBeLessThanOrEqual(PRICE_STEP);
  await quiet(page);
  const line = await page.evaluate(async (price) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    return (getChartRuntime("harness-chart") as any).view.yOfPrice(price);
  }, placed.price);
  expect(Math.abs(line - PLOT_Y), "and the line stays under the pointer").toBeLessThan(2);
});

test("a capture and a timeframe change take the finished axis", async ({ page }) => {
  await open(page);
  await pan(page, WICK_IN);
  const captured = await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const chart = getChartRuntime("harness-chart")! as any;
    window.__axis851.frames.length = 0;
    await chart.session.captureCompositePng();
    return { drawn: window.__axis851.frames[0]!.gpu, target: window.__axis851.target() };
  });
  expect(captured.drawn).toBe(captured.target);

  await quiet(page);
  await pan(page, WICK_OUT);
  await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const chart = getChartRuntime("harness-chart")!;
    chart.updateState({ ...chart.getState(), timeframe: "1h" });
  });
  await expect(page.locator('[data-testid="chart-hook"]')).toHaveAttribute("data-timeframe", "1h");
  await expect(page.locator('[data-testid="chart-hook"]')).toHaveAttribute("data-series-len", String(BARS));
  await expect(page.locator('[data-testid="chart-hook"]')).toHaveAttribute("data-history-loading", "false");
  await quiet(page);
  const after = await axis(page);
  expect(after.axis).toBe(after.target);
});
