import test from "node:test";
import assert from "node:assert/strict";

import {
  BAR_RECORD_BYTES,
  CELL_RECORD_BYTES,
  MERGED_ROW_BUFFER_MAX_BYTES,
  WebGpuNativeScenePipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

const T0 = Date.UTC(2025, 0, 1);

function makeFakeDevice(maxBufferSize = 268435456) {
  const buffers = [];
  const writtenBuffers = [];
  const computeDispatches = [];
  const device = {
    features: new Set(),
    limits: { maxBufferSize, maxTextureDimension2D: 8192 },
    addEventListener() {},
    removeEventListener() {},
    createShaderModule(desc) { return { label: desc.label, code: desc.code }; },
    createBuffer(desc) {
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        data: new Uint8Array(desc.size),
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      buffers.push(buf);
      return buf;
    },
    createBindGroupLayout(desc) { return { label: desc.label, entries: desc.entries }; },
    createBindGroup(desc) { return { label: desc.label, entries: desc.entries }; },
    createPipelineLayout(desc) { return { label: desc.label }; },
    createComputePipeline(desc) { return { label: desc.label }; },
    createRenderPipeline(desc) { return { label: desc.label }; },
    createCommandEncoder(desc) {
      return {
        label: desc?.label,
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(x, y = 1, z = 1) { computeDispatches.push({ x, y, z }); },
            end() {},
          };
        },
        finish() { return {}; },
      };
    },
    queue: {
      writeBuffer(buffer, dstOffset, src, srcOffset = 0, byteLength) {
        const len = byteLength ?? (src.byteLength - srcOffset);
        const bytes = new Uint8Array(
          src instanceof ArrayBuffer ? src : src.buffer,
          (src instanceof ArrayBuffer ? 0 : src.byteOffset) + srcOffset,
          len,
        );
        buffer.data.set(bytes, dstOffset);
        writtenBuffers.push({ label: buffer.label, dstOffset, byteLength: len });
      },
      submit() {},
    },
  };
  return { device, buffers, writtenBuffers, computeDispatches };
}

function makeSeries(barCount) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  const bars = [];
  for (let i = 0; i < barCount; i++) {
    const cells = new Map([
      [100, { priceBin: 100, buyVol: 10 + i, sellVol: 5, count: 2, buyCount: 1, sellCount: 1 }],
      [101, { priceBin: 101, buyVol: 3, sellVol: 20 + (i % 7), count: 2, buyCount: 1, sellCount: 1 }],
    ]);
    bars.push({
      startTime: T0 + i * 60_000,
      open: 100,
      high: 102,
      low: 99,
      close: 101,
      volume: 38 + i,
      delta: 0,
      count: 4,
      cells,
      hasRef: true,
      cellRevision: 1,
    });
  }
  series.loadBars(bars);
  return series;
}

function makeScene(series, lodMode, { areaHeight = 1024, areaWidth = 512, colWidth = 2 } = {}) {
  return {
    series,
    view: {
      area: { left: 0, top: 0, width: areaWidth, height: areaHeight },
      offsetX: 0,
      colWidth,
      priceTop: 105,
      pricePerPx: 0.1,
      candleWidth: 1,
    },
    lodMode,
    drawCandles: true,
    drawFootprint: true,
    drawHeat: true,
    drawPoc: true,
    candleStyle: "strip",
  };
}

function sumWritten(writes, label) {
  return writes.filter((w) => w.label === label).reduce((s, w) => s + w.byteLength, 0);
}

test("#619: 256 vs 257 visible bar merged-cells boundary keeps 0 redundant upload on repeat failure and preserves compute on recovery", () => {
  const series256 = makeSeries(256);
  const series257 = makeSeries(257);

  // 256 bars * 1024 height * 16 B = 4,194,304 B (exact 4 MiB limit)
  // offsetX=0, areaWidth=510, colWidth=2 => visibleFrom=0, visibleTo=Math.min(256, ceil(510/2)+1)=256
  assert.equal(256 * 1024 * 16, MERGED_ROW_BUFFER_MAX_BYTES);

  const mockLimit = makeFakeDevice();
  const pipeLimit = new WebGpuNativeScenePipeline(mockLimit.device, "rgba8unorm");
  const ok256 = pipeLimit.prepareFrame(makeScene(series256, "merged-cells", { areaWidth: 510, areaHeight: 1024, colWidth: 2 }), 510, 1024);
  assert.equal(ok256.ok, true);
  assert.equal(ok256.mergedVisibleBars, 256);
  pipeLimit.dispose();

  // 257 visible bars at height 1024 exceeds 4 MiB cap
  const mock = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");

  const fail1 = pipeline.prepareFrame(makeScene(series257, "merged-cells", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(fail1.ok, false);
  assert.equal(pipeline.needsComputeDispatch(), false);
  assert.equal(sumWritten(mock.writtenBuffers, "NativeSceneBarStorage"), 0, "failed budget frame must upload 0 bar bytes");
  assert.equal(sumWritten(mock.writtenBuffers, "NativeSceneCellStorage"), 0, "failed budget frame must upload 0 cell bytes");

  // Repeated failing view must not re-upload any storage bytes
  mock.writtenBuffers.length = 0;
  const fail2 = pipeline.prepareFrame(makeScene(series257, "merged-cells", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(fail2.ok, false);
  assert.equal(sumWritten(mock.writtenBuffers, "NativeSceneBarStorage"), 0);
  assert.equal(sumWritten(mock.writtenBuffers, "NativeSceneCellStorage"), 0);

  // Recovering to standard mode uploads data and dispatches compute stats cleanly
  mock.writtenBuffers.length = 0;
  const okStd = pipeline.prepareFrame(makeScene(series257, "standard", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(okStd.ok, true);
  assert.equal(pipeline.needsComputeDispatch(), true, "compute dispatch must run after recovery from failed budget");

  const enc = mock.device.createCommandEncoder();
  pipeline.recordComputePass(enc);
  assert.equal(mock.computeDispatches.length, 1);

  const computeUniform = mock.buffers.find((b) => b.label === "NativeSceneComputeUniform");
  const cu32 = new Uint32Array(computeUniform.data.buffer);
  assert.equal(cu32[0], 0);
  assert.equal(cu32[1], 257);

  // Compare bar and cell storage contents against a fresh pipeline initialized directly in standard mode
  const freshMock = makeFakeDevice();
  const freshPipeline = new WebGpuNativeScenePipeline(freshMock.device, "rgba8unorm");
  const freshStd = freshPipeline.prepareFrame(makeScene(series257, "standard", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(freshStd.ok, true);

  const barBufRecovered = mock.buffers.find((b) => b.label === "NativeSceneBarStorage" && !b.destroyed);
  const barBufFresh = freshMock.buffers.find((b) => b.label === "NativeSceneBarStorage" && !b.destroyed);
  assert.deepEqual(
    barBufRecovered.data.subarray(0, 257 * BAR_RECORD_BYTES),
    barBufFresh.data.subarray(0, 257 * BAR_RECORD_BYTES),
  );

  const cellBufRecovered = mock.buffers.find((b) => b.label === "NativeSceneCellStorage" && !b.destroyed);
  const cellBufFresh = freshMock.buffers.find((b) => b.label === "NativeSceneCellStorage" && !b.destroyed);
  assert.deepEqual(
    cellBufRecovered.data.subarray(0, 257 * 2 * CELL_RECORD_BYTES),
    cellBufFresh.data.subarray(0, 257 * 2 * CELL_RECORD_BYTES),
  );

  // Unchanged subsequent successful frame must NOT re-run compute
  const okStd2 = pipeline.prepareFrame(makeScene(series257, "standard", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(okStd2.ok, true);
  assert.equal(pipeline.needsComputeDispatch(), false);

  freshPipeline.dispose();
  pipeline.dispose();
});

test("#619: pending compute survives failed budget frame even after an earlier sync in the same series lifecycle", () => {
  const series = makeSeries(256);
  const mock = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");

  assert.equal(pipeline.prepareFrame(makeScene(series, "standard", { areaWidth: 510, areaHeight: 1024, colWidth: 2 }), 510, 1024).ok, true);

  // Add a 257th bar while attempting merged-cells that fails the 4 MiB budget
  const last = series.at(series.length - 1);
  series.upsertBar({
    startTime: last.startTime + 60_000,
    open: 100,
    high: 105,
    low: 99,
    close: 104,
    volume: 50,
    delta: 10,
    count: 2,
    cells: new Map([
      [102, { priceBin: 102, buyVol: 40, sellVol: 10, count: 2, buyCount: 1, sellCount: 1 }],
    ]),
    hasRef: true,
    cellRevision: 1,
  });

  mock.writtenBuffers.length = 0;
  const failed = pipeline.prepareFrame(makeScene(series, "merged-cells", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(failed.ok, false);
  assert.equal(sumWritten(mock.writtenBuffers, "NativeSceneBarStorage"), 0);
  assert.equal(sumWritten(mock.writtenBuffers, "NativeSceneCellStorage"), 0);

  // Switching back to standard picks up the pending 257th bar and runs compute on it
  const recovered = pipeline.prepareFrame(makeScene(series, "standard", { areaWidth: 512, areaHeight: 1024, colWidth: 2 }), 512, 1024);
  assert.equal(recovered.ok, true);
  assert.equal(pipeline.needsComputeDispatch(), true);
  const computeUniform = mock.buffers.find((b) => b.label === "NativeSceneComputeUniform");
  const cu32 = new Uint32Array(computeUniform.data.buffer);
  assert.equal(cu32[0], 255);
  assert.equal(cu32[1], 2);

  pipeline.dispose();
});
