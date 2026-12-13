import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { HeatmapGpuTextureScene } from "../dist/features/chart/heatmap/gpu/heatmapGpuTextureScene.js";
import { HEATMAP_TEXTURE_CHUNK_BARS, heatmapTextureAtlasRows } from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";
import { configurePerformanceTelemetry, isPerformanceTelemetryEnabled, resetPerformanceTelemetry, snapshotPerformanceTelemetry } from "../dist/core/performanceTelemetry.js";

const counter = (name) => snapshotPerformanceTelemetry().counters[name] ?? 0;
const samples = (name) => snapshotPerformanceTelemetry().metrics[name]?.count ?? 0;

// CE #542: the WebGL2 heatmap draws one quad per chunk from per-chunk R32F
// data textures. Pan and zoom only change uniforms; a live update uploads one
// bar column. A fake WebGL2 context counts the GL work.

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

async function withCoordinator(work) {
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
    invalidateSession: () => {},
  });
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
    await work({ coordinator, fake, series, frameAt });
  } finally {
    coordinator.dispose();
    overlay.dispose();
    resetGpuDiagnosticsForTest();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}

test("#542: linear WebGL2 draws one quad per chunk from the data texture", async () => {
  await withCoordinator(async ({ coordinator, fake, frameAt }) => {
    const frame = frameAt(makeView());
    assert.equal(frame, null, "no run-path frame is prepared");
    const diag = coordinator.getDiagnostics();
    assert.equal(diag.heatmapPath, "webgl2");
    assert.equal(diag.webgl2Storage, "texture");
    // 200 bars fit one chunk: one texture, one quad of 6 vertices.
    assert.equal(chunkUploads(fake.calls).length, 1);
    assert.deepEqual(fake.calls.drawArrays.map((c) => c.count), [6]);
    assert.equal(fake.calls.bufferData, 0, "no vertex data is uploaded");
  });
});

test("#542: pan and zoom change only uniforms: no texture upload and no CPU cell prep", async () => {
  const telemetryWasEnabled = isPerformanceTelemetryEnabled();
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  try {
  await withCoordinator(async ({ coordinator, fake, frameAt }) => {
    frameAt(makeView());
    const prepBefore = counter("chart.gpu.heatmap.texture.prepCells");
    const uploadsBefore = counter("chart.gpu.heatmap.texture.chunkUploads");
    assert.ok(prepBefore > 0, "the first frame packs the cells once");
    assert.equal(uploadsBefore, 1);
    // The GPU stage metrics cover this storage too: the packing frame is a prepare.
    assert.equal(samples("chart.gpu.heatmap.prepare.ms"), 1);
    assert.equal(samples("chart.gpu.heatmap.render.ms"), 1);
    const views = [
      makeView({ offsetX: -1_990 }),
      makeView({ offsetX: -1_700 }),
      makeView({ offsetX: -1_800, colWidth: 12 }),
      makeView({ offsetX: -900, colWidth: 6, pricePerPx: 5 }),
      makeView({ offsetX: -2_000, colWidth: 30, priceTop: 50_300, pricePerPx: 0.5 }),
    ];
    for (const view of views) {
      frameAt(view);
      assert.equal(coordinator.getDiagnostics().webgl2Storage, "texture");
      assert.equal(chunkUploads(fake.calls).length, 0, "no chunk upload during pan/zoom");
      assert.equal(fake.calls.texSubImage2D.length, 0, "no column upload during pan/zoom");
      assert.equal(fake.calls.drawArrays.length, 1);
    }
    assert.equal(counter("chart.gpu.heatmap.texture.prepCells"), prepBefore, "heatmap CPU cell prep stays at 0 during pan/zoom");
    assert.equal(counter("chart.gpu.heatmap.texture.chunkUploads"), uploadsBefore);
    assert.equal(counter("chart.gpu.heatmap.texture.columnUploads"), 0);
    assert.equal(counter("chart.gpu.heatmap.texture.frames"), 1 + views.length);
    assert.equal(samples("chart.gpu.heatmap.prepare.ms"), 1, "no prepare sample while the view moves");
    assert.equal(samples("chart.gpu.heatmap.render.ms"), 1 + views.length, "one render sample per frame");
  });
  } finally {
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: telemetryWasEnabled });
  }
});

test("#542: a log price axis keeps the run path", async () => {
  await withCoordinator(async ({ coordinator, frameAt }) => {
    const view = makeView();
    view.setScaleMode("log");
    assert.equal(view.isLogScale(), true);
    const frame = frameAt(view);
    assert.ok(frame, "the run path prepares a frame");
    assert.equal(coordinator.getDiagnostics().webgl2Storage, "runs");
  });
});

test("#542: more bars per pixel than the shader loop reads keeps the run path", async () => {
  await withCoordinator(async ({ coordinator, frameAt }) => {
    const frame = frameAt(makeView({ colWidth: 0.01, offsetX: 10 }));
    assert.ok(frame, "the run path prepares a frame");
    assert.equal(coordinator.getDiagnostics().webgl2Storage, "runs");
  });
});

// ---- Scene-level tests with a synthetic resident frame ----

function sceneHost() {
  let reserved = 0;
  return {
    host: {
      reserve: (bytes) => { reserved += bytes; },
      release: (bytes) => { reserved -= bytes; },
      ensurePaletteLut: () => ({ lut: true }),
      maxTextureSize: () => 4096,
    },
    reserved: () => reserved,
  };
}

/** A resident frame over `bars` (Map bar -> [[priceStart, value]]). */
function residentFrame(bars, barCount, overrides = {}) {
  return {
    syncGeneration: 1,
    tailSyncRevision: 0,
    barCount,
    priceOrigin: 50_000,
    bucketStep: 25,
    liveBarIndex: barCount - 1,
    dataKey: "k",
    view: { offsetX: 0, colWidth: 1, priceTop: 50_400, pricePerPx: 1 },
    floor: 1,
    ceiling: 1_000,
    threshold: 0,
    opacity: 1,
    visibleRange: [0, barCount - 1],
    readBarCells: () => [],
    forEachBarCell(barIndex, visit) {
      const cells = bars.get(barIndex) ?? [];
      for (const [price, value] of cells) visit(price, value, true);
      return cells.length;
    },
    ...overrides,
  };
}

const PLOT = { left: 0, top: 0, width: 800, height: 400, pixelRatio: 1 };

test("#542: a live update uploads only the changed bar column with texSubImage2D", () => {
  const { host } = sceneHost();
  const scene = new HeatmapGpuTextureScene(host);
  const fake = makeRecordingGl();
  const bars = new Map(Array.from({ length: 300 }, (_, i) => [i, [[50_000, 10 + i], [50_050, 20]]]));
  assert.equal(scene.render(fake.gl, residentFrame(bars, 300), PLOT), "drawn");
  assert.equal(chunkUploads(fake.calls).length, 1);
  const prepAfterFirst = scene.getStats().prepCells;

  // The live bar gets a new cell inside the padded rows.
  fake.reset();
  bars.set(299, [[50_000, 500], [50_075, 40]]);
  const live = residentFrame(bars, 300, { tailSyncRevision: 1, dirtyFromBarIndex: 299 });
  assert.equal(scene.render(fake.gl, live, PLOT), "drawn");
  assert.equal(chunkUploads(fake.calls).length, 0, "no whole-chunk upload");
  assert.equal(fake.calls.texSubImage2D.length, 1, "one column upload");
  const [upload] = fake.calls.texSubImage2D;
  assert.equal(upload.x, 299);
  assert.equal(upload.width, 1);
  assert.equal(scene.getStats().prepCells - prepAfterFirst, 2, "only the live bar's cells are prepared");

  // A new bar batches its column and the closed bar's final column into one 2 px upload (CE #601).
  fake.reset();
  bars.set(300, [[50_025, 7]]);
  assert.equal(scene.render(fake.gl, residentFrame(bars, 301, { tailSyncRevision: 2, liveBarIndex: 300 }), PLOT), "drawn");
  assert.equal(chunkUploads(fake.calls).length, 0);
  assert.deepEqual(fake.calls.texSubImage2D.map((c) => [c.x, c.width]), [[299, 2]]);
  scene.dispose();
});

test("#542: the chunk texture budget drops the least recently used chunk", () => {
  const { host, reserved } = sceneHost();
  const scene = new HeatmapGpuTextureScene(host);
  const fake = makeRecordingGl();
  // One bar past four chunks: the padded live chunk (chunk 4) stays off screen.
  const barCount = HEATMAP_TEXTURE_CHUNK_BARS * 4 + 1;
  const bars = new Map(Array.from({ length: barCount }, (_, i) => [i, [[50_000, 5], [50_025, 6]]]));
  const chunkBytes = HEATMAP_TEXTURE_CHUNK_BARS * heatmapTextureAtlasRows(2) * 4;
  scene.setBudgetBytesForTest(chunkBytes * 2);
  // colWidth 1: the plot reaches bars [-offsetX - 1, -offsetX + 800] (a bar's 1 px rectangle starts at its slot).
  const at = (offsetX) => residentFrame(bars, barCount, { liveBarIndex: barCount + 10, view: { offsetX, colWidth: 1, priceTop: 50_400, pricePerPx: 1 } });
  assert.equal(scene.render(fake.gl, at(0), PLOT), "drawn"); // chunks 0 and 1
  assert.equal(scene.getStats().residentChunks, 2);
  assert.equal(scene.render(fake.gl, at(-HEATMAP_TEXTURE_CHUNK_BARS * 2 - 1), PLOT), "drawn"); // chunks 2 and 3
  const stats = scene.getStats();
  assert.equal(stats.residentChunks, 2);
  assert.equal(stats.evictions, 2);
  assert.ok(stats.residentBytes <= chunkBytes * 2);
  assert.equal(reserved(), stats.residentBytes, "budget accounting matches the resident chunks");
  // Chunk 1 was used more recently than chunk 0, so going back to chunk 1 alone evicts chunk 2 first.
  fake.reset();
  assert.equal(scene.render(fake.gl, at(-HEATMAP_TEXTURE_CHUNK_BARS - 100), PLOT), "drawn"); // chunks 1 and 2
  assert.equal(chunkUploads(fake.calls).length, 1, "only chunk 1 is uploaded again");
  scene.dispose();
  assert.equal(reserved(), 0);
});

test("#542: a frame that needs more chunks than the budget holds is skipped, not drawn wrong", () => {
  const { host } = sceneHost();
  const scene = new HeatmapGpuTextureScene(host);
  const fake = makeRecordingGl();
  const barCount = HEATMAP_TEXTURE_CHUNK_BARS * 2;
  const bars = new Map(Array.from({ length: barCount }, (_, i) => [i, [[50_000, 5]]]));
  scene.setBudgetBytesForTest(HEATMAP_TEXTURE_CHUNK_BARS * heatmapTextureAtlasRows(1) * 4);
  const frame = residentFrame(bars, barCount, { liveBarIndex: barCount + 10, view: { offsetX: -400, colWidth: 1, priceTop: 50_400, pricePerPx: 1 } });
  assert.equal(scene.render(fake.gl, frame, PLOT), "skipped");
  assert.equal(scene.getStats().lastSkipReason, "budget");
  assert.equal(fake.calls.drawArrays.length, 0);
  scene.dispose();
});

test("#542: a texture program the driver cannot build leaves the run path in charge", () => {
  const { host } = sceneHost();
  const scene = new HeatmapGpuTextureScene(host);
  const fake = makeRecordingGl();
  const brokenGl = new Proxy(fake.gl, {
    get(target, key) {
      if (key === "getShaderParameter") return () => false;
      if (key === "getShaderInfoLog") return () => "compile error";
      return target[key];
    },
  });
  const bars = new Map([[0, [[50_000, 5]]]]);
  assert.equal(scene.render(brokenGl, residentFrame(bars, 1), PLOT), "skipped");
  assert.equal(scene.getStats().lastSkipReason, "program");
  assert.equal(scene.supportsView(1, 1), false);
  scene.dispose();
});
