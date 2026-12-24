import test from "node:test";
import assert from "node:assert/strict";

import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { View } from "../dist/core/engine/view.js";
import { resetGlyphAtlasForTest } from "../dist/core/gpu/webgpu/webgpuNativeGlyphPipeline.js";
import {
  getWebGpuHeatmapModuleReservedBytesForTest,
  HEATMAP_WEBGPU_CHART_BUDGET_BYTES,
  WebGpuNativeHeatmapPipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeHeatmapPipeline.js";
import { WebGpuSurface } from "../dist/core/gpu/webgpu/webgpuSurface.js";

const PLOT = { left: 0, top: 0, width: 800, height: 600, pixelRatio: 1 };
const PIXEL_BYTES = PLOT.width * PLOT.height * 4;

/** Records what each submitted encoder and each render pass did. */
function fakeGpu({ asyncPeaks = null } = {}) {
  const buffers = [], submits = [], pipelines = [];
  const pass = (log) => ({
    setPipeline(pipeline) { log.pipeline = pipeline.label; },
    setBindGroup() {}, setVertexBuffer() {}, setScissorRect() {},
    draw(vertices, instances, _firstVertex, firstInstance) { (log.draws ??= []).push({ vertices, instances, firstInstance }); },
    dispatchWorkgroups(x, y) { log.dispatch = [x, y]; },
    end() {},
  });
  const compile = (desc) => { pipelines.push(desc.label); return { label: desc.label }; };
  const device = {
    limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    features: new Set(),
    addEventListener() {}, removeEventListener() {},
    createShaderModule: (desc) => desc,
    createBuffer(desc) {
      const buffer = { ...desc, destroyed: false, destroy() { this.destroyed = true; } };
      buffers.push(buffer);
      return buffer;
    },
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createSampler: () => ({}),
    createBindGroupLayout: (desc) => desc,
    createBindGroup: (desc) => desc,
    createPipelineLayout: (desc) => desc,
    createRenderPipeline: compile,
    createComputePipeline: compile,
    createCommandEncoder() {
      const log = [];
      return {
        clearBuffer(buffer) { log.push({ cleared: buffer.label }); },
        beginRenderPass() { const entry = {}; log.push(entry); return pass(entry); },
        beginComputePass() { const entry = {}; log.push(entry); return pass(entry); },
        finish: () => log,
      };
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit(encoders) { submits.push(...encoders); } },
  };
  if (asyncPeaks) {
    device.createRenderPipelineAsync = async (desc) => compile(desc);
    device.createComputePipelineAsync = async (desc) => {
      if (desc.label === "NativeResidentHeatmapReducePipeline") await asyncPeaks();
      return compile(desc);
    };
  }
  return { device, buffers, submits, pipelines, pass };
}

function frameOf({ bars = 100, cells = 4, colWidth = 0.5, priceTop = 100, pricePerPx = 1, ...rest } = {}) {
  return {
    syncGeneration: 1, tailSyncRevision: 1, barCount: bars, liveBarIndex: bars - 1,
    priceOrigin: 0, bucketStep: 10, dataKey: "k",
    view: { offsetX: 0, colWidth, priceTop, pricePerPx },
    floor: 1, ceiling: 100, threshold: 1, opacity: 0.85, visibleRange: [0, bars - 1],
    readBarCells: () => Array.from({ length: cells }, (_, i) => ({ priceStart: i * 10, value: 5 + i, liveEligible: false })),
    ...rest,
  };
}

/** Draws one frame into a shared chart pass and returns what the pass recorded. */
function draw(gpu, pipeline, frame, plot = PLOT) {
  const log = {};
  assert.equal(pipeline.renderResidentIntoPass(gpu.pass(log), plot.width, plot.height, 1, frame, plot), true);
  return log;
}

const peakBuffers = (gpu) => gpu.buffers.filter((buffer) => buffer.label === "NativeResidentHeatmapPeaks");

test("CE #750: bars below 1 px are reduced in a compute pass and coloured with one draw", () => {
  const gpu = fakeGpu();
  const pipeline = new WebGpuNativeHeatmapPipeline(gpu.device, "rgba8unorm");
  try {
    const narrow = draw(gpu, pipeline, frameOf());
    assert.equal(narrow.pipeline, "NativeResidentHeatmapPaintPipeline");
    assert.deepEqual(narrow.draws, [{ vertices: 3, instances: 1, firstInstance: 0 }]);
    assert.deepEqual(gpu.submits, [[
      { cleared: "NativeResidentHeatmapPeaks" },
      { pipeline: "NativeResidentHeatmapReducePipeline", dispatch: [Math.ceil(400 / 64), 1] },
    ]]);
    assert.equal(peakBuffers(gpu)[0].size, PIXEL_BYTES);

    draw(gpu, pipeline, frameOf());
    assert.equal(gpu.submits.length, 1, "an unchanged frame keeps the reduced pixels");
    draw(gpu, pipeline, frameOf({ priceTop: 101 }));
    assert.equal(gpu.submits.length, 2, "a pan reduces again");
    draw(gpu, pipeline, frameOf({ priceTop: 101, tailSyncRevision: 2 }));
    assert.equal(gpu.submits.length, 3, "a live bar update reduces again");
    draw(gpu, pipeline, frameOf({ priceTop: 101, tailSyncRevision: 2, opacity: 0.4 }));
    assert.equal(peakBuffers(gpu).length, 1);
  } finally {
    pipeline.dispose();
  }
  assert.ok(gpu.buffers.every((buffer) => buffer.destroyed));
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
});

test("CE #750: from 1 px on the cells are drawn as before and the pixel buffer is freed", () => {
  const gpu = fakeGpu();
  const pipeline = new WebGpuNativeHeatmapPipeline(gpu.device, "rgba8unorm");
  try {
    const wide = draw(gpu, pipeline, frameOf({ colWidth: 1 }));
    assert.equal(wide.pipeline, "NativeResidentHeatmapRenderPipeline");
    assert.deepEqual(wide.draws, [{ vertices: 6, instances: 400, firstInstance: 0 }]);
    assert.equal(gpu.submits.length, 0);
    assert.ok(!gpu.pipelines.includes("NativeResidentHeatmapReducePipeline"), "compiled on the first narrow frame only");
    const reservedWide = getWebGpuHeatmapModuleReservedBytesForTest();

    draw(gpu, pipeline, frameOf());
    assert.ok(getWebGpuHeatmapModuleReservedBytesForTest() >= reservedWide + PIXEL_BYTES);
    draw(gpu, pipeline, frameOf({ colWidth: 1 }));
    assert.equal(peakBuffers(gpu)[0].destroyed, true);
    assert.ok(getWebGpuHeatmapModuleReservedBytesForTest() < reservedWide + PIXEL_BYTES);

    draw(gpu, pipeline, frameOf());
    const logFrame = { dataKey: "log", threshold: 0, ceiling: 100, main: [{ x: 10, yTop: 20, width: 1, height: 1, value: 50 }], extension: [] };
    assert.equal(pipeline.renderIntoPass(gpu.pass({}), PLOT.width, PLOT.height, 1, logFrame, PLOT), true);
    assert.equal(peakBuffers(gpu)[1].destroyed, true, "the log axis does not use the pixel buffer");
  } finally {
    pipeline.dispose();
  }
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
});

test("CE #750: a plot whose pixels exceed the chart budget is refused without leaking", () => {
  const gpu = fakeGpu();
  const pipeline = new WebGpuNativeHeatmapPipeline(gpu.device, "rgba8unorm");
  const lease = pipeline.reservePreparedPayload(HEATMAP_WEBGPU_CHART_BUDGET_BYTES - PIXEL_BYTES);
  try {
    assert.throws(() => draw(gpu, pipeline, frameOf()), /Heatmap GPU prototype budget exceeded/);
    assert.equal(peakBuffers(gpu).length, 0);
    lease.release();
    draw(gpu, pipeline, frameOf());
    assert.equal(peakBuffers(gpu).length, 1);
  } finally {
    pipeline.dispose();
  }
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
});

async function surfaceOf(gpu) {
  resetGlyphAtlasForTest();
  const context = { configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) };
  const canvas = { width: PLOT.width, height: PLOT.height, getContext: (kind) => (kind === "webgpu" ? context : null) };
  const surface = await WebGpuSurface.createAsync(canvas, {
    adapter: {}, device: gpu.device, format: "rgba8unorm", supportsTimestampQuery: false, limits: gpu.device.limits,
    isLost: () => false, onLost: () => () => {}, dispose: () => {},
  });
  await surface.prewarmAsync({ includeHeatmap: true });
  const first = surface.beginFrame({ r: 0, g: 0, b: 0, a: 1 });
  first.flushQuads(PLOT.width, PLOT.height);
  first.end();
  return surface;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("CE #750: the first narrow frame compiles without blocking and leaves that frame to the CPU", async () => {
  let compiled;
  const gpu = fakeGpu({ asyncPeaks: () => new Promise((resolve) => { compiled = resolve; }) });
  const surface = await surfaceOf(gpu);
  let redraws = 0;
  surface.onHeatmapReady(() => { redraws++; });
  try {
    assert.equal(surface.renderNativeResidentHeatmap(frameOf({ colWidth: 2 }), PLOT), true);
    assert.equal(compiled, undefined, "bars from 1 px on need no compute pipeline");
    assert.equal(surface.renderNativeResidentHeatmap(frameOf(), PLOT), false);
    assert.equal(surface.wasLastHeatmapFailureRecoverable(), true);
    compiled();
    await settle();
    assert.equal(redraws, 1, "an idle chart is drawn again once the pipelines are ready");
    assert.equal(surface.renderNativeResidentHeatmap(frameOf(), PLOT), true);
  } finally {
    surface.dispose();
    resetGlyphAtlasForTest();
  }
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
});

test("CE #750: compute pipelines that fail twice leave only bars below 1 px to the CPU", async () => {
  let attempts = 0;
  const gpu = fakeGpu({ asyncPeaks: () => { attempts++; return Promise.reject(new Error("no compute")); } });
  const surface = await surfaceOf(gpu);
  try {
    for (let i = 0; i < 4; i++) {
      assert.equal(surface.renderNativeResidentHeatmap(frameOf(), PLOT), false);
      assert.equal(surface.wasLastHeatmapFailureRecoverable(), true);
      await settle();
    }
    assert.equal(attempts, 2);
    assert.equal(surface.renderNativeResidentHeatmap(frameOf({ colWidth: 2 }), PLOT), true);
  } finally {
    surface.dispose();
    resetGlyphAtlasForTest();
  }
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
});

test("CE #750: the log axis reduces cells per pixel column on WebGPU too, only below 1 px", () => {
  const ratios = [];
  const coordinator = new ChartHeatmapGpuCoordinator({
    backendKind: "webgpu",
    orderbookHeatmap: {
      currentDataKey: () => "k",
      prepareGpuCells: (...args) => { ratios.push(args[5]); return null; },
    },
    renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
    renderer: { visibleRange: () => [0, 9] },
    invalidateSession() {},
  });
  coordinator.setSurface({ kind: "webgpu", supportsNativeHeatmap: () => true, reserveNativeHeatmapPayload: () => ({ release() {} }), renderNativeHeatmap: () => true });
  coordinator.setHeatmapTexturePrototypeEnabled(true);
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.pixelRatio = 2;
  view.setScaleMode("log");
  view.fitPriceRange(100, 200, 0);
  for (const colWidth of [1, 0.5]) {
    view.colWidth = colWidth;
    coordinator.beginFrameAttempt();
    coordinator.prepareHeatmapGpuCells(view, { length: 10 });
  }
  assert.deepEqual(ratios, [undefined, 2]);
  coordinator.dispose?.();
});

/** 40 levels per bar, 10 price units each; the view shows the lowest `levels` of them. */
const band = (bars, levels, extra) => frameOf({ bars, cells: 40, colWidth: 1, priceTop: levels * 10, pricePerPx: levels * 10 / PLOT.height, ...extra });

test("CE #753: up to 512 visible bars draw only the levels on screen, one segment per bar", () => {
  const gpu = fakeGpu();
  for (const [name, frame, draws] of [
    ["257 bars, narrow band", band(257, 4), 257],
    ["512 bars, narrow band", band(512, 4), 512],
    ["513 bars, narrow band", band(513, 4), 1],
    ["512 bars, wide band", band(512, 40), 1],
    ["512 bars, unsorted levels", band(512, 4, {
      readBarCells: () => Array.from({ length: 40 }, (_, i) => ({ priceStart: (39 - i) * 10, value: 5 + i, liveEligible: false })),
    }), 1],
  ]) {
    const pipeline = new WebGpuNativeHeatmapPipeline(gpu.device, "rgba8unorm");
    const log = draw(gpu, pipeline, frame);
    assert.equal(log.draws.length, draws, name);
    const drawn = log.draws.reduce((sum, entry) => sum + entry.instances, 0);
    if (draws > 1) assert.ok(drawn < frame.barCount * 8, `${name}: ${drawn} cells`);
    else assert.equal(drawn, frame.barCount * 40, name);
    pipeline.dispose();
  }
});
