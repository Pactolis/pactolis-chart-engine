import test from "node:test";
import assert from "node:assert/strict";

import { mountChartRuntime } from "../dist/features/chart/ChartRuntime.js";
import { chartHost, configureChartHost } from "../dist/features/chart/chartHost.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { createIndicatorPaneHeadersModel } from "../dist/features/indicators/indicatorPaneHeaders.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import { bucketStart } from "../dist/core/time.js";
import { resetWebGpuSessionDecisionForTest } from "../dist/core/gpu/selectBackend.js";
import { resetSharedWebGpuDevice } from "../dist/core/gpu/webgpu/webgpuDevice.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";
import { makeFake2dContext, makeFakeDomEnv } from "./support/fakeChartDom.mjs";
import { preloadIndicatorDefinition } from "../dist/features/indicators/registry.js";
import { movingAverageIndicatorDefinition } from "../dist/features/indicators/builtins/movingAverage.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

// #547: a chart's first price step (/symbolinfo) and first candle (/history) requests do
// not need the GPU surface. They used to start only after the WebGPU adapter, device and
// qualification check finished, leaving the network idle for that whole wait.

const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL = 15 * 60_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A WebGPU entry point whose adapter request stays open until the test answers it. */
function installPendingWebGpu(t, log) {
  // Tests share one process: start from, and leave behind, no cached device or session decision.
  const resetWebGpu = () => {
    resetSharedWebGpuDevice();
    resetWebGpuSessionDecisionForTest();
  };
  resetWebGpu();
  t.after(resetWebGpu);
  const adapter = deferred();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      gpu: {
        requestAdapter() {
          log.push("gpu:adapter-requested");
          return adapter.promise;
        },
        getPreferredCanvasFormat: () => "bgra8unorm",
      },
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  });
  return {
    /** No adapter: the chart falls back to WebGL2, then (no context here) to Canvas2D. */
    answer() {
      log.push("gpu:adapter-answered");
      adapter.resolve(null);
    },
  };
}

function installHost(t, { onRegister } = {}) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }
  t.after(() => configureChartHost(prevHost));
  let prevHeatmapSettings = null;
  try { prevHeatmapSettings = orderbookHeatmapSettingsSource(); } catch { prevHeatmapSettings = null; }
  t.after(() => configureOrderbookHeatmapSettingsSource(prevHeatmapSettings));
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single", unit: "usd", bucketStep: 25,
      single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 },
    }),
    onChange: () => () => {},
  });
  const host = { runtime: null };
  configureChartHost({
    registerRuntime(_id, rt) {
      host.runtime = rt;
      onRegister?.(rt);
    },
    unregisterRuntime(_id, rt) { if (host.runtime === rt) host.runtime = null; },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => false,
  });
  return host;
}

function makeServices(log, overrides = {}) {
  const drawings = new DrawingManager(() => {});
  return {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 10,
    fetchPriceStepResult: async () => {
      log.push("symbolinfo:step");
      return { step: 10, resolved: true };
    },
    fetchPricePrecision: async () => {
      log.push("symbolinfo:precision");
      return 1;
    },
    getAnalysisContext: () => ({
      market: MARKET,
      profileSettings: { enabled: false },
      previousWeekStrategySettings: { enabled: false },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: false },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
      drawings,
    }),
    notify() {},
    getAnalysisRevisionSnapshot: () => ({
      market: MARKET,
      revision: 1,
      canonical: { status: "complete", market: MARKET, runKey: `${MARKET}|10`, generation: 1, revision: 1, failedPeriods: [] },
    }),
    subscribeAnalysis: () => () => {},
    subscribeAnalysisRevision: () => () => {},
    updateAnalysisFromSeries() {},
    fetchNpocSnapshot: () => Promise.resolve({ levels: [] }),
    notifyActiveMarket() {},
    notifyInteractiveCandlesReady() {},
    notifyInteractiveHistorySettled() {},
    triggerAutoSync() {},
    isFootprintSyncBusy: () => false,
    notifyBarClose() {},
    ...overrides,
  };
}

function makeSurface() {
  return {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };
}

const STATE = {
  type: "chart",
  market: MARKET,
  timeframe: "15m",
  scaleMode: "linear",
  chartType: "candlestick",
  candles: true,
};

/** Unhandled rejections while the test runs, so a test can assert there were none. */
/**
 * The runtime asks for the newly closed bar when a 15m bar closes. On the real clock a test that
 * started a few ms before :00/:15/:30/:45 saw that extra candle read and failed its "asked once"
 * count, so the wall clock is held in the middle of the current bar.
 */
function holdClockMidBar(t) {
  t.mock.timers.enable({ apis: ["Date"], now: bucketStart(Date.now(), INTERVAL) + INTERVAL / 2 });
}

function collectUnhandledRejections(t) {
  const reasons = [];
  const onRejection = (reason) => reasons.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  return reasons;
}

test("the first /symbolinfo and candle /history requests start while the WebGPU adapter is pending, and the mounted chart uses that response", async (t) => {
  holdClockMidBar(t);
  const log = [];
  const rejections = collectUnhandledRejections(t);
  const gpu = installPendingWebGpu(t, log);
  const host = installHost(t);
  const closedBar = bucketStart(Date.now(), INTERVAL) - INTERVAL;
  const source = useFakeChartDataSource(t, {
    initialHistoryBars: 100,
    history: (q) => {
      if (q.kind === "fetch" && q.includeFootprint === false) log.push("history:candles");
      return [historyBar(closedBar, { open: 100, high: 110, low: 90, close: 105, volume: 3 })];
    },
  });
  const env = makeFakeDomEnv(1, "?gpu=auto");
  const surface = makeSurface();
  const handle = mountChartRuntime(env.makeContainer(), STATE, makeServices(log), "mount-547-before-gpu", surface);
  try {

  await flush();
  assert.equal(surface.status, "loading", "the GPU surface is still being set up");
  assert.ok(log.includes("gpu:adapter-requested"), "the WebGPU adapter was requested");
  assert.ok(!log.includes("gpu:adapter-answered"));
  assert.ok(log.includes("symbolinfo:step"), "/symbolinfo (price step) started before the GPU answered");
  assert.ok(log.includes("symbolinfo:precision"), "/symbolinfo (precision) started before the GPU answered");
  assert.ok(log.includes("history:candles"), "the first candle /history request started before the GPU answered");
  const candleReads = () => source.queriesOf("fetch").filter((q) => q.includeFootprint === false);
  assert.equal(candleReads().length, 1);
  const prefetch = candleReads()[0];
  assert.equal(prefetch.priceStep, 10, "the request uses the resolved price step");
  assert.equal(prefetch.markets[0], MARKET);

  gpu.answer();
  for (let i = 0; i < 10 && surface.status === "loading"; i++) await flush();
  assert.equal(surface.status, "ready");
  await flush(40);

  assert.equal(candleReads().length, 1, "the mounted chart's first load took the prefetched response instead of asking again");
  assert.ok(host.runtime, "the runtime is registered");
  assert.equal(host.runtime.pipeline.series.get(closedBar)?.close, 105, "the prefetched candles are on the chart");
  assert.ok(log.indexOf("history:candles") < log.indexOf("gpu:adapter-answered"));
  assert.deepEqual(rejections, []);
  } finally {
    handle.dispose();
  }
});

test("disposing the panel while the GPU surface is pending cancels the opening candle request", async (t) => {
  holdClockMidBar(t);
  const log = [];
  const rejections = collectUnhandledRejections(t);
  const gpu = installPendingWebGpu(t, log);
  installHost(t);
  const source = useFakeChartDataSource(t, {
    initialHistoryBars: 100,
    // The response never arrives on its own: only a cancel ends the read.
    history: (q) => new Promise((_resolve, reject) => {
      q.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }),
  });
  const env = makeFakeDomEnv(1, "?gpu=auto");
  const surface = makeSurface();
  const handle = mountChartRuntime(env.makeContainer(), STATE, makeServices(log), "mount-547-dispose", surface);

  await flush();
  const candleReads = source.queriesOf("fetch").filter((q) => q.includeFootprint === false);
  assert.equal(candleReads.length, 1, "the opening candle request is in flight");
  assert.equal(candleReads[0].signal.aborted, false);

  handle.dispose();
  assert.equal(candleReads[0].signal.aborted, true, "dispose cancels the request the mount started");

  gpu.answer();
  await flush(60);
  assert.equal(source.queriesOf("fetch").filter((q) => q.includeFootprint === false).length, 1, "no further candle request after dispose");
  assert.equal(source.queries.length, 1, "the disposed panel starts no history load once the GPU answers");
  assert.deepEqual(rejections, []);
});

test("a failed GPU surface setup cancels the opening candle request and leaves no unhandled rejection", async (t) => {
  holdClockMidBar(t);
  const log = [];
  const rejections = collectUnhandledRejections(t);
  const gpu = installPendingWebGpu(t, log);
  installHost(t);
  const errors = t.mock.method(console, "error", () => {});
  const source = useFakeChartDataSource(t, {
    initialHistoryBars: 100,
    history: (q) => new Promise((_resolve, reject) => {
      q.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }),
  });
  const env = makeFakeDomEnv(1, "?gpu=auto");
  // The GPU canvas (created first) and any replacement canvas have no context at all, so
  // WebGPU, WebGL2 and Canvas2D all fail. The annotation and interaction canvases work.
  let canvases = 0;
  const createElement = env.doc.createElement;
  env.doc.createElement = (tag) => {
    const el = createElement(tag);
    if (String(tag).toLowerCase() === "canvas") {
      const index = canvases++;
      if (index === 0 || index >= 3) el.getContext = () => null;
    }
    return el;
  };
  const surface = makeSurface();
  const handle = mountChartRuntime(env.makeContainer(), STATE, makeServices(log, {
    fetchPricePrecision: async () => {
      log.push("symbolinfo:precision");
      throw new Error("precision unavailable");
    },
  }), "mount-547-gpu-failure", surface);

  await flush();
  const candleReads = source.queriesOf("fetch").filter((q) => q.includeFootprint === false);
  assert.equal(candleReads.length, 1);

  gpu.answer();
  for (let i = 0; i < 10 && surface.status === "loading"; i++) await flush();
  assert.equal(surface.status, "failed");
  assert.equal(candleReads[0].signal.aborted, true, "the failed mount cancels its candle request");
  assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes("mount failed")));
  await flush(20);
  assert.deepEqual(rejections, []);
  handle.dispose();
});

// #547 with indicator warm-up (#541): the opening candle request starts once, before the GPU
// surface. With warm-up on, the warm-up bars are asked for after that request's answer, only for
// the range in front of it; the opening range is not asked for again.

/** One OHLC bar per bucket of the query's range, up to the last closed bar. */
function barsForQuery(q, lastClosedBar) {
  if (!Number.isFinite(q.from) || !Number.isFinite(q.to)) return [];
  const bars = [];
  for (let start = bucketStart(q.from, INTERVAL); start <= Math.min(q.to, lastClosedBar); start += INTERVAL) {
    if (start < q.from) continue;
    const close = 100 + (start / INTERVAL) % 7;
    bars.push(historyBar(start, { open: close, high: close + 2, low: close - 2, close, volume: 3 }));
  }
  return bars;
}

const MA_INSTANCE = {
  id: "ma-547",
  type: "moving-average",
  title: "MA",
  visible: true,
  paneId: "price",
  order: 0,
  placement: "price-overlay",
  settings: {
    ...movingAverageIndicatorDefinition.defaultSettings(),
    lines: [{ id: "ema-50", method: "ema", period: 50, timeframe: "chart", color: "#ffaa44", enabled: true }],
  },
};

for (const warmup of [false, true]) {
  test(`mount asks for the opening candle range exactly once, before the GPU surface (warm-up ${warmup ? "on" : "off"})`, async (t) => {
    holdClockMidBar(t);
    const log = [];
    const rejections = collectUnhandledRejections(t);
    const gpu = installPendingWebGpu(t, log);
    // The definition is loaded, so its warm-up (3 x EMA 50 = 150 bars) is known when the load starts.
    await preloadIndicatorDefinition("moving-average");
    const host = installHost(t, { onRegister: warmup ? (rt) => rt.setIndicatorWarmup(true) : undefined });
    const lastClosedBar = bucketStart(Date.now(), INTERVAL) - INTERVAL;
    const opening = deferred();
    let openingQuery = null;
    const candleReads = [];
    const source = useFakeChartDataSource(t, {
      initialHistoryBars: 100,
      history: (q) => {
        if (q.kind === "fetch" && q.includeFootprint === false) {
          candleReads.push(q);
          log.push(`history:candles#${candleReads.length}`);
          if (!openingQuery) {
            openingQuery = q;
            // The opening answer waits until the test releases it, after the GPU answered.
            return opening.promise.then(() => barsForQuery(q, lastClosedBar));
          }
        }
        return barsForQuery(q, lastClosedBar);
      },
    });
    const env = makeFakeDomEnv(1, "?gpu=auto");
    const surface = makeSurface();
    const handle = mountChartRuntime(
      env.makeContainer(),
      { ...STATE, indicators: [MA_INSTANCE] },
      makeServices(log),
      `mount-547-warmup-${warmup ? "on" : "off"}`,
      surface,
    );
    try {
      await flush();
      assert.ok(!log.includes("gpu:adapter-answered"));
      assert.ok(log.includes("symbolinfo:step"), "/symbolinfo started before the GPU answered");
      assert.equal(candleReads.length, 1, "the opening candle request started before the GPU answered");
      assert.ok(log.includes("gpu:adapter-requested"), "the WebGPU adapter request is open");

      gpu.answer();
      for (let i = 0; i < 10 && surface.status === "loading"; i++) await flush();
      assert.equal(surface.status, "ready");
      await flush(40);
      assert.equal(host.runtime.getIndicatorWarmup(), warmup);
      assert.equal(candleReads.length, 1, "nothing else is asked for while the opening answer is pending");

      opening.resolve();
      if (warmup) {
        for (let i = 0; i < 20 && candleReads.length < 2; i++) await flush();
      }
      await flush(60);

      const overlapsOpening = (q) => q.from <= openingQuery.to && q.to >= openingQuery.from;
      assert.equal(candleReads.filter(overlapsOpening).length, 1, "the opening candle range is asked for exactly once");
      const firstBar = host.runtime.pipeline.series.at(0).startTime;
      if (warmup) {
        assert.equal(candleReads.length, 2, "one warm-up request after the opening one");
        const warmupRead = candleReads[1];
        assert.ok(log.indexOf("history:candles#2") > log.indexOf("gpu:adapter-answered"));
        assert.ok(warmupRead.to < openingQuery.from, "the warm-up range ends before the opening range");
        assert.ok(warmupRead.from < warmupRead.to);
        assert.equal(warmupRead.includeFootprint, false, "warm-up is OHLC only");
        assert.equal(warmupRead.to - warmupRead.from + 1, 150 * INTERVAL, "sized by 3 x EMA 50");
        assert.equal(firstBar, warmupRead.from, "the warm-up bars are in front of the opening bars");
      } else {
        assert.equal(candleReads.length, 1, "warm-up off: no further candle request");
        assert.equal(firstBar, bucketStart(openingQuery.from, INTERVAL));
      }
      assert.deepEqual(rejections, []);
      // Every history request of the panel came from the data source the test owns.
      assert.ok(source.queries.length >= candleReads.length);
    } finally {
      handle.dispose();
    }
  });
}

// The worker panel runtime makes no /symbolinfo or /history request of its own: the host's
// history worker sends bars through the history port. Bars it receives while its GPU surface is
// still being set up are applied at once, so the worker does not hold the first data behind the
// GPU either (warm-up on and off).
for (const warmup of [false, true]) {
  test(`worker: history bars sent while the GPU surface is pending are applied, and the worker asks for nothing itself (warm-up ${warmup ? "on" : "off"})`, async (t) => {
    holdClockMidBar(t);
    const log = [];
    const gpu = installPendingWebGpu(t, log);
    installHost(t);
    const source = useFakeChartDataSource(t, { initialHistoryBars: 100, history: () => [] });
    const mainPorts = makePortPair();
    const historyPorts = makePortPair();
    const makeCanvas = () => {
      const canvas = { width: 640, height: 480 };
      canvas.getContext = (kind) => (kind === "2d" ? makeFake2dContext(canvas) : null);
      return canvas;
    };
    const panelId = `worker-547-${warmup ? "on" : "off"}`;
    const runtime = new ChartWorkerPanelRuntime({
      panelId,
      marketId: MARKET,
      timeframe: "15m",
      intervalMs: INTERVAL,
      priceStep: 10,
      pricePrecision: 1,
      backendPreference: "auto",
      createScratchCanvas: makeCanvas,
    });
    runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
    const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
    bridge.attachPorts({ mainPort: mainPorts.portA });
    t.after(() => { runtime.dispose(); bridge.dispose(); });

    if (warmup) bridge.sendIndicatorWarmup(true);
    bridge.sendInit(
      [
        { role: "gpu-scene", zIndex: 0, width: 640, height: 480, dpr: 1 },
        { role: "annotation", zIndex: 1, width: 640, height: 480, dpr: 1 },
        { role: "interaction", zIndex: 2, width: 640, height: 480, dpr: 1 },
      ],
      { width: 640, height: 480, dpr: 1 },
      { backendPreference: "auto" },
    );
    await flush();
    assert.ok(log.includes("gpu:adapter-requested"), "the worker is setting up a WebGPU surface");
    assert.ok(!log.includes("gpu:adapter-answered"));
    assert.equal(runtime.indicatorWarmup, warmup);

    const lastClosedBar = bucketStart(Date.now(), INTERVAL) - INTERVAL;
    const bars = barsForQuery({ from: lastClosedBar - 9 * INTERVAL, to: lastClosedBar }, lastClosedBar);
    historyPorts.portA.postMessage({
      channel: "history",
      kind: "history:chunk",
      panelId,
      marketId: MARKET,
      generation: 0,
      seq: 1,
      revision: 1,
      payload: {
        timeframe: "15m",
        hasMore: false,
        chunkIndex: 0,
        bars: bars.map((bar) => ({
          time: bar.startTime, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
          volume: bar.volume, delta: bar.delta, count: bar.count,
        })),
      },
    });
    await flush();
    assert.ok(!log.includes("gpu:adapter-answered"), "the GPU surface is still pending");
    assert.equal(runtime.series.length, bars.length, "the bars are on the worker's series before the GPU answered");

    gpu.answer();
    await runtime.waitUntilReady();
    await flush();
    assert.equal(runtime.series.length, bars.length);
    assert.equal(source.queries.length, 0, "the worker panel sends no history request of its own");
  });
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const port = (own, other) => ({
    postMessage(data) { for (const fn of [...other]) fn({ data }); },
    addEventListener(_type, fn) { own.add(fn); },
    removeEventListener(_type, fn) { own.delete(fn); },
    start() {},
    close() { own.clear(); },
  });
  return { portA: port(listenersA, listenersB), portB: port(listenersB, listenersA) };
}
