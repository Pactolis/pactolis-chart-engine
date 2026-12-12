import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CHART_MEMORY_ESTIMATE_BYTES,
  CHART_MEMORY_RESOURCE_IDS,
  ChartMemoryPeakTracker,
  countFootprintSeries,
  estimateChartMemory,
} from "../dist/features/chart/chartMemoryDiagnostics.js";
import { IndicatorPrepareCache } from "../dist/features/indicators/prepareCache.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const B = CHART_MEMORY_ESTIMATE_BYTES;

function inputs(overrides = {}) {
  return {
    footprintBars: 10,
    footprintCells: 200,
    heatmap: { bars: 5, cells: 1000, estimatedBytes: 123_456 },
    heatmapRasterBytes: 640 * 360 * 4,
    heatmapGpuBytes: 2 * 1024 * 1024,
    indicators: { entries: 3, samples: 600 },
    drawings: { drawings: 4, points: 9 },
    ...overrides,
  };
}

function byId(resources) {
  return Object.fromEntries(resources.map((r) => [r.id, r]));
}

test("FE#1484 counters turn into per-resource byte estimates", () => {
  const estimates = estimateChartMemory(inputs());
  assert.deepEqual(estimates.map((r) => r.id), [...CHART_MEMORY_RESOURCE_IDS]);
  const r = byId(estimates);
  assert.equal(r["footprint-series"].bytes, 10 * B.footprintBar + 200 * B.footprintCell);
  assert.equal(r["footprint-series"].count, 210);
  assert.equal(r["heatmap-cells"].bytes, 123_456);
  assert.equal(r["heatmap-cells"].count, 1000);
  assert.equal(r["heatmap-raster-cache"].bytes, 640 * 360 * 4);
  assert.equal(r["heatmap-gpu-texture"].bytes, 2 * 1024 * 1024);
  assert.equal(r["indicator-caches"].bytes, 3 * B.indicatorEntry + 600 * B.indicatorSample);
  assert.equal(r["drawings"].bytes, 4 * B.drawing + 9 * B.drawingPoint);
  for (const resource of estimates) assert.equal(resource.available, true);
});

test("FE#1484 resources a runtime does not hold are reported as unavailable with zero bytes", () => {
  const r = byId(estimateChartMemory(inputs({
    heatmap: null,
    heatmapRasterBytes: null,
    heatmapGpuBytes: null,
    indicators: null,
    drawings: null,
    footprintBars: Number.NaN,
    footprintCells: -5,
  })));
  assert.equal(r["footprint-series"].available, true);
  assert.equal(r["footprint-series"].bytes, 0);
  for (const id of ["heatmap-cells", "heatmap-raster-cache", "heatmap-gpu-texture", "indicator-caches", "drawings"]) {
    assert.equal(r[id].available, false, id);
    assert.equal(r[id].bytes, 0, id);
    assert.equal(r[id].count, 0, id);
  }
});

test("FE#1484 peaks hold the highest estimate across calls and reset forgets them", () => {
  const tracker = new ChartMemoryPeakTracker();
  const first = tracker.observe(estimateChartMemory(inputs({ footprintBars: 100, footprintCells: 4000 })));
  assert.equal(first.estimated, true);
  assert.equal(first.totalBytes, first.resources.reduce((sum, r) => sum + r.bytes, 0));
  assert.equal(first.peakTotalBytes, first.totalBytes);

  const second = tracker.observe(estimateChartMemory(inputs({ footprintBars: 10, footprintCells: 100 })));
  const fp1 = byId(first.resources)["footprint-series"];
  const fp2 = byId(second.resources)["footprint-series"];
  assert.ok(fp2.bytes < fp1.bytes);
  assert.equal(fp2.peakBytes, fp1.bytes, "peak keeps the earlier, larger estimate");
  assert.equal(second.peakTotalBytes, first.totalBytes);
  assert.ok(second.totalBytes < second.peakTotalBytes);

  tracker.reset();
  const third = tracker.observe(estimateChartMemory(inputs({ footprintBars: 10, footprintCells: 100 })));
  const fp3 = byId(third.resources)["footprint-series"];
  assert.equal(fp3.peakBytes, fp3.bytes, "after reset the peak starts from the current value");
  assert.equal(third.peakTotalBytes, third.totalBytes);
});

test("FE#1484 footprint, indicator and drawing counters", () => {
  const bars = [{ cells: new Map([[1, {}], [2, {}]]) }, { cells: new Map([[3, {}]]) }, undefined];
  assert.deepEqual(countFootprintSeries({ length: 3, at: (i) => bars[i] }), { bars: 3, cells: 3 });

  const cache = new IndicatorPrepareCache(2);
  const series = { revision: 1 };
  const key = (from, to) => ({
    definitionType: "ma", instance: {}, series, rangeFrom: from, rangeTo: to,
    market: "M", timeframe: "1m", intervalMs: 60_000,
  });
  const k1 = key(0, 99);
  cache.store("a", k1, [1]);
  cache.store("a", { ...k1, rangeFrom: 50, rangeTo: 149 }, [2]);
  cache.store("b", key(10, 19), [3]);
  assert.deepEqual(cache.getStats(), { entries: 3, samples: 100 + 100 + 10 });
  cache.clear();
  assert.deepEqual(cache.getStats(), { entries: 0, samples: 0 });

  const drawings = new DrawingManager(() => {});
  drawings.setMarket("M");
  drawings.replace([
    { id: "d1", type: "trendline", market: "M", points: [{ time: 1, price: 1 }, { time: 2, price: 2 }] },
    { id: "d2", type: "hline", market: "M", points: [{ time: 1, price: 3 }] },
  ]);
  const stats = drawings.getMemoryStats();
  assert.ok(stats.drawings >= 2);
  assert.ok(stats.points >= 3);
});

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const port = (own, other) => ({
    postMessage(data) { for (const fn of [...other]) fn({ data }); },
    addEventListener(_type, fn) { own.add(fn); },
    removeEventListener(_type, fn) { own.delete(fn); },
    start() {},
    close() {},
  });
  return { portA: port(listenersA, listenersB), portB: port(listenersB, listenersA) };
}

function makeMockCanvas(width = 640, height = 360) {
  const canvas = {
    width,
    height,
    getContext(kind) {
      if (kind !== "2d") return null;
      return new Proxy({ canvas }, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "measureText") return (text) => ({ width: String(text ?? "").length * 6 });
          if (prop === "getImageData" || prop === "createImageData") {
            return (...args) => {
              const w = args.length === 2 ? args[0] : args[2];
              const h = args.length === 2 ? args[1] : args[3];
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            };
          }
          return () => {};
        },
        set(target, prop, value) { target[prop] = value; return true; },
      });
    },
  };
  return canvas;
}

async function mountWorker(panelId) {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: "BINANCE_FUTURES:btcusdt",
    timeframe: "1m",
    intervalMs: 60_000,
    priceStep: 10,
    pricePrecision: 1,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeMockCanvas(),
  });
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId, marketId: "BINANCE_FUTURES:btcusdt" });
  bridge.attachPorts({ mainPort: mainPorts.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();
  const sendHistory = (bars, seq) => historyPorts.portA.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId,
    marketId: "BINANCE_FUTURES:btcusdt",
    generation: 0,
    seq,
    revision: seq,
    payload: { timeframe: "1m", hasMore: false, chunkIndex: seq - 1, bars },
  });
  return { runtime, bridge, sendHistory };
}

function historyBars(count, cellsPerBar, startTime = 1_700_000_000_000) {
  return Array.from({ length: count }, (_, i) => ({
    time: startTime + i * 60_000,
    open: 50_000,
    high: 50_000 + cellsPerBar * 10,
    low: 50_000,
    close: 50_010,
    volume: 10,
    cells: Array.from({ length: cellsPerBar }, (_, c) => [50_000 + c * 10, 1 + c, 1]),
  }));
}

test("FE#1484 worker runtime: memory section only on request, same estimate as the shared counters", async () => {
  const { runtime, bridge, sendHistory } = await mountWorker("mem-1484-a");
  try {
    sendHistory(historyBars(12, 5), 1);
    runtime.renderNow();

    const plain = runtime.getDiagnostics();
    assert.equal("memory" in plain, false, "default diagnostics stay unchanged");

    // CE #574: the memory module loads on first use. Wait for it, then forget the peak that
    // call recorded so the synchronous answers below start from a fresh tracker as before.
    await runtime.requestMemoryDiagnostics();
    runtime.resetMemoryPeaks();
    const diag = runtime.getDiagnostics({ memory: true });
    assert.ok(diag.memory);
    assert.equal(diag.memory.estimated, true);
    const r = byId(diag.memory.resources);
    assert.equal(r["footprint-series"].bytes, diag.barCount * B.footprintBar + diag.cellCount * B.footprintCell);
    assert.equal(diag.barCount, 12);
    assert.equal(diag.cellCount, 60);
    assert.equal(r["drawings"].available, false, "the worker keeps no drawing store");
    assert.equal(r["heatmap-cells"].available, false, "heatmap is off by default");

    const expected = new ChartMemoryPeakTracker().observe(estimateChartMemory({
      footprintBars: 12,
      footprintCells: 60,
      heatmap: null,
      heatmapRasterBytes: null,
      heatmapGpuBytes: null,
      indicators: { entries: 0, samples: 0 },
      drawings: null,
    }));
    assert.deepEqual(runtime.getMemoryDiagnostics(), expected);
  } finally {
    runtime.dispose();
    bridge.dispose();
  }
});

test("FE#1484 worker protocol: host bridge fetches memory estimates and resets peaks", async () => {
  const { runtime, bridge, sendHistory } = await mountWorker("mem-1484-b");
  try {
    sendHistory(historyBars(20, 8), 1);
    runtime.renderNow();
    const first = await bridge.requestMemoryDiagnostics();
    assert.equal(first.estimated, true);
    const fp1 = byId(first.resources)["footprint-series"];
    assert.equal(fp1.bytes, 20 * B.footprintBar + 160 * B.footprintCell);
    assert.deepEqual(first, runtime.getMemoryDiagnostics(), "protocol answer equals the in-worker value");

    // Peaks survive a smaller value; the reset request returns the current answer, then forgets peaks.
    const peakBefore = (await bridge.requestMemoryDiagnostics({ resetPeaks: true })).peakTotalBytes;
    assert.equal(peakBefore, first.totalBytes);
    const afterReset = await bridge.requestMemoryDiagnostics();
    assert.equal(afterReset.peakTotalBytes, afterReset.totalBytes);
    assert.equal(bridge.getStats().pendingRequests, 0);
  } finally {
    runtime.dispose();
    bridge.dispose();
  }
});

test("FE#1484 both runtimes build the memory section from the same estimate, only on request", () => {
  const main = readFileSync(new URL("../src/features/chart/ChartRuntime.ts", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../src/features/chart/worker/chartWorkerRuntime.ts", import.meta.url), "utf8");
  for (const [name, src] of [["ChartRuntime", main], ["chartWorkerRuntime", worker]]) {
    assert.match(src, /estimateChartMemory\(/, `${name} uses the shared estimate`);
    assert.match(src, /memoryPeaks\.observe\(/, `${name} tracks peaks`);
    assert.match(src, /options\?\.memory === true \? \{ memory: /, `${name} computes memory only when asked`);
  }
  const overlay = readFileSync(new URL("../src/core/render/overlay.ts", import.meta.url), "utf8");
  const session = readFileSync(new URL("../src/features/chart/ChartSession.ts", import.meta.url), "utf8");
  for (const src of [overlay, session]) {
    assert.doesNotMatch(src, /MemoryDiagnostics|estimateChartMemory|memoryPeaks/, "frame loop takes no memory work");
  }
});
