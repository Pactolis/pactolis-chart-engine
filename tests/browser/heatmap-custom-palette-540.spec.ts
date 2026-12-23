import { expect, test, type Page } from "@playwright/test";
import type { View } from "../../src/core/engine/view.js";
import type { FootprintSeries } from "../../src/core/model/footprint.js";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import type { HeatmapPaletteInput } from "../../src/core/orderbookHeatmap/heatmapPalette.js";
import { buildBars, FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

// CE #540: a user palette set through setHeatmapPalette reaches the real
// WebGL2 heatmap through the LUT texture. 2-stop and 16-stop palettes paint
// the cells, an invalid palette leaves the current one in place, and null
// goes back to the settings palette.

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const BARS_COUNT = 80;
const LEVELS_PER_BAR = 40;
const BASE_PRICE = 65_000;
const BUCKET_STEP = 25;
const HOOK_SELECTOR = '[data-testid="chart-hook"]:not([data-ft-synthetic="1"])';

type GpuCell = { x: number; yTop: number; width: number; height: number; value: number };

type RuntimeProbe = {
  view: View;
  pipeline: { series: FootprintSeries };
  getState(): ChartPanelState;
  updateState(state: ChartPanelState): void;
  invalidate(): void;
  setVisibleTimeRange(range: { from: number; to: number }): void;
  setHeatmapPalette(input: HeatmapPaletteInput | null): boolean;
  whenOrderbookHeatmapReady?: () => Promise<void>;
  whenHeatmapGpuRendererReady(): Promise<void>;
  getHeatmapGpuDiagnostics(): { heatmapPath: string; failureLatched: boolean };
  orderbookHeatmap: {
    bars: Map<number, unknown>;
    chunks: Map<number, { status: string }>;
    inFlight: Set<AbortController>;
    prepareGpuCells(view: View, series: FootprintSeries, range: [number, number]): {
      main: GpuCell[];
      floor: number;
      ceiling: number;
    } | null;
  };
  session: { captureCompositePng(): Promise<{ blob: Blob; width: number; height: number }> };
};

async function installFixture(page: Page): Promise<string> {
  // Report a hardware renderer so the software-WebGL guard keeps the GPU heatmap path.
  await page.addInitScript(() => {
    const UNMASKED_RENDERER = 0x9246;
    const UNMASKED_VENDOR = 0x9245;
    const origGetExtension = WebGL2RenderingContext.prototype.getExtension;
    const origGetParameter = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getExtension = function (name: string) {
      if (name === "WEBGL_debug_renderer_info") {
        return { UNMASKED_RENDERER_WEBGL: UNMASKED_RENDERER, UNMASKED_VENDOR_WEBGL: UNMASKED_VENDOR };
      }
      return origGetExtension.call(this, name);
    };
    WebGL2RenderingContext.prototype.getParameter = function (pname: number) {
      if (pname === UNMASKED_RENDERER) return "AMD Radeon AI Pro R9700";
      return origGetParameter.call(this, pname);
    };
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  const bars = buildBars(BARS_COUNT).map((bar) => ({
    ...bar,
    o: BASE_PRICE + 250,
    h: BASE_PRICE + (LEVELS_PER_BAR - 1) * BUCKET_STEP,
    l: BASE_PRICE,
    c: BASE_PRICE + 500,
    v: 120,
    d: 10,
    n: 40,
    cells: [
      [BASE_PRICE, 15, 10, 0, 0, 25, 15, 10],
      [BASE_PRICE + 500, 10, 15, 0, 0, 25, 10, 15],
    ],
    lb: 0,
    ls: 0,
  }));
  const heatmapBars = bars.map((bar, barIndex) => ({
    t: bar.t,
    // Cell sizes are USD; in the "btc" unit each cell is 60..305 BTC, above
    // the 50 BTC threshold and below the fixed 500 BTC ceiling.
    cells: Array.from({ length: LEVELS_PER_BAR }, (_, level) => {
      const price = BASE_PRICE + level * BUCKET_STEP;
      const btc = 60 + ((barIndex + level) % 8) * 35;
      const half = Math.round((btc * (price + BUCKET_STEP / 2)) / 2);
      return [price, half, half];
    }),
  }));

  await page.route(/\/history(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
    const meta = q.get("includeFootprint") === "0"
      ? { schemaVersion: 1, generatedAt: FROZEN_NOW }
      : {
          schemaVersion: 1,
          generatedAt: FROZEN_NOW,
          footprint: { available: true, allowed: true, priceStep: BUCKET_STEP },
          footprintCoverage: { status: "complete", requestedFrom: from, requestedTo: to, coveredFrom: from, coveredThrough: to },
        };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, data: { bars }, meta }) });
  });
  await page.route(/\/api\/orderbook\/heatmap(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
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
          bars: heatmapBars.filter((bar) => bar.t >= from && bar.t <= to),
        },
      }),
    });
  });

  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&priceStep=25&priceStepResolved=0");
  const hook = page.locator(HOOK_SELECTOR);
  await expect(hook).toHaveAttribute("data-history-loading", "false");
  await expect(hook).toHaveAttribute("data-series-len", String(BARS_COUNT));
  const id = await hook.getAttribute("data-panel-id");
  if (!id) throw new Error("Fixture: missing panel id");
  return id;
}

test("CE-540: 2-stop and 16-stop user palettes paint the WebGL2 heatmap through the LUT texture", async ({ page }) => {
  test.setTimeout(60_000);
  const id = await installFixture(page);

  const result = await page.evaluate(async ({ id, barsCount, bucketStep, basePrice }) => {
    const harness = await import("/harness/chart.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");
    const { settings } = await import("/src/core/settings.ts");
    const { heatmapCellRgba, heatmapIntensity, validateHeatmapPaletteInput } = await import("/src/features/orderbook/heatmapModel.ts");

    settings.grid = false;
    const r = harness.getChartRuntime(id) as unknown as RuntimeProbe;
    if (!r || !r.session) throw new Error("Runtime/session unavailable");
    r.updateState({ ...r.getState(), chartType: "candlestick", scaleMode: "linear" });
    harness.updateOrderbookHeatmapSettings({
      unit: "btc",
      bucketStep,
      single: { usd: 0, btc: 50 },
      aggregated: { usd: 0, btc: 50 },
      scaleMode: "fixed",
      fixedCeiling: { usd: 0, btc: 500 },
      palette: "pactolis",
      opacity: 1,
    });
    harness.setOrderbookHeatmapModeFor("BINANCE_FUTURES:btcusdt", "single");
    await Promise.all([r.whenOrderbookHeatmapReady?.(), r.whenHeatmapGpuRendererReady()]);

    for (let attempt = 0; attempt < 80; attempt++) {
      r.invalidate();
      await r.session.captureCompositePng();
      const hm = r.orderbookHeatmap;
      const chunks = [...hm.chunks.values()];
      if (chunks.length > 0 && chunks.every((c) => c.status === "ready") && hm.inFlight.size === 0 && hm.bars.size >= barsCount) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // A fixed view: every bar a 12 px column, 25 price units about 14 px.
    const series0 = r.pipeline.series;
    r.setVisibleTimeRange({ from: series0.timeOfIndex(0), to: series0.timeOfIndex(barsCount - 1) });
    r.view.fitPriceRange(basePrice - 150, basePrice + 1100, 0.05);
    r.view.colWidth = (r.view.area.width * 0.78) / barsCount;
    r.view.offsetX = 12;

    const annotation = document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="annotation"]');
    if (!annotation) throw new Error("annotation canvas missing");

    // A cell well above the candle bodies, sampled left of the bar's wick.
    const series = r.pipeline.series;
    const frame = r.orderbookHeatmap.prepareGpuCells(r.view, series, [0, series.length - 1]);
    if (!frame) throw new Error("no GPU heatmap frame");
    const area = r.view.area;
    const candidates = frame.main.filter((c) =>
      c.width >= 4 && c.height >= 4 &&
      r.view.priceOfY(c.yTop + c.height * 0.5) > basePrice + 700 &&
      c.x > area.left + 8 && c.x + c.width < area.left + area.width - 8 &&
      c.yTop > area.top + 4 && c.yTop + c.height < area.top + area.height - 4,
    );
    if (candidates.length === 0) throw new Error("no sample cell");
    const cell = candidates[Math.floor(candidates.length / 2)];

    const samplePixel = async () => {
      r.invalidate();
      const capture = await r.session.captureCompositePng();
      const bitmap = await createImageBitmap(capture.blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const scale = capture.width / annotation.clientWidth;
      const px = Math.floor((cell.x + Math.min(1.5, cell.width * 0.25)) * scale);
      const py = Math.floor((cell.yTop + cell.height * 0.5) * scale);
      return Array.from(ctx.getImageData(px, py, 1, 1).data);
    };

    telemetry.resetPerformanceTelemetry();
    telemetry.configurePerformanceTelemetry({ enabled: true });

    const builtinPixel = await samplePixel();

    // 2 stops: a blue-to-red ramp, opaque, so the pixel is the palette color itself.
    const twoStop = { stops: [[0, 0, 40, 255, 1], [1, 255, 40, 0, 1]] as Array<[number, number, number, number, number]> };
    const twoStopAccepted = r.setHeatmapPalette(twoStop);
    const twoStopPixel = await samplePixel();
    const k = heatmapIntensity(cell.value, frame.floor, frame.ceiling);
    const twoStopDefinition = validateHeatmapPaletteInput(twoStop);
    if (!twoStopDefinition.ok) throw new Error("two-stop palette rejected");
    const twoStopExpected = heatmapCellRgba(k, 1, 1, twoStopDefinition.palette);

    // 16 stops, every stop the same opaque green.
    const sixteenStop = { stops: Array.from({ length: 16 }, (_, i) => [i / 15, 20, 200, 90, 1]) as Array<[number, number, number, number, number]> };
    const sixteenAccepted = r.setHeatmapPalette(sixteenStop);
    const sixteenPixel = await samplePixel();

    // Invalid: 1 stop. Rejected, the 16-stop palette stays.
    const invalidAccepted = r.setHeatmapPalette({ stops: [[0, 255, 255, 255, 1]] });
    const afterInvalidPixel = await samplePixel();

    // null: back to the settings palette.
    const clearAccepted = r.setHeatmapPalette(null);
    const clearedPixel = await samplePixel();

    const counters = telemetry.snapshotPerformanceTelemetry().counters;
    return {
      diag: r.getHeatmapGpuDiagnostics(),
      builtinPixel,
      twoStopAccepted,
      twoStopPixel,
      twoStopExpected: [twoStopExpected.r, twoStopExpected.g, twoStopExpected.b, Math.round(twoStopExpected.a * 255)],
      sixteenAccepted,
      sixteenPixel,
      invalidAccepted,
      afterInvalidPixel,
      clearAccepted,
      clearedPixel,
      paletteUploads: counters["chart.gpu.heatmap.palette.upload"] ?? 0,
      gpuFrames: counters["chart.gpu.heatmap.frames"] ?? 0,
    };
  }, { id, barsCount: BARS_COUNT, bucketStep: BUCKET_STEP, basePrice: BASE_PRICE });

  console.log("CE_540_BROWSER_EVIDENCE", JSON.stringify(result));

  expect(result.diag.heatmapPath).toBe("webgl2");
  expect(result.diag.failureLatched).toBe(false);
  expect(result.gpuFrames).toBeGreaterThan(0);
  expect(result.twoStopAccepted).toBe(true);
  expect(result.twoStopExpected[3]).toBe(255);
  // The GPU computes k in float32, which can land on the neighboring LUT entry: allow one step of the ramp.
  for (let channel = 0; channel < 3; channel++) {
    expect(Math.abs(result.twoStopPixel[channel] - result.twoStopExpected[channel]), `2-stop channel ${channel}`).toBeLessThanOrEqual(2);
  }
  expect(result.sixteenAccepted).toBe(true);
  expect(result.sixteenPixel).toEqual([20, 200, 90, 255]);
  expect(result.invalidAccepted).toBe(false);
  expect(result.afterInvalidPixel).toEqual([20, 200, 90, 255]);
  expect(result.clearAccepted).toBe(true);
  expect(result.clearedPixel).toEqual(result.builtinPixel);
  // Each accepted palette change reaches the GPU as a LUT upload.
  expect(result.paletteUploads).toBeGreaterThanOrEqual(3);
});
