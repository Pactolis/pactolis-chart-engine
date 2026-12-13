import test from "node:test";
import assert from "node:assert/strict";

import {
  BAR_RECORD_BYTES,
  BAR_RECORD_WORDS,
  CELL_RECORD_BYTES,
  CELL_RECORD_WORDS,
  WebGpuNativeScenePipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";
import { FootprintSeries, MAX_SERIES_BARS } from "../dist/core/model/footprint.js";

const T0 = Date.UTC(2025, 0, 1);

function makeFakeDevice() {
  const buffers = [];
  const writtenBuffers = [];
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
    createCommandEncoder() {
      return {
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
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
  return { device, buffers, writtenBuffers };
}

function makeBar(index, cellsPerBar = 1) {
  const open = 100 + (index % 50) * 0.5;
  const cells = new Map();
  for (let c = 0; c < cellsPerBar; c++) {
    const bin = open + c * 0.25;
    cells.set(bin, { priceBin: bin, buyVol: 10 + (index % 5), sellVol: 4 + c, count: 2, buyCount: 1, sellCount: 1 });
  }
  return {
    startTime: T0 + index * 60_000,
    open,
    high: open + 1,
    low: open - 0.5,
    close: open + 0.5,
    volume: 14 * cellsPerBar,
    delta: 6 * cellsPerBar,
    count: 2 * cellsPerBar,
    cells,
    hasRef: true,
    cellRevision: 1,
  };
}

function makeLoadedSeries(count, cellsPerBar = 1) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 0.25 });
  const bars = new Array(count);
  for (let i = 0; i < count; i++) {
    bars[i] = makeBar(i, cellsPerBar);
  }
  series.loadBars(bars);
  return series;
}

function makeScene(series, drawFootprint = true, offsetX = 0) {
  return {
    series,
    view: {
      area: { left: 10, top: 20, width: 800, height: 400 },
      offsetX,
      colWidth: 12,
      priceTop: 150,
      pricePerPx: 0.2,
      candleWidth: 6,
    },
    lodMode: "standard",
    drawCandles: true,
    drawFootprint,
    drawHeat: drawFootprint,
    drawPoc: drawFootprint,
    candleStyle: drawFootprint ? "strip" : "full",
  };
}

function sumBytes(writes, label) {
  return writes.filter((w) => w.label === label).reduce((s, w) => s + w.byteLength, 0);
}

function activeBuf(buffers, label) {
  return buffers.find((b) => b.label === label && !b.destroyed);
}

test("#621: single-bar append performs O(1) series reads independent of history length (1k / 10k / 50k)", () => {
  const counts = [1_000, 10_000, 50_000];
  const atCallsPerAppend = [];

  for (const count of counts) {
    const mock = makeFakeDevice();
    const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");
    const series = makeLoadedSeries(count, 1);

    assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
    mock.writtenBuffers.length = 0;

    // Warm one below MAX_SERIES_BARS or exact boundary: count === 50_000 also exercises eviction
    const origAt = series.at.bind(series);
    let atCalls = 0;
    series.at = (idx) => {
      atCalls++;
      return origAt(idx);
    };

    const nextBar = makeBar(count, 1);
    series.upsertBar(nextBar);
    const prep = pipeline.prepareFrame(makeScene(series, true), 800, 400);
    series.at = origAt;

    assert.equal(prep.ok, true);
    assert.ok(atCalls <= 8, `series.at calls (${atCalls}) must be O(1) for count=${count}`);
    assert.equal(
      sumBytes(mock.writtenBuffers, "NativeSceneBarStorage"),
      2 * BAR_RECORD_BYTES,
      `only 64 B (prev tail + new tail) must upload to barBuffer for count=${count}`,
    );
    assert.equal(
      sumBytes(mock.writtenBuffers, "NativeSceneCellStorage"),
      2 * CELL_RECORD_BYTES,
      `only prev tail + new tail cells must upload to cellBuffer for count=${count}`,
    );

    atCallsPerAppend.push(atCalls);
    pipeline.dispose();
  }

  assert.equal(atCallsPerAppend[0], atCallsPerAppend[1]);
  assert.equal(atCallsPerAppend[1], atCallsPerAppend[2]);
});

test("#621: 50,000-bar sliding window uploads 64 B on head eviction and matches fresh pipeline outputs exactly", () => {
  const mock = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");
  const series = makeLoadedSeries(MAX_SERIES_BARS, 1);

  const visibleStart = MAX_SERIES_BARS - 40;
  const panOffsetX = -(visibleStart * 12);

  assert.equal(pipeline.prepareFrame(makeScene(series, false, panOffsetX), 800, 400).ok, true);

  // Evict 10 bars via tail appends (0..9 evicted)
  for (let k = 0; k < 10; k++) {
    mock.writtenBuffers.length = 0;
    series.upsertBar(makeBar(MAX_SERIES_BARS + k, 1));
    const prep = pipeline.prepareFrame(makeScene(series, false, panOffsetX), 800, 400);
    assert.equal(prep.ok, true);
    assert.equal(prep.visibleFrom, visibleStart);
    assert.equal(prep.visibleTo, MAX_SERIES_BARS);
    assert.equal(
      sumBytes(mock.writtenBuffers, "NativeSceneBarStorage"),
      2 * BAR_RECORD_BYTES,
      "eviction step in 50k candle mode must write only 64 B instead of 1.6 MB",
    );
  }

  // Fresh reference pipeline on the exact same post-eviction 50k series
  const freshMock = makeFakeDevice();
  const freshPipeline = new WebGpuNativeScenePipeline(freshMock.device, "rgba8unorm");
  const freshPrep = freshPipeline.prepareFrame(makeScene(series, false, panOffsetX), 800, 400);
  const slidingPrep = pipeline.prepareFrame(makeScene(series, false, panOffsetX), 800, 400);
  assert.equal(freshPrep.ok, true);
  assert.equal(slidingPrep.ok, true);

  // Compare ViewUniform screen projection: area.x + offsetX + visibleFrom * colWidth must match identically
  const viewBufSlide = activeBuf(mock.buffers, "NativeSceneViewUniform");
  const viewBufFresh = activeBuf(freshMock.buffers, "NativeSceneViewUniform");
  const vfSlide = new Float32Array(viewBufSlide.data.buffer);
  const vuSlide = new Uint32Array(viewBufSlide.data.buffer);
  const vfFresh = new Float32Array(viewBufFresh.data.buffer);
  const vuFresh = new Uint32Array(viewBufFresh.data.buffer);

  const screenXSlide = vfSlide[4] + vfSlide[8] + vuSlide[2] * vfSlide[9];
  const screenXFresh = vfFresh[4] + vfFresh[8] + vuFresh[2] * vfFresh[9];
  assert.ok(Math.abs(screenXSlide - screenXFresh) < 1e-4, "screen X origin at visibleFrom must match fresh pipeline");

  // Compare bar OHLC records (adjusting for origin shift between first bars)
  const originDelta = pipeline.priceOrigin - freshPipeline.priceOrigin;
  const barBufSlide = new Float32Array(activeBuf(mock.buffers, "NativeSceneBarStorage").data.buffer);
  const barBufFresh = new Float32Array(activeBuf(freshMock.buffers, "NativeSceneBarStorage").data.buffer);
  const baseOffset = 10;
  for (let i = visibleStart; i < MAX_SERIES_BARS; i++) {
    const sWord = (baseOffset + i) * BAR_RECORD_WORDS;
    const fWord = i * BAR_RECORD_WORDS;
    for (let j = 0; j < 4; j++) {
      assert.ok(
        Math.abs((barBufSlide[sWord + j] + originDelta) - barBufFresh[fWord + j]) < 1e-4,
        `OHLC word ${j} at logical bar ${i} must match fresh pipeline`,
      );
    }
  }

  freshPipeline.dispose();
  pipeline.dispose();
});

test("#621: footprint mode computes identical POC input cells after eviction and safely compacts when offset exceeds barCapacity", () => {
  const mock = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");
  const series = makeLoadedSeries(MAX_SERIES_BARS, 2);

  assert.equal(pipeline.prepareFrame(makeScene(series, true, -(MAX_SERIES_BARS - 20) * 12), 800, 400).ok, true);

  // Evict 3 bars in footprint mode -> incremental sliding window updates computeDirtyStart with physical barBaseOffset
  for (let k = 0; k < 3; k++) {
    series.upsertBar(makeBar(MAX_SERIES_BARS + k, 2));
    const prep = pipeline.prepareFrame(makeScene(series, true, -(MAX_SERIES_BARS - 20) * 12), 800, 400);
    assert.equal(prep.ok, true);
    assert.equal(pipeline.needsComputeDispatch(), true);
  }

  const computeBuf = activeBuf(mock.buffers, "NativeSceneComputeUniform");
  const cu32 = new Uint32Array(computeBuf.data.buffer);
  assert.equal(cu32[0], 3 + MAX_SERIES_BARS - 2, "compute dirtyStart points to physical bar slot");
  assert.equal(cu32[1], 2);

  // Verify cell records point to physical barIndex matching bar slot
  const cellBufF32 = new Float32Array(activeBuf(mock.buffers, "NativeSceneCellStorage").data.buffer);
  const cellBufU32 = new Uint32Array(activeBuf(mock.buffers, "NativeSceneCellStorage").data.buffer);
  const prepLast = pipeline.prepareFrame(makeScene(series, true, -(MAX_SERIES_BARS - 1) * 12), 800, 400);
  const cellOffsetWords = prepLast.visibleCellOffset * CELL_RECORD_WORDS;
  assert.equal(cellBufU32[cellOffsetWords], 3 + MAX_SERIES_BARS - 1);
  assert.ok(Number.isFinite(cellBufF32[cellOffsetWords + 1]));

  // Exhaust remaining spare slots in 65,536 barCapacity (50,000 + 3 + 15,534 > 65,536) -> triggers clean full compaction
  for (let k = 3; k <= 15_536; k++) {
    series.upsertBar(makeBar(MAX_SERIES_BARS + k, 2));
  }
  const prepCompacted = pipeline.prepareFrame(makeScene(series, true, -(MAX_SERIES_BARS - 20) * 12), 800, 400);
  assert.equal(prepCompacted.ok, true);
  assert.equal(cu32[0], 0, "compaction resets barBaseOffset to 0 and runs compute from 0");
  assert.equal(cu32[1], MAX_SERIES_BARS);

  pipeline.dispose();
});

test("#621: historical edits, repairs, replaceRange, and series switches fall back to full rebuild safely", () => {
  const mock = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");
  const series = makeLoadedSeries(100, 1);

  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  const computeBuf = activeBuf(mock.buffers, "NativeSceneComputeUniform");
  const cu32 = new Uint32Array(computeBuf.data.buffer);

  // 1. reassertOHLC on an earlier bar -> full rebuild
  series.reassertOHLC(T0 + 10 * 60_000, 111, 115, 98, { preferIncomingClose: true, close: 112 });
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  assert.equal(cu32[0], 0);
  assert.equal(cu32[1], 100);

  // 2. Historical upsertBar + tail append together -> full rebuild (not O(1) append)
  series.upsertBars([makeBar(5, 1), makeBar(100, 1)]);
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  assert.equal(cu32[0], 0);
  assert.equal(cu32[1], 101);

  // 3. replaceRange on middle bars -> full rebuild
  series.replaceRange(T0 + 20 * 60_000, T0 + 22 * 60_000, [makeBar(20, 2), makeBar(21, 2)]);
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  assert.equal(cu32[0], 0);
  assert.equal(cu32[1], 101);

  // 4. Switching to another series -> full rebuild
  const other = makeLoadedSeries(50, 1);
  assert.equal(pipeline.prepareFrame(makeScene(other, true), 800, 400).ok, true);
  assert.equal(cu32[0], 0);
  assert.equal(cu32[1], 50);

  pipeline.dispose();
});

test("#621 rework: out-of-order late trade on previous tail after bar rollover stays O(1) incremental and matches fresh rebuild", () => {
  const mock = makeFakeDevice();
  const pipeline = new WebGpuNativeScenePipeline(mock.device, "rgba8unorm");
  const series = makeLoadedSeries(2000, 2);

  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  const initialCellCount = pipeline.syncedCounts.cells;

  const origAt = series.at.bind(series);
  let atCalls = 0;
  series.at = (idx) => {
    atCalls++;
    return origAt(idx);
  };

  mock.writtenBuffers.length = 0;

  // Bar T+1 opens (rollover), followed by an out-of-order trade landing on bar T (now tail - 1)
  series.addTrade({
    time: T0 + 2000 * 60_000 + 1_000,
    price: 101.25,
    qty: 4,
    isBuy: true,
    source: "live",
    id: "t-rollover-open",
  });
  series.addTrade({
    time: T0 + 1999 * 60_000 + 55_000,
    price: 100.75,
    qty: 7,
    isBuy: false,
    source: "live",
    id: "t-late-prev-tail",
  });

  const prep = pipeline.prepareFrame(makeScene(series, true), 800, 400);
  assert.equal(prep.ok, true);
  assert.ok(atCalls < 20, `expected O(1) series.at() reads on prev-tail late trade, got ${atCalls}`);

  const cellWrites = mock.writtenBuffers.filter((w) => w.label === "NativeSceneCellStorage");
  const totalCellWriteBytes = cellWrites.reduce((acc, w) => acc + w.byteLength, 0);
  assert.ok(totalCellWriteBytes < 20 * CELL_RECORD_BYTES, `expected O(1) cell write bytes, got ${totalCellWriteBytes}`);
  assert.equal(pipeline.syncedCounts.bars, 2001);
  assert.ok(pipeline.syncedCounts.cells >= initialCellCount);

  // Exact match against a fresh full rebuild
  const fresh = makeFakeDevice();
  const freshPipeline = new WebGpuNativeScenePipeline(fresh.device, "rgba8unorm");
  assert.equal(freshPipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  const barBufInc = new Uint8Array(activeBuf(mock.buffers, "NativeSceneBarStorage").data.buffer, 0, 2001 * BAR_RECORD_BYTES);
  const barBufFresh = new Uint8Array(activeBuf(fresh.buffers, "NativeSceneBarStorage").data.buffer, 0, 2001 * BAR_RECORD_BYTES);
  assert.deepEqual(barBufInc, barBufFresh);

  // Older bar (T-1) mutation still triggers safe full rebuild
  atCalls = 0;
  series.addTrade({
    time: T0 + 1998 * 60_000 + 30_000,
    price: 101.5,
    qty: 2,
    isBuy: true,
    source: "live",
    id: "t-older-bar",
  });
  assert.equal(pipeline.prepareFrame(makeScene(series, true), 800, 400).ok, true);
  assert.ok(atCalls >= 2000, "mutating bar T-1 must fall back to full rebuild");

  freshPipeline.dispose();
  pipeline.dispose();
});
