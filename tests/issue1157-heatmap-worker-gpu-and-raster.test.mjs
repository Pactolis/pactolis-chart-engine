import assert from "node:assert/strict";
import test from "node:test";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { configurePerformanceTelemetry } from "../dist/core/performanceTelemetry.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { HeatmapGpuRenderer } from "../dist/features/chart/heatmap/gpu/heatmapGpuRenderer.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;

function makeFakeGl() {
  const gl = new Proxy(
    {
      canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
      drawingBufferWidth: 800,
      drawingBufferHeight: 400,
      getParameter: () => 4096,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getShaderInfoLog: () => "",
      getProgramInfoLog: () => "",
      getAttribLocation: (_p, name) => ["a_rect", "a_run"].indexOf(name),
      getUniformLocation: (_p, name) => ({ name }),
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key !== "string") return undefined;
        return /^[A-Z0-9_]+$/.test(key) ? 0 : () => ({});
      },
    },
  );
  return gl;
}

function makeSeries(length = 240) {
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(
    Array.from({ length }, (_, i) => ({
      startTime: (1_000 + i) * MINUTE,
      open: 50_100,
      high: 50_500,
      low: 49_900,
      close: 50_200,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makeView({ colWidth = 10, offsetX = -1_400, priceTop = 50_500, pricePerPx = 2, width = 800, height = 400 } = {}) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  view.pixelRatio = 1;
  return view;
}

async function withOverlaySetup(barCount, work) {
  let prev = null;
  try {
    prev = orderbookHeatmapSettingsSource();
  } catch {
    /* ignore */
  }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single",
      unit: "btc",
      bucketStep: 25,
      opacity: 0.85,
      scaleMode: "fixed",
      fixedCeiling: { usd: 100_000_000, btc: 500 },
      single: { usd: 1, btc: 10 },
      aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  const clock = { now: 1_500 * MINUTE };
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => ({
      schemaVersion: 1,
      generatedAt: clock.now,
      base: "BTC",
      source: req.source,
      resolution: req.resolution,
      bucketStep: req.bucketStep,
      from: req.from,
      to: req.to,
      bars: Array.from({ length: barCount }, (_, i) => ({
        t: (1_000 + i) * MINUTE,
        cells: [
          [50_000, 600_000, 600_000],
          [50_025, 700_000, 700_000],
        ],
      })),
    }),
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => clock.now,
  });

  try {
    const series = makeSeries(barCount);
    await work({ overlay, series, clock });
  } finally {
    overlay.dispose();
    resetGpuDiagnosticsForTest();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}

test("#1157: ChartHeatmapGpuCoordinator recovers from canvas2d->webgl2 swap without staying stuck in renderer_loading", async () => {
  await withOverlaySetup(120, async ({ overlay, series }) => {
    const view = makeView({ colWidth: 10, offsetX: -600 });
    overlay.getPrepareCacheKey(view, series, [0, 119]);
    await new Promise((r) => setTimeout(r, 20));

    let activeBackend = "canvas2d";
    const coordinator = new ChartHeatmapGpuCoordinator({
      get backendKind() {
        return activeBackend;
      },
      orderbookHeatmap: overlay,
      renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
      renderer: {
        visibleRange: (v, len) => [
          Math.max(0, Math.floor(v.indexOfX(v.area.left))),
          Math.min(len, Math.ceil(v.indexOfX(v.area.left + v.area.width))),
        ],
      },
      invalidateSession: () => {},
    });

    try {
      // CE #542: linear WebGL2 draws from per-chunk data textures; this test covers the run path that log axes and fallbacks still use.
      coordinator.setWebGl2TextureSceneDisabledForTest(true);
      // Simulate worker constructor initialization before WebGL2 gpuSurface exists.
      coordinator.setResidentHeatmapEnabled(true, true);

      // Now setupSurfaces creates WebGL2 surface and gl context.
      activeBackend = "webgl2";
      const gl = makeFakeGl();
      coordinator.setGl(gl);
      coordinator.setSurface({ kind: "webgl2" });

      await new Promise((r) => setTimeout(r, 30));

      coordinator.beginFrameAttempt();
      const frame = coordinator.prepareHeatmapGpuCells(view, series);
      const diag = coordinator.getDiagnostics();
      assert.ok(frame, "WebGL2 heatmap GPU frame must prepare after canvas2d->webgl2 transition");
      assert.notEqual(diag.fallbackReason, "renderer_loading");
    } finally {
      coordinator.dispose();
    }
  });
});

test("#1157: ChartHeatmapGpuCoordinator diagnostics report GPU upload stats even when performance telemetry is disabled", async () => {
  configurePerformanceTelemetry(false);
  await withOverlaySetup(100, async ({ overlay, series }) => {
    const view = makeView({ colWidth: 10, offsetX: -500 });
    overlay.getPrepareCacheKey(view, series, [0, 99]);
    await new Promise((r) => setTimeout(r, 20));

    const gl = makeFakeGl();
    const coordinator = new ChartHeatmapGpuCoordinator({
      backendKind: "webgl2",
      orderbookHeatmap: overlay,
      renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
      renderer: {
        visibleRange: (v, len) => [
          Math.max(0, Math.floor(v.indexOfX(v.area.left))),
          Math.min(len, Math.ceil(v.indexOfX(v.area.left + v.area.width))),
        ],
      },
      invalidateSession: () => {},
    });

    try {
      coordinator.setHeatmapTexturePrototypeEnabled(true);
      // CE #542: linear WebGL2 draws from per-chunk data textures; this test covers the run path that log axes and fallbacks still use.
      coordinator.setWebGl2TextureSceneDisabledForTest(true);
      await coordinator.whenHeatmapGpuRendererReady();
      coordinator.setGl(gl);

      coordinator.beginFrameAttempt();
      const frame = coordinator.prepareHeatmapGpuCells(view, series);
      assert.ok(frame);
      coordinator.renderHeatmapGpuCells(frame, view, series);

      const diag = coordinator.getDiagnostics();
      assert.equal(typeof diag.gpuUploadCalls, "number", "diag.gpuUploadCalls must be populated with telemetry OFF");
      assert.ok(diag.gpuUploadCalls >= 1);
      assert.equal(typeof diag.gpuUploadedBytes, "number");
      assert.ok(diag.gpuUploadedBytes > 0);
      assert.equal(typeof new HeatmapGpuRenderer().getUploadStats, "function");
    } finally {
      coordinator.dispose();
    }
  });
});

test("#1157: zoom frames do not allocate 3x overscan gpuMotionWindow while pure pan keeps motion reuse", async () => {
  await withOverlaySetup(240, async ({ overlay, series, clock }) => {
    const reserve = () => ({ release() {} });
    const visibleRange = (v) => [
      Math.max(0, Math.floor(v.indexOfX(v.area.left))),
      Math.min(239, Math.ceil(v.indexOfX(v.area.left + v.area.width))),
    ];
    const viewInitial = makeView({ colWidth: 20, offsetX: -1_800 });
    const initialRange = visibleRange(viewInitial);
    overlay.getPrepareCacheKey(viewInitial, series, initialRange, false, true);
    await new Promise((r) => setTimeout(r, 20));

    const initialFrame = overlay.prepareGpuCells(viewInitial, series, initialRange, reserve, true);
    assert.ok(initialFrame);

    // Pure pan across bar boundaries (colWidth unchanged) should create a wider overscan motion window.
    clock.now += 16;
    const panView = makeView({ colWidth: 20, offsetX: -1_760 });
    const panRange = visibleRange(panView);
    overlay.getPrepareCacheKey(panView, series, panRange, false, true);
    const panFrame = overlay.prepareGpuCells(panView, series, panRange, reserve, true);
    assert.ok(panFrame);
    assert.ok(panFrame.main.length > initialFrame.main.length, "pure pan uses overscan motion window");

    // Wheel zoom (colWidth changes): must NOT prepare 3x overscan window; stay near exact visible range.
    clock.now += 16;
    const zoomView = makeView({ colWidth: 10, offsetX: -900 });
    const zoomRange = visibleRange(zoomView);
    const exactZoomFrame = overlay.prepareGpuCells(zoomView, series, zoomRange, reserve, false);
    overlay.getPrepareCacheKey(zoomView, series, zoomRange, false, true);
    const zoomWithMotionAllowed = overlay.prepareGpuCells(zoomView, series, zoomRange, reserve, true);
    assert.ok(exactZoomFrame && zoomWithMotionAllowed);
    assert.equal(
      zoomWithMotionAllowed.main.length,
      exactZoomFrame.main.length,
      "zoom frame must prepare exact visible cells instead of 3x overscan motion window",
    );
  });
});

test("#1157: non-canScrollInPlace motion strips paint via ImageData with zero fillRect calls", async () => {
  await withOverlaySetup(240, async ({ overlay, series, clock }) => {
    // CE #545: linear Canvas2D draws from the cell raster; this test covers the device-pixel raster that log axes and fallbacks still use.
    overlay.setCellRasterDisabledForTest(true);
    const width = 800;
    const height = 400;
    const fillRects = [];
    let putImageDataCalls = 0;

    function makeCanvasAndCtx(onFillRect, onPutImageData) {
      const ctx = {
        canvas: { width, height },
        fillStyle: "",
        imageSmoothingEnabled: false,
        globalCompositeOperation: "source-over",
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        clearRect() {},
        getTransform() {
          return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        },
        setTransform() {},
        createImageData(w, h) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        },
        putImageData(...args) {
          onPutImageData?.(args);
        },
        drawImage() {},
        fillRect(x, y, w, h) {
          onFillRect?.({ x, y, w, h });
        },
      };
      return ctx;
    }

    const offCtx = makeCanvasAndCtx(
      (r) => fillRects.push({ target: "off", ...r }),
      () => {},
    );
    const offCanvas = {
      width,
      height,
      getContext(kind) {
        return kind === "2d" ? offCtx : null;
      },
    };
    const mainCtx = makeCanvasAndCtx(
      (r) => fillRects.push({ target: "main", ...r }),
      () => {
        putImageDataCalls += 1;
      },
    );
    mainCtx.canvas.ownerDocument = {
      createElement() {
        return offCanvas;
      },
    };

    const view1 = makeView({ colWidth: 10, offsetX: -1_400, priceTop: 50_500, pricePerPx: 2, width, height });
    overlay.draw(mainCtx, view1, series, [140, 220]);
    await new Promise((r) => setTimeout(r, 20));
    // Warm the raster cache on idle frame 1.
    fillRects.length = 0;
    putImageDataCalls = 0;
    overlay.draw(mainCtx, view1, series, [140, 220]);
    assert.ok(overlay.getRasterDiagnostics().imageDataPaints >= 1, "initial draw warms raster cache via ImageData");

    // Pan horizontally and shift priceTop by fractional 0.37px so canScrollInPlace is false
    // while retainedAreaRatio stays >= 0.72 and colWidth >= 1.
    clock.now += 16;
    fillRects.length = 0;
    putImageDataCalls = 0;
    const view2 = makeView({ colWidth: 10, offsetX: -1_360, priceTop: 50_500.74, pricePerPx: 2, width, height });
    overlay.draw(mainCtx, view2, series, [136, 216]);

    const mainFillRects = fillRects.filter((r) => r.target === "main");
    assert.equal(overlay.getRasterDiagnostics().motionReuses, 1, "expected tryMotionRasterReuse path to succeed");
    assert.equal(
      mainFillRects.length,
      0,
      `non-canScrollInPlace motion strips must paint via ImageData without fillRect calls (got ${mainFillRects.length})`,
    );
    assert.ok(putImageDataCalls >= 1, "expected mainCtx.putImageData to paint uncovered strips");
  });
});

test("#1157: ingestWorkerHeatmapChunk amortizes eviction to 90% and preserves visible oldest bars", async () => {
  await withOverlaySetup(60, async ({ overlay, series }) => {
    const oldestView = makeView({ colWidth: 10, offsetX: 0, width: 500, height: 400 });
    overlay.getPrepareCacheKey(oldestView, series, [0, 50]);

    const batch = [];
    for (let i = 0; i < 13_000; i += 1) {
      batch.push({
        t: (1_000 + i) * MINUTE,
        cells: [
          [50_000, 600_000, 600_000],
          [50_025, 700_000, 700_000],
        ],
      });
    }
    overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bars: batch });
    const stats = overlay.getRasterDiagnostics();
    assert.equal(typeof stats.storedBars, "number", "getRasterDiagnostics must expose numeric storedBars");
    assert.equal(stats.storedBars, 10_800, "eviction amortizes down to 90% target (10,800 bars)");

    const oldestFrame = overlay.prepareGpuCells(oldestView, series, [0, 50]);
    assert.ok(oldestFrame && oldestFrame.main.length > 0, "visible oldest bars must remain preserved after eviction");
  });
});
