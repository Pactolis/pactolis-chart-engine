import { expect, test, type Page } from "@playwright/test";
import type { ChartCaptureReadiness } from "../../src/features/chart/captureReadiness.js";
import type { View } from "../../src/core/engine/view.js";
import type { FootprintSeries } from "../../src/core/model/footprint.js";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import { buildBars, FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, INTERVAL_MS, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

test.use({
  viewport: { width: 1200, height: 600 },
  deviceScaleFactor: 2,
  launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS),
});

const BARS_COUNT = 15_000;
const LEVELS_PER_BAR = 20;
const EXPECTED_CELLS = BARS_COUNT * LEVELS_PER_BAR;
const BASE_PRICE = 50_000;
const BUCKET_STEP = 25;
const HOOK_SELECTOR = '[data-testid="chart-hook"]:not([data-ft-synthetic="1"])';

type RuntimeProbe = {
  heatmapTexturePrototypeEnabled: boolean;
  view: View;
  pipeline: { series: FootprintSeries };
  getState(): ChartPanelState;
  updateState(state: ChartPanelState): void;
  getCaptureReadiness(): ChartCaptureReadiness;
  subscribeCaptureReadiness(cb: (snapshot: ChartCaptureReadiness) => void): () => void;
  setVisibleTimeRange(range: { from: number; to: number }): void;
  invalidate(): void;
  orderbookHeatmap: {
    hardMaxBars?: number;
    hardMaxCells?: number;
    hardMaxCachedChunks?: number;
    bars: Map<number, { t: number; cells: number[][] }>;
    chunks: Map<number, { status: string }>;
    inFlight: Set<AbortController>;
    releaseRasterCache(): void;
    setRasterCacheDisabledForTest(disabled: boolean): void;
    setCellRasterDisabledForTest(disabled: boolean): void;
    setSubpixelImageDataDisabledForTest?: (disabled: boolean) => void;
    getRasterDiagnostics(): {
      imageDataPaints: number;
      fillRectPaints: number;
      lastPaintedCells: number;
      lastFillRectCalls: number;
      totalPaintedCells: number;
      totalFillRectCalls: number;
      cacheHits: number;
      cacheMisses: number;
      motionReuses: number;
      tailPatches: number;
      storedBars: number;
    };
  };
  session: {
    captureCompositePng(): Promise<{ blob: Blob; width: number; height: number }>;
  };
};

function makeSubpixelHeatmapCells(barIndex: number): Array<[number, number, number]> {
  const cells: Array<[number, number, number]> = [];
  for (let level = 0; level < LEVELS_PER_BAR; level++) {
    const price = BASE_PRICE + level * BUCKET_STEP;
    const bid = 150_000 + ((barIndex + level) % 8) * 120_000;
    cells.push([price, bid, 0]);
  }
  return cells;
}

async function install15kSubpixelFixture(page: Page): Promise<string> {
  const topPrice = BASE_PRICE + (LEVELS_PER_BAR - 1) * BUCKET_STEP;
  const bars = buildBars(BARS_COUNT).map((bar) => ({
    ...bar,
    o: BASE_PRICE + 200,
    h: topPrice,
    l: BASE_PRICE,
    c: BASE_PRICE + 250,
    v: 10,
    d: 1,
    n: 10,
    cells: [[BASE_PRICE, 5, 5, 0, 0, 10, 5, 5]] as Array<[number, number, number, number, number, number, number, number]>,
    lb: 0,
    ls: 0,
  }));

  const firstTime = bars[0]!.t;
  const heatmapBars = bars.map((bar, barIndex) => ({
    t: bar.t,
    cells: makeSubpixelHeatmapCells(barIndex),
  }));

  await page.route(/\/history(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
    const candleOnly = q.get("includeFootprint") === "0";
    const meta = candleOnly
      ? { schemaVersion: 1, generatedAt: FROZEN_NOW }
      : {
          schemaVersion: 1,
          generatedAt: FROZEN_NOW,
          footprint: { available: true, allowed: true, priceStep: BUCKET_STEP },
          footprintCoverage: {
            status: "complete",
            requestedFrom: from,
            requestedTo: to,
            coveredFrom: from,
            coveredThrough: to,
          },
        };
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, data: { bars }, meta }),
    });
  });

  await page.route(/\/api\/orderbook\/heatmap(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
    const startIdx = Math.max(0, Math.floor((from - firstTime) / INTERVAL_MS));
    const endIdx = Math.min(heatmapBars.length - 1, Math.ceil((to - firstTime) / INTERVAL_MS));
    const slice = heatmapBars
      .slice(startIdx, endIdx + 1)
      .filter((bar) => bar.t >= from && bar.t <= to);
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        data: {
          schemaVersion: 1,
          generatedAt: FROZEN_NOW,
          base: "BTC",
          source: q.get("source") ?? "single",
          resolution: q.get("resolution") ?? "15m",
          bucketStep: Number(q.get("bucketStep") ?? BUCKET_STEP),
          from,
          to,
          bars: slice,
        },
      }),
    });
  });

  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&priceStep=25&priceStepResolved=0&dprcap=2");
  const hook = page.locator(HOOK_SELECTOR);
  await expect(hook).toHaveAttribute("data-history-loading", "false");
  await expect(hook).toHaveAttribute("data-series-len", String(BARS_COUNT));
  const id = await hook.getAttribute("data-panel-id");
  if (!id) throw new Error("Fixture: missing panel id");
  return id;
}

test("#454 15k bars x 20 levels (dpr=2, colWidth<0.5) Chromium benchmark: legacy fillRect vs column-aggregated ImageData", async ({ page }) => {
  test.setTimeout(90_000);
  const id = await install15kSubpixelFixture(page);

  const report = await page.evaluate(async ({ id, barsCount, expectedCells, basePrice, bucketStep, levelsPerBar }) => {
    const {
      getChartRuntime,
      updateOrderbookHeatmapSettings,
      setOrderbookHeatmapModeFor,
    } = await import("/harness/chart.ts");
    const { settings } = await import("/src/core/settings.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");

    const r = getChartRuntime(id) as unknown as RuntimeProbe & { whenOrderbookHeatmapReady?: () => Promise<void> };
    if (!r || !r.session) throw new Error("Runtime/session unavailable");

    settings.grid = false;
    r.updateState({ ...r.getState(), chartType: "candlestick", scaleMode: "linear" });

    const selection = r.getState();
    let stopReadiness: (() => void) | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("history-settled deadline exceeded")), 15_000);
        stopReadiness = r.subscribeCaptureReadiness((snapshot) => {
          if (snapshot.disposed) {
            reject(new Error("runtime disposed"));
          } else if (
            snapshot.history.market === selection.market &&
            snapshot.history.timeframe === selection.timeframe
          ) {
            if (snapshot.history.status === "settled" && snapshot.ready) resolve();
            else if (snapshot.history.status === "failed") reject(new Error("history readiness failed"));
          }
        });
      });
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      stopReadiness?.();
    }

    r.invalidate();
    await r.session.captureCompositePng();

    const s = r.pipeline.series;
    const v = r.view;
    r.setVisibleTimeRange({ from: s.timeOfIndex(0), to: s.timeOfIndex(barsCount - 1) });
    await r.session.captureCompositePng();

    const topBucket = basePrice + levelsPerBar * bucketStep;
    v.fitPriceRange(basePrice - bucketStep, topBucket + bucketStep, 0.02);
    const calibratedColWidth = (v.area.width - 4) / barsCount;
    v.colWidth = calibratedColWidth;
    v.offsetX = 2;

    let ceilingToggle = 10_000_000;
    const applySettings = (fixedCeilingUsd: number) => {
      updateOrderbookHeatmapSettings({
        mode: "single",
        unit: "usd",
        bucketStep,
        opacity: 0.85,
        scaleMode: "fixed",
        fixedCeiling: { usd: fixedCeilingUsd, btc: 100 },
        single: { usd: 1_000, btc: 0.01 },
        aggregated: { usd: 1_000, btc: 0.01 },
      });
    };
    applySettings(ceilingToggle);
    setOrderbookHeatmapModeFor("BINANCE_FUTURES:btcusdt", "single");
    await r.whenOrderbookHeatmapReady?.();
    if (!r.orderbookHeatmap) throw new Error("Runtime/orderbookHeatmap unavailable");
    // CE #545: a linear Canvas2D view draws from the cell raster; this spec measures the device-pixel raster (still the log-axis and fallback path), so the cell raster is held off.
    r.orderbookHeatmap.setCellRasterDisabledForTest(true);

    // #453 caps retained bars at 12,000 by default; raise the runtime overlay budget
    // for this 15k-bar subpixel render benchmark so all 15,000 bars stay loaded.
    const heatmapBudget = r.orderbookHeatmap as unknown as {
      hardMaxBars: number;
      hardMaxCells: number;
      hardMaxCachedChunks: number;
    };
    heatmapBudget.hardMaxBars = Math.max(heatmapBudget.hardMaxBars ?? 0, 20_000);
    heatmapBudget.hardMaxCells = Math.max(heatmapBudget.hardMaxCells ?? 0, expectedCells * 2);
    heatmapBudget.hardMaxCachedChunks = Math.max(heatmapBudget.hardMaxCachedChunks ?? 0, 32);

    for (let attempt = 0; attempt < 120; attempt++) {
      r.invalidate();
      await r.session.captureCompositePng();
      const chunks = [...r.orderbookHeatmap.chunks.values()];
      const allReady = chunks.length > 0 && chunks.every((c) => c.status === "ready");
      if (allReady && r.orderbookHeatmap.inFlight.size === 0 && r.orderbookHeatmap.bars.size >= barsCount) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    if (r.orderbookHeatmap.bars.size < barsCount) {
      throw new Error(`Expected ${barsCount} heatmap bars loaded, got ${r.orderbookHeatmap.bars.size}`);
    }

    const root = document.querySelector(`[data-testid="chart-hook"][data-panel-id="${id}"]`)?.parentElement as HTMLElement | null;
    const annotation = root?.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="annotation"]');
    if (!root || !annotation || annotation.width <= 0 || annotation.height <= 0) {
      throw new Error("Annotation canvas unavailable");
    }

    const summarize = (samples: number[]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      const sum = samples.reduce((acc, value) => acc + value, 0);
      const p50 = sorted[Math.floor((sorted.length - 1) * 0.5)] ?? 0;
      const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
      return {
        samples: samples.length,
        meanMs: Number((sum / Math.max(1, samples.length)).toFixed(3)),
        p50Ms: Number(p50.toFixed(3)),
        p95Ms: Number(p95.toFixed(3)),
      };
    };

    const metricDelta = (
      before: ReturnType<typeof telemetry.snapshotPerformanceTelemetry>,
      after: ReturnType<typeof telemetry.snapshotPerformanceTelemetry>,
      name: string,
    ): { count: number; totalMs: number } => {
      const b = before.metrics[name];
      const a = after.metrics[name];
      return {
        count: (a?.count ?? 0) - (b?.count ?? 0),
        totalMs: (a?.totalMs ?? 0) - (b?.totalMs ?? 0),
      };
    };

    const waitNextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    telemetry.configurePerformanceTelemetry({ enabled: true });
    r.heatmapTexturePrototypeEnabled = false;
    r.orderbookHeatmap.setRasterCacheDisabledForTest(false);

    const warmupFrames = 3;
    const measuredFrames = 16;

    const runBenchMode = async (disableSubpixelImageData: boolean) => {
      r.orderbookHeatmap.setSubpixelImageDataDisabledForTest?.(disableSubpixelImageData);

      for (let w = 0; w < warmupFrames; w++) {
        ceilingToggle = ceilingToggle === 10_000_000 ? 10_000_001 : 10_000_000;
        applySettings(ceilingToggle);
        r.invalidate();
        await waitNextFrame();
      }

      const heatmapMs: number[] = [];
      const frameMs: number[] = [];
      let fillRectCalls = 0;
      let paintedCells = 0;
      let imageDataPaintsDelta = 0;
      let fillRectPaintsDelta = 0;
      let cacheMissesDelta = 0;

      for (let i = 0; i < measuredFrames; i++) {
        ceilingToggle = ceilingToggle === 10_000_000 ? 10_000_001 : 10_000_000;
        applySettings(ceilingToggle);
        const beforeDiag = r.orderbookHeatmap.getRasterDiagnostics();
        const b = telemetry.snapshotPerformanceTelemetry();
        r.invalidate();
        await waitNextFrame();
        const a = telemetry.snapshotPerformanceTelemetry();
        const afterDiag = r.orderbookHeatmap.getRasterDiagnostics();

        const hm = metricDelta(b, a, "chart.cpu.heatmap.draw.ms");
        const fr = metricDelta(b, a, "chart.frame.render.ms");
        if (hm.count > 0) heatmapMs.push(hm.totalMs / hm.count);
        if (fr.count > 0) frameMs.push(fr.totalMs / fr.count);

        fillRectCalls = afterDiag.lastFillRectCalls;
        paintedCells = afterDiag.lastPaintedCells;
        imageDataPaintsDelta += afterDiag.imageDataPaints - beforeDiag.imageDataPaints;
        fillRectPaintsDelta += afterDiag.fillRectPaints - beforeDiag.fillRectPaints;
        cacheMissesDelta += afterDiag.cacheMisses - beforeDiag.cacheMisses;
      }

      return {
        heatmap: summarize(heatmapMs),
        frame: summarize(frameMs),
        fillRectCalls,
        paintedCells,
        imageDataPaintsDelta,
        fillRectPaintsDelta,
        cacheMissesDelta,
      };
    };

    const legacyFillRect = await runBenchMode(true);
    const subpixelImageData = await runBenchMode(false);

    return {
      dpr: window.devicePixelRatio,
      canvasWidth: annotation.width,
      canvasHeight: annotation.height,
      colWidth: v.colWidth,
      barsCount: r.orderbookHeatmap.bars.size,
      expectedCells,
      legacyFillRect,
      subpixelImageData,
    };
  }, {
    id,
    barsCount: BARS_COUNT,
    expectedCells: EXPECTED_CELLS,
    basePrice: BASE_PRICE,
    bucketStep: BUCKET_STEP,
    levelsPerBar: LEVELS_PER_BAR,
  });

  const speedupP50 = report.legacyFillRect.heatmap.p50Ms / Math.max(0.001, report.subpixelImageData.heatmap.p50Ms);
  const speedupP95 = report.legacyFillRect.heatmap.p95Ms / Math.max(0.001, report.subpixelImageData.heatmap.p95Ms);

  console.log(
    `[CE-454 Chromium Benchmark] dpr=${report.dpr}, canvas=${report.canvasWidth}x${report.canvasHeight}, colWidth=${report.colWidth.toFixed(4)}, bars=${report.barsCount}, cells=${report.subpixelImageData.paintedCells}`,
  );
  console.log(
    `[CE-454 legacyFillRect] heatmap p50=${report.legacyFillRect.heatmap.p50Ms}ms, p95=${report.legacyFillRect.heatmap.p95Ms}ms, mean=${report.legacyFillRect.heatmap.meanMs}ms | frame p50=${report.legacyFillRect.frame.p50Ms}ms, p95=${report.legacyFillRect.frame.p95Ms}ms | fillRectCalls=${report.legacyFillRect.fillRectCalls}, fillRectPaints=${report.legacyFillRect.fillRectPaintsDelta}, cacheMisses=${report.legacyFillRect.cacheMissesDelta}`,
  );
  console.log(
    `[CE-454 subpixelImageData] heatmap p50=${report.subpixelImageData.heatmap.p50Ms}ms, p95=${report.subpixelImageData.heatmap.p95Ms}ms, mean=${report.subpixelImageData.heatmap.meanMs}ms | frame p50=${report.subpixelImageData.frame.p50Ms}ms, p95=${report.subpixelImageData.frame.p95Ms}ms | fillRectCalls=${report.subpixelImageData.fillRectCalls}, imageDataPaints=${report.subpixelImageData.imageDataPaintsDelta}, cacheMisses=${report.subpixelImageData.cacheMissesDelta}`,
  );
  console.log(`[CE-454 Speedup] heatmap p50=${speedupP50.toFixed(2)}x, p95=${speedupP95.toFixed(2)}x`);

  expect(report.dpr).toBe(2);
  expect(report.colWidth).toBeLessThan(0.5);
  expect(report.barsCount).toBe(BARS_COUNT);
  expect(report.legacyFillRect.paintedCells).toBe(EXPECTED_CELLS);
  expect(report.subpixelImageData.paintedCells).toBe(EXPECTED_CELLS);
  expect(report.legacyFillRect.cacheMissesDelta).toBe(16);
  expect(report.subpixelImageData.cacheMissesDelta).toBe(16);
  expect(report.legacyFillRect.fillRectCalls).toBe(EXPECTED_CELLS);
  expect(report.subpixelImageData.fillRectCalls).toBe(0);
  expect(report.subpixelImageData.imageDataPaintsDelta).toBe(16);
  expect(report.subpixelImageData.heatmap.p50Ms).toBeLessThan(report.legacyFillRect.heatmap.p50Ms);
  expect(report.subpixelImageData.heatmap.p95Ms).toBeLessThan(report.legacyFillRect.heatmap.p95Ms);
});
