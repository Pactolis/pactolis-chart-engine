import test from "node:test";
import assert from "node:assert/strict";

import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { resetGpuDiagnosticsForTest, getGpuDiagnostics } from "../dist/core/gpu/gpuDiagnostics.js";
import { createGpuSurfaceAsync } from "../dist/core/gpu/selectBackend.js";
import { resetSharedWebGpuDevice } from "../dist/core/gpu/webgpu/webgpuDevice.js";
import { resetGlyphAtlasForTest } from "../dist/core/gpu/webgpu/webgpuNativeGlyphPipeline.js";
import { getWebGpuHeatmapModuleReservedBytesForTest } from "../dist/core/gpu/webgpu/webgpuNativeHeatmapPipeline.js";
import { WebGpuQuadPipeline } from "../dist/core/gpu/webgpu/webgpuQuadPipeline.js";
import { WebGpuSurface } from "../dist/core/gpu/webgpu/webgpuSurface.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";

function makeAsyncTrackingWebGpuEnv({
  failHeatmapAsyncCount = 0,
  deferHeatmapAsync = false,
} = {}) {
  const syncPipelineCalls = [];
  const asyncPipelineCalls = [];
  const shaderModuleCalls = [];
  let heatmapFailuresRemaining = failHeatmapAsyncCount;
  let deferHeatmap = deferHeatmapAsync;
  const deferredHeatmapResolvers = [];

  const device = {
    limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    features: new Set(),
    addEventListener() {},
    removeEventListener() {},
    createShaderModule(desc) {
      shaderModuleCalls.push(desc.label);
      return { label: desc.label, code: desc.code };
    },
    createBuffer(desc) {
      return {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
    },
    createTexture(desc) {
      return {
        label: desc.label,
        destroyed: false,
        createView() {
          return {};
        },
        destroy() {
          this.destroyed = true;
        },
      };
    },
    createSampler(desc) {
      return { label: desc?.label };
    },
    createBindGroupLayout(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    createBindGroup(desc) {
      return { label: desc.label, layout: desc.layout, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { label: desc.label, bindGroupLayouts: desc.bindGroupLayouts };
    },
    createRenderPipeline(desc) {
      syncPipelineCalls.push(desc.label);
      return { label: desc.label, desc };
    },
    async createRenderPipelineAsync(desc) {
      asyncPipelineCalls.push(desc.label);
      if (desc.label.includes("Heatmap")) {
        if (heatmapFailuresRemaining > 0) {
          heatmapFailuresRemaining--;
          throw new Error(`simulated heatmap async compile failure: ${desc.label}`);
        }
        if (deferHeatmap) {
          await new Promise((resolve) => {
            deferredHeatmapResolvers.push(resolve);
          });
        }
      }
      return { label: desc.label, desc };
    },
    createComputePipeline(desc) {
      syncPipelineCalls.push(desc.label);
      return { label: desc.label, desc };
    },
    async createComputePipelineAsync(desc) {
      asyncPipelineCalls.push(desc.label);
      return { label: desc.label, desc };
    },
    createCommandEncoder(desc) {
      return {
        label: desc.label,
        beginRenderPass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            setVertexBuffer() {},
            setScissorRect() {},
            draw() {},
            end() {},
          };
        },
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {},
          };
        },
        finish() {
          return { label: desc.label };
        },
      };
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
    },
  };

  const ctx = {
    configure() {},
    unconfigure() {},
    getCurrentTexture() {
      return {
        createView() {
          return {};
        },
      };
    },
  };

  const canvas = {
    width: 800,
    height: 600,
    getContext(kind) {
      return kind === "webgpu" ? ctx : null;
    },
  };

  const handle = {
    adapter: {},
    device,
    format: "rgba8unorm",
    supportsTimestampQuery: false,
    limits: device.limits,
    isLost: () => false,
    onLost: () => () => {},
    dispose: () => {},
  };

  return {
    device,
    canvas,
    handle,
    syncPipelineCalls,
    asyncPipelineCalls,
    shaderModuleCalls,
    flushDeferredHeatmap() {
      deferHeatmap = false;
      while (deferredHeatmapResolvers.length > 0) {
        const resolve = deferredHeatmapResolvers.shift();
        resolve();
      }
    },
  };
}

test("#507: WebGpuQuadPipeline.createAsync and WebGpuSurface.createAsync avoid sync createRenderPipeline", async () => {
  resetGpuDiagnosticsForTest();
  resetSharedWebGpuDevice();
  const originalNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  try {
    const env1 = makeAsyncTrackingWebGpuEnv();
    const quadPipeline = await WebGpuQuadPipeline.createAsync(env1.device, "rgba8unorm");
    assert.equal(env1.syncPipelineCalls.length, 0);
    assert.deepEqual(env1.asyncPipelineCalls, ["QuadRenderPipeline"]);
    quadPipeline.dispose();

    const env2 = makeAsyncTrackingWebGpuEnv();
    const surface = await WebGpuSurface.createAsync(env2.canvas, env2.handle);
    assert.equal(env2.syncPipelineCalls.length, 0);
    assert.deepEqual(env2.asyncPipelineCalls, ["QuadRenderPipeline"]);
    surface.dispose();

    // Verify createGpuSurfaceAsync uses WebGpuSurface.createAsync -> 0 sync quad compile
    const env3 = makeAsyncTrackingWebGpuEnv();
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        gpu: {
          async requestAdapter() {
            return {
              async requestDevice() {
                return env3.device;
              },
            };
          },
          getPreferredCanvasFormat() {
            return "rgba8unorm";
          },
        },
      },
    });
    const selectedSurface = await createGpuSurfaceAsync(env3.canvas, "webgpu");
    assert.equal(selectedSurface.kind, "webgpu");
    assert.equal(env3.syncPipelineCalls.length, 0);
    assert.ok(env3.asyncPipelineCalls.includes("QuadRenderPipeline"));
    await selectedSurface.prewarmAsync?.({ includeHeatmap: false });
    assert.equal(env3.syncPipelineCalls.length, 0);
    selectedSurface.dispose();
  } finally {
    if (originalNav) {
      Object.defineProperty(globalThis, "navigator", originalNav);
    }
    resetSharedWebGpuDevice();
    resetGlyphAtlasForTest();
  }
});

test("#507: prewarmAsync({ includeHeatmap: false }) then ({ includeHeatmap: true }) compiles heatmap asynchronously and retries after failure", async () => {
  resetGlyphAtlasForTest();
  const env = makeAsyncTrackingWebGpuEnv({ failHeatmapAsyncCount: 1 });
  const surface = await WebGpuSurface.createAsync(env.canvas, env.handle);
  try {
    await surface.prewarmAsync({ includeHeatmap: false });
    assert.equal(env.syncPipelineCalls.length, 0);
    assert.equal(
      env.asyncPipelineCalls.some((label) => label.includes("Heatmap")),
      false,
      "includeHeatmap: false must not compile heatmap pipelines",
    );

    // First includeHeatmap: true fails during createAsync -> clears heatmapPrewarmPromise for retry
    await surface.prewarmAsync({ includeHeatmap: true });
    assert.equal(env.syncPipelineCalls.length, 0);
    assert.ok(env.asyncPipelineCalls.some((label) => label.includes("Heatmap")));

    // Retry succeeds and compiles both immediate and resident heatmap pipelines async
    env.asyncPipelineCalls.length = 0;
    await surface.prewarmAsync({ includeHeatmap: true });
    assert.equal(env.syncPipelineCalls.length, 0);
    assert.ok(env.asyncPipelineCalls.includes("NativeHeatmapRenderPipeline"));
    assert.ok(env.asyncPipelineCalls.includes("NativeResidentHeatmapRenderPipeline"));
  } finally {
    surface.dispose();
    resetGlyphAtlasForTest();
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
  }
});

test("#507: draw path before heatmap pipeline is ready skips without sync compile, records counter, and renders after prewarm", async () => {
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  resetGlyphAtlasForTest();

  const env = makeAsyncTrackingWebGpuEnv({ deferHeatmapAsync: true });
  const surface = await WebGpuSurface.createAsync(env.canvas, env.handle);

  try {
    const f0 = surface.beginFrame({ r: 0, g: 0, b: 0, a: 1 });
    f0.flushQuads(800, 600);
    f0.end();

    env.shaderModuleCalls.length = 0;
    env.syncPipelineCalls.length = 0;

    let readyNotifications = 0;
    const unbind = surface.onHeatmapReady(() => {
      readyNotifications++;
    });

    const plot = { left: 0, top: 0, width: 800, height: 600 };
    const immediateFrame = {
      dataKey: "k-imm",
      threshold: 0,
      ceiling: 100,
      main: [{ x: 10, yTop: 20, width: 20, height: 10, value: 50 }],
      extension: [],
    };
    const residentFrame = {
      syncGeneration: 1,
      tailSyncRevision: 1,
      barCount: 1,
      priceOrigin: 100,
      bucketStep: 1,
      liveBarIndex: 0,
      dataKey: "k-res",
      view: { offsetX: 0, colWidth: 20, priceTop: 120, pricePerPx: 0.5 },
      floor: 1,
      ceiling: 100,
      threshold: 0,
      opacity: 0.85,
      visibleRange: [0, 0],
      readBarCells: () => [{ priceStart: 105, value: 50, liveEligible: true }],
    };

    // Draw frames while heatmap prewarm is still pending -> 0 sync compiles, recoverable skip + counter
    const okImmBefore = surface.renderNativeHeatmap(immediateFrame, plot);
    assert.equal(okImmBefore, false);
    assert.equal(surface.wasLastHeatmapFailureRecoverable(), true);

    const okResBefore = surface.renderNativeResidentHeatmap(residentFrame, plot);
    assert.equal(okResBefore, false);
    assert.equal(surface.wasLastHeatmapFailureRecoverable(), true);

    assert.equal(env.syncPipelineCalls.length, 0, "draw path must execute 0 sync createRenderPipeline calls");
    assert.equal(env.shaderModuleCalls.length, 0, "draw path must execute 0 sync createShaderModule calls");
    const snap = snapshotPerformanceTelemetry();
    assert.equal(snap.counters["gpu.native.heatmap.prewarmSkippedFrames"], 2);

    // Complete deferred async heatmap compilation
    env.flushDeferredHeatmap();
    await surface.prewarmAsync({ includeHeatmap: true });
    assert.equal(readyNotifications, 1);
    unbind();

    // Subsequent draw calls render without any sync compiles
    env.syncPipelineCalls.length = 0;
    assert.equal(surface.renderNativeHeatmap(immediateFrame, plot), true);
    assert.equal(surface.renderNativeResidentHeatmap(residentFrame, plot), true);
    assert.equal(env.syncPipelineCalls.length, 0);
  } finally {
    surface.dispose();
    resetPerformanceTelemetry();
    resetGlyphAtlasForTest();
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
  }
});

test("#507: ChartHeatmapGpuCoordinator triggers WebGPU prewarmAsync({ includeHeatmap: true }) and invalidates session on ready", async () => {
  resetGpuDiagnosticsForTest();
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  resetGlyphAtlasForTest();

  const env = makeAsyncTrackingWebGpuEnv({ deferHeatmapAsync: true });
  const surface = await WebGpuSurface.createAsync(env.canvas, env.handle);
  const f = surface.beginFrame({ r: 0, g: 0, b: 0, a: 1 });
  f.flushQuads(800, 600);
  f.end();

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.priceTop = 120;
  view.pricePerPx = 0.5;

  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  series.loadBars([
    { startTime: 0, open: 100, high: 110, low: 95, close: 105, volume: 10, delta: 0, count: 1, cells: new Map() },
  ]);

  let invalidateCount = 0;
  const fakeOverlay = {
    currentDataKey: () => "hm-async-1",
    prepareResidentGpuScene: () => ({
      syncGeneration: 1,
      tailSyncRevision: 1,
      barCount: 1,
      priceOrigin: 100,
      bucketStep: 1,
      liveBarIndex: 0,
      dataKey: "hm-async-1",
      view: { offsetX: view.offsetX, colWidth: view.colWidth, priceTop: view.priceTop, pricePerPx: view.pricePerPx },
      floor: 1,
      ceiling: 100,
      threshold: 0,
      opacity: 0.85,
      visibleRange: [0, 0],
      readBarCells: () => [{ priceStart: 105, value: 40, liveEligible: true }],
    }),
  };

  const coord = new ChartHeatmapGpuCoordinator({
    backendKind: "webgpu",
    orderbookHeatmap: fakeOverlay,
    renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
    renderer: { visibleRange: () => [0, 0] },
    invalidateSession: () => {
      invalidateCount++;
    },
  });

  try {
    env.syncPipelineCalls.length = 0;
    env.shaderModuleCalls.length = 0;

    coord.setSurface(surface);
    coord.setResidentHeatmapEnabled(true);
    const invalidationsBeforeReady = invalidateCount;

    // Frame 1 before prewarm completes falls back recoverably without latching permanent failure
    coord.beginFrameAttempt();
    const f1 = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(f1, view, series);
    assert.equal(getGpuDiagnostics().featurePaths.heatmap, "cpu");
    assert.equal(coord.getDiagnostics().failureLatched, false);
    assert.equal(env.syncPipelineCalls.length, 0);

    // Flush async heatmap compilation -> coordinator calls invalidateSession()
    env.flushDeferredHeatmap();
    await coord.whenHeatmapGpuRendererReady();
    assert.ok(invalidateCount > invalidationsBeforeReady, "prewarm completion must invalidateSession for redraw");

    // Frame 2 renders natively on WebGPU with 0 sync compiles
    coord.beginFrameAttempt();
    const f2 = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(f2, view, series);
    assert.equal(getGpuDiagnostics().featurePaths.heatmap, "webgpu-native");
    assert.equal(env.syncPipelineCalls.length, 0);
  } finally {
    coord.dispose();
    surface.dispose();
    resetPerformanceTelemetry();
    resetGpuDiagnosticsForTest();
    resetGlyphAtlasForTest();
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
  }
});

for (const mode of ["immediate", "resident"]) {
  test(`#507: repeated async heatmap rejection latches one permanent ${mode} CPU fallback across 60 frames`, async () => {
    resetGpuDiagnosticsForTest();
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: true });
    resetGlyphAtlasForTest();

    const env = makeAsyncTrackingWebGpuEnv({ failHeatmapAsyncCount: Infinity });
    const surface = await WebGpuSurface.createAsync(env.canvas, env.handle);
    const view = new View();
    view.area = { left: 0, top: 0, width: 800, height: 600 };
    const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
    series.loadBars([
      { startTime: 0, open: 100, high: 110, low: 95, close: 105, volume: 10, delta: 0, count: 1, cells: new Map() },
    ]);
    const frame = { dataKey: "failed-prewarm", main: [], extension: [] };
    const coord = new ChartHeatmapGpuCoordinator({
      backendKind: "webgpu",
      orderbookHeatmap: mode === "resident"
        ? { prepareResidentGpuScene: () => frame }
        : { prepareGpuCells: () => frame },
      renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
      renderer: { visibleRange: () => [0, 0] },
      invalidateSession() {},
    });

    try {
      coord.setSurface(surface);
      coord.setResidentHeatmapEnabled(true);
      for (let i = 0; i < 60; i++) {
        coord.beginFrameAttempt();
        coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
        await coord.whenHeatmapGpuRendererReady();
      }

      assert.deepEqual(env.asyncPipelineCalls.filter((label) => label.includes("Heatmap")), [
        "NativeHeatmapRenderPipeline",
        "NativeHeatmapRenderPipeline",
      ]);
      assert.equal(surface.supportsNativeHeatmap(), false);
      assert.equal(surface[mode === "resident" ? "renderNativeResidentHeatmap" : "renderNativeHeatmap"](frame, view.area), false);
      assert.equal(surface.wasLastHeatmapFailureRecoverable(), false);
      assert.equal(coord.getDiagnostics().failureLatched, true);
      assert.equal(coord.getDiagnostics().fallbackReason, `webgpu-${mode}-permanent`);
      assert.equal(getGpuDiagnostics().featurePaths.heatmap, "cpu");
      assert.equal(snapshotPerformanceTelemetry().counters["chart.gpu.heatmap.fallback.permanent"], 1);
    } finally {
      coord.dispose();
      surface.dispose();
      resetPerformanceTelemetry();
      resetGpuDiagnosticsForTest();
      resetGlyphAtlasForTest();
      assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
    }
  });
}
