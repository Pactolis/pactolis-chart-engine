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
import { makeFakeDomEnv } from "./support/fakeChartDom.mjs";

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

function installHost(t) {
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
    registerRuntime(_id, rt) { host.runtime = rt; },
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
function collectUnhandledRejections(t) {
  const reasons = [];
  const onRejection = (reason) => reasons.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  return reasons;
}

test("the first /symbolinfo and candle /history requests start while the WebGPU adapter is pending, and the mounted chart uses that response", async (t) => {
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
