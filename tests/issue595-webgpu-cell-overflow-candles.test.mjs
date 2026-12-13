import test from "node:test";
import assert from "node:assert/strict";

import { WebGpuNativeScenePipeline } from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

const T0 = Date.UTC(2025, 0, 1);

function makeFakeDevice(maxBufferSize = 4096) {
  const buffers = [];
  const writtenBuffers = [];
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
  return { device, buffers, writtenBuffers };
}

function makeBars(barCount, cellsPerBar) {
  const bars = [];
  for (let i = 0; i < barCount; i++) {
    const cells = new Map();
    for (let c = 0; c < cellsPerBar; c++) {
      const bin = 100 + c;
      cells.set(bin, { priceBin: bin, buyVol: 5, sellVol: 4, count: 2, buyCount: 1, sellCount: 1 });
    }
    bars.push({
      startTime: T0 + i * 60_000,
      open: 100,
      high: Math.max(102, 100 + cellsPerBar),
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
  return bars;
}

function makeScene(series, drawFootprint) {
  return {
    series,
    view: {
      area: { left: 0, top: 0, width: 800, height: 400 },
      offsetX: 0,
      colWidth: 16,
      priceTop: 140,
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

test("#595: cell capacity overflow does not block candle rendering on same series and avoids repeated scans", () => {
  // maxBufferSize = 4096 B -> fits 128 bars (32 B each) or 256 cells (16 B each)
  const { device, writtenBuffers } = makeFakeDevice(4096);
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");

  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  // 20 bars * 20 cells = 400 cells (> 256 limit), 20 bars (<= 128 bar limit)
  series.loadBars(makeBars(20, 20));

  // 1. Candle mode works natively
  const candle1 = pipeline.prepareFrame(makeScene(series, false), 800, 400);
  assert.equal(candle1.ok, true);
  assert.equal(candle1.visibleTo, 20);

  // 2. Switching to footprint overflows cell capacity -> ok: false
  const fpFail1 = pipeline.prepareFrame(makeScene(series, true), 800, 400);
  assert.equal(fpFail1.ok, false);

  // 3. Switching back to candle mode on the SAME series keeps native candle working
  const candle2 = pipeline.prepareFrame(makeScene(series, false), 800, 400);
  assert.equal(candle2.ok, true);
  assert.equal(candle2.visibleTo, 20);

  // 4. Live trade in candle mode stays native even while footprint is overflowed
  const tailTime = series.at(series.length - 1).startTime;
  series.upsertBar({
    startTime: tailTime,
    open: 100,
    high: 125,
    low: 99,
    close: 122,
    volume: 200,
    delta: 10,
    count: 10,
    cells: makeBars(1, 20)[0].cells,
    hasRef: true,
    cellRevision: 2,
  });
  const candle3 = pipeline.prepareFrame(makeScene(series, false), 800, 400);
  assert.equal(candle3.ok, true);

  // 5. Persistent footprint overflow does O(1) calls on repeat frames (no full scan)
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, false);

  const origAt = series.at.bind(series);
  let atCalls = 0;
  series.at = (idx) => {
    atCalls++;
    return origAt(idx);
  };
  writtenBuffers.length = 0;
  for (let frame = 0; frame < 5; frame++) {
    assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, false);
  }
  series.at = origAt;
  assert.ok(atCalls <= 5, `persistent cell overflow must not full-scan series (atCalls=${atCalls})`);
  assert.equal(writtenBuffers.length, 0);

  // 6. Reducing cells below 256 via replaceRange recovers footprint mode cleanly
  series.replaceRange(T0, T0 + 20 * 60_000, makeBars(20, 10)); // 200 cells <= 256 limit
  const fpRecovered = pipeline.prepareFrame(makeScene(series, true), 800, 400);
  assert.equal(fpRecovered.ok, true);
  assert.equal(fpRecovered.visibleCellCount, 200);

  pipeline.dispose();
});

test("#595: bar capacity overflow still blocks both candle and footprint until bar count shrinks", () => {
  // maxBufferSize = 1024 B -> fits 32 bars, 64 cells
  const { device } = makeFakeDevice(1024);
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  series.loadBars(makeBars(40, 1)); // 40 bars > 32 limit

  assert.equal(pipeline.prepareFrame(makeScene(series, false), 800, 400).ok, false);
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, false);

  series.replaceRange(T0, T0 + 40 * 60_000, makeBars(16, 1));
  assert.equal(pipeline.prepareFrame(makeScene(series, false), 800, 400).ok, true);
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);

  pipeline.dispose();
});
