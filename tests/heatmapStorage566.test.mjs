import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import {
  DEFAULT_GPU_SETTINGS,
  configureGpuSettingsSource,
  normalizeHeatmapStorage,
} from "../dist/core/gpu/gpuSettings.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { HEATMAP_TEXTURE_CHUNK_BARS } from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

// CE #566: hosts pick the WebGL2 heatmap storage at run time. "auto" (the
// default) keeps the #542 data-texture path on a linear axis; "runs" turns it
// off so every frame uses the run path, and frees the chunk textures. The
// same setting reaches the worker through its options and state patches.

const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;
const BARS = 200;

function makeRecordingGl({ width = 800, height = 400 } = {}) {
  const calls = { texImage2D: [], texSubImage2D: [], drawArrays: [], bufferData: 0, deleteTexture: 0 };
  let nextId = 1;
  const gl = new Proxy({
    canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
    drawingBufferWidth: width,
    drawingBufferHeight: height,
    getParameter: () => 4096,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getShaderInfoLog: () => "",
    getProgramInfoLog: () => "",
    getAttribLocation: (_p, name) => ["a_rect", "a_run"].indexOf(name),
    getUniformLocation: (_p, name) => ({ name }),
    createTexture: () => ({ id: nextId++ }),
    createVertexArray: () => ({ id: nextId++ }),
    createProgram: () => ({ id: nextId++ }),
    createShader: () => ({ id: nextId++ }),
    deleteTexture: () => { calls.deleteTexture++; },
    texImage2D: (...args) => { calls.texImage2D.push({ width: args[3], height: args[4] }); },
    texSubImage2D: (...args) => { calls.texSubImage2D.push({ x: args[2], y: args[3], width: args[4], height: args[5] }); },
    drawArrays: (mode, first, count) => { calls.drawArrays.push({ mode, first, count }); },
    bufferData: (_t, data) => { if (typeof data === "object" && data) calls.bufferData += data.byteLength; },
    bufferSubData: (_t, _o, view) => { calls.bufferData += view.byteLength; },
  }, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key !== "string") return undefined;
      return /^[A-Z0-9_]+$/.test(key) ? 0 : (() => ({}));
    },
  });
  const reset = () => {
    calls.texImage2D.length = 0;
    calls.texSubImage2D.length = 0;
    calls.drawArrays.length = 0;
    calls.bufferData = 0;
    calls.deleteTexture = 0;
  };
  return { gl, calls, reset };
}

/** Chunk-texture uploads (512 columns wide), leaving out the 1001-texel palette LUT. */
const chunkUploads = (calls) => calls.texImage2D.filter((c) => c.width === HEATMAP_TEXTURE_CHUNK_BARS);

function makeSeries() {
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(Array.from({ length: BARS }, (_, i) => ({
    startTime: (1_000 + i) * MINUTE,
    open: 50_100, high: 50_500, low: 49_900, close: 50_200,
    volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true,
  })));
  return series;
}

function makeView({ offsetX = -2_000, colWidth = 20, priceTop = 50_500, pricePerPx = 2 } = {}) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 400 };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  view.pixelRatio = 1;
  return view;
}

async function withCoordinator(work, { storage } = {}) {
  const invalidations = { count: 0 };
  let prev = null;
  try { prev = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single", unit: "btc", bucketStep: 25, opacity: 0.85,
      scaleMode: "fixed", fixedCeiling: { usd: 100_000_000, btc: 200 },
      single: { usd: 1, btc: 10 }, aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  const clock = { now: 1_300 * MINUTE };
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => ({
      schemaVersion: 1, generatedAt: clock.now, base: "BTC", source: req.source,
      resolution: req.resolution, bucketStep: req.bucketStep, from: req.from, to: req.to,
      bars: Array.from({ length: BARS }, (_, i) => ({
        t: (1_000 + i) * MINUTE,
        cells: [[50_000, 600_000, 600_000], [50_025, 700_000, 700_000]],
      })),
    }),
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => clock.now,
  });
  const fake = makeRecordingGl();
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
    invalidateSession: () => { invalidations.count++; },
  });
  if (storage !== undefined) coordinator.setHeatmapStorage(storage);
  coordinator.setHeatmapTexturePrototypeEnabled(true);
  try {
    const series = makeSeries();
    overlay.getPrepareCacheKey(makeView(), series, [0, BARS - 1]);
    await new Promise((r) => setTimeout(r, 20));
    await coordinator.whenHeatmapGpuRendererReady();
    coordinator.setGl(fake.gl);
    const frameAt = (view) => {
      fake.reset();
      coordinator.beginFrameAttempt();
      const frame = coordinator.prepareHeatmapGpuCells(view, series);
      coordinator.renderHeatmapGpuCells(frame, view, series);
      return frame;
    };
    await work({ coordinator, fake, series, frameAt, invalidations });
  } finally {
    coordinator.dispose();
    overlay.dispose();
    resetGpuDiagnosticsForTest();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}


const rendererOf = (coordinator) => coordinator.heatmapGpuRenderer;

test("#566: the default stays \"auto\" and draws a linear axis from the data texture", async () => {
  assert.equal(DEFAULT_GPU_SETTINGS.heatmapStorage, undefined, "the shipped default leaves the setting out");
  assert.equal(normalizeHeatmapStorage(undefined), "auto");
  assert.equal(normalizeHeatmapStorage("runs"), "runs");
  assert.equal(normalizeHeatmapStorage("texture"), "auto", "an unknown value keeps today's behaviour");
  await withCoordinator(async ({ coordinator, fake, frameAt }) => {
    assert.equal(coordinator.getHeatmapStorage(), "auto");
    const frame = frameAt(makeView());
    assert.equal(frame, null, "the texture path prepares no run frame");
    const diag = coordinator.getDiagnostics();
    assert.equal(diag.heatmapStorage, "auto");
    assert.equal(diag.webgl2Storage, "texture");
    assert.equal(chunkUploads(fake.calls).length, 1);
  });
});

test("#566: \"runs\" builds no texture scene and the run path draws a linear axis", async () => {
  await withCoordinator(async ({ coordinator, fake, frameAt }) => {
    for (const view of [makeView(), makeView({ offsetX: -1_700 }), makeView({ colWidth: 12, offsetX: -1_800 })]) {
      const frame = frameAt(view);
      assert.ok(frame, "the run path prepares a frame");
      assert.ok(frame.main.length > 0, "the run frame holds cells");
      const diag = coordinator.getDiagnostics();
      assert.equal(diag.heatmapPath, "webgl2");
      assert.equal(diag.webgl2Storage, "runs");
      assert.equal(diag.heatmapStorage, "runs");
      assert.equal(chunkUploads(fake.calls).length, 0, "no chunk texture is uploaded");
      assert.ok(fake.calls.drawArrays.length > 0, "the run path draws");
    }
    assert.equal(rendererOf(coordinator).getTextureSceneStats(), null, "the texture scene is never built");
  }, { storage: "runs" });
});

test("#566: a live switch moves the scene to the right path and frees the texture memory", async () => {
  await withCoordinator(async ({ coordinator, fake, frameAt, invalidations }) => {
    frameAt(makeView());
    assert.equal(coordinator.getDiagnostics().webgl2Storage, "texture");
    const renderer = rendererOf(coordinator);
    const textureStats = renderer.getTextureSceneStats();
    assert.equal(textureStats.residentChunks, 1);
    assert.ok(textureStats.residentBytes > 0);
    const reservedWithTexture = renderer.getReservedBytes();

    // "auto" -> "runs": the chunk textures are freed at once, before any frame.
    fake.reset();
    const before = invalidations.count;
    coordinator.setHeatmapStorage("runs");
    assert.equal(invalidations.count, before + 1, "the change asks for a redraw");
    assert.ok(fake.calls.deleteTexture >= 1, "the chunk texture is deleted");
    assert.equal(renderer.getTextureSceneStats(), null, "no texture scene is held");
    assert.equal(
      renderer.getReservedBytes(),
      reservedWithTexture - textureStats.residentBytes,
      "the chunk bytes go back to the budget",
    );
    const runFrame = frameAt(makeView());
    assert.ok(runFrame, "the next frame uses the run path");
    assert.equal(coordinator.getDiagnostics().webgl2Storage, "runs");
    assert.equal(chunkUploads(fake.calls).length, 0);

    // Setting the same value again changes nothing.
    const sameBefore = invalidations.count;
    coordinator.setHeatmapStorage("runs");
    assert.equal(invalidations.count, sameBefore);

    // "runs" -> "auto": the texture path comes back with a fresh upload.
    coordinator.setHeatmapStorage("auto");
    const textureFrame = frameAt(makeView());
    assert.equal(textureFrame, null);
    assert.equal(coordinator.getDiagnostics().webgl2Storage, "texture");
    assert.equal(chunkUploads(fake.calls).length, 1, "the chunk is uploaded again");
    assert.equal(renderer.getTextureSceneStats().residentChunks, 1);
  });
});

// --- worker bridge ---------------------------------------------------------

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const port = (own, other) => ({
    postMessage(data) { for (const fn of [...other]) fn({ data }); },
    addEventListener(_type, fn) { own.add(fn); },
    removeEventListener(_type, fn) { own.delete(fn); },
    start() {},
    close() {},
  });
  return { portA: port(listenersA, listenersB), portB: port(listenersB, listenersA) };
}

function makeMockCanvas(width = 640, height = 360) {
  const canvas = {
    width,
    height,
    getContext(kind) {
      if (kind !== "2d") return null;
      return new Proxy({ canvas }, {
        get(target, key) {
          if (key in target) return target[key];
          if (key === "measureText") return (text) => ({ width: String(text ?? "").length * 6 });
          if (key === "createImageData" || key === "getImageData") {
            return (...args) => {
              const w = args.length === 2 ? args[0] : args[2];
              const h = args.length === 2 ? args[1] : args[3];
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            };
          }
          return () => {};
        },
        set(target, key, value) { target[key] = value; return true; },
      });
    },
  };
  return canvas;
}

async function startWorker(panelId, options = {}) {
  const ports = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: MARKET,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeMockCanvas(),
    ...options,
  });
  runtime.attachPorts({ mainPort: ports.portB });
  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
  bridge.attachPorts({ mainPort: ports.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();
  return {
    runtime,
    bridge,
    storage: () => runtime.getDiagnostics().heatmap.heatmapStorage,
    dispose() { runtime.dispose(); bridge.dispose(); },
  };
}

test("#566: the worker takes heatmapStorage from its options and state patches", async () => {
  const plain = await startWorker("worker-566-default");
  try {
    assert.equal(plain.storage(), "auto", "no option keeps the default");
  } finally {
    plain.dispose();
  }

  const worker = await startWorker("worker-566-runs", { heatmapStorage: "runs" });
  try {
    assert.equal(worker.storage(), "runs", "the init option reaches the worker coordinator");
    worker.bridge.sendStateUpdate({ heatmapStorage: "auto" });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(worker.storage(), "auto", "a state patch switches it live");
    worker.bridge.sendStateUpdate({ heatmapStorage: "runs" });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(worker.storage(), "runs");
    worker.bridge.sendStateUpdate({ heatmap: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(worker.storage(), "runs", "a patch without the field leaves it alone");
  } finally {
    worker.dispose();
  }
});

// --- main thread: the same value comes from GPU settings -------------------

function makeMountBars(count = 30) {
  const start = Date.UTC(2026, 2, 5);
  return Array.from({ length: count }, (_, i) => {
    const open = 100 + (i % 7);
    const cells = new Map();
    for (let p = open - 2; p <= open + 3; p++) {
      cells.set(p, { priceBin: p, buyVol: 2, sellVol: 1, count: 2, buyCount: 1, sellCount: 1 });
    }
    return {
      startTime: start + i * MINUTE,
      open, high: open + 3, low: open - 2, close: open + 1,
      volume: cells.size * 3, delta: cells.size, count: cells.size * 2, cells,
      hasRef: true, cellRevision: 1, completeness: "complete", sources: ["history"],
    };
  });
}

test("#566: the main-thread runtime reads heatmapStorage from GPU settings and follows its changes", async (t) => {
  let settingsState = { ...DEFAULT_GPU_SETTINGS, backend: "canvas2d", heatmapStorage: "runs" };
  const listeners = new Set();
  configureGpuSettingsSource({
    read: () => settingsState,
    onChange: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
  });
  const emit = (next) => {
    settingsState = next;
    for (const cb of [...listeners]) cb();
  };
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: 1,
    bars: makeMountBars(),
    panelState: { market: MARKET, timeframe: "1m", chartType: "footprint" },
    panelId: "main-566",
  });
  t.after(() => configureGpuSettingsSource(null));
  const { runtime } = mounted;
  const storage = () => runtime.getDiagnostics().heatmap.heatmapStorage;
  assert.equal(storage(), "runs", "the mount applies the setting");
  assert.equal(runtime.getHeatmapStorage(), "runs");

  const { heatmapStorage: _drop, ...withoutStorage } = settingsState;
  emit(withoutStorage);
  await mounted.settle();
  assert.equal(storage(), "auto", "leaving the setting out goes back to \"auto\"");

  emit({ ...withoutStorage, heatmapStorage: "runs" });
  await mounted.settle();
  assert.equal(storage(), "runs", "a settings change applies live");

  runtime.setHeatmapStorage("auto");
  assert.equal(storage(), "auto", "the runtime method sets it directly too");
});
