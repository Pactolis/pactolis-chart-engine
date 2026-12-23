import { expect, test, type Page } from "@playwright/test";
import type { View } from "../../src/core/engine/view.js";
import type { FootprintSeries } from "../../src/core/model/footprint.js";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import type { HeatmapPaletteInput } from "../../src/core/orderbookHeatmap/heatmapPalette.js";
import { buildBars, FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

// CE #542 / #532: on a linear axis the WebGL2 heatmap samples per-chunk data
// textures and takes the max of the cells a pixel covers. Three bars share one
// pixel with sizes 1M, 50M and 2M in all six orders: every such pixel shows the
// 50M color. The run path (kept for log axes and fallbacks) follows the same rule
// (CE #741) and is sampled on a linear and on a log axis.

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const BARS_COUNT = 72;
const BASE_PRICE = 65_000;
const BUCKET_STEP = 25;
const HEATMAP_PRICE = BASE_PRICE + 900;
const ORDERS: ReadonlyArray<readonly [number, number, number]> = [
  [1_000_000, 50_000_000, 2_000_000],
  [1_000_000, 2_000_000, 50_000_000],
  [50_000_000, 1_000_000, 2_000_000],
  [50_000_000, 2_000_000, 1_000_000],
  [2_000_000, 1_000_000, 50_000_000],
  [2_000_000, 50_000_000, 1_000_000],
];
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
  getHeatmapGpuDiagnostics(): { heatmapPath: string; failureLatched: boolean; webgl2Storage: string | null; fallbackReason: string | null };
  heatmapGpuCoordinator: { setWebGl2TextureSceneDisabledForTest(disabled: boolean): void };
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
    h: BASE_PRICE + 500,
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
  // Bar i gets one cell at HEATMAP_PRICE; each run of three bars holds the
  // sizes 1M, 50M and 2M USD in one of the six orders.
  const heatmapBars = bars.map((bar, barIndex) => {
    const order = ORDERS[Math.floor(barIndex / 3) % ORDERS.length];
    const usd = order[barIndex % 3];
    return { t: bar.t, cells: [[HEATMAP_PRICE, usd / 2, usd / 2]] };
  });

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

test("CE-542/#532/#741: 1M, 50M and 2M on one pixel draw the 50M color in every order", async ({ page }) => {
  test.setTimeout(60_000);
  const id = await installFixture(page);

  const result = await page.evaluate(async ({ id, barsCount, bucketStep, basePrice, heatmapPrice }) => {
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
      single: { usd: 0, btc: 5 },
      aggregated: { usd: 0, btc: 5 },
      scaleMode: "fixed",
      fixedCeiling: { usd: 0, btc: 1_000 },
      palette: "pactolis",
      opacity: 1,
    });
    harness.setOrderbookHeatmapModeFor("BINANCE_FUTURES:btcusdt", "single");
    // An opaque blue-to-red ramp: a pixel is the palette color of one size.
    const ramp = { stops: [[0, 0, 40, 255, 1], [1, 255, 40, 0, 1]] as Array<[number, number, number, number, number]> };
    if (!r.setHeatmapPalette(ramp)) throw new Error("palette rejected");
    await Promise.all([r.whenOrderbookHeatmapReady?.(), r.whenHeatmapGpuRendererReady()]);

    for (let attempt = 0; attempt < 80; attempt++) {
      r.invalidate();
      await r.session.captureCompositePng();
      const hm = r.orderbookHeatmap;
      const chunks = [...hm.chunks.values()];
      if (chunks.length > 0 && chunks.every((c) => c.status === "ready") && hm.inFlight.size === 0 && hm.bars.size >= barsCount) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // colWidth 1/3 CSS px: the 1 px rectangles of bars 3k, 3k+1 and 3k+2 all
    // cover the center of pixel column X0 + k, and no other bar does.
    const series = r.pipeline.series;
    r.setVisibleTimeRange({ from: series.timeOfIndex(0), to: series.timeOfIndex(barsCount - 1) });
    r.view.fitPriceRange(basePrice - 150, basePrice + 1100, 0.05);
    const area = r.view.area;
    const x0 = Math.round(area.left + 200);
    r.view.colWidth = 1 / 3;
    r.view.offsetX = x0 - 0.3 - area.left;

    const annotation = document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="annotation"]');
    if (!annotation) throw new Error("annotation canvas missing");
    const frame = r.orderbookHeatmap.prepareGpuCells(r.view, series, [0, series.length - 1]);
    if (!frame || frame.main.length === 0) throw new Error("no heatmap cells");
    const row = frame.main.find((c) => Math.abs(r.view.priceOfY(c.yTop + c.height * 0.5) - (heatmapPrice + bucketStep / 2)) < bucketStep);
    if (!row) throw new Error("no heatmap row");
    let rowY = row.yTop + row.height * 0.5;
    const largest = Math.max(...frame.main.map((c) => c.value));
    const definition = validateHeatmapPaletteInput(ramp);
    if (!definition.ok) throw new Error("ramp rejected");
    const expected = heatmapCellRgba(heatmapIntensity(largest, frame.floor, frame.ceiling), 1, 1, definition.palette);

    const groups = Math.floor(barsCount / 3);
    const sampleRow = async () => {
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
      const py = Math.floor(rowY * scale);
      const pixels: number[][] = [];
      for (let k = 0; k < groups; k++) {
        const px = Math.floor((x0 + k + 0.5) * scale);
        pixels.push(Array.from(ctx.getImageData(px, py, 1, 1).data));
      }
      return pixels;
    };

    telemetry.resetPerformanceTelemetry();
    telemetry.configurePerformanceTelemetry({ enabled: true });
    const texturePixels = await sampleRow();
    const textureDiag = r.getHeatmapGpuDiagnostics();
    const counters = telemetry.snapshotPerformanceTelemetry().counters;

    r.heatmapGpuCoordinator.setWebGl2TextureSceneDisabledForTest(true);
    const runPixels = await sampleRow();
    const runDiag = r.getHeatmapGpuDiagnostics();
    r.heatmapGpuCoordinator.setWebGl2TextureSceneDisabledForTest(false);

    // A log axis always uses the run path, whatever the storage setting is.
    r.updateState({ ...r.getState(), scaleMode: "log" });
    r.view.fitPriceRange(basePrice - 150, basePrice + 1100, 0.05);
    r.view.colWidth = 1 / 3;
    r.view.offsetX = x0 - 0.3 - area.left;
    rowY = (r.view.yOfPrice(heatmapPrice) + r.view.yOfPrice(heatmapPrice + bucketStep)) / 2;
    const logPixels = await sampleRow();
    const logDiag = r.getHeatmapGpuDiagnostics();

    return {
      textureDiag,
      runDiag,
      expected: [expected.r, expected.g, expected.b, Math.round(expected.a * 255)],
      texturePixels,
      runPixels,
      logPixels,
      logDiag,
      textureFrames: counters["chart.gpu.heatmap.texture.frames"] ?? 0,
      textureChunkUploads: counters["chart.gpu.heatmap.texture.chunkUploads"] ?? 0,
    };
  }, { id, barsCount: BARS_COUNT, bucketStep: BUCKET_STEP, basePrice: BASE_PRICE, heatmapPrice: HEATMAP_PRICE });

  console.log("CE_542_BROWSER_EVIDENCE", JSON.stringify(result));

  expect(result.textureDiag.heatmapPath).toBe("webgl2");
  expect(result.textureDiag.webgl2Storage).toBe("texture");
  expect(result.textureDiag.failureLatched).toBe(false);
  expect(result.textureFrames).toBeGreaterThan(0);
  expect(result.expected[3]).toBe(255);
  // Every pixel holds one order of 1M/50M/2M and shows the 50M color.
  // The GPU computes k in float32, which can land on the neighboring LUT entry: allow one step of the ramp.
  for (const path of ["texturePixels", "runPixels", "logPixels"] as const) {
    for (const [k, pixel] of result[path].entries()) {
      for (let channel = 0; channel < 3; channel++) {
        expect(Math.abs(pixel[channel] - result.expected[channel]), `${path} pixel ${k} channel ${channel}`).toBeLessThanOrEqual(2);
      }
      expect(pixel[3]).toBe(255);
    }
  }
  expect(result.runDiag.webgl2Storage).toBe("runs");
  expect(result.logDiag.webgl2Storage).toBe("runs");
});

for (const dpr of [1, 2]) {
  test(`CE-741: runs and data texture draw the same pixels below 1 px bars at DPR ${dpr}`, async ({ page }) => {
    await openHarness(page);
    const results = await page.evaluate(async (dpr) => {
      const { run } = await import("/harness/gpuMatrix/webgl.mjs");
      const out = [];
      // Widths that never put a bar edge exactly on a pixel center, where float rounding would decide.
      for (const width of [1, 0.947, 0.4973, 0.1013, 0.0321]) {
        const row = { issue: 566, dpr, bars: 250, levels: 60, width, tail: 0 };
        const options = { duration: 0, warmup: 0 };
        const runs = await run({ ...row, storage: "runs" }, options);
        const texture = await run({ ...row, storage: "auto" }, options);
        out.push({ width, runs: { paths: runs.paths, hashes: runs.hashes }, texture: { paths: texture.paths, hashes: texture.hashes } });
      }
      return out;
    }, dpr);
    for (const { width, runs, texture } of results) {
      expect(runs.paths, `width ${width}`).toEqual(["runs"]);
      expect(texture.paths, `width ${width}`).toEqual(["texture"]);
      expect(runs.hashes, `width ${width}`).toEqual(texture.hashes);
    }
  });
}
