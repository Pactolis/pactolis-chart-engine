import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { QuadBatch } from "../dist/core/engine/quadBatch.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { AnnotationPassCache, annotationPass } from "../dist/core/render/overlay/annotationPassCache.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { HeatmapGpuRenderer } from "../dist/features/chart/heatmap/gpu/heatmapGpuRenderer.js";
import { HEATMAP_GPU_VERT_SRC } from "../dist/features/chart/heatmap/gpu/heatmapGpuShaders.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  getColorRangeScratchCapacityForTest,
  resolveHeatmapColorRange,
} from "../dist/features/orderbook/heatmapModel.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;
const BARS = 200;

function makeHeatmapFakeGl() {
  const bufferSubDataCalls = [];
  const texSubImageCalls = [];
  const uniforms = new Map();
  let nextTexId = 1;
  const gl = new Proxy({
    canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
    drawingBufferWidth: 900,
    drawingBufferHeight: 400,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    getParameter: () => 4096,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getShaderInfoLog: () => "",
    getProgramInfoLog: () => "",
    createTexture: () => ({ id: nextTexId++ }),
    getAttribLocation: (_p, name) => ["a_rect", "a_run"].indexOf(name),
    getUniformLocation: (_p, name) => ({ name }),
    bufferData: () => {},
    bufferSubData: (_t, offset, view) => {
      bufferSubDataCalls.push({ offset, byteLength: view.byteLength });
    },
    texSubImage2D: (_t, _lvl, x, y, w, h, _fmt, _type, view) => {
      texSubImageCalls.push({ x, y, w, h, byteLength: view ? view.byteLength : 0 });
    },
    uniform1f: (loc, x) => uniforms.set(loc.name, [x]),
    uniform2f: (loc, x, y) => uniforms.set(loc.name, [x, y]),
  }, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key !== "string") return undefined;
      return /^[A-Z0-9_]+$/.test(key) ? 0 : (() => ({}));
    },
  });
  return {
    gl,
    resetUploads() {
      bufferSubDataCalls.length = 0;
      texSubImageCalls.length = 0;
      uniforms.clear();
    },
    bufferSubDataCalls,
    texSubImageCalls,
    uniform: (name) => uniforms.get(name),
  };
}

function makeQuadBatchFakeGl() {
  const bufferDataCalls = [];
  const bufferSubDataCalls = [];
  let nextId = 1;
  return {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    BLEND: 0x0be2,
    ONE: 0x0001,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    TRIANGLES: 0x0004,
    bufferDataCalls,
    bufferSubDataCalls,
    createShader: () => ({ id: nextId++ }),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader() {},
    createProgram: () => ({ id: nextId++ }),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram() {},
    getAttribLocation: (_p, name) => (name === "a_unit" ? 0 : name === "a_rect" ? 1 : 2),
    getUniformLocation: () => ({ id: nextId++ }),
    createVertexArray: () => ({ id: nextId++ }),
    createBuffer: () => ({ id: nextId++ }),
    bindVertexArray() {},
    bindBuffer() {},
    bufferData(target, dataOrSize, usage) {
      bufferDataCalls.push({ target, dataOrSize, usage });
    },
    bufferSubData(target, offset, data) {
      bufferSubDataCalls.push({ target, offset, byteLength: data.byteLength });
    },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    useProgram() {},
    uniform2f() {},
    enable() {},
    blendFunc() {},
    blendFuncSeparate() {},
    drawArraysInstanced() {},
    deleteVertexArray() {},
    deleteBuffer() {},
  };
}

function makeSeries() {
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(Array.from({ length: BARS }, (_, i) => ({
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
  })));
  return series;
}

function makeView(offsetX, colWidth = 20) {
  const view = new View();
  view.area = { left: 40, top: 0, width: 800, height: 400 };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.priceTop = 50_500;
  view.pricePerPx = 2;
  view.pixelRatio = 1;
  return view;
}

test("#1195: horizontal wheel zoom reuses active GPU motion window with u_panScaleX and 0 B upload", async () => {
  assert.ok(HEATMAP_GPU_VERT_SRC.includes("u_panScaleX"), "vertex shader declares u_panScaleX");
  let prev = null;
  try { prev = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single",
      unit: "btc",
      bucketStep: 25,
      opacity: 0.85,
      scaleMode: "fixed",
      fixedCeiling: { usd: 100_000_000, btc: 200 },
      single: { usd: 1, btc: 10 },
      aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  const clock = { now: 1_300 * MINUTE };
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
      bars: Array.from({ length: BARS }, (_, i) => ({
        t: (1_000 + i) * MINUTE,
        cells: [[50_000, 600_000, 600_000], [50_025, 700_000, 700_000]],
      })),
    }),
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => clock.now,
  });
  const fake = makeHeatmapFakeGl();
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
  // CE #542: linear WebGL2 draws from per-chunk data textures; this test covers the run path that log axes and fallbacks still use.
  coordinator.setWebGl2TextureSceneDisabledForTest(true);
  try {
    const series = makeSeries();
    overlay.getPrepareCacheKey(makeView(-2_000, 20), series, [0, BARS - 1]);
    await new Promise((r) => setTimeout(r, 20));
    await coordinator.whenHeatmapGpuRendererReady();
    coordinator.setGl(fake.gl);

    const frameAt = (view) => {
      fake.resetUploads();
      coordinator.beginFrameAttempt();
      const frame = coordinator.prepareHeatmapGpuCells(view, series);
      assert.ok(frame, "GPU frame prepared");
      coordinator.renderHeatmapGpuCells(frame, view, series);
      return frame;
    };

    // Initial stationary frame, then pan to activate the motion window at colWidth = 20.
    frameAt(makeView(-2_000, 20));
    clock.now += 16;
    const anchorOffsetX = -1_960;
    const anchor = frameAt(makeView(anchorOffsetX, 20));
    assert.equal(anchor.anchorColWidth, 20);

    // Zoom within 2x while staying inside the motion window -> zero uploads, shader scales X.
    clock.now += 16;
    const zoomedView = makeView(-2_400, 24);
    const zoomed = frameAt(zoomedView);
    const expectedScaleX = 24 / 20;
    const expectedOffsetX = zoomedView.area.left * (1 - expectedScaleX) + zoomedView.offsetX - anchorOffsetX * expectedScaleX;
    assert.equal(zoomed.main, anchor.main, "zoom within 2x reuses active GPU motion window");
    assert.ok(Math.abs(zoomed.panScaleX - expectedScaleX) < 1e-12);
    assert.ok(Math.abs(zoomed.panOffsetX - expectedOffsetX) < 1e-9);
    assert.equal(fake.bufferSubDataCalls.length, 0, "0 bufferSubData uploads on reused zoom");
    assert.equal(fake.texSubImageCalls.length, 0, "0 texSubImage2D uploads on reused zoom");
    assert.deepEqual(fake.uniform("u_panScaleX"), [expectedScaleX]);
    assert.ok(Math.abs(fake.uniform("u_panOffsetX")[0] - expectedOffsetX) < 1e-9);

    // Zooming > 2x forces re-prepare.
    clock.now += 16;
    const beyond = frameAt(makeView(-4_400, 45));
    assert.notEqual(beyond.main, anchor.main, "zoom beyond 2x re-prepares");

    // Dropping below colWidth < 1 forces re-prepare.
    clock.now += 16;
    const narrow = frameAt(makeView(-50, 0.5));
    assert.notEqual(narrow.main, beyond.main, "zoom below colWidth < 1 re-prepares");

    // Explicit hasNonLinearX disables X-zoom motion-window reuse cleanly.
    clock.now += 16;
    const linearAnchor = frameAt(makeView(-1_960, 20));
    clock.now += 16;
    const nonLinearView = makeView(-2_400, 24);
    nonLinearView.hasNonLinearX = true;
    const nonLinearZoomed = frameAt(nonLinearView);
    assert.notEqual(nonLinearZoomed.main, linearAnchor.main, "hasNonLinearX forces re-prepare");
  } finally {
    coordinator.dispose();
    overlay.dispose();
    resetGpuDiagnosticsForTest();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
});

test("#1195: HeatmapGpuRenderer slices texSubImage2D uploads, shrinks staging buffers after 60-frame hysteresis, and clears retained frame refs", () => {
  const fake = makeHeatmapFakeGl();
  const renderer = new HeatmapGpuRenderer();
  assert.equal(typeof renderer.getReservedBytes, "function", "getReservedBytes is exposed");
  assert.equal(typeof renderer.clearUploadedFrameRefs, "function", "clearUploadedFrameRefs is exposed");
  try {
    const plot = { left: 0, top: 0, width: 800, height: 400, pixelRatio: 1 };
    const largeCells = Array.from({ length: 12_000 }, (_, i) => ({
      x: (i % 100) * 8,
      yTop: Math.floor(i / 100) * 3,
      width: 6,
      height: 2,
      value: 10 + (i % 50),
    }));
    assert.equal(
      renderer.renderFrame(fake.gl, {
        main: largeCells,
        extension: [],
        ceiling: 100,
        threshold: 1,
        dataKey: "large",
        contentRevision: 1,
      }, plot),
      true,
    );
    const peakReserved = renderer.getReservedBytes();

    fake.resetUploads();
    const smallCells = Array.from({ length: 200 }, (_, i) => ({
      x: (i % 20) * 10,
      yTop: Math.floor(i / 20) * 4,
      width: 8,
      height: 3,
      value: 15,
    }));
    const smallFrame = {
      main: smallCells,
      extension: [],
      ceiling: 100,
      threshold: 1,
      dataKey: "small",
      contentRevision: 2,
    };
    assert.equal(renderer.renderFrame(fake.gl, smallFrame, plot), true);
    const afterFirstSmall = renderer.getReservedBytes();

    // 200 cells -> gridWidth=200, gridHeight=1 -> one R32F upload of 800B (NOT 12,288*4).
    // Presence rides in the density texel (negative sentinel), so there is no second mask upload.
    assert.equal(fake.texSubImageCalls.length, 1);
    assert.equal(fake.texSubImageCalls[0].byteLength, 200 * 4, "density upload sliced to activeTexels");
    assert.ok(afterFirstSmall < peakReserved, "instance/texture reservations reflect small frame");

    // clearUploadedFrameRefs clears retained frame array ref so identical ref/revision doesn't fast-reuse blindly.
    renderer.clearUploadedFrameRefs();
    fake.resetUploads();
    // Mutating scalar value on same ref/revision proves clearUploadedFrameRefs forced re-validation instead of stale ref bypass.
    smallCells[0].value = 25;
    assert.equal(renderer.renderFrame(fake.gl, smallFrame, plot), true);
    assert.equal(fake.texSubImageCalls.length, 1, "re-validated dirty texel after clearUploadedFrameRefs");

    // Frames 2..59 keep staging + retained at 12,288 elements (no churn-shrink before 60 frames).
    for (let f = 0; f < 57; f++) {
      assert.equal(
        renderer.renderFrame(fake.gl, {
          main: smallCells,
          extension: [],
          ceiling: 100,
          threshold: 1,
          dataKey: `small-warm-${f}`,
          contentRevision: 10 + f,
        }, plot),
        true,
      );
    }
    assert.equal(renderer.getReservedBytes(), afterFirstSmall, "staging must not shrink before 60 low-usage frames");

    // Crossing the 60-frame hysteresis threshold shrinks staging (32,768 B) + retained (32,768 B) = 65,536 B
    // (8,192 elements x 4 B each: one R32F texel per element, no R8 mask copy).
    for (let f = 0; f < 3; f++) {
      assert.equal(
        renderer.renderFrame(fake.gl, {
          main: smallCells,
          extension: [],
          ceiling: 100,
          threshold: 1,
          dataKey: `small-shrink-${f}`,
          contentRevision: 100 + f,
        }, plot),
        true,
      );
    }
    const afterHysteresis = renderer.getReservedBytes();
    assert.equal(
      afterFirstSmall - afterHysteresis,
      (12_288 - 4096) * 8,
      `expected exact 65,536 B staging+retained shrink after 60 frames (${afterFirstSmall} -> ${afterHysteresis})`,
    );
  } finally {
    renderer.dispose();
  }
});

test("#1195: resolveHeatmapColorRange remains exact across large-to-small scratch shrink", () => {
  const small = Array.from({ length: 100 }, (_, i) => i + 1);
  const expectedSmall = resolveHeatmapColorRange({ values: small, threshold: 0, scaleMode: "auto" });

  const large = Float64Array.from({ length: 30_000 }, (_, i) => (i % 500) + 1);
  const largeRange = resolveHeatmapColorRange({ values: large, threshold: 0, scaleMode: "auto" });
  assert.ok(largeRange.floor > 0 && largeRange.ceiling > largeRange.floor);

  const smallRange = resolveHeatmapColorRange({ values: small, threshold: 0, scaleMode: "auto" });
  assert.equal(smallRange.floor, expectedSmall.floor);
  assert.equal(smallRange.ceiling, expectedSmall.ceiling);

  // Spike to >=65,536 then run 60 steady 10,000-element calls (10,000 * 4 < 65,536):
  // shrink target must stay >= count * 2 (32,768) instead of dropping to 4,096 and immediately regrowing.
  const spike = Array.from({ length: 65_536 }, (_, i) => (i % 500) + 1);
  resolveHeatmapColorRange({ values: spike, threshold: 0, scaleMode: "auto" });
  const spikeCap = getColorRangeScratchCapacityForTest();
  assert.ok(spikeCap >= 65_536, `expected spike scratch >= 65536, got ${spikeCap}`);

  const steady = Array.from({ length: 10_000 }, (_, i) => (i % 250) + 1);
  for (let i = 0; i < 60; i++) {
    const r = resolveHeatmapColorRange({ values: steady, threshold: 0, scaleMode: "auto" });
    assert.ok(r.ceiling > r.floor);
  }
  const shrunkCap = getColorRangeScratchCapacityForTest();
  assert.equal(shrunkCap, 32_768, `expected shrink target >= 2x steady count (32768), got ${shrunkCap}`);
  resolveHeatmapColorRange({ values: steady, threshold: 0, scaleMode: "auto" });
  assert.equal(getColorRangeScratchCapacityForTest(), 32_768, "61st steady call must not regrow scratch buffer");
});

test("#1195: QuadBatch shrinks internal buffer and GPU VBO after sustained low usage", () => {
  const gl = makeQuadBatchFakeGl();
  const COLOR = { r: 1, g: 0.5, b: 0.25, a: 1 };
  const batch = new QuadBatch(gl, 256);
  try {
    // Trigger growth well past 4x initial (1024 quads -> >= 4096 quads).
    batch.begin();
    for (let i = 0; i < 4096; i++) batch.rect(i, 0, 2, 2, COLOR);
    batch.flush(800, 600);

    const grownAlloc = gl.bufferDataCalls.filter((c) => c.usage === gl.DYNAMIC_DRAW).at(-1);
    assert.ok(grownAlloc && grownAlloc.dataOrSize >= 4096 * 20);

    const allocCountBeforeIdle = gl.bufferDataCalls.length;
    for (let f = 0; f < 119; f++) {
      batch.begin();
      batch.rect(0, 0, 10, 10, COLOR);
      batch.flush(800, 600);
    }
    assert.equal(gl.bufferDataCalls.length, allocCountBeforeIdle, "steady flushes 1..119 do not reallocate VBO");

    // Crossing the 120-flush low-usage threshold shrinks VBO down.
    for (let f = 0; f < 6; f++) {
      batch.begin();
      batch.rect(0, 0, 10, 10, COLOR);
      batch.flush(800, 600);
    }
    assert.ok(gl.bufferDataCalls.length > allocCountBeforeIdle, "shrink triggers VBO reallocation down");
    const shrunkAlloc = gl.bufferDataCalls.at(-1);
    assert.ok(shrunkAlloc.dataOrSize < grownAlloc.dataOrSize, "shrunk VBO is strictly smaller than peak");
  } finally {
    batch.dispose();
  }
});

test("#1195: AnnotationPassCache reuses invalidated canvas briefly then evicts stale backing store after 60 frames", () => {
  const createdCanvases = [];
  const makeCtx = () => {
    const canvas = {
      width: 256,
      height: 128,
      ownerDocument: {
        createElement: () => {
          const scratch = {
            width: 0,
            height: 0,
            getContext: () => ({
              setTransform() {},
              clearRect() {},
            }),
          };
          createdCanvases.push(scratch);
          return scratch;
        },
      },
    };
    const ctx = {
      canvas,
      save() {},
      restore() {},
      clearRect() {},
      setTransform() {},
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      drawImage() {},
    };
    return ctx;
  };

  const cache = new AnnotationPassCache();
  const ctx = makeCtx();
  const drawingsPass = annotationPass("drawings");

  cache.begin(ChartChange.All, "v0");
  assert.equal(cache.render(ctx, drawingsPass, "", ChartChange.All, () => 1, () => {}), "miss");
  assert.equal(createdCanvases.length, 1);

  // Brief invalidation (5 frames) still reuses the existing backing canvas.
  for (let i = 1; i <= 5; i++) {
    cache.begin(ChartChange.Viewport, `v${i}`);
  }
  assert.equal(cache.render(ctx, drawingsPass, "", ChartChange.Viewport, () => 2, () => {}), false, "a moving viewport paints directly");
  cache.begin(ChartChange.Viewport, "v5");
  assert.equal(cache.render(ctx, drawingsPass, "", ChartChange.Viewport, () => 2, () => {}), "miss");
  assert.equal(createdCanvases.length, 1, "brief invalidation reuses same backing canvas");

  // Leaving pass unused across >= 60 viewport changes reclaims its backing store.
  for (let i = 1; i <= 65; i++) {
    cache.begin(ChartChange.Viewport, `pan-${i}`);
  }
  assert.equal(createdCanvases[0].width, 0, "stale offscreen canvas width zeroed");
  assert.equal(createdCanvases[0].height, 0, "stale offscreen canvas height zeroed");

  // Rendering again after eviction allocates a new canvas cleanly.
  cache.begin(ChartChange.Viewport, "pan-65");
  assert.equal(cache.render(ctx, drawingsPass, "", ChartChange.Viewport, () => 3, () => {}), "miss");
  assert.equal(createdCanvases.length, 2, "new canvas allocated after stale eviction");
});
