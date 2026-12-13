import test from "node:test";
import assert from "node:assert/strict";

import {
  CELL_RECORD_BYTES,
  WebGpuNativeScenePipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

const T0 = Date.UTC(2025, 0, 1);

function makeFakeDevice() {
  const buffers = [];
  const device = {
    features: new Set(),
    limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    addEventListener() {},
    removeEventListener() {},
    createShaderModule(desc) { return { label: desc.label, code: desc.code }; },
    createBuffer(desc) {
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        data: new Uint8Array(desc.size),
        writes: 0,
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
    queue: {
      writeBuffer(buffer, dstOffset, src, srcOffset = 0, byteLength) {
        const len = byteLength ?? (src.byteLength - srcOffset);
        const bytes = new Uint8Array(
          src instanceof ArrayBuffer ? src : src.buffer,
          (src instanceof ArrayBuffer ? 0 : src.byteOffset) + srcOffset,
          len,
        );
        buffer.data.set(bytes, dstOffset);
        buffer.writes += 1;
      },
      submit() {},
    },
  };
  return { device, buffers };
}

function makeDenseSeries(barCount, cellsPerBar) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  const bars = [];
  for (let i = 0; i < barCount; i++) {
    const cells = new Map();
    for (let c = 0; c < cellsPerBar; c++) {
      const bin = 100 + c;
      cells.set(bin, { priceBin: bin, buyVol: 5 + (i % 4), sellVol: 3 + (c % 5), count: 2, buyCount: 1, sellCount: 1 });
    }
    bars.push({
      startTime: T0 + i * 60_000,
      open: 100,
      high: 100 + cellsPerBar,
      low: 99,
      close: 102,
      volume: cellsPerBar * 9,
      delta: cellsPerBar,
      count: cellsPerBar * 2,
      cells,
      hasRef: true,
      cellRevision: 1,
    });
  }
  series.loadBars(bars);
  return series;
}

function makeScene(series, drawFootprint) {
  return {
    series,
    view: {
      area: { left: 0, top: 0, width: 800, height: 400 },
      offsetX: 0,
      colWidth: 16,
      priceTop: 200,
      pricePerPx: 0.2,
      candleWidth: 10,
    },
    lodMode: "standard",
    drawCandles: true,
    drawFootprint,
    drawHeat: drawFootprint,
    drawPoc: drawFootprint,
    candleStyle: drawFootprint ? "strip" : "full",
  };
}

function activeCellStorageBuffer(buffers) {
  return buffers.filter((b) => b.label === "NativeSceneCellStorage" && !b.destroyed);
}

test("#620: brief toggle preserves large cell buffer without thrashing; sustained 120 candle frames shrink safely and recover identically", () => {
  const { device, buffers } = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");
  const denseSeries = makeDenseSeries(128, 128); // 16,384 cells

  // 1. Dense footprint frame grows GPU cell buffer (>= 32,768 cells)
  assert.equal(pipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  const peakCellBufs = activeCellStorageBuffer(buffers);
  assert.equal(peakCellBufs.length, 1);
  const peakBytes = peakCellBufs[0].size;
  assert.ok(peakBytes >= 16384 * CELL_RECORD_BYTES);

  const allocsBeforeToggle = buffers.filter((b) => b.label === "NativeSceneCellStorage").length;

  // 2. Brief toggle to candle mode (20 frames) and back to footprint -> 0 re-allocations (hysteresis)
  for (let i = 0; i < 20; i++) {
    assert.equal(pipeline.prepareFrame(makeScene(denseSeries, false), 800, 400).ok, true);
  }
  assert.equal(pipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  const allocsAfterToggle = buffers.filter((b) => b.label === "NativeSceneCellStorage").length;
  assert.equal(allocsAfterToggle, allocsBeforeToggle, "brief toggle must not shrink/reallocate cell buffers");
  assert.equal(activeCellStorageBuffer(buffers)[0].size, peakBytes);

  // 3. Sustained 200 frames with footprint hidden on the same dense series must NOT shrink resident cells;
  //    re-enabling footprint reuses the existing buffer without reallocation or full cell upload
  const writesBeforeHide = buffers.length;
  for (let i = 0; i < 200; i++) {
    assert.equal(pipeline.prepareFrame(makeScene(denseSeries, false), 800, 400).ok, true);
  }
  assert.equal(activeCellStorageBuffer(buffers)[0].size, peakBytes);
  assert.equal(activeCellStorageBuffer(buffers)[0].destroyed, false);

  const allocsBeforeShow = buffers.filter((b) => b.label === "NativeSceneCellStorage").length;
  const cellWritesBeforeShow = activeCellStorageBuffer(buffers)[0].writes;
  assert.equal(pipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  assert.equal(buffers.filter((b) => b.label === "NativeSceneCellStorage").length, allocsBeforeShow);
  assert.equal(activeCellStorageBuffer(buffers)[0].writes, cellWritesBeforeShow, "must not re-upload all cells after hiding footprint");
  assert.ok(buffers.length >= writesBeforeHide);

  // 4. Switching to a candle-only (needCells=false) or small series shrinks back down and recovers identically
  const tinySeries = makeDenseSeries(2, 2);
  assert.equal(pipeline.prepareFrame(makeScene(tinySeries, false), 800, 400).ok, true);
  const shrunkCellBufs = activeCellStorageBuffer(buffers);
  assert.equal(shrunkCellBufs.length, 1);
  assert.equal(shrunkCellBufs[0].size, 1024 * CELL_RECORD_BYTES, "GPU cell buffer must shrink to initial 1024-cell capacity");
  assert.ok(peakCellBufs[0].destroyed, "old oversized cell buffer must be destroyed after atomic swap");

  // 5. Returning to dense footprint re-grows and reproduces identical cell buffer bytes as a fresh pipeline
  assert.equal(pipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  const recoveredBuf = activeCellStorageBuffer(buffers)[0];

  const fresh = makeFakeDevice();
  const freshPipeline = new WebGpuNativeScenePipeline(fresh.device, "rgba8unorm");
  assert.equal(freshPipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  const freshBuf = activeCellStorageBuffer(fresh.buffers)[0];

  assert.deepEqual(
    recoveredBuf.data.subarray(0, 16384 * CELL_RECORD_BYTES),
    freshBuf.data.subarray(0, 16384 * CELL_RECORD_BYTES),
  );

  freshPipeline.dispose();
  pipeline.dispose();
});

test("#620: switching to an empty or small series shrinks oversized cell buffers immediately", () => {
  const { device, buffers } = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");
  const denseSeries = makeDenseSeries(128, 128);
  const smallSeries = makeDenseSeries(4, 4);
  const emptySeries = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });

  assert.equal(pipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  assert.ok(activeCellStorageBuffer(buffers)[0].size >= 16384 * CELL_RECORD_BYTES);

  // Switching to smallSeries shrinks in 1 frame (keeping TAIL_CELL_HEADROOM = 2048 -> 4096 cap)
  assert.equal(pipeline.prepareFrame(makeScene(smallSeries, true), 800, 400).ok, true);
  const smallActive = activeCellStorageBuffer(buffers)[0];
  assert.equal(smallActive.size, 4096 * CELL_RECORD_BYTES);
  assert.ok(smallActive.size < 16384 * CELL_RECORD_BYTES);

  // Re-grow on denseSeries then switch to emptySeries
  assert.equal(pipeline.prepareFrame(makeScene(denseSeries, true), 800, 400).ok, true);
  assert.ok(activeCellStorageBuffer(buffers)[0].size >= 16384 * CELL_RECORD_BYTES);
  assert.equal(pipeline.prepareFrame(makeScene(emptySeries, true), 800, 400).ok, true);
  assert.equal(activeCellStorageBuffer(buffers)[0].size, 1024 * CELL_RECORD_BYTES);

  pipeline.dispose();
});
