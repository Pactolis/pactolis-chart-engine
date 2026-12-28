import test from "node:test";
import assert from "node:assert/strict";

import { QuadBatch } from "../dist/core/engine/quadBatch.js";
import {
  DEFAULT_WEBGL2_CONTEXT_ATTRIBUTES,
  createGpuSurface,
  createGpuSurfaceAsync,
  resetWebGpuSessionDecisionForTest,
} from "../dist/core/gpu/selectBackend.js";
import {
  DEFAULT_GPU_SETTINGS,
  configureGpuSettingsSource,
  resetGpuSettingsForTest,
} from "../dist/core/gpu/gpuSettings.js";
import { resetSharedWebGpuDevice } from "../dist/core/gpu/webgpu/webgpuDevice.js";
import { resolveChartWheelAction } from "../dist/features/chart/wheelPolicy.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import {
  OffscreenCanvasOwnershipManager,
  probeOffscreenCanvasCapabilities,
  resetOffscreenCanvasCapabilitiesCacheForTest,
} from "../dist/features/chart/worker/offscreenSurfaceAdapter.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

function createPortPair() {
  const listeners = [new Set(), new Set()];
  const side = (own, other) => ({
    postMessage(data) {
      for (const listener of [...listeners[other]]) listener({ data });
    },
    addEventListener(type, listener) {
      if (type === "message") listeners[own].add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "message") listeners[own].delete(listener);
    },
    start() {},
    close() {},
  });
  return [side(0, 1), side(1, 0)];
}

function makeFake2dCtx() {
  return new Proxy(
    {
      measureText: (text) => ({ width: String(text).length * 6 }),
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    },
    { get: (target, key) => target[key] ?? (() => {}) },
  );
}

function makeFakeGl(extra = {}) {
  const calls = {
    blendFuncSeparate: [],
    blendFunc: [],
    lost: 0,
  };
  let nextId = 1;
  const gl = {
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
    COLOR_BUFFER_BIT: 0x4000,
    drawingBufferWidth: 640,
    drawingBufferHeight: 360,
    calls,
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
    bufferData() {},
    bufferSubData() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    useProgram() {},
    uniform2f() {},
    enable() {},
    blendFunc(...args) {
      calls.blendFunc.push(args);
    },
    blendFuncSeparate(...args) {
      calls.blendFuncSeparate.push(args);
    },
    drawArraysInstanced() {},
    deleteVertexArray() {},
    deleteBuffer() {},
    viewport() {},
    clearColor() {},
    clear() {},
    getExtension(name) {
      if (name === "WEBGL_lose_context") {
        return {
          loseContext() {
            calls.lost++;
          },
        };
      }
      return null;
    },
    ...extra,
  };
  return gl;
}

function makeDomCanvas(factoryLog) {
  let transferred = false;
  return {
    width: 640,
    height: 360,
    style: {},
    transferControlToOffscreen() {
      if (transferred) throw new Error("already transferred");
      transferred = true;
      const listeners = new Map();
      const canvas = {
        width: 640,
        height: 360,
        convertToBlob: async () => new Blob(),
        addEventListener(type, fn) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        removeEventListener(type, fn) {
          listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== fn));
        },
        emit(type) {
          for (const fn of [...(listeners.get(type) ?? [])]) {
            fn({ preventDefault() {} });
          }
        },
        getContext(kind, attrs) {
          factoryLog?.push({ kind, attrs });
          if (kind === "webgl2") return makeFakeGl();
          if (kind === "2d") return makeFake2dCtx();
          return null;
        },
      };
      return canvas;
    },
  };
}

test("CE#811: worker context loss triggers host recreateAndTransfer recovery and resumes rendering", async (t) => {
  const manager = new OffscreenCanvasOwnershipManager();
  const [hostMain, workerMain] = createPortPair();
  const diagnostics = [];
  const glLog = [];

  const initialGpu = manager.transferSurface("gpu-scene", makeDomCanvas(glLog), { width: 640, height: 360, dpr: 1 });
  const initialAnn = manager.transferSurface("annotation", makeDomCanvas(), { width: 640, height: 360, dpr: 1 });
  const initialInt = manager.transferSurface("interaction", makeDomCanvas(), { width: 640, height: 360, dpr: 1 });

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-811-loss",
    marketId: "BTCUSDT",
    backendPreference: "webgl2",
  });
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
    manager.dispose();
  });

  const bridge = new WorkerChartHostBridge({
    panelId: "p-811-loss",
    marketId: "BTCUSDT",
    onDiagnostic: (payload) => {
      diagnostics.push(payload);
      if (payload.type === "surface-lost") {
        const nextGpu = manager.recreateAndTransfer("gpu-scene", () => makeDomCanvas(glLog), {
          width: 640,
          height: 360,
          dpr: 1,
        }).offscreen;
        const nextAnn = manager.recreateAndTransfer("annotation", () => makeDomCanvas(), {
          width: 640,
          height: 360,
          dpr: 1,
        }).offscreen;
        const nextInt = manager.recreateAndTransfer("interaction", () => makeDomCanvas(), {
          width: 640,
          height: 360,
          dpr: 1,
        }).offscreen;
        bridge.sendLifecycle("rehome", "context-lost-recovery", {
          surfaces: manager.getSurfaceSnapshot(),
          offscreenCanvases: {
            "gpu-scene": nextGpu,
            annotation: nextAnn,
            interaction: nextInt,
          },
        });
      }
    },
  });

  runtime.attachPorts({ mainPort: workerMain });
  bridge.attachPorts({ mainPort: hostMain });
  bridge.sendInit(
    manager.getSurfaceSnapshot(),
    { width: 640, height: 360, dpr: 1 },
    {
      backendPreference: "webgl2",
      offscreenCanvases: {
        "gpu-scene": initialGpu,
        annotation: initialAnn,
        interaction: initialInt,
      },
    },
  );
  await runtime.waitUntilReady();
  assert.equal(runtime.renderNow(), true);

  const generationBefore = manager.currentGeneration;
  initialGpu.emit("webglcontextlost");
  await runtime.waitUntilReady();

  assert.equal(diagnostics.some((d) => d.type === "surface-lost" && d.reason === "context-lost"), true);
  assert.ok(manager.currentGeneration > generationBefore, "host must recreate transferred canvases");
  assert.equal(runtime.renderNow(), true, "rendering must continue after surface recovery");
});

test("CE#811: backend fallback and backendPreference switch do not allocate detached orphan OffscreenCanvas", async (t) => {
  const prevOffscreen = globalThis.OffscreenCanvas;
  let orphanAllocations = 0;

  class TrackingOffscreenCanvas {
    constructor(width, height) {
      orphanAllocations++;
      this.width = width;
      this.height = height;
    }
    convertToBlob() {
      return Promise.resolve(new Blob());
    }
    getContext(kind) {
      if (kind === "2d") return makeFake2dCtx();
      return null;
    }
  }
  globalThis.OffscreenCanvas = TrackingOffscreenCanvas;
  t.after(() => {
    globalThis.OffscreenCanvas = prevOffscreen;
  });

  // A canvas whose WebGL2 context fails after locking cannot fall back to an orphan OffscreenCanvas.
  const lockedCanvas = {
    width: 300,
    height: 200,
    convertToBlob: async () => new Blob(),
    getContext(kind) {
      if (kind === "webgl2") {
        // Return a truthy value that throws inside WebGl2Surface or triggers lock? Use a getter that throws on createShader.
        return {
          createShader: () => ({}),
          shaderSource() {},
          compileShader() {
            throw new Error("shader compile failure");
          },
          getShaderParameter: () => false,
          getShaderInfoLog: () => "boom",
          deleteShader() {},
          createProgram: () => ({}),
          createTexture: () => ({}),
          createVertexArray: () => ({}),
        };
      }
      if (kind === "2d") return makeFake2dCtx();
      return null;
    },
  };

  await assert.rejects(
    () => createGpuSurfaceAsync(lockedCanvas, "webgl2"),
    /failed to acquire/i,
  );
  assert.equal(orphanAllocations, 0, "must not allocate detached OffscreenCanvas on fallback");

  // Worker runtime backendPreference switch with transferred OffscreenCanvas emits surface-lost instead of orphan allocation.
  const [hostMain, workerMain] = createPortPair();
  const diagnostics = [];
  let resolveBackendSwitch;
  const backendSwitchReceived = new Promise((resolve) => {
    resolveBackendSwitch = resolve;
  });
  const bridge = new WorkerChartHostBridge({
    panelId: "p-811-switch",
    marketId: "BTCUSDT",
    onDiagnostic: (payload) => {
      diagnostics.push(payload);
      if (payload.type === "surface-lost" && payload.reason === "backend-switch") {
        resolveBackendSwitch();
      }
    },
  });
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-811-switch",
    marketId: "BTCUSDT",
    backendPreference: "webgl2",
  });
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
  });

  const transferredGpu = {
    width: 640,
    height: 360,
    convertToBlob: async () => new Blob(),
    addEventListener() {},
    removeEventListener() {},
    getContext(kind) {
      if (kind === "webgl2") return makeFakeGl();
      if (kind === "2d") return makeFake2dCtx();
      return null;
    },
  };
  const transferredAnn = {
    width: 640,
    height: 360,
    convertToBlob: async () => new Blob(),
    getContext: (kind) => (kind === "2d" ? makeFake2dCtx() : null),
  };
  const transferredInt = {
    width: 640,
    height: 360,
    convertToBlob: async () => new Blob(),
    getContext: (kind) => (kind === "2d" ? makeFake2dCtx() : null),
  };

  runtime.attachPorts({ mainPort: workerMain });
  bridge.attachPorts({ mainPort: hostMain });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    {
      backendPreference: "webgl2",
      offscreenCanvases: {
        "gpu-scene": transferredGpu,
        annotation: transferredAnn,
        interaction: transferredInt,
      },
    },
  );
  await runtime.waitUntilReady();
  // Exclude the cached 1x1 capability probe created during init by ChartHeatmapGpuCoordinator.
  const allocationsBeforeSwitch = orphanAllocations;

  bridge.sendStateUpdate({ backendPreference: "canvas2d" });
  await backendSwitchReceived;

  assert.equal(orphanAllocations, allocationsBeforeSwitch, "worker backend switch must not allocate orphan OffscreenCanvas");
  assert.equal(
    diagnostics.some((d) => d.type === "surface-lost" && d.reason === "backend-switch"),
    true,
    "worker backend switch must request host canvas recreation",
  );
});

test("CE#811: context-locked fallback steps down webgpu -> webgl2 -> canvas2d and stops without looping", async (t) => {
  const [hostMain, workerMain] = createPortPair();
  const diagnostics = [];
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-811-fallback-chain",
    marketId: "BTCUSDT",
    backendPreference: "webgpu",
  });
  const bridge = new WorkerChartHostBridge({
    panelId: "p-811-fallback-chain",
    marketId: "BTCUSDT",
    onDiagnostic: (payload) => diagnostics.push(payload),
  });
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
  });
  runtime.attachPorts({ mainPort: workerMain });
  bridge.attachPorts({ mainPort: hostMain });

  const makeFailingOffscreen = () => ({
    width: 640,
    height: 360,
    convertToBlob: async () => new Blob(),
    getContext: () => null,
  });
  const surfaces = {
    "gpu-scene": makeFailingOffscreen(),
    annotation: makeFailingOffscreen(),
    interaction: makeFailingOffscreen(),
  };

  // Attempt 1 (webgpu) -> emits surface-lost and sets fallbackBackendOverride = "webgl2".
  await runtime.setupSurfaces(640, 360, 1, surfaces);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].type, "surface-lost");
  assert.equal(diagnostics[0].reason, "context-locked-fallback");
  assert.equal(diagnostics[0].backend, "webgpu");

  // Attempt 2 (webgl2) -> emits surface-lost and sets fallbackBackendOverride = "canvas2d".
  await runtime.setupSurfaces(640, 360, 1, surfaces);
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[1].type, "surface-lost");
  assert.equal(diagnostics[1].reason, "context-locked-fallback");
  assert.equal(diagnostics[1].backend, "webgl2");

  // Attempt 3 (canvas2d) -> must reject without emitting another surface-lost event.
  await assert.rejects(() => runtime.setupSurfaces(640, 360, 1, surfaces));
  assert.equal(diagnostics.length, 2, "must stop emitting surface-lost once fallback reaches canvas2d");
});

test("CE#811: switching backendPreference from canvas2d to auto requests a fresh canvas via surface-lost", async (t) => {
  const [hostMain, workerMain] = createPortPair();
  const diagnostics = [];
  let resolveBackendSwitch;
  const backendSwitchReceived = new Promise((resolve) => {
    resolveBackendSwitch = resolve;
  });
  const bridge = new WorkerChartHostBridge({
    panelId: "p-811-c2d-auto",
    marketId: "BTCUSDT",
    onDiagnostic: (payload) => {
      diagnostics.push(payload);
      if (payload.type === "surface-lost" && payload.reason === "backend-switch") {
        resolveBackendSwitch();
      }
    },
  });
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-811-c2d-auto",
    marketId: "BTCUSDT",
    backendPreference: "canvas2d",
  });
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
  });

  const make2dOffscreen = () => ({
    width: 640,
    height: 360,
    convertToBlob: async () => new Blob(),
    addEventListener() {},
    removeEventListener() {},
    getContext: (kind) => (kind === "2d" ? makeFake2dCtx() : null),
  });

  runtime.attachPorts({ mainPort: workerMain });
  bridge.attachPorts({ mainPort: hostMain });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    {
      backendPreference: "canvas2d",
      offscreenCanvases: {
        "gpu-scene": make2dOffscreen(),
        annotation: make2dOffscreen(),
        interaction: make2dOffscreen(),
      },
    },
  );
  await runtime.waitUntilReady();

  bridge.sendStateUpdate({ backendPreference: "auto" });
  await backendSwitchReceived;

  assert.equal(
    diagnostics.some((d) => d.type === "surface-lost" && d.reason === "backend-switch" && d.backend === "canvas2d"),
    true,
  );
});

test("CE#811: auto mode locking and failing WebGPU steps down to webgl2 first, then canvas2d", async (t) => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const [hostMain, workerMain] = createPortPair();
  const diagnostics = [];

  resetWebGpuSessionDecisionForTest();
  resetSharedWebGpuDevice();
  configureGpuSettingsSource({
    read: () => ({
      ...DEFAULT_GPU_SETTINGS,
      backend: "auto",
      webgpuRollout: "auto",
      webgpuKillSwitch: false,
    }),
    onChange: () => () => {},
  });

  const fakeDevice = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxTextureDimension2D: 8192 },
    lost: new Promise(() => {}),
    addEventListener() {},
    removeEventListener() {},
    destroy() {},
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => "rgba8unorm",
        requestAdapter: async () => ({
          info: { vendor: "test", architecture: "test", description: "Hardware GPU", isFallbackAdapter: false },
          limits: fakeDevice.limits,
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  });

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-811-auto-latch",
    marketId: "BTCUSDT",
    backendPreference: "auto",
  });
  const bridge = new WorkerChartHostBridge({
    panelId: "p-811-auto-latch",
    marketId: "BTCUSDT",
    onDiagnostic: (payload) => diagnostics.push(payload),
  });
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete globalThis.navigator;
    }
    resetGpuSettingsForTest();
    resetWebGpuSessionDecisionForTest();
    resetSharedWebGpuDevice();
  });

  runtime.attachPorts({ mainPort: workerMain });
  bridge.attachPorts({ mainPort: hostMain });

  const makeWebGpuFailingOffscreen = () => ({
    width: 640,
    height: 360,
    convertToBlob: async () => new Blob(),
    getContext(kind) {
      if (kind === "webgpu") {
        return {
          configure() {
            throw new Error("mock webgpu configure failure");
          },
          unconfigure() {},
        };
      }
      return null;
    },
  });
  const surfaces = {
    "gpu-scene": makeWebGpuFailingOffscreen(),
    annotation: makeWebGpuFailingOffscreen(),
    interaction: makeWebGpuFailingOffscreen(),
  };

  // Attempt 1 (auto) locks WebGPU, latches fallback in selectBackend, and must step down to webgl2 first.
  await runtime.setupSurfaces(640, 360, 1, surfaces);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].type, "surface-lost");
  assert.equal(diagnostics[0].reason, "context-locked-fallback");
  assert.equal(diagnostics[0].backend, "webgpu");

  // Attempt 2 (webgl2) fails and steps down to canvas2d.
  await runtime.setupSurfaces(640, 360, 1, surfaces);
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[1].type, "surface-lost");
  assert.equal(diagnostics[1].reason, "context-locked-fallback");
  assert.equal(diagnostics[1].backend, "webgl2");

  // Attempt 3 (canvas2d) rejects without emitting another surface-lost event.
  await assert.rejects(() => runtime.setupSurfaces(640, 360, 1, surfaces));
  assert.equal(diagnostics.length, 2);
});

test("CE#811: WebGL2 attributes prevent alpha holes, QuadBatch uses blendFuncSeparate, and capability probe caches and releases context", (t) => {
  assert.equal(DEFAULT_WEBGL2_CONTEXT_ATTRIBUTES.alpha, false);
  assert.equal(DEFAULT_WEBGL2_CONTEXT_ATTRIBUTES.premultipliedAlpha, false);

  let requestedAttrs = null;
  const fakeGl = makeFakeGl();
  const canvas = {
    width: 100,
    height: 100,
    getContext(kind, attrs) {
      if (kind === "webgl2") {
        requestedAttrs = attrs;
        return fakeGl;
      }
      return null;
    },
  };
  const surface = createGpuSurface(canvas, "webgl2");
  assert.equal(surface.kind, "webgl2");
  assert.equal(requestedAttrs.alpha, false);
  assert.equal(requestedAttrs.premultipliedAlpha, false);
  surface.dispose();

  const batchGl = makeFakeGl();
  const batch = new QuadBatch(batchGl, 4);
  batch.begin();
  batch.rect(0, 0, 10, 10, { r: 1, g: 0, b: 0, a: 0.3 });
  batch.flush(100, 100);
  assert.deepEqual(batchGl.calls.blendFuncSeparate, [
    [batchGl.SRC_ALPHA, batchGl.ONE_MINUS_SRC_ALPHA, batchGl.ONE, batchGl.ONE_MINUS_SRC_ALPHA],
  ]);
  assert.equal(batchGl.calls.blendFunc.length, 0);
  batch.dispose();

  // Repeated probeOffscreenCanvasCapabilities calls must cache results and lose the single probe WebGL2 context.
  const prevOffscreen = globalThis.OffscreenCanvas;
  let webglContextCreations = 0;
  let loseContextCalls = 0;
  class ProbeOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext(kind) {
      if (kind === "webgl2") {
        webglContextCreations++;
        return {
          getExtension(name) {
            if (name === "WEBGL_lose_context") {
              return {
                loseContext() {
                  loseContextCalls++;
                },
              };
            }
            return null;
          },
        };
      }
      if (kind === "2d") return makeFake2dCtx();
      return null;
    }
  }
  resetOffscreenCanvasCapabilitiesCacheForTest();
  globalThis.OffscreenCanvas = ProbeOffscreenCanvas;
  t.after(() => {
    globalThis.OffscreenCanvas = prevOffscreen;
    resetOffscreenCanvasCapabilitiesCacheForTest();
  });

  const sample = { transferControlToOffscreen: () => ({}) };
  const first = probeOffscreenCanvasCapabilities(sample);
  const second = probeOffscreenCanvasCapabilities(sample);
  const third = probeOffscreenCanvasCapabilities(null);

  assert.equal(first.hasWebGL2, true);
  assert.equal(second.hasWebGL2, true);
  assert.equal(third.hasWebGL2, true);
  assert.equal(webglContextCreations, 1, "probe must execute once and reuse cached result");
  assert.equal(loseContextCalls, 1, "probe WebGL2 context must be released via WEBGL_lose_context");
});

test("CE#811: worker panX clamps offsetX and vertical wheel zoom matches resolveChartWheelAction", async (t) => {
  const [hostMain, workerMain] = createPortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-811-input",
    marketId: "BTCUSDT",
    timeframe: "1m",
    intervalMs: 60_000,
    priceStep: 1,
    backendPreference: "canvas2d",
    createScratchCanvas: () => ({ width: 640, height: 360, getContext: () => makeFake2dCtx() }),
  });
  const bridge = new WorkerChartHostBridge({
    panelId: "p-811-input",
    marketId: "BTCUSDT",
  });
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
  });

  runtime.attachPorts({ mainPort: workerMain });
  bridge.attachPorts({ mainPort: hostMain });
  bridge.sendInit(
    [{ role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 }],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();

  const start = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 20; i++) {
    runtime.series.upsertBar({
      startTime: start + i * 60_000,
      open: 100,
      high: 105,
      low: 95,
      close: 102,
      volume: 10,
      delta: 0,
      count: 1,
      liquidationBuyVol: 0,
      liquidationSellVol: 0,
      cells: new Map(),
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
      updatedAt: start + i * 60_000,
    });
  }

  // Panning far past the oldest bar must clamp offsetX so bars stay inside the viewport.
  bridge.sendInput({ type: "pointerdown", x: 100, y: 100, button: 0, timestamp: 1 });
  bridge.sendInput({ type: "pointermove", x: 10_100, y: 100, timestamp: 2 });
  bridge.sendInput({ type: "pointerup", x: 10_100, y: 100, button: 0, timestamp: 3 });
  runtime.renderNow();

  assert.ok(
    runtime.view.xOfIndex(0) < runtime.view.area.left + runtime.view.area.width,
    "oldest bar must remain inside the plot after extreme drag pan",
  );

  // Small trackpad wheel delta must match resolveChartWheelAction proportionally instead of fixed 1.12 / 0.89 step.
  const colWidthBefore = runtime.view.colWidth;
  const expectedAction = resolveChartWheelAction({
    deltaX: 0,
    deltaY: -10,
    altKey: false,
    shiftKey: false,
    deltaMode: 0,
  });
  assert.equal(expectedAction.kind, "zoom-x");

  bridge.sendInput({ type: "wheel", x: 300, y: 100, deltaX: 0, deltaY: -10, deltaMode: 0, timestamp: 4 });
  runtime.renderNow();

  assert.ok(
    Math.abs(runtime.view.colWidth - colWidthBefore * expectedAction.factor) < 1e-9,
    `expected colWidth ${colWidthBefore * expectedAction.factor}, got ${runtime.view.colWidth}`,
  );
});
