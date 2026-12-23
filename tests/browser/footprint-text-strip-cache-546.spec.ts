import { expect, test, type Page } from "@playwright/test";
import type { WireBar } from "../../harness/historySource.js";
import { FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, installHistory, INTERVAL_MS, openHarness, PRICE_STEP } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/**
 * #546: WebGL2 footprint text through the per-bar text strip cache.
 *
 * The same dense footprint chart is panned with the strip cache off ("önce", the old direct
 * fillText path) and on ("sonra"). The spec logs the per-frame counts and layer timings for the
 * PR and checks that the strip path keeps fillText per frame at the order of the visible bar
 * count, blits one strip per visible bar and draws its text where the direct path does.
 */

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const BAR_COUNT = 240;
const CELLS_PER_BAR = 60;
const PAN_FRAMES = 40;
const PAN_STEP_PX = 4;
const COL_WIDTH_PX = 96;
const CELL_HEIGHT_PX = 16;


function buildDenseBars(): WireBar[] {
  const lastTime = Math.floor(FROZEN_NOW / INTERVAL_MS) * INTERVAL_MS;
  const firstTime = lastTime - (BAR_COUNT - 1) * INTERVAL_MS;
  return Array.from({ length: BAR_COUNT }, (_, index) => {
    const base = 60_000 + Math.round(Math.sin(index / 9) * 12) * PRICE_STEP;
    const low = base - (CELLS_PER_BAR / 2) * PRICE_STEP;
    const high = low + (CELLS_PER_BAR - 1) * PRICE_STEP;
    const cells: Array<[number, number, number, number, number]> = [];
    let volume = 0;
    let delta = 0;
    for (let c = 0; c < CELLS_PER_BAR; c++) {
      const buy = 1 + ((index * 7 + c * 3) % 23) * 0.37;
      const sell = 1 + ((index * 5 + c * 11) % 19) * 0.41;
      volume += buy + sell;
      delta += buy - sell;
      cells.push([low + c * PRICE_STEP, Number(buy.toFixed(2)), Number(sell.toFixed(2)), 0, 0]);
    }
    const open = low + Math.floor(CELLS_PER_BAR * 0.4) * PRICE_STEP;
    const close = low + Math.floor(CELLS_PER_BAR * 0.6) * PRICE_STEP;
    return {
      t: firstTime + index * INTERVAL_MS,
      o: open,
      h: high,
      l: low,
      c: close,
      v: Number(volume.toFixed(2)),
      d: Number(delta.toFixed(2)),
      n: 100 + index,
      cells,
      lb: 0,
      ls: 0,
      completeness: "complete" as const,
      updatedAt: FROZEN_NOW,
    };
  });
}

interface ScenarioResult {
  strip: boolean;
  frames: number;
  visibleBars: number;
  directFillTextPerFrame: number;
  stripFillTextPerFrame: number;
  fillTextPerFrame: number;
  stripDrawPerFrame: number;
  stripBuildPerFrame: number;
  stripFallbacks: number;
  layerP50Ms: number;
  layerP95Ms: number;
  frameP95Ms: number;
  stripStats: { bytes: number; peakBytes: number; budgetBytes: number; entries: number } | null;
}

async function mountDenseFootprint(page: Page): Promise<string> {
  await page.setViewportSize({ width: 1400, height: 860 });
  await installHistory(page, { bars: buildDenseBars() });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveCount(1);
  await expect(hook).toHaveAttribute("data-history-loading", "false", { timeout: 30_000 });
  await expect(hook).toHaveAttribute("data-series-len", String(BAR_COUNT), { timeout: 30_000 });
  const backend = await hook.getAttribute("data-gpu-backend");
  if (backend !== "webgl2") test.skip(true, `WebGL2 backend unavailable (got ${backend ?? "none"})`);
  const id = await hook.getAttribute("data-panel-id");
  if (!id) throw new Error("missing panel id");
  return id;
}

/** Place the view on the dense bars, switch the strip cache and wait for a settled paint. */
async function placeView(page: Page, panelId: string, strip: boolean, offsetShiftPx = 0): Promise<{ enabled: boolean; cellHeight: number; textMode: string }> {
  return page.evaluate(async ({ panelId, strip, offsetShiftPx, colWidth, cellHeightPx, priceStep }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { ChartChange } = await import("/src/core/render/scene/chartScene.ts");
    const { cellTextModeFor } = await import("/src/core/render/chartLod.ts");
    const runtime = getChartRuntime(panelId)! as any;
    const overlay = runtime.overlay;
    const enabled = overlay.setFootprintTextStripCacheEnabled(strip) as boolean;
    overlay.invalidateWarmCaches();
    runtime.timeViewport?.ensurePendingLatestPlacement?.(runtime.pipeline.series.length);
    const view = runtime.view;
    view.colWidth = colWidth;
    view.offsetX = view.area.width - runtime.pipeline.series.length * colWidth - colWidth * 2 + offsetShiftPx;
    view.setPriceAutoScale(false);
    view.pricePerPx = priceStep / cellHeightPx;
    const mid = 60_000;
    view.priceTop = mid + view.area.height * 0.5 * view.pricePerPx;
    runtime.session.invalidate(ChartChange.Viewport);
    for (let i = 0; i < 4; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
    const cellHeight = Math.abs(view.yOfPrice(mid) - view.yOfPrice(mid + priceStep));
    const fpW = view.colWidth - view.candleStripWidth();
    return { enabled, cellHeight, textMode: cellTextModeFor(cellHeight, fpW) };
  }, { panelId, strip, offsetShiftPx, colWidth: COL_WIDTH_PX, cellHeightPx: CELL_HEIGHT_PX, priceStep: PRICE_STEP });
}

async function runPan(page: Page, panelId: string, strip: boolean): Promise<ScenarioResult> {
  await placeView(page, panelId, strip);
  return page.evaluate(async ({ panelId, strip, frames, stepPx }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { ChartChange } = await import("/src/core/render/scene/chartScene.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");
    const runtime = getChartRuntime(panelId)! as any;
    const view = runtime.view;
    const nextRaf = () => new Promise((resolve) => requestAnimationFrame(resolve));

    telemetry.resetPerformanceTelemetry();
    telemetry.configurePerformanceTelemetry({ enabled: true });
    for (let f = 0; f < frames; f++) {
      view.offsetX += stepPx;
      runtime.session.invalidate(ChartChange.Viewport);
      await nextRaf();
    }
    const snap = telemetry.snapshotPerformanceTelemetry();
    telemetry.configurePerformanceTelemetry({ enabled: false });
    const counter = (name: string) => snap.counters[name] ?? 0;
    const metric = (name: string) => snap.metrics[name] ?? { p50Ms: 0, p95Ms: 0 };
    const direct = counter("chart.annotation.footprint-text.fillText");
    const stripFill = counter("chart.annotation.footprint-text.strip.fillText");
    const stats = runtime.overlay.getFootprintTextStripCacheStats?.() ?? null;
    return {
      strip,
      frames,
      visibleBars: Math.ceil(view.area.width / view.colWidth) + 1,
      directFillTextPerFrame: direct / frames,
      stripFillTextPerFrame: stripFill / frames,
      fillTextPerFrame: (direct + stripFill) / frames,
      stripDrawPerFrame: counter("chart.annotation.footprint-text.strip.draw") / frames,
      stripBuildPerFrame: counter("chart.annotation.footprint-text.strip.build") / frames,
      stripFallbacks: counter("chart.annotation.footprint-text.strip.fallback"),
      layerP50Ms: metric("chart.annotation.layer.footprint-text.ms").p50Ms,
      layerP95Ms: metric("chart.annotation.layer.footprint-text.ms").p95Ms,
      frameP95Ms: metric("chart.frame.render.ms").p95Ms,
      stripStats: stats
        ? { bytes: stats.bytes, peakBytes: stats.peakBytes, budgetBytes: stats.budgetBytes, entries: stats.entries }
        : null,
    };
  }, { panelId, strip, frames: PAN_FRAMES, stepPx: PAN_STEP_PX });
}

interface InkColumn { left: number; right: number; top: number; bottom: number; pixels: number }

/** Ink bounds of the annotation surface per bar column inside the plot. */
async function annotationInk(page: Page, panelId: string): Promise<{ dpr: number; columns: Array<InkColumn | null> }> {
  return page.evaluate(async ({ panelId }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime(panelId)! as any;
    const view = runtime.view;
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="annotation"]')!;
    const ctx = canvas.getContext("2d")!;
    const dpr = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const series = runtime.pipeline.series;
    const columns: Array<InkColumn | null> = [];
    const top = Math.ceil(view.area.top * dpr) + 2;
    const bottom = Math.floor((view.area.top + view.area.height) * dpr) - 2;
    for (let i = 0; i < series.length; i++) {
      const x0 = view.xOfIndex(i);
      const x1 = x0 + view.colWidth;
      if (x0 < view.area.left + view.colWidth || x1 > view.area.left + view.area.width - view.colWidth) continue;
      const px0 = Math.ceil(x0 * dpr) + 1;
      const px1 = Math.floor(x1 * dpr) - 1;
      let col: InkColumn | null = null;
      for (let y = top; y < bottom; y++) {
        for (let x = px0; x < px1; x++) {
          if (image[(y * canvas.width + x) * 4 + 3] < 128) continue;
          if (!col) col = { left: x, right: x, top: y, bottom: y, pixels: 0 };
          col.left = Math.min(col.left, x);
          col.right = Math.max(col.right, x);
          col.top = Math.min(col.top, y);
          col.bottom = Math.max(col.bottom, y);
          col.pixels++;
        }
      }
      columns.push(col);
    }
    return { dpr, columns };
  }, { panelId });
}

test("#546 WebGL2 footprint text strip cache: before/after pan and text position parity", async ({ page }, testInfo) => {
  testInfo.setTimeout(120_000);
  const panelId = await mountDenseFootprint(page);

  const defaultEnabled = await page.evaluate(async (id) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    return (getChartRuntime(id) as any).overlay.isFootprintTextStripCacheEnabled() as boolean;
  }, panelId);
  expect(defaultEnabled).toBe(true);

  const placed = await placeView(page, panelId, false);
  expect(placed.textMode).not.toBe("hidden");

  const before = await runPan(page, panelId, false);
  const after = await runPan(page, panelId, true);
  const report = { textMode: placed.textMode, cellHeight: placed.cellHeight, before, after };
  console.log(`[#546] webgl2 footprint text ${JSON.stringify(report)}`);
  await testInfo.attach("footprint-text-strip-cache-546.json", { body: JSON.stringify(report, null, 2), contentType: "application/json" });

  expect(before.directFillTextPerFrame).toBeGreaterThan(before.visibleBars * 4);
  expect(after.stripDrawPerFrame).toBeGreaterThan(0);
  expect(after.stripDrawPerFrame).toBeLessThanOrEqual(after.visibleBars + 2);
  expect(after.fillTextPerFrame).toBeLessThanOrEqual(before.fillTextPerFrame * 0.25);
  expect(after.stripStats).not.toBeNull();
  expect(after.stripStats!.peakBytes).toBeLessThanOrEqual(after.stripStats!.budgetBytes);

  // Text position parity: the same view painted through both paths.
  await placeView(page, panelId, false);
  const directInk = await annotationInk(page, panelId);
  await placeView(page, panelId, true);
  const stripInk = await annotationInk(page, panelId);
  expect(stripInk.columns.length).toBe(directInk.columns.length);
  let compared = 0;
  let maxDelta = 0;
  for (let i = 0; i < directInk.columns.length; i++) {
    const a = directInk.columns[i];
    const b = stripInk.columns[i];
    expect(Boolean(a)).toBe(Boolean(b));
    if (!a || !b) continue;
    compared++;
    const delta = Math.max(
      Math.abs(a.left - b.left),
      Math.abs(a.right - b.right),
      Math.abs(a.top - b.top),
      Math.abs(a.bottom - b.bottom),
    ) / directInk.dpr;
    maxDelta = Math.max(maxDelta, delta);
  }
  console.log(`[#546] text ink bounds compared=${compared} maxDeltaCssPx=${maxDelta}`);
  expect(compared).toBeGreaterThan(4);
  expect(maxDelta).toBeLessThanOrEqual(1);
});
