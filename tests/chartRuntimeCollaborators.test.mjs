import test from "node:test";
import assert from "node:assert/strict";

const { View } = await import("../dist/core/engine/view.js");
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { settings } = await import("../dist/core/settings.js");
const {
  getGpuDiagnostics,
  resetGpuDiagnosticsForTest,
} = await import("../dist/core/gpu/gpuDiagnostics.js");
const {
  ChartMagnetController,
  MAGNET_SNAP_THRESHOLD_CSS_PX,
} = await import("../dist/features/chart/ChartMagnetController.js");
const {
  ChartHeatmapGpuCoordinator,
} = await import("../dist/features/chart/ChartHeatmapGpuCoordinator.js");
const {
  ChartLevelContextController,
} = await import("../dist/features/chart/ChartLevelContextController.js");
const {
  OrderbookHeatmapOverlay,
} = await import("../dist/features/orderbook/heatmapOverlay.js");
const {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} = await import("../dist/features/orderbook/heatmapSettingsSource.js");
const {
  configurePerformanceTelemetry,
  isPerformanceTelemetryEnabled,
  snapshotPerformanceTelemetry,
} = await import("../dist/core/performanceTelemetry.js");

// ---------------------------------------------------------------------------
// 1. ChartMagnetController Tests
// ---------------------------------------------------------------------------

test("ChartMagnetController: snaps to OHLC, POC, and volume profile levels", () => {
  const INTERVAL = 60_000;
  const T = 1_800_000_000_000;

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.priceTop = 50200;
  view.pricePerPx = 1;

  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  series.loadBars([
    {
      startTime: T,
      open: 50000,
      high: 50100,
      low: 49900,
      close: 50050,
      volume: 100,
      delta: 10,
      count: 20,
      cells: new Map([
        [50020, { priceBin: 50020, buyVol: 50, sellVol: 50, count: 10, buyCount: 5, sellCount: 5 }],
      ]),
      hasRef: true,
    },
  ]);

  let hookLabel = "";
  let invalidations = 0;
  const vpLevels = { poc: 50030, vah: 50080, val: 49920 };

  const host = {
    view,
    pipeline: { series },
    state: { market: "BTC-USDT" },
    session: { invalidate: () => { invalidations++; } },
    overlay: { getActiveVolumeProfileLevels: () => vpLevels },
    setHookAttr: (name, val) => {
      if (name === "data-magnet-snap") hookLabel = val;
    },
    analysisContextForChart: () => ({ drawings: null }),
  };

  const controller = new ChartMagnetController(host);
  assert.equal(controller.activeMagnetSnap, null);

  const prevMagnet = settings.magnet;
  const prevMode = settings.magnetMode;
  settings.magnet = true;
  settings.magnetMode = "weak";

  try {
    // 1. Cursor close to Bar High (50100) -> snaps to High
    const highY = view.yOfPrice(50100);
    const snapHigh = controller.screenToDrawingPoint(0, highY + 2);
    assert.equal(snapHigh.price, 50100, "snaps to bar High");
    assert.equal(controller.activeMagnetSnap?.label, "H");
    assert.equal(hookLabel, "H");

    // 2. Cursor close to POC (50020.5) -> snaps to POC
    const pocY = view.yOfPrice(50020.5);
    const snapPoc = controller.screenToDrawingPoint(0, pocY + 1);
    assert.equal(snapPoc.price, 50020.5, "snaps to bar POC");
    assert.equal(controller.activeMagnetSnap?.label, "POC");

    // 3. Clear snap resets state
    controller.clearMagnetSnap();
    assert.equal(controller.activeMagnetSnap, null);
    assert.equal(hookLabel, "");

    // 4. Cursor far away (> MAGNET_SNAP_THRESHOLD_CSS_PX) in weak mode does not snap
    const farY = view.yOfPrice(49500);
    const snapFar = controller.screenToDrawingPoint(0, farY);
    assert.equal(snapFar.price, 49500, "returns raw price when far from levels in weak mode");
    assert.equal(controller.activeMagnetSnap, null);
  } finally {
    settings.magnet = prevMagnet;
    settings.magnetMode = prevMode;
  }
});

test("ChartMagnetController: drawMagnetSnapRing executes without canvas errors", () => {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };

  const host = {
    view,
    pipeline: { series: new FootprintSeries({ intervalMs: 60000, priceStep: 1 }) },
    state: { market: "BTC" },
    analysisContextForChart: () => ({}),
  };
  const controller = new ChartMagnetController(host);

  const calls = [];
  const mockCtx = {
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    beginPath: () => calls.push("beginPath"),
    arc: () => calls.push("arc"),
    stroke: () => calls.push("stroke"),
    fill: () => calls.push("fill"),
    roundRect: () => calls.push("roundRect"),
    fillText: () => calls.push("fillText"),
    measureText: () => ({ width: 20 }),
  };

  controller.drawMagnetSnapRing(mockCtx, view, { x: 100, y: 100, label: "POC" });
  assert.ok(calls.includes("save"));
  assert.ok(calls.includes("arc"));
  assert.ok(calls.includes("fillText"));
  assert.ok(calls.includes("restore"));
});

// ---------------------------------------------------------------------------
// 2. ChartHeatmapGpuCoordinator Tests
// ---------------------------------------------------------------------------

test("ChartHeatmapGpuCoordinator: manages lifecycle, lease, and annotation suppression", async () => {
  let sessionInvalidated = false;
  let leasedReleased = false;

  const mockLease = {
    release: () => { leasedReleased = true; },
  };

  const mockOverlay = {
    currentDataKey: () => "data-key-1",
    prepareGpuCells: (v, s, range, reserve) => ({
      dataKey: "data-key-1",
      threshold: 10,
      ceiling: 100,
      preparedLease: mockLease,
    }),
  };

  const host = {
    orderbookHeatmap: mockOverlay,
    renderCoordinator: {
      getAnnotationLayerOrder: () => ["orderbook-heatmap", "candles"],
    },
    renderer: {
      visibleRange: () => [0, 10],
    },
    invalidateSession: () => { sessionInvalidated = true; },
  };

  const coordinator = new ChartHeatmapGpuCoordinator(host);
  assert.equal(coordinator.isHeatmapTexturePrototypeEnabled(), false);

  // Toggle prototype
  coordinator.setHeatmapTexturePrototypeEnabled(true);
  await coordinator.whenHeatmapGpuRendererReady();
  assert.equal(coordinator.isHeatmapTexturePrototypeEnabled(), true);
  assert.equal(sessionInvalidated, true);

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.priceTop = 50000;
  view.pricePerPx = 1;

  const series = new FootprintSeries({ intervalMs: 60000, priceStep: 1 });
  series.loadBars([{ startTime: 0, open: 10, high: 20, low: 5, close: 15, volume: 10, delta: 0, count: 1, cells: new Map() }]);

  // Prepare frame
  const frame = coordinator.prepareHeatmapGpuCells(view, series);
  assert.ok(frame);
  assert.equal(frame.dataKey, "data-key-1");

  // Render without GL latches failure and releases lease
  leasedReleased = false;
  coordinator.renderHeatmapGpuCells(frame, view, series);
  assert.equal(leasedReleased, true, "lease released on render without valid GL");

  // On context loss & restore
  coordinator.onLostContext();
  coordinator.onRestoreContext(null);
  assert.equal(coordinator.getFrame(), null);
  assert.equal(coordinator.getLease(), null);

  // Cleanup
  coordinator.dispose();
});

test("ChartHeatmapGpuCoordinator: backend changes scope feature fallback episodes", () => {
  resetGpuDiagnosticsForTest();
  let backendKind = "webgl2";
  const host = {
    get backendKind() { return backendKind; },
    orderbookHeatmap: { getPrepareCacheKey: () => null },
    renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
    renderer: { visibleRange: () => [0, 0] },
    invalidateSession: () => Promise.resolve(),
  };
  const coordinator = new ChartHeatmapGpuCoordinator(host);
  const view = new View();
  const series = new FootprintSeries({ intervalMs: 60000, priceStep: 1 });
  coordinator.setHeatmapTexturePrototypeEnabled(true);

  try {
    backendKind = "webgpu";
    coordinator.prepareHeatmapGpuCells(view, series);
    coordinator.renderHeatmapGpuCells(null, view, series);
    coordinator.prepareHeatmapGpuCells(view, series);
    let diagnostics = getGpuDiagnostics();
    assert.equal(diagnostics.featurePaths?.["orderbook-heatmap"], "cpu", "enabled heatmap uses CPU on WebGPU");
    assert.equal(diagnostics.counters["gpu.featureFallback.orderbook-heatmap.backend_unsupported"], 1);
    assert.equal(diagnostics.active, "webgl2", "feature fallback must not change the selected backend");

    backendKind = "webgl2";
    coordinator.prepareHeatmapGpuCells(view, series);
    backendKind = "webgpu";
    coordinator.prepareHeatmapGpuCells(view, series);
    diagnostics = getGpuDiagnostics();
    assert.equal(diagnostics.counters["gpu.featureFallback.orderbook-heatmap.backend_unsupported"], 2,
      "returning to WebGL2 ends the unsupported episode; re-entry counts a new episode");
    assert.equal(diagnostics.active, "webgl2");

    coordinator.setHeatmapTexturePrototypeEnabled(false);
    assert.equal(getGpuDiagnostics().featurePaths?.["orderbook-heatmap"], undefined);
  } finally {
    coordinator.dispose();
    resetGpuDiagnosticsForTest();
  }
});

test("ChartHeatmapGpuCoordinator: publishes successful WebGL2 render and clears stale GPU claims", async () => {
  resetGpuDiagnosticsForTest();
  const host = {
    backendKind: "webgl2",
    orderbookHeatmap: null,
    renderer: { visibleRange: () => [0, 1] },
    invalidateSession: () => Promise.resolve(),
  };
  const coordinator = new ChartHeatmapGpuCoordinator(host);
  const view = new View();
  view.area = { left: 0, top: 0, width: 100, height: 100 };
  const series = new FootprintSeries({ intervalMs: 60000, priceStep: 1 });
  series.loadBars([{ startTime: 0, open: 10, high: 20, low: 5, close: 15, volume: 10, delta: 0, count: 1, cells: new Map() }]);
  const lease = { releases: 0, release() { this.releases++; } };
  const frame = { dataKey: "gpu-frame", threshold: 1, ceiling: 10, preparedLease: lease };
  try {
    coordinator.setHeatmapTexturePrototypeEnabled(true);
    await coordinator.whenHeatmapGpuRendererReady();
    const gpuRenderer = coordinator.heatmapGpuRenderer;
    let renderResult = true;
    let renderCalls = 0;
    gpuRenderer.renderFrame = () => { renderCalls++; return renderResult; };
    coordinator.setGl({});
    coordinator.renderHeatmapGpuCells(frame, view, series);
    assert.equal(renderCalls, 1, "WebGL2 renderer is invoked");
    assert.equal(getGpuDiagnostics().featurePaths["orderbook-heatmap"], "webgl2");
    assert.equal(coordinator.getFrame().dataKey, "gpu-frame");
    coordinator.setHeatmapTexturePrototypeEnabled(false);
    assert.equal(coordinator.getFrame(), null, "disabling clears an actual GPU claim");
    assert.equal(lease.releases, 1, "disabling releases the resident frame lease");
    coordinator.setHeatmapTexturePrototypeEnabled(true);
    await coordinator.whenHeatmapGpuRendererReady();
    const reenabledRenderer = coordinator.heatmapGpuRenderer;
    reenabledRenderer.renderFrame = () => { renderCalls++; return renderResult; };
    coordinator.setGl({});
    coordinator.renderHeatmapGpuCells({ ...frame, preparedLease: { releases: 0, release() {} } }, view, series);
    assert.equal(coordinator.getFrame().dataKey, "gpu-frame", "reenabling permits a fresh GPU claim");

    coordinator.setGl({});
    assert.equal(coordinator.getFrame(), null);
    assert.equal(lease.releases, 1);
    assert.equal(getGpuDiagnostics().featurePaths?.["orderbook-heatmap"], undefined);

    const nextLease = { releases: 0, release() { this.releases++; } };
    renderResult = false;
    coordinator.renderHeatmapGpuCells({ ...frame, dataKey: "failed-frame", preparedLease: nextLease }, view, series);
    assert.equal(nextLease.releases, 1);
    assert.equal(coordinator.getFrame(), null);
    assert.equal(getGpuDiagnostics().featurePaths["orderbook-heatmap"], "cpu");

    coordinator.resetFailureLatch();
    coordinator.setHeatmapTexturePrototypeEnabled(false);
    assert.equal(coordinator.getFrame(), null);
    assert.equal(getGpuDiagnostics().featurePaths?.["orderbook-heatmap"], undefined);
    coordinator.setHeatmapTexturePrototypeEnabled(true);
    await coordinator.whenHeatmapGpuRendererReady();
    assert.equal(coordinator.isHeatmapTexturePrototypeEnabled(), true);
    assert.equal(coordinator.getFrame(), null);
  } finally {
    coordinator.dispose();
    resetGpuDiagnosticsForTest();
  }
});

test("ChartHeatmapGpuCoordinator: caches prepared GPU frames across unchanged renders and preserves lease accounting", async () => {
  resetGpuDiagnosticsForTest();
  let prevHeatmapSettingsSource = null;
  try { prevHeatmapSettingsSource = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single", unit: "usd", bucketStep: 25,
      single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 },
    }),
    onChange: () => () => {},
  });

  const INTERVAL = 60_000;
  const BASE = Date.UTC(2026, 9, 1);
  const NOW = BASE + 5 * INTERVAL;
  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  series.loadBars(Array.from({ length: 5 }, (_, i) => ({
    startTime: BASE + i * INTERVAL,
    open: 100, high: 150, low: 90, close: 120,
    volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true,
  })));

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.priceTop = 200;
  view.pricePerPx = 1;

  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => ({
      schemaVersion: 1, generatedAt: NOW, base: "BTC", source: req.source,
      resolution: req.resolution, bucketStep: req.bucketStep, from: req.from, to: req.to,
      bars: Array.from({ length: 5 }, (_, i) => ({
        t: BASE + i * INTERVAL,
        cells: [[100, 600, 400], [125, 900, 100]],
      })),
    }),
    invalidate: () => {},
    getMarket: () => "BINANCE_FUTURES:btcusdt",
    now: () => NOW,
  });

  const coordinator = new ChartHeatmapGpuCoordinator({
    backendKind: "webgl2",
    orderbookHeatmap: overlay,
    renderCoordinator: {
      getAnnotationLayerOrder: () => ["orderbook-heatmap", "candles"],
    },
    renderer: {
      visibleRange: () => [0, 4],
    },
    invalidateSession: () => {},
  });

  const wasTelemetryEnabled = isPerformanceTelemetryEnabled();
  const sampleCount = (metric) => snapshotPerformanceTelemetry().metrics[metric]?.count ?? 0;

  try {
    coordinator.setHeatmapTexturePrototypeEnabled(true);
    // CE #542: linear WebGL2 draws from per-chunk data textures; this test covers the run path that log axes and fallbacks still use.
    coordinator.setWebGl2TextureSceneDisabledForTest(true);
    await coordinator.whenHeatmapGpuRendererReady();
    const gpuRenderer = coordinator.heatmapGpuRenderer;
    let throwBudget = false;
    gpuRenderer.renderFrame = () => {
      if (throwBudget) throw new Error("Heatmap GPU prototype budget exceeded");
      return true;
    };

    let reservedCount = 0;
    let releasedCount = 0;
    const origReserve = gpuRenderer.reservePreparedPayload.bind(gpuRenderer);
    gpuRenderer.reservePreparedPayload = (logicalBytes) => {
      const realLease = origReserve(logicalBytes);
      if (!realLease) return null;
      reservedCount++;
      let released = false;
      return {
        release: () => {
          if (!released) {
            released = true;
            releasedCount++;
          }
          realLease.release();
        },
      };
    };

    coordinator.setGl({});

    // Warm chunk fetch before spying on cached prepare calls
    coordinator.beginFrameAttempt();
    coordinator.prepareHeatmapGpuCells(view, series);
    await new Promise((resolve) => setTimeout(resolve, 20));

    let prepareCalls = 0;
    const origPrepare = overlay.prepareGpuCells.bind(overlay);
    overlay.prepareGpuCells = (...args) => {
      prepareCalls++;
      return origPrepare(...args);
    };

    configurePerformanceTelemetry({ enabled: true });
    const basePrepareSamples = sampleCount("chart.gpu.heatmap.prepare.ms");

    // 1. Frame 1 (MISS): runs prepareGpuCells and acquires lease
    coordinator.beginFrameAttempt();
    const frame1 = coordinator.prepareHeatmapGpuCells(view, series);
    assert.ok(frame1);
    assert.equal(frame1.main.length, 10);
    assert.equal(prepareCalls, 1);
    assert.equal(sampleCount("chart.gpu.heatmap.prepare.ms") - basePrepareSamples, 1);
    assert.equal(reservedCount, 1);
    assert.equal(releasedCount, 0);
    const initialLeaseBytes = gpuRenderer.preparedLeaseBytes;
    assert.ok(initialLeaseBytes > 0);
    coordinator.renderHeatmapGpuCells(frame1, view, series);
    assert.equal(gpuRenderer.preparedLeaseBytes, initialLeaseBytes);

    // 2. Frame 2 (HIT): unchanged data & viewport skips prepareGpuCells and keeps lease alive across beginFrameAttempt
    coordinator.beginFrameAttempt();
    assert.equal(gpuRenderer.preparedLeaseBytes, initialLeaseBytes, "beginFrameAttempt must not release cached lease");
    const frame2 = coordinator.prepareHeatmapGpuCells(view, series);
    assert.ok(frame2);
    assert.equal(frame2.main.length, 10);
    assert.equal(prepareCalls, 1, "unchanged key skips overlay.prepareGpuCells");
    assert.equal(sampleCount("chart.gpu.heatmap.prepare.ms") - basePrepareSamples, 1, "cached frame emits no prepare telemetry");
    assert.equal(reservedCount, 1);
    assert.equal(releasedCount, 0);
    assert.equal(gpuRenderer.preparedLeaseBytes, initialLeaseBytes);
    coordinator.renderHeatmapGpuCells(frame2, view, series);
    assert.equal(gpuRenderer.preparedLeaseBytes, initialLeaseBytes);

    // 3. Same-range viewport pan (#356): hits prepared cache with panOffsetX delta, 0 prepareCalls
    view.offsetX = 12;
    coordinator.beginFrameAttempt();
    const frame3Pan = coordinator.prepareHeatmapGpuCells(view, series);
    assert.ok(frame3Pan);
    assert.equal(prepareCalls, 1, "same-range pan hits prepared cache");
    assert.equal(frame3Pan.panOffsetX, 12);
    assert.equal(releasedCount, 0);
    assert.equal(gpuRenderer.preparedLeaseBytes, initialLeaseBytes);
    coordinator.renderHeatmapGpuCells(frame3Pan, view, series);

    // 3b. Key change (price-scale change): old lease released once and new frame prepared
    view.priceTop += 25;
    coordinator.beginFrameAttempt();
    const frame3 = coordinator.prepareHeatmapGpuCells(view, series);
    assert.ok(frame3);
    assert.equal(prepareCalls, 2);
    assert.equal(sampleCount("chart.gpu.heatmap.prepare.ms") - basePrepareSamples, 2);
    assert.equal(reservedCount, 2);
    assert.equal(releasedCount, 1, "previous cached lease released on key change");
    assert.equal(gpuRenderer.preparedLeaseBytes, initialLeaseBytes);
    coordinator.renderHeatmapGpuCells(frame3, view, series);

    // 4. Key change (barsRevision bump): old lease released and new bar cell count prepared
    overlay.applyLiveTailBars([{
      t: BASE + 4 * INTERVAL,
      cells: [[100, 600, 400], [125, 900, 100], [150, 500, 500]],
    }]);
    coordinator.beginFrameAttempt();
    const frame4 = coordinator.prepareHeatmapGpuCells(view, series);
    assert.ok(frame4);
    assert.equal(frame4.main.length, 11);
    assert.equal(prepareCalls, 3);
    assert.equal(reservedCount, 3);
    assert.equal(releasedCount, 2);
    assert.ok(gpuRenderer.preparedLeaseBytes > initialLeaseBytes);
    coordinator.renderHeatmapGpuCells(frame4, view, series);

    // 5. Render budget failure releases cached lease once
    throwBudget = true;
    coordinator.beginFrameAttempt();
    const frame5 = coordinator.prepareHeatmapGpuCells(view, series);
    assert.equal(prepareCalls, 3);
    coordinator.renderHeatmapGpuCells(frame5, view, series);
    assert.equal(releasedCount, 3, "budget error releases cached lease");
    assert.equal(gpuRenderer.preparedLeaseBytes, 0);

    // 6. Re-prepare and verify disabling prototype releases cached lease once
    throwBudget = false;
    coordinator.beginFrameAttempt();
    const frame6 = coordinator.prepareHeatmapGpuCells(view, series);
    assert.equal(prepareCalls, 4);
    assert.equal(reservedCount, 4);
    coordinator.renderHeatmapGpuCells(frame6, view, series);
    assert.ok(gpuRenderer.preparedLeaseBytes > 0);
    coordinator.setHeatmapTexturePrototypeEnabled(false);
    assert.equal(releasedCount, 4);
    assert.equal(gpuRenderer.preparedLeaseBytes, 0);
    assert.equal(coordinator.getLease(), null);
  } finally {
    configurePerformanceTelemetry({ enabled: wasTelemetryEnabled });
    if (prevHeatmapSettingsSource) configureOrderbookHeatmapSettingsSource(prevHeatmapSettingsSource);
    overlay.dispose();
    coordinator.dispose();
    resetGpuDiagnosticsForTest();
  }
});

// ---------------------------------------------------------------------------
// 3. ChartLevelContextController Tests
// ---------------------------------------------------------------------------

test("ChartLevelContextController: nPOC request abortion, settling, and level caching", async () => {
  let invalidated = false;
  let hookUpdated = false;
  let fetchCount = 0;

  const mockServices = {
    fetchNpocSnapshot: async (market, signal) => {
      fetchCount++;
      return {
        levels: [
          { period: "1D", periodStart: 1_700_000_000_000, pocLower: 50100, pocUpper: 50110, age: 1 },
        ],
      };
    },
    getAnalysisContext: (market, shared) => ({
      market,
      previousWeekStrategySettings: { enabled: true, visible: {} },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: true, visible: {} },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
    }),
    getAnalysisRevisionSnapshot: (market) => ({ revision: 1 }),
    getAutomaticLevelsAsOf: (market, asOf) => ({
      previousWeekStrategyLevels: [{ id: "pw-1", price: 49000 }],
      mondayRangeLevels: [],
      referenceLevels: [],
    }),
  };

  const series = new FootprintSeries({ intervalMs: 60000, priceStep: 1 });
  series.loadBars([{ startTime: 0, open: 10, high: 20, low: 5, close: 15, volume: 10, delta: 0, count: 1, cells: new Map() }]);

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.priceRange = () => ({ minValue: () => 40000, maxValue: () => 60000 });

  const host = {
    state: { market: "BTC-USDT", timeframe: "1h" },
    pipeline: { series },
    view,
    svc: mockServices,
    session: { invalidate: () => { invalidated = true; } },
    replayCoordinator: { isActive: () => false, getSnapshot: () => null },
    isDisposed: () => false,
    updateHook: () => { hookUpdated = true; },
  };

  const controller = new ChartLevelContextController(host);

  // 1. Initial state
  assert.equal(controller.getNpocLevels().length, 0);

  // 2. Request nPOC
  controller.beginNpocRequest("BTC-USDT");
  assert.equal(fetchCount, 1);

  // Allow microtasks to complete fetch
  await new Promise((resolve) => setTimeout(resolve, 0));

  // 3. Settle history -> nPOC levels applied
  controller.notifyNpocHistorySettled("BTC-USDT", "1h");
  assert.equal(controller.getNpocLevels().length, 1);
  assert.equal(controller.getNpocLevels()[0].price, 50100);

  // 4. Replay automatic levels caching
  const context = mockServices.getAnalysisContext("BTC-USDT", true);
  const levels1 = controller.automaticLevelsAsOf("BTC-USDT", 1_700_000_000_000, context);
  const levels2 = controller.automaticLevelsAsOf("BTC-USDT", 1_700_000_000_000, context);
  assert.equal(levels1, levels2, "successive calls return referentially identical cached levels");
  assert.equal(levels1.previousWeekStrategyLevels[0].price, 49000);

  // 5. Visibility filtering in analysisContextForChart
  host.state = {
    ...host.state,
    nakedPocVisibility: { "1D": false },
  };
  const analysisContext = controller.analysisContextForChart();
  assert.equal(analysisContext.nakedPocs.length, 0, "nakedPocs hidden when 1D visibility is false");

  controller.dispose();
});
