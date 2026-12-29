import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { getGpuDiagnostics, recordGpuFrame, resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { stampEngineVersion } from "../scripts/stamp-engine-version.mjs";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

// CE #764: "off" and "not measured" are states of their own in the diagnostics. A hidden
// heatmap must not read like one that fell back to the CPU, and a missing measurement must
// not read like 0.

const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;
const BARS = 200;

/** A WebGL2 stand-in that counts what the diagnostics claim to count. */
function makeCountingGl() {
  const uploads = { calls: 0, subImages: 0, bytes: 0 };
  let nextId = 1;
  const upload = (data) => {
    if (!data) return;
    uploads.bytes += data.byteLength;
    // The palette LUT is reported in bytes only.
    if (data.length !== 1001 * 4) uploads.calls++;
  };
  const gl = new Proxy({
    canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
    drawingBufferWidth: 800,
    drawingBufferHeight: 400,
    getParameter: () => 4096,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getShaderInfoLog: () => "",
    getProgramInfoLog: () => "",
    getAttribLocation: (_program, name) => ["a_rect", "a_run"].indexOf(name),
    getUniformLocation: (_program, name) => ({ name }),
    createTexture: () => ({ id: nextId++ }),
    createVertexArray: () => ({ id: nextId++ }),
    createProgram: () => ({ id: nextId++ }),
    createShader: () => ({ id: nextId++ }),
    texImage2D: (...args) => upload(args[8]),
    texSubImage2D: (...args) => { uploads.subImages++; upload(args[8]); },
    bufferSubData: (_target, _offset, view) => upload(view),
  }, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key !== "string") return undefined;
      return /^[A-Z0-9_]+$/.test(key) ? 0 : (() => ({}));
    },
  });
  return { gl, uploads };
}

function makeSeries() {
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(Array.from({ length: BARS }, (_, i) => ({
    startTime: (1_000 + i) * MINUTE,
    open: 50_100, high: 50_500, low: 49_900, close: 50_200,
    volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true,
  })));
  return series;
}

function makeView() {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 400 };
  view.colWidth = 20;
  view.offsetX = -2_000;
  view.priceTop = 50_500;
  view.pricePerPx = 2;
  view.pixelRatio = 1;
  return view;
}

/** Heatmap settings whose mode the test switches while the chart runs. */
function useSwitchableSettings(t, mode = "off") {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { /* none configured yet */ }
  const listeners = new Set();
  const settings = {
    mode, unit: "btc", bucketStep: 25, opacity: 0.85,
    scaleMode: "fixed", fixedCeiling: { usd: 100_000_000, btc: 200 },
    single: { usd: 1, btc: 10 }, aggregated: { usd: 1, btc: 10 },
  };
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ ...settings }),
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  });
  resetGpuDiagnosticsForTest();
  t.after(() => {
    resetGpuDiagnosticsForTest();
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  });
  return {
    setMode(next) {
      settings.mode = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

const heatmapResponse = (req) => ({
  schemaVersion: 1, generatedAt: 1_300 * MINUTE, base: "BTC", source: req.source,
  resolution: req.resolution, bucketStep: req.bucketStep, from: req.from, to: req.to,
  bars: Array.from({ length: BARS }, (_, i) => ({
    t: (1_000 + i) * MINUTE,
    cells: [[50_000, 600_000, 600_000], [50_025, 700_000, 700_000]],
  })),
});

/** The real overlay and the real WebGL2 renderer behind a coordinator, as a chart wires them. */
function makeWebGl2Heatmap(t) {
  const settings = useSwitchableSettings(t);
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => heatmapResponse(req),
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => 1_300 * MINUTE,
  });
  const fake = makeCountingGl();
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
  t.after(() => {
    coordinator.dispose();
    overlay.dispose();
  });
  const view = makeView();
  const series = makeSeries();
  return {
    coordinator,
    settings,
    uploads: fake.uploads,
    /** Turns the heatmap on the way the first shown chart does: renderer first, context after. */
    start() {
      coordinator.setGl(fake.gl);
      coordinator.setResidentHeatmapEnabled(true);
    },
    frame() {
      coordinator.beginFrameAttempt();
      coordinator.renderHeatmapGpuCells(coordinator.prepareHeatmapGpuCells(view, series), view, series);
      return coordinator.getDiagnostics();
    },
    /** Draws until the requested history is in. */
    async settledFrame() {
      this.frame();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return this.frame();
    },
  };
}

function assertOff(diag, label) {
  assert.equal(diag.heatmapPath, "off", `${label}: path`);
  assert.equal(diag.effectiveBackend, "off", `${label}: effective backend`);
  assert.equal(diag.fallbackReason, null, `${label}: reason`);
  assert.equal(diag.fallbackActive, false, `${label}: fallback flag`);
  assert.equal(diag.lastPreparedCells, null, `${label}: prepared cells`);
  assert.equal(diag.webgl2Storage, null, `${label}: storage`);
  const { featurePaths, counters } = getGpuDiagnostics();
  assert.equal(featurePaths.heatmap, "off", `${label}: page-wide path`);
  assert.equal(featurePaths["orderbook-heatmap"], undefined, `${label}: page-wide GPU path`);
  assert.deepEqual(
    Object.keys(counters).filter((key) => key.startsWith("gpu.featureFallback.orderbook-heatmap.")),
    [],
    `${label}: no fallback is counted`,
  );
}

test("#764: WebGL2 reports off, on and off again, and drops the loading reason", async (t) => {
  const heatmap = makeWebGl2Heatmap(t);
  heatmap.start();
  assertOff(heatmap.frame(), "hidden while the renderer loads");
  heatmap.settings.setMode("single");
  assert.equal(heatmap.frame().fallbackReason, "renderer_loading", "a shown heatmap names what it waits for");
  heatmap.settings.setMode("off");
  await heatmap.coordinator.whenHeatmapGpuRendererReady();
  assertOff(heatmap.frame(), "hidden after the renderer loaded");

  heatmap.settings.setMode("single");
  const shown = await heatmap.settledFrame();
  assert.equal(shown.heatmapPath, "webgl2");
  assert.equal(shown.effectiveBackend, "webgl2");
  assert.equal(shown.fallbackActive, false);
  assert.equal(getGpuDiagnostics().featurePaths.heatmap, "webgl2");
  assert.equal(getGpuDiagnostics().featurePaths["orderbook-heatmap"], "webgl2");

  heatmap.settings.setMode("off");
  assert.equal(heatmap.coordinator.getDiagnostics().heatmapPath, "off", "the panel answers before the next frame");
  assertOff(heatmap.frame(), "hidden again");

  heatmap.settings.setMode("single");
  assert.equal(heatmap.frame().heatmapPath, "webgl2", "shown again");
});

test("#764: the reason of a real fallback stays with the shown heatmap and leaves with it", async (t) => {
  const heatmap = makeWebGl2Heatmap(t);
  heatmap.start();
  await heatmap.coordinator.whenHeatmapGpuRendererReady();
  heatmap.settings.setMode("single");
  await heatmap.settledFrame();
  const renderer = heatmap.coordinator.heatmapGpuRenderer;
  renderer.renderTextureScene = () => "failed";

  const failed = heatmap.frame();
  assert.equal(failed.heatmapPath, "cpu");
  assert.equal(failed.fallbackReason, "webgl2-permanent");
  assert.equal(failed.fallbackActive, true);

  heatmap.settings.setMode("off");
  assertOff(heatmap.frame(), "hidden after a failure");

  heatmap.settings.setMode("single");
  const again = heatmap.frame();
  assert.equal(again.heatmapPath, "cpu");
  assert.equal(again.fallbackReason, "webgl2-permanent", "the failure is still latched");
});

test("#764: a shown heatmap with the GPU path switched off is a CPU raster, not a fallback", async (t) => {
  const heatmap = makeWebGl2Heatmap(t);
  heatmap.start();
  await heatmap.coordinator.whenHeatmapGpuRendererReady();
  heatmap.settings.setMode("single");
  assert.equal((await heatmap.settledFrame()).heatmapPath, "webgl2");

  heatmap.coordinator.setResidentHeatmapEnabled(false);
  for (const diag of [heatmap.coordinator.getDiagnostics(), heatmap.frame()]) {
    assert.equal(diag.heatmapPath, "cpu-raster");
    assert.equal(diag.effectiveBackend, "cpu");
    assert.equal(diag.fallbackReason, null);
    assert.equal(diag.fallbackActive, false);
    assert.equal(getGpuDiagnostics().featurePaths.heatmap, "cpu-raster");
  }
  heatmap.settings.setMode("off");
  assertOff(heatmap.frame(), "hidden with the GPU path off");
});

test("#764: upload counters cover the texture path and the run path, and cells are null without a cell list", async (t) => {
  const heatmap = makeWebGl2Heatmap(t);
  const assertUploads = (diag, label) => {
    assert.equal(diag.gpuUploadCalls, heatmap.uploads.calls, `${label}: calls`);
    assert.equal(diag.gpuTexSubImageCalls, heatmap.uploads.subImages, `${label}: texSubImage calls`);
    assert.equal(diag.gpuUploadedBytes, heatmap.uploads.bytes, `${label}: bytes`);
  };
  assert.equal(heatmap.coordinator.getDiagnostics().gpuUploadCalls, null, "nothing counts uploads before the renderer exists");

  heatmap.start();
  await heatmap.coordinator.whenHeatmapGpuRendererReady();
  heatmap.settings.setMode("single");
  const texture = await heatmap.settledFrame();
  assert.equal(texture.webgl2Storage, "texture");
  assert.equal(texture.lastPreparedCells, null, "the texture path prepares no cell list");
  assert.ok(texture.gpuUploadCalls > 0);
  assert.ok(texture.gpuUploadedBytes > 0);
  assertUploads(texture, "texture path");

  heatmap.coordinator.setHeatmapStorage("runs");
  assertUploads(heatmap.coordinator.getDiagnostics(), "after the texture scene is released");
  const runs = heatmap.frame();
  assert.equal(runs.webgl2Storage, "runs");
  assert.ok(runs.lastPreparedCells > 0);
  assert.ok(runs.gpuUploadCalls > texture.gpuUploadCalls);
  assertUploads(runs, "run path");

  heatmap.coordinator.setHeatmapStorage("auto");
  const back = heatmap.frame();
  assert.equal(back.webgl2Storage, "texture");
  assert.equal(back.lastPreparedCells, null, "the run path's count does not stay behind");
  assertUploads(back, "texture path again");
});

function makeWebGpuHeatmap(t, surface) {
  resetGpuDiagnosticsForTest();
  let shown = false;
  const frame = { dataKey: "k", threshold: 0, floor: 1, ceiling: 2, opacity: 1 };
  const coordinator = new ChartHeatmapGpuCoordinator({
    backendKind: "webgpu",
    orderbookHeatmap: {
      isCurrentlyActive: () => shown,
      currentDataKey: () => "k",
      getPrepareCacheKey: () => (shown ? "k" : null),
      prepareResidentGpuScene: () => (shown ? frame : null),
      prepareGpuCells: () => (shown ? { ...frame, main: [{}, {}, {}], extension: [] } : null),
    },
    renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
    renderer: { visibleRange: () => [0, 10] },
    invalidateSession: () => {},
  });
  coordinator.setSurface(surface);
  coordinator.setResidentHeatmapEnabled(true);
  const view = makeView();
  const series = makeSeries();
  t.after(() => {
    coordinator.dispose();
    resetGpuDiagnosticsForTest();
  });
  return {
    coordinator,
    view,
    show(next) { shown = next; },
    frame() {
      coordinator.beginFrameAttempt();
      coordinator.renderHeatmapGpuCells(coordinator.prepareHeatmapGpuCells(view, series), view, series);
      return coordinator.getDiagnostics();
    },
  };
}

test("#764: WebGPU reports off, on and off again, with null for what it does not count", (t) => {
  const heatmap = makeWebGpuHeatmap(t, {
    kind: "webgpu",
    supportsNativeHeatmap: () => true,
    reserveNativeHeatmapPayload: () => ({ release() {} }),
    renderNativeHeatmap: () => true,
    renderNativeResidentHeatmap: () => true,
  });
  assertOff(heatmap.frame(), "hidden");

  heatmap.show(true);
  const resident = heatmap.frame();
  assert.equal(resident.heatmapPath, "webgpu-native");
  assert.equal(resident.effectiveBackend, "webgpu");
  assert.equal(resident.fallbackReason, null);
  assert.equal(resident.lastPreparedCells, null, "the resident path prepares no cell list");
  for (const key of ["gpuUploadCalls", "gpuTexSubImageCalls", "gpuBufferSubDataCalls", "gpuUploadedBytes"]) {
    assert.equal(resident[key], null, `${key} is not counted on WebGPU`);
  }

  heatmap.view.setScaleMode("logarithmic");
  const immediate = heatmap.frame();
  assert.equal(immediate.heatmapPath, "webgpu-immediate");
  assert.equal(immediate.lastPreparedCells, 3);

  heatmap.show(false);
  assertOff(heatmap.frame(), "hidden again");
});

test("#764: a WebGPU surface without heatmap support names its reason only while the heatmap is shown", (t) => {
  const heatmap = makeWebGpuHeatmap(t, { kind: "webgpu", supportsNativeHeatmap: () => false });
  assertOff(heatmap.frame(), "hidden");
  heatmap.show(true);
  const diag = heatmap.frame();
  assert.equal(diag.heatmapPath, "cpu");
  assert.equal(diag.fallbackReason, "backend_unsupported");
  assert.equal(diag.fallbackActive, true);
  assert.equal(getGpuDiagnostics().counters["gpu.featureFallback.orderbook-heatmap.backend_unsupported"], 1);
});

test("#764: a mounted chart shows off, the fallback and off again on its hook", async (t) => {
  const settings = useSwitchableSettings(t);
  const bars = Array.from({ length: 20 }, (_, i) => ({
    startTime: (1_000 + i) * MINUTE, open: 50_100, high: 50_500, low: 49_900, close: 50_200,
    volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true, completeness: "complete", sources: ["history"],
  }));
  const chart = await mountRuntimeForTest(t, {
    market: MARKET, priceStep: 25, bars,
    panelState: { market: MARKET, timeframe: "1m", priceStep: 25, chartType: "candlestick", scaleMode: "linear" },
    services: { fetchOrderbookHeatmap: async (req) => heatmapResponse(req) },
  });
  const draw = async () => {
    chart.runtime.invalidate();
    await chart.settle();
    return [
      chart.hook.getAttribute("data-heatmap-path"),
      chart.hook.getAttribute("data-heatmap-fallback-reason"),
      chart.runtime.getDiagnostics().heatmap.heatmapPath,
    ];
  };
  assert.deepEqual(await draw(), ["off", "none", "off"], "never shown");

  settings.setMode("single");
  await chart.runtime.whenOrderbookHeatmapReady();
  assert.deepEqual(await draw(), ["cpu", "backend_unsupported", "cpu"], "Canvas2D has no GPU heatmap");

  settings.setMode("off");
  await chart.settle();
  assert.deepEqual(await draw(), ["off", "none", "off"], "hidden again");
  assert.equal(getGpuDiagnostics().featurePaths.heatmap, "off");
});

test("#764: frame timings without a sample are left out instead of reading 0", () => {
  resetGpuDiagnosticsForTest();
  try {
    recordGpuFrame("webgl2");
    assert.equal(getGpuDiagnostics().frame, undefined);

    recordGpuFrame("webgl2", undefined, 16);
    assert.deepEqual(getGpuDiagnostics().frame, { intervalP95Ms: 16, intervalP99Ms: 16 }, "telemetry is off: no render time");

    resetGpuDiagnosticsForTest();
    recordGpuFrame("webgl2", 0);
    assert.deepEqual(getGpuDiagnostics().frame, { renderP50Ms: 0, renderP95Ms: 0, renderP99Ms: 0 }, "a measured 0 stays 0");
  } finally {
    resetGpuDiagnosticsForTest();
  }
});

test("#764: the build refuses a diagnostics module it cannot stamp", () => {
  const line = 'const ENGINE_VERSION = "source";';
  assert.equal(stampEngineVersion(`a;\n${line}\nb;`, "1.2.3-rc.$&"), 'a;\nconst ENGINE_VERSION = "1.2.3-rc.$&";\nb;');
  assert.throws(() => stampEngineVersion("const ENGINE_VERSION = \"0.2.7\";", "1.2.3"), /exactly one/);
  assert.throws(() => stampEngineVersion(`${line}${line}`, "1.2.3"), /exactly one/);
});
