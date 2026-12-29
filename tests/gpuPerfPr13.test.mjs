import test from "node:test";
import assert from "node:assert/strict";

import {
  getGpuDiagnostics,
  recordGpuFrame,
  resetGpuDiagnosticsForTest,
} from "../dist/core/gpu/gpuDiagnostics.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import {
  attemptWebGpuDeviceRecovery,
  classifyWebGpuDeviceLostReason,
  clearWebGpuFatalReasonForTest,
  getWebGpuFatalReason,
  requestWebGpuDevice,
  resetSharedWebGpuDevice,
} from "../dist/core/gpu/webgpu/webgpuDevice.js";
import {
  WebGpuGlyphSink,
  WebGpuNativeGlyphPipeline,
  resetGlyphAtlasForTest,
} from "../dist/core/gpu/webgpu/webgpuNativeGlyphPipeline.js";
import {
  getWebGpuHeatmapModuleReservedBytesForTest,
  WebGpuNativeHeatmapPipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeHeatmapPipeline.js";
import { WebGpuHeatmapPeakPass } from "../dist/core/gpu/webgpu/webgpuHeatmapPeakPass.js";
import { WebGpuNativeScenePipeline } from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";
import {
  GlobalRenderScheduler,
  computeAdaptiveFrameBudgetMs,
  configureGlobalRenderScheduler,
  resetGlobalRenderSchedulerConfig,
} from "../dist/features/chart/globalRenderScheduler.js";

const PLOT = { left: 0, top: 0, width: 400, height: 300, pixelRatio: 1 };

function makeFakeGpuDevice() {
  const buffers = [];
  const submits = [];
  const writes = [];
  let encoderCount = 0;

  const makePass = (log) => ({
    setPipeline(p) { log.pipeline = p?.label; },
    setBindGroup() {},
    setVertexBuffer() {},
    setScissorRect() {},
    draw(v, i) { (log.draws ??= []).push({ v, i }); },
    dispatchWorkgroups(x, y) { log.dispatch = [x, y]; },
    end() {},
  });

  const makeEncoder = () => {
    encoderCount++;
    const log = [];
    return {
      log,
      clearBuffer(buf) { log.push({ cleared: buf.label }); },
      beginComputePass() { const e = { kind: "compute" }; log.push(e); return makePass(e); },
      beginRenderPass() { const e = { kind: "render" }; log.push(e); return makePass(e); },
      resolveQuerySet() {},
      copyBufferToBuffer() {},
      finish() { return log; },
    };
  };

  const device = {
    limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    features: new Set(),
    addEventListener() {},
    removeEventListener() {},
    createShaderModule: (d) => d,
    createBuffer(d) {
      const buf = {
        ...d,
        destroyed: false,
        destroy() { this.destroyed = true; },
        mapAsync: async () => {},
        getMappedRange: () => new BigInt64Array(4).buffer,
        unmap() {},
      };
      buffers.push(buf);
      return buf;
    },
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createSampler: () => ({}),
    createBindGroupLayout: (d) => d,
    createBindGroup: (d) => d,
    createPipelineLayout: (d) => d,
    createRenderPipeline: (d) => ({ label: d.label }),
    createComputePipeline: (d) => ({ label: d.label }),
    createCommandEncoder: makeEncoder,
    queue: {
      writeBuffer(buf, offset, _data, _dataOffset, size) {
        writes.push({ label: buf?.label, offset, size });
      },
      writeTexture() {},
      submit(cmds) { submits.push(...cmds); },
    },
  };

  return { device, buffers, submits, writes, getEncoderCount: () => encoderCount, makeEncoder };
}

function narrowFrame(overrides = {}) {
  return {
    syncGeneration: 1,
    tailSyncRevision: 1,
    barCount: 64,
    liveBarIndex: 63,
    priceOrigin: 0,
    bucketStep: 10,
    dataKey: "pr13",
    view: { offsetX: 0, colWidth: 0.5, priceTop: 100, pricePerPx: 1 },
    floor: 1,
    ceiling: 100,
    threshold: 1,
    opacity: 0.85,
    visibleRange: [0, 63],
    readBarCells: () => [
      { priceStart: 10, value: 10, liveEligible: false },
      { priceStart: 20, value: 25, liveEligible: false },
    ],
    ...overrides,
  };
}

test("PR-13 CE#829: PeakPass records into caller CommandEncoder without extra submit", () => {
  const gpu = makeFakeGpuDevice();
  let reserved = 0;
  const peakPass = new WebGpuHeatmapPeakPass(
    gpu.device,
    "rgba8unorm",
    "fn residentColor(v: f32) -> vec4<f32> { return vec4<f32>(v); }",
    {
      color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    },
    { reserve: (b) => { reserved += b; }, release: (b) => { reserved -= b; } },
  );

  try {
    const callerEncoder = gpu.makeEncoder();
    const input = {
      uniforms: gpu.device.createBuffer({ label: "u", size: 64, usage: 0 }),
      cells: gpu.device.createBuffer({ label: "c", size: 64, usage: 0 }),
      palette: {},
      revision: 1,
      cellCount: 128,
      plot: { x: 0, y: 0, width: 100, height: 100 },
      pixelRatio: 1,
    };

    peakPass.reduce(input, callerEncoder);
    assert.equal(gpu.submits.length, 0, "shared encoder must not call queue.submit");
    assert.equal(callerEncoder.log.length, 2);
    assert.equal(callerEncoder.log[0].cleared, "NativeResidentHeatmapPeaks");
    assert.equal(callerEncoder.log[1].pipeline, "NativeResidentHeatmapReducePipeline");
    assert.deepEqual(callerEncoder.log[1].dispatch, [2, 1]);
  } finally {
    peakPass.dispose();
  }
  assert.equal(reserved, 0);
});

test("PR-13 CE#829: renderResidentFrame combines peak compute and render into one encoder submit", () => {
  const gpu = makeFakeGpuDevice();
  const pipeline = new WebGpuNativeHeatmapPipeline(gpu.device, "rgba8unorm");
  try {
    const targetTexture = { createView: () => ({}) };
    const ok = pipeline.renderResidentFrame(
      targetTexture,
      PLOT.width,
      PLOT.height,
      1,
      narrowFrame(),
      PLOT,
    );
    assert.equal(ok, true);
    assert.equal(gpu.getEncoderCount(), 1, "expected a single CommandEncoder");
    assert.equal(gpu.submits.length, 1, "expected a single queue.submit");
    assert.equal(gpu.submits[0].length, 3);
    assert.equal(gpu.submits[0][0].cleared, "NativeResidentHeatmapPeaks");
    assert.equal(gpu.submits[0][1].kind, "compute");
    assert.equal(gpu.submits[0][2].kind, "render");
  } finally {
    pipeline.dispose();
  }
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
});

test("PR-13 CE#829: gpuDiagnostics reports renderP99Ms and intervalP99Ms", () => {
  resetGpuDiagnosticsForTest();
  assert.equal(getGpuDiagnostics().frame, undefined);

  for (let i = 1; i <= 100; i++) {
    recordGpuFrame("webgpu", i, i * 2);
  }
  const diag = getGpuDiagnostics();
  assert.ok(diag.frame);
  assert.equal(diag.frame.renderP50Ms, 50);
  assert.equal(diag.frame.renderP95Ms, 95);
  assert.equal(diag.frame.renderP99Ms, 99);
  assert.equal(diag.frame.intervalP95Ms, 190);
  assert.equal(diag.frame.intervalP99Ms, 198);
});

test("PR-13 CE#829: readbackTimestampPass separates render.ms from compute.ms and total ms", async () => {
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  const gpu = makeFakeGpuDevice();
  const pipeline = new WebGpuNativeScenePipeline(gpu.device, "rgba8unorm", { supportsTimestampQuery: false });
  try {
    const slot = {
      state: "idle",
      resolveBuffer: {},
      readBuffer: {
        mapAsync: async () => {},
        getMappedRange: () => new BigInt64Array([1_000_000n, 4_000_000n, 10_000_000n, 12_000_000n]).buffer,
        unmap() {},
      },
    };
    pipeline.timestampSlots = [slot];
    pipeline.readbackTimestampPass(0, true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const snap = snapshotPerformanceTelemetry();
    assert.equal(snap.metrics["chart.gpu.timestamp.render.ms"]?.p50Ms, 3);
    assert.equal(snap.metrics["chart.gpu.timestamp.compute.ms"]?.p50Ms, 2);
    assert.equal(snap.metrics["chart.gpu.timestamp.ms"]?.p50Ms, 5);
  } finally {
    pipeline.dispose();
    resetPerformanceTelemetry();
  }
});

test("PR-13 CE#829: bounded device.lost recovery retries recoverable losses with backoff and skips destroyed", async () => {
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  clearWebGpuFatalReasonForTest();

  assert.deepEqual(classifyWebGpuDeviceLostReason({ reason: "destroyed" }), { reason: "destroyed", recoverable: false });
  assert.deepEqual(classifyWebGpuDeviceLostReason({ reason: "unknown" }), { reason: "unknown", recoverable: true });
  assert.deepEqual(classifyWebGpuDeviceLostReason(undefined), { reason: "unknown", recoverable: true });

  // Destroyed never retries.
  const destroyedDelays = [];
  let destroyedFallbacks = 0;
  const destroyedRes = await attemptWebGpuDeviceRecovery({
    lostInfo: { reason: "destroyed" },
    sleep: async (ms) => { destroyedDelays.push(ms); },
    acquire: async () => { throw new Error("must not be called"); },
    onFallback: () => { destroyedFallbacks++; },
  });
  assert.equal(destroyedRes, null);
  assert.deepEqual(destroyedDelays, []);
  assert.equal(destroyedFallbacks, 1);

  // Recovers on attempt 2 with exponential backoff.
  const delays = [];
  let attempts = 0;
  const fakeHandle = { isLost: () => false };
  let recoveredAttempt = 0;
  const recovered = await attemptWebGpuDeviceRecovery({
    lostInfo: { reason: "unknown" },
    maxRetries: 2,
    baseDelayMs: 50,
    sleep: async (ms) => { delays.push(ms); },
    acquire: async () => {
      attempts++;
      return attempts === 2 ? fakeHandle : null;
    },
    onRecovered: (_h, attempt) => { recoveredAttempt = attempt; },
    onFallback: () => { throw new Error("should recover before fallback"); },
  });
  assert.equal(recovered, fakeHandle);
  assert.deepEqual(delays, [50, 100]);
  assert.equal(recoveredAttempt, 2);

  // Exhausted retries trigger session fallback cleanly.
  const exhaustedDelays = [];
  let exhaustedFallback = null;
  const exhausted = await attemptWebGpuDeviceRecovery({
    lostInfo: { reason: "unknown" },
    maxRetries: 2,
    baseDelayMs: 25,
    sleep: async (ms) => { exhaustedDelays.push(ms); },
    acquire: async () => null,
    onFallback: (reason) => { exhaustedFallback = reason; },
  });
  assert.equal(exhausted, null);
  assert.deepEqual(exhaustedDelays, [25, 50]);
  assert.equal(exhaustedFallback, "device-lost");
  assert.equal(getWebGpuFatalReason(), null);

  // autoRecover: refreshes shared slot and notifies old handle listeners while keeping fatalReason null.
  resetSharedWebGpuDevice();
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    let lostResolve;
    const lostPromise = new Promise((resolve) => { lostResolve = resolve; });
    let deviceCount = 0;
    const createdDevices = [];
    const makeDevice = (lost) => {
      const dev = {
        limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
        features: new Set(),
        lost,
        destroyed: false,
        addEventListener() {},
        removeEventListener() {},
        destroy() { this.destroyed = true; },
      };
      createdDevices.push(dev);
      return dev;
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        gpu: {
          getPreferredCanvasFormat: () => "rgba8unorm",
          requestAdapter: async () => ({
            requestDevice: async () => {
              deviceCount++;
              return makeDevice(deviceCount === 1 ? lostPromise : new Promise(() => {}));
            },
          }),
        },
      },
    });

    let recoveredHandle = null;
    const oldHandle = await requestWebGpuDevice({
      autoRecover: true,
      maxRecoveryRetries: 1,
      recoveryBaseDelayMs: 0,
      onRecovered: (next) => { recoveredHandle = next; },
    });
    assert.ok(oldHandle);

    let oldLostReason = null;
    let currentSlotMatchesNew = false;
    let checkDone;
    const donePromise = new Promise((resolve) => { checkDone = resolve; });
    oldHandle.onLost((reason) => {
      oldLostReason = reason;
      void requestWebGpuDevice().then((active) => {
        currentSlotMatchesNew = active === recoveredHandle;
        checkDone();
      });
    });

    lostResolve({ reason: "unknown" });
    await donePromise;
    assert.ok(recoveredHandle && recoveredHandle !== oldHandle);
    assert.equal(oldLostReason, "device-lost");
    assert.equal(currentSlotMatchesNew, true, "slot.handle must point to the recovered handle when onLost fires");
    assert.equal(getWebGpuFatalReason(), null, "successful recovery must leave fatalReason null");
  } finally {
    resetSharedWebGpuDevice();
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
  }

  // resetSharedWebGpuDevice during recovery backoff disposes the late handle and skips fallback.
  resetSharedWebGpuDevice();
  const prevNavDesc2 = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    let lostResolve2;
    const lostPromise2 = new Promise((resolve) => { lostResolve2 = resolve; });
    let lateDevice = null;
    let reqCount = 0;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        gpu: {
          getPreferredCanvasFormat: () => "rgba8unorm",
          requestAdapter: async () => ({
            requestDevice: async () => {
              reqCount++;
              const dev = {
                limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
                features: new Set(),
                lost: reqCount === 1 ? lostPromise2 : new Promise(() => {}),
                destroyed: false,
                addEventListener() {},
                removeEventListener() {},
                destroy() { this.destroyed = true; },
              };
              if (reqCount === 2) lateDevice = dev;
              return dev;
            },
          }),
        },
      },
    });
    let staleLostFired = false;
    const h = await requestWebGpuDevice({
      autoRecover: true,
      maxRecoveryRetries: 1,
      recoveryBaseDelayMs: 20,
    });
    assert.ok(h);
    h.onLost(() => { staleLostFired = true; });
    lostResolve2({ reason: "unknown" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    resetSharedWebGpuDevice();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(staleLostFired, false);
    assert.equal(lateDevice?.destroyed, true, "stale recovered handle must be disposed after epoch bump");
    assert.equal(getWebGpuFatalReason(), null);
  } finally {
    resetSharedWebGpuDevice();
    if (prevNavDesc2) Object.defineProperty(globalThis, "navigator", prevNavDesc2);
    else delete globalThis.navigator;
  }
  resetPerformanceTelemetry();
});

test("PR-13 CE#829: WebGpuNativeGlyphPipeline skips redundant GPU uploads when unchanged", () => {
  resetGlyphAtlasForTest();
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });

  const gpu = makeFakeGpuDevice();
  const pipeline = new WebGpuNativeGlyphPipeline(gpu.device, "rgba8unorm", 256);
  try {
    const sink = new WebGpuGlyphSink(64, 0.6);
    const clip = { left: 0, top: 0, width: 400, height: 300 };
    assert.equal(sink.addText("123.4", 100, 50, 12, "center", 0xffffffff, clip), true);

    assert.equal(pipeline.uploadInstancesIfDirty(sink, "rev-1"), true);
    assert.equal(pipeline.getUploadCount(), 1);
    assert.equal(pipeline.uploadInstancesIfDirty(sink, "rev-1"), false);
    assert.equal(pipeline.getUploadCount(), 1);

    // Content-hash/word equality check when key is omitted.
    assert.equal(pipeline.uploadInstancesIfDirty(sink), false);
    assert.equal(pipeline.getUploadCount(), 1);

    // Changed content triggers upload.
    sink.reset();
    sink.addText("999.9", 100, 50, 12, "center", 0xffffffff, clip);
    assert.equal(pipeline.uploadInstancesIfDirty(sink), true);
    assert.equal(pipeline.getUploadCount(), 2);

    // Explicit invalidation forces re-upload even with same key.
    pipeline.invalidateInstances();
    assert.equal(pipeline.uploadInstancesIfDirty(sink, "rev-2"), true);
    assert.equal(pipeline.getUploadCount(), 3);

    const snap = snapshotPerformanceTelemetry();
    assert.equal(snap.counters["gpu.native.upload.glyphSkipped"], 2);
  } finally {
    pipeline.dispose();
    resetGlyphAtlasForTest();
    resetPerformanceTelemetry();
  }
});

test("PR-13 CE#829: GlobalRenderScheduler adapts budget to <= 6 ms on 120 Hz+ and keeps 10 ms on 60 Hz", () => {
  resetGlobalRenderSchedulerConfig();
  assert.equal(computeAdaptiveFrameBudgetMs(10, null), 10);
  assert.equal(computeAdaptiveFrameBudgetMs(10, 16.67), 10);
  assert.equal(computeAdaptiveFrameBudgetMs(10, 8.33), 6);
  assert.equal(computeAdaptiveFrameBudgetMs(4, 8.33), 4);

  let now = 0;
  let rafCallback = null;
  const fakeWin = {
    requestAnimationFrame(cb) {
      rafCallback = cb;
      return 1;
    },
    cancelAnimationFrame() {
      rafCallback = null;
    },
  };
  const scheduler = new GlobalRenderScheduler(fakeWin, () => now);
  const token = {};

  // 60 Hz ticks keep the 10 ms budget.
  for (let frame = 0; frame < 4; frame++) {
    scheduler.schedule(token, () => {});
    const cb = rafCallback;
    rafCallback = null;
    cb(frame * 16.67);
  }
  assert.equal(scheduler.getEffectiveFrameBudgetMs(), 10);

  // 120 Hz ticks adapt downward to <= 6 ms.
  let ts = 100;
  for (let frame = 0; frame < 10; frame++) {
    ts += 8.33;
    scheduler.schedule(token, () => {});
    const cb = rafCallback;
    rafCallback = null;
    cb(ts);
  }
  assert.equal(scheduler.getEffectiveFrameBudgetMs(), 6);

  // Idle gap (> 50 ms) must not skew the EMA.
  const emaBeforeGap = scheduler.getFrameIntervalEmaMs();
  scheduler.schedule(token, () => {});
  const cbGap = rafCallback;
  rafCallback = null;
  cbGap(ts + 500);
  assert.equal(scheduler.getFrameIntervalEmaMs(), emaBeforeGap);

  // Explicit opt-out honors configured budget.
  configureGlobalRenderScheduler({ adaptiveFrameBudget: false });
  assert.equal(scheduler.getEffectiveFrameBudgetMs(), 10);
  resetGlobalRenderSchedulerConfig();
});
