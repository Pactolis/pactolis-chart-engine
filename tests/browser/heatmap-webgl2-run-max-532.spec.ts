import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { ChartRuntime } from "../../src/features/chart/ChartRuntime.js";
import type { HeatmapGpuRect } from "../../src/features/chart/heatmap/gpu/heatmapGpuRenderer.js";
import type { ChartWorkerDiagnostics } from "../../src/features/chart/worker/chartWorkerRuntime.js";
import { buildBars, FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

test.use({ deviceScaleFactor: 1, launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const MARKET = "BINANCE_FUTURES:btcusdt";
const BUCKET_STEP = 25;
const FIRST_PRICE = 65_000;
const WALL_PRICE = FIRST_PRICE + BUCKET_STEP * 7;
const WALL_COLOR = [251, 11, 203, 255];
const PALETTE = { stops: [[0, 4, 20, 160, 1], [1, 251, 11, 203, 1]] as [number, number, number, number, number][] };
const WIRE_CELLS = Array.from({ length: 24 }, (_, index) => {
  const price = FIRST_PRICE + index * BUCKET_STEP;
  const size = price === WALL_PRICE ? 1_000 : 15;
  return [price, size * (price + BUCKET_STEP / 2), 0] as [number, number, number];
});
const SETTINGS = {
  unit: "btc" as const,
  bucketStep: BUCKET_STEP,
  single: { usd: 0, btc: 5 },
  scaleMode: "fixed" as const,
  fixedCeiling: { usd: 0, btc: 1_000 },
  opacity: 1,
};

test("#532: compressed run samples the wall in either direction", async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async ({ palette }) => {
    const { HeatmapGpuRenderer, walkHeatmapRuns } = await import("/src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 24;
    const gl = canvas.getContext("webgl2", { antialias: false })!;
    const renderer = new HeatmapGpuRenderer();
    const plot = { left: 0, top: 0, width: 24, height: 24, pixelRatio: 1 };
    const base = { extension: [], threshold: 0, ceiling: 100, floor: 1, opacity: 1, palette: (await import("/src/features/orderbook/heatmapModel.ts")).validateHeatmapPaletteInput(palette), dataKey: "max-run" };
    if (!base.palette.ok) throw new Error("Invalid palette fixture");
    const frameConfig = { ...base, palette: base.palette.palette };
    function draw(main: HeatmapGpuRect[], panScaleY = 1) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      const ok = renderer.renderFrame(gl, { ...frameConfig, main, panScaleY }, plot);
      if (!ok) throw new Error("Run renderer refused the fixture");
      const rgba = new Uint8Array(4);
      gl.readPixels(2, 24 - 3 - 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      return Array.from(rgba);
    }
    const main = Array.from({ length: 16 }, (_, row) =>
      ({ x: 1, yTop: 24 + row, width: 4, height: 1, value: row === 1 ? 100 : 2 }));
    return {
      count: walkHeatmapRuns({ ...frameConfig, main }, null),
      expected: draw([{ x: 1, yTop: 3, width: 4, height: 1, value: 100 }]),
      forwards: draw(main, 1 / 8),
      backwards: draw([...main].reverse(), 1 / 8),
    };
  }, { palette: PALETTE });
  expect(result.count).toBe(1);
  expect(result.expected).toEqual(WALL_COLOR);
  expect(result.forwards).toEqual(result.expected);
  expect(result.backwards).toEqual(result.expected);
});

test("#532: full-size run matches one quad per cell, including the EXT quad", async ({ page }) => {
  await openHarness(page);
  const captures = await page.evaluate(async () => {
    const { HeatmapGpuRenderer, walkHeatmapRuns } = await import("/src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 24;
    const gl = canvas.getContext("webgl2", { antialias: false })!;
    const renderer = new HeatmapGpuRenderer();
    function sample(cells: HeatmapGpuRect[]) {
      const extSource = cells.findIndex((rect) => rect.yTop === 1);
      const frame = {
        main: cells,
        extension: [{ x: 8, yTop: 1, width: 4, height: 1, value: 0, sourceMainIndex: extSource }],
        threshold: 0, floor: 1, ceiling: 100, opacity: 0.85, dataKey: "full-size-run",
      };
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!renderer.renderFrame(gl, frame, { left: 0, top: 0, width: 24, height: 24, pixelRatio: 1 })) {
        throw new Error("Run renderer refused the fixture");
      }
      const rgba = new Uint8Array(24 * 24 * 4);
      gl.readPixels(0, 0, 24, 24, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      return { pixels: Array.from(rgba), runs: walkHeatmapRuns(frame, null) };
    }
    const rows = Array.from({ length: 8 }, (_, index) =>
      ({ x: 1, yTop: index + 1, width: 4, height: 1, value: index ** 2 + 1 }));
    return {
      grouped: sample(rows),
      separate: sample([rows[0], rows[2], rows[4], rows[6], rows[1], rows[3], rows[5], rows[7]]),
    };
  });
  expect(captures.grouped.runs).toBeLessThan(captures.separate.runs);
  expect(captures.grouped.pixels).toEqual(captures.separate.pixels);
  expect(new Set(captures.grouped.pixels).size).toBeGreaterThan(5);
  console.log("heatmap-run-full-size-sha256 " + createHash("sha256").update(Uint8Array.from(captures.grouped.pixels)).digest("hex"));
});

test("#532: run, texture and Canvas2D show the same subpixel wall, including log runs", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 640 });
  const bars = buildBars(40).map(bar => ({ ...bar, o: 59_500, h: 60_500, l: 59_000, c: 60_000, cells: [] }));
  await page.route(/\/history(?:\?.*)?$/, route => route.fulfill({
    json: { ok: true, data: { bars }, meta: { schemaVersion: 1, generatedAt: FROZEN_NOW } },
  }));
  await page.route(/\/api\/orderbook\/heatmap(?:\?.*)?$/, route => {
    const params = new URL(route.request().url()).searchParams;
    const from = Number(params.get("from"));
    const to = Number(params.get("to"));
    return route.fulfill({ json: { ok: true, data: {
      schemaVersion: 1, generatedAt: FROZEN_NOW,
      base: "BTC", source: "single", resolution: "15m", bucketStep: BUCKET_STEP, from, to,
      bars: bars.filter(bar => from <= bar.t && bar.t <= to).map(bar => ({ t: bar.t, cells: WIRE_CELLS })),
    } } });
  });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&priceStep=25&priceStepResolved=0");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-history-loading", "false");
  await expect(hook).toHaveAttribute("data-series-len", "40");
  const id = await hook.getAttribute("data-panel-id");
  if (id === null) throw new Error("Missing chart panel");

  const result = await page.evaluate(async ({ id, market, settings, palette, wallPrice }) => {
    const harness = await import("/harness/chart.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");
    const r = harness.getChartRuntime(id) as ChartRuntime & {
      view: import("../../src/core/engine/view.js").View;
      pipeline: { series: import("../../src/core/model/footprint.js").FootprintSeries };
      orderbookHeatmap: { bars: Map<number, unknown> };
      session: { captureCompositePng(): Promise<{ blob: Blob }> };
    };
    harness.updateOrderbookHeatmapSettings(settings);
    harness.setOrderbookHeatmapModeFor(market, "single");
    r.updateState({ ...r.getState(), chartType: "candlestick", scaleMode: "linear" });
    r.setHeatmapPalette(palette);
    r.setResidentHeatmapEnabled(true, true);
    await Promise.all([r.whenOrderbookHeatmapReady(), r.whenHeatmapGpuRendererReady()]);
    const series = r.pipeline.series;
    r.setVisibleTimeRange({ from: series.timeOfIndex(0), to: series.timeOfIndex(series.length - 1) });

    async function sample() {
      r.invalidate();
      const image = await createImageBitmap((await r.session.captureCompositePng()).blob);
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      image.close();
      const x = Math.floor(r.view.xOfIndex(15) + r.view.colWidth / 2);
      const top = r.view.yOfPrice(wallPrice + settings.bucketStep);
      const y = Math.ceil(top - 0.5);
      return {
        height: r.view.yOfPrice(wallPrice) - top,
        pixel: Array.from(ctx.getImageData(x, y, 1, 1).data),
        storage: r.getHeatmapGpuDiagnostics().webgl2Storage,
      };
    }

    r.view.fitPriceRange(35_000, 105_000, 0);
    r.setHeatmapStorage("runs");
    const deadline = performance.now() + 12_000;
    while (r.orderbookHeatmap.bars.size < 40) {
      if (performance.now() > deadline) throw new Error("Heatmap fixture did not load");
      await sample();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const runs = await sample();
    const telemetryWasEnabled = telemetry.isPerformanceTelemetryEnabled();
    telemetry.resetPerformanceTelemetry();
    telemetry.configurePerformanceTelemetry({ enabled: true });
    let runRenderMs;
    try {
      // Warm, unchanged subpixel viewport; each capture drives a render submit.
      for (let frame = 0; frame < 16; frame++) {
        r.invalidate();
        await r.session.captureCompositePng();
      }
      runRenderMs = telemetry.snapshotPerformanceTelemetry().metrics["chart.gpu.heatmap.render.ms"];
    } finally {
      telemetry.configurePerformanceTelemetry({ enabled: telemetryWasEnabled });
    }
    r.setHeatmapStorage("auto");
    const texture = await sample();
    r.setResidentHeatmapEnabled(false, false);
    const canvas = await sample();
    r.updateState({ ...r.getState(), scaleMode: "log" });
    r.view.fitPriceRange(35_000, 105_000, 0);
    r.setResidentHeatmapEnabled(true, true);
    const log = await sample();
    return { runs, texture, canvas, log, runRenderMs };
  }, { id, market: MARKET, settings: SETTINGS, palette: PALETTE, wallPrice: WALL_PRICE });

  console.log("heatmap-run-subpixel-render-ms " + JSON.stringify(result.runRenderMs));
  expect(result.runs.storage).toBe("runs");
  expect(result.texture.storage).toBe("texture");
  expect(result.log.storage).toBe("runs");
  for (const mode of ["runs", "texture", "canvas", "log"] as const) {
    expect(result[mode].height).toBeGreaterThan(0);
    expect(result[mode].height).toBeLessThan(1);
    expect(result[mode].pixel, mode).toEqual(WALL_COLOR);
  }
});

test("#532: the dedicated chart worker preserves the subpixel wall in log run storage", async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async ({ market, settings, palette, cells, wallColor, now }) => {
    const { OffscreenCanvasOwnershipManager } = await import("/src/features/chart/worker/offscreenSurfaceAdapter.ts");
    const { WorkerChartHostBridge } = await import("/src/features/chart/worker/workerRuntimeAdapter.ts");
    const worker = new Worker("/harness/chartWorker.ts", { type: "module" });
    const ownership = new OffscreenCanvasOwnershipManager();
    const size = { width: 640, height: 360, dpr: 1 };
    const roles = ["gpu-scene", "annotation", "interaction"] as const;
    const canvases = Object.fromEntries(roles.map(role => {
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      return [role, ownership.transferSurface(role, canvas, size)];
    }));
    const main = new MessageChannel();
    const history = new MessageChannel();
    const panelId = "heatmap-run-log";
    worker.postMessage({
      type: "attach-panel", panelId, marketId: market, backendPreference: "webgl2",
      ports: { mainPort: main.port2, historyPort: history.port2 },
    }, [main.port2, history.port2]);
    const bridge = new WorkerChartHostBridge({ panelId, marketId: market, closePortsOnDispose: true });
    bridge.attachPorts({ mainPort: main.port1 });
    try {
      bridge.sendInit(ownership.getSurfaceSnapshot(), size, {
        backendPreference: "webgl2", offscreenCanvases: canvases,
      });
      bridge.sendStateUpdate({
        chartType: "candlestick", scaleMode: "log", heatmapStorage: "runs",
        residentHeatmap: true, residentHeatmapExplicit: true,
        orderbookHeatmapMode: "single", orderbookHeatmapSettings: settings, heatmapPalette: palette,
      });
      const from = now - 30 * 60_000;
      const bars = Array.from({ length: 30 }, (_, index) => ({
        time: from + index * 60_000, open: 60_000, high: 105_000, low: 35_000, close: 60_000, volume: 1,
      }));
      const envelope = { channel: "history", panelId, marketId: market, generation: 0, revision: 1 };
      history.port1.postMessage({ ...envelope, kind: "history:chunk", seq: 1,
        payload: { timeframe: "1m", bars, hasMore: false, chunkIndex: 0 } });
      const diagnostics = () => new Promise<ChartWorkerDiagnostics | null>((resolve) => {
        worker.addEventListener("message", (event) => resolve(event.data.diagnostics ?? null), { once: true });
        worker.postMessage({ type: "diagnostics", panelId });
      });
      // Await the state patch before sending the book over the independent history port.
      const deadline = performance.now() + 10_000;
      let diag: ChartWorkerDiagnostics | null = null;
      while (performance.now() < deadline) {
        diag = await diagnostics();
        if (diag?.barCount === bars.length && diag.scaleMode === "log") break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (diag?.barCount !== bars.length || diag.scaleMode !== "log") throw new Error("Worker fixture did not initialize");
      history.port1.postMessage({ ...envelope, kind: "history:heatmap-chunk", seq: 2,
        payload: {
          bucketStep: settings.bucketStep, resolution: "1m", from, to: now,
          bars: bars.map(bar => ({ t: bar.time, cells: [...cells].reverse() })),
        },
      });
      let found = false;
      while (performance.now() < deadline) {
        const capture = await bridge.requestCapture({ format: "bitmap" });
        if (capture.buffer) {
          const rgba = new Uint8Array(capture.buffer);
          for (let index = 0; index < rgba.length; index += 4) {
            if (wallColor.every((channel, i) => rgba[index + i] === channel)) {
              found = true;
              break;
            }
          }
        }
        diag = await diagnostics();
        if (found && diag?.heatmap?.webgl2Storage === "runs") break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return { found, backend: diag?.activeBackend, scale: diag?.scaleMode, storage: diag?.heatmap?.webgl2Storage };
    } finally {
      bridge.dispose();
      history.port1.close();
      worker.terminate();
    }
  }, { market: MARKET, settings: SETTINGS, palette: PALETTE, cells: WIRE_CELLS, wallColor: WALL_COLOR, now: FROZEN_NOW });

  expect(result).toEqual({ found: true, backend: "webgl2", scale: "log", storage: "runs" });
});
