import test from "node:test";
import assert from "node:assert/strict";

import {
  BAR_RECORD_BYTES,
  CELL_RECORD_BYTES,
  COMPUTE_STATS_WGSL,
  MAX_COMPUTE_WORKGROUPS_PER_DIM,
  WebGpuNativeScenePipeline,
  computeWorkgroupGrid,
} from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

const T0 = Date.UTC(2024, 0, 1);
const MARKET = "BINANCE_FUTURES:btcusdt";

function makeFakeNativeWebGpuDevice(format = "rgba8unorm") {
  const buffers = [];
  const writtenBuffers = [];
  const device = {
    format,
    features: new Set(),
    limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    addEventListener() {},
    removeEventListener() {},
    createShaderModule(desc) { return { label: desc.label, code: desc.code }; },
    createBuffer(desc) {
      const data = new Uint8Array(desc.size);
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        data,
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      buffers.push(buf);
      return buf;
    },
    createQuerySet(desc) { return { label: desc.label, destroy() {} }; },
    createBindGroupLayout(desc) { return { label: desc.label, entries: desc.entries }; },
    createBindGroup(desc) { return { label: desc.label, entries: desc.entries }; },
    createPipelineLayout(desc) { return { label: desc.label }; },
    createComputePipeline(desc) { return { label: desc.label }; },
    createRenderPipeline(desc) { return { label: desc.label }; },
    createTexture(desc) { return { label: desc?.label, format: desc?.format, size: desc?.size, createView() { return {}; }, destroy() {} }; },
    queue: {
      writeTexture() {},
      writeBuffer(buffer, dstOffset, src, srcOffset = 0, byteLength = src.byteLength) {
        const bytes = new Uint8Array(
          src instanceof ArrayBuffer ? src : src.buffer,
          (src instanceof ArrayBuffer ? 0 : src.byteOffset) + srcOffset,
          byteLength,
        );
        buffer.data.set(bytes, dstOffset);
        writtenBuffers.push({ label: buffer.label, dstOffset, byteLength });
      },
      submit() {},
    },
    _buffers: buffers,
    _writtenBuffers: writtenBuffers,
  };
  return device;
}

function makeScene(series, drawFootprint) {
  return {
    series,
    view: {
      area: { left: 0, top: 0, width: 400, height: 200 },
      offsetX: 10,
      colWidth: 40,
      priceTop: 150,
      pricePerPx: 0.5,
      candleWidth: 12,
    },
    lodMode: "standard",
    drawCandles: true,
    drawFootprint,
    drawHeat: drawFootprint,
    drawPoc: false,
    candleStyle: drawFootprint ? "strip" : "full",
  };
}

function makeDenseSeries(cellCount = 20) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1, referenceMarket: MARKET });
  const cells = new Map();
  for (let i = 0; i < cellCount; i++) {
    const priceBin = 100 + i;
    cells.set(priceBin, { priceBin, buyVol: 10, sellVol: 5, count: 2, buyCount: 1, sellCount: 1 });
  }
  series.loadBars([{
    startTime: T0,
    open: 100,
    high: 100 + cellCount,
    low: 100,
    close: 105,
    volume: cellCount * 15,
    delta: cellCount * 5,
    count: cellCount * 2,
    cells,
    hasRef: true,
    cellRevision: 1,
  }]);
  return series;
}

function sumBytesForLabel(writes, label) {
  return writes.filter((w) => w.label === label).reduce((sum, w) => sum + w.byteLength, 0);
}

test("#322: candlestick mode uploads 0 B to cellBuffer and syncs fully when switched to footprint", () => {
  const series = makeDenseSeries(50);
  const device = makeFakeNativeWebGpuDevice();
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");

  // Initial candlestick frame
  pipeline.prepareFrame(makeScene(series, false), 400, 200);
  assert.equal(sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage"), 0);
  assert.equal(sumBytesForLabel(device._writtenBuffers, "NativeSceneBarStorage"), BAR_RECORD_BYTES);

  // Live trade on open candle while still in candlestick mode -> still 0 B cellBuffer upload
  device._writtenBuffers.length = 0;
  series.addTrade({
    time: T0 + 10_000,
    price: 110,
    qty: 5,
    isBuy: true,
    liquidation: false,
    market: MARKET,
    source: "live",
  });
  pipeline.prepareFrame(makeScene(series, false), 400, 200);
  assert.equal(sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage"), 0);

  // Bar rollover in candlestick mode -> still 0 B cellBuffer upload
  device._writtenBuffers.length = 0;
  series.addTrade({
    time: T0 + 65_000,
    price: 112,
    qty: 3,
    isBuy: false,
    liquidation: false,
    market: MARKET,
    source: "live",
  });
  pipeline.prepareFrame(makeScene(series, false), 400, 200);
  assert.equal(sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage"), 0);

  // Switch to footprint mode -> first frame must upload all cells
  device._writtenBuffers.length = 0;
  pipeline.prepareFrame(makeScene(series, true), 400, 200);
  const uploadedCellsBytes = sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage");
  assert.equal(uploadedCellsBytes, 51 * CELL_RECORD_BYTES);

  pipeline.dispose();
});

test("#322: single existing level update in footprint mode uploads only 16 B instead of full bar cells", () => {
  const series = makeDenseSeries(200);
  const device = makeFakeNativeWebGpuDevice();
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");

  // Initial full footprint sync
  pipeline.prepareFrame(makeScene(series, true), 400, 200);
  device._writtenBuffers.length = 0;

  // Trade at existing bin 105 (index 5 in sorted order), same close=105 -> OHLC unchanged
  series.addTrade({
    time: T0 + 15_000,
    price: 105,
    qty: 25,
    isBuy: true,
    liquidation: false,
    market: MARKET,
    source: "live",
  });
  pipeline.prepareFrame(makeScene(series, true), 400, 200);

  const cellWrites = device._writtenBuffers.filter((w) => w.label === "NativeSceneCellStorage");
  const barWrites = device._writtenBuffers.filter((w) => w.label === "NativeSceneBarStorage");
  assert.equal(cellWrites.length, 1, "only the mutated cell record should be written");
  assert.equal(cellWrites[0].byteLength, CELL_RECORD_BYTES);
  assert.equal(cellWrites[0].dstOffset, 5 * CELL_RECORD_BYTES);
  assert.equal(barWrites.length, 0, "barBuffer should not be rewritten when OHLC is unchanged");

  // Adding a brand-new price bin (350) triggers full tail cell sync cleanly
  device._writtenBuffers.length = 0;
  series.addTrade({
    time: T0 + 20_000,
    price: 350,
    qty: 10,
    isBuy: true,
    liquidation: false,
    market: MARKET,
    source: "live",
  });
  pipeline.prepareFrame(makeScene(series, true), 400, 200);
  assert.equal(sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage"), 201 * CELL_RECORD_BYTES);

  pipeline.dispose();
});

test("#408: canPatchInPlace coalesces contiguous dirty cells into one writeBuffer per run", () => {
  const series = makeDenseSeries(20);
  const device = makeFakeNativeWebGpuDevice();
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");

  // Initial full sync (prices 100..119)
  pipeline.prepareFrame(makeScene(series, true), 400, 200);
  device._writtenBuffers.length = 0;

  // Mutate contiguous price bins 102, 103, 104 (indices 2..4) and non-contiguous bin 112 (index 12),
  // leaving bar OHLC unchanged (high=120, low=100, close=105).
  for (const price of [102, 103, 104, 112]) {
    series.addTrade({
      time: T0 + 15_000,
      price,
      qty: 5,
      isBuy: true,
      liquidation: false,
      market: MARKET,
      source: "live",
    });
  }
  pipeline.prepareFrame(makeScene(series, true), 400, 200);

  const cellWrites = device._writtenBuffers.filter((w) => w.label === "NativeSceneCellStorage");
  assert.equal(cellWrites.length, 2, "3 contiguous cells + 1 isolated cell should flush in 2 writeBuffer calls");
  assert.equal(cellWrites[0].dstOffset, 2 * CELL_RECORD_BYTES);
  assert.equal(cellWrites[0].byteLength, 3 * CELL_RECORD_BYTES);
  assert.equal(cellWrites[1].dstOffset, 12 * CELL_RECORD_BYTES);
  assert.equal(cellWrites[1].byteLength, CELL_RECORD_BYTES);

  pipeline.dispose();
});

test("#813: candle-only LOD tail OHLC update preserves GPU maxVol/pocBinRel and zooming back recomputes dirty tail cells", () => {
  const series = makeDenseSeries(10);
  const device = makeFakeNativeWebGpuDevice();
  const pipeline = new WebGpuNativeScenePipeline(device, "rgba8unorm");

  // Initial footprint frame syncs bars and cells.
  pipeline.prepareFrame(makeScene(series, true), 400, 200);
  const barBuffer = device._buffers.find((b) => b.label === "NativeSceneBarStorage");
  assert.ok(barBuffer);
  const barView = new DataView(barBuffer.data.buffer, barBuffer.data.byteOffset, barBuffer.data.byteLength);

  // Simulate GPU compute populating maxVol/pocBinRel for bar 0.
  const expectedMaxVol = 42.5;
  const expectedPocBinRel = 7;
  const origCellOffset = barView.getUint32(24, true);
  const origCellCount = barView.getUint32(28, true);
  barView.setFloat32(16, expectedMaxVol, true);
  barView.setFloat32(20, expectedPocBinRel, true);

  // Switch to candle-only LOD and update only tail OHLC.
  device._writtenBuffers.length = 0;
  const bar0 = series.at(0);
  bar0.close = 108;
  series.revisionValue += 1;
  pipeline.prepareFrame(makeScene(series, false), 400, 200);

  const ohlcWrites = device._writtenBuffers.filter((w) => w.label === "NativeSceneBarStorage");
  assert.equal(ohlcWrites.length, 1);
  assert.equal(ohlcWrites[0].byteLength, 16, "only OHLC bytes should be written while cells are synced");
  assert.equal(barView.getFloat32(16, true), expectedMaxVol, "maxVol must be preserved across candle-only OHLC update");
  assert.equal(barView.getFloat32(20, true), expectedPocBinRel, "pocBinRel must be preserved across candle-only OHLC update");
  assert.equal(barView.getUint32(24, true), origCellOffset, "cellOffset must be preserved");
  assert.equal(barView.getUint32(28, true), origCellCount, "cellCount must be preserved");

  // Trade changing both OHLC and cell contents while still in candle-only LOD marks tailCellsDirty.
  device._writtenBuffers.length = 0;
  series.addTrade({
    time: T0 + 20_000,
    price: 109,
    qty: 100,
    isBuy: true,
    liquidation: false,
    market: MARKET,
    source: "live",
  });
  pipeline.prepareFrame(makeScene(series, false), 400, 200);
  assert.equal(sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage"), 0);
  assert.equal(barView.getFloat32(16, true), expectedMaxVol, "maxVol stays intact until footprint recompute");

  // Zooming back into footprint LOD must re-upload tail cells and request compute dispatch.
  device._writtenBuffers.length = 0;
  pipeline.prepareFrame(makeScene(series, true), 400, 200);
  assert.ok(sumBytesForLabel(device._writtenBuffers, "NativeSceneCellStorage") > 0, "tail cells must re-upload on return to footprint LOD");
  assert.equal(pipeline.needsComputeDispatch(), true, "compute pass must run to refresh maxVol/pocBinRel");

  pipeline.dispose();
});

test("#813: computeWorkgroupGrid splits dispatches above 4,194,240 items into a 2D grid within 65535 per dimension", () => {
  assert.deepEqual(computeWorkgroupGrid(0), { x: 0, y: 0 });
  assert.deepEqual(computeWorkgroupGrid(4_194_240), { x: MAX_COMPUTE_WORKGROUPS_PER_DIM, y: 1 });

  for (const count of [4_194_241, 4_200_000, 5_000_000, 10_000_000]) {
    const grid = computeWorkgroupGrid(count, 64);
    assert.ok(grid.x >= 1 && grid.x <= MAX_COMPUTE_WORKGROUPS_PER_DIM, `x=${grid.x} out of bounds for count=${count}`);
    assert.ok(grid.y >= 2 && grid.y <= MAX_COMPUTE_WORKGROUPS_PER_DIM, `y=${grid.y} out of bounds for count=${count}`);
    assert.ok(grid.x * grid.y * 64 >= count, `grid ${grid.x}x${grid.y}x64 too small for count=${count}`);
  }

  assert.match(COMPUTE_STATS_WGSL, /@builtin\(num_workgroups\)/);
  assert.match(COMPUTE_STATS_WGSL, /gid\.y \* \(nwg\.x \* 64u\) \+ gid\.x/);
});
