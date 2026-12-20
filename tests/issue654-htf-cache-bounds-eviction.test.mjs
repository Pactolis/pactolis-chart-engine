// CE#654: Bounded higher-timeframe OHLC cache with consumer ref-counted LRU eviction.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const {
  HIGHER_TIMEFRAME_MAX_CACHED_CANDLES,
  HIGHER_TIMEFRAME_MAX_ENTRIES,
  HIGHER_TIMEFRAME_MS,
  higherTimeframeCacheStats,
  peekHigherTimeframeCandles,
  releaseHigherTimeframeCandles,
  requestHigherTimeframeCandles,
  resetHigherTimeframeCandlesForTests,
  retainHigherTimeframeCandles,
  seedHigherTimeframeCandles,
} = await import("../dist/features/indicators/higherTimeframeOhlc.js");
const { movingAverageIndicatorDefinition } = await import("../dist/features/indicators/builtins/movingAverage.js");
const { configureIndicatorDataSource, tryIndicatorDataSource } = await import("../dist/features/indicators/indicatorDataSource.js");
const {
  configurePerformanceTelemetry,
  isPerformanceTelemetryEnabled,
  snapshotPerformanceTelemetry,
} = await import("../dist/core/performanceTelemetry.js");
const {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} = await import("../dist/features/orderbook/heatmapSettingsSource.js");
const { ChartWorkerPanelRuntime } = await import("../dist/features/chart/worker/chartWorkerRuntime.js");
const { WorkerChartHostBridge } = await import("../dist/features/chart/worker/workerRuntimeAdapter.js");
const { mountRuntimeForTest } = await import("./support/mountedChartRuntime.mjs");

const MINUTE = 60_000;
const DAY = HIGHER_TIMEFRAME_MS.daily;
const WEEK = HIGHER_TIMEFRAME_MS.weekly;
function makeChartBars(count = 40) {
  const end = Math.floor(Date.now() / MINUTE) * MINUTE;
  const startTime = end - count * MINUTE;
  return Array.from({ length: count }, (_, i) => ({
    startTime: startTime + i * MINUTE,
    open: 100,
    high: 102,
    low: 98,
    close: 101,
    volume: 10,
    delta: 1,
    count: 2,
    liquidationBuyVol: 0,
    liquidationSellVol: 0,
    sources: ["history"],
    updatedAt: startTime + i * MINUTE,
    cells: new Map([[101, { priceBin: 101, buyVol: 6, sellVol: 4, count: 2, buyCount: 1, sellCount: 1, liquidationBuyVol: 0, liquidationSellVol: 0 }]]),
    hasRef: true,
    completeness: "complete",
  }));
}

function makeHtfCandles(count, timeframe, closeBase = 100) {
  const step = timeframe === "weekly" ? WEEK : DAY;
  const dayStart = Math.floor(Date.now() / DAY) * DAY;
  const lastEnd = timeframe === "weekly"
    ? dayStart - ((new Date(dayStart).getUTCDay() + 6) % 7) * DAY
    : dayStart;
  return Array.from({ length: count }, (_, i) => {
    const startTime = lastEnd - (count - i) * step;
    const close = closeBase + (i % 10);
    return {
      startTime,
      endTime: startTime + step,
      open: close,
      high: close + 1,
      low: close - 1,
      close,
    };
  });
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(msg) { for (const fn of listenersB) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
  };
  const portB = {
    postMessage(msg) { for (const fn of listenersA) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
  };
  return { portA, portB };
}

function makeRecordingCanvas(width = 640, height = 360) {
  const ctx = {
    canvas: null,
    font: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    fillStyle: "",
    strokeStyle: "",
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save() {}, restore() {}, setTransform() {}, clearRect() {}, rect() {}, clip() {},
    beginPath() {}, moveTo() {}, lineTo() {}, setLineDash() {}, stroke() {}, fill() {},
    fillRect() {}, strokeRect() {}, fillText() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = {
    width,
    height,
    getContext: (kind) => (kind === "2d" ? ctx : null),
  };
  ctx.canvas = canvas;
  return canvas;
}

async function waitFor(predicate, label, rounds = 400) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function installTestEnv(t) {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  let rafSeq = 0;
  globalThis.requestAnimationFrame = () => ++rafSeq;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCaf;
  });

  resetHigherTimeframeCandlesForTests();
  t.after(() => resetHigherTimeframeCandlesForTests());

  let prevHeatmap = null;
  try { prevHeatmap = orderbookHeatmapSettingsSource(); } catch { prevHeatmap = null; }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ mode: "off", unit: "usd", bucketStep: 0, single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }),
    onChange: () => () => {},
  });
  t.after(() => { if (prevHeatmap) configureOrderbookHeatmapSettingsSource(prevHeatmap); });

  const prevIndicatorSource = tryIndicatorDataSource();
  t.after(() => configureIndicatorDataSource(prevIndicatorSource));

  const wasTelemetry = isPerformanceTelemetryEnabled();
  configurePerformanceTelemetry({ enabled: true });
  t.after(() => configurePerformanceTelemetry({ enabled: wasTelemetry }));
}

function htfIndicatorInstance() {
  return {
    id: "ma-654",
    type: "moving-average",
    title: "MA",
    visible: true,
    paneId: "price",
    order: 0,
    placement: "price-overlay",
    settings: {
      ...movingAverageIndicatorDefinition.defaultSettings(),
      lines: [
        { id: "d-20", method: "sma", period: 20, timeframe: "daily", color: "#44aaff", enabled: true },
        { id: "w-10", method: "sma", period: 10, timeframe: "weekly", color: "#ffaa44", enabled: true },
      ],
    },
  };
}

test("CE#654: main-thread runtime bounds HTF cache across 100 market switches and prunes on dispose", async (t) => {
  installTestEnv(t);
  const fetched = [];
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async (req) => {
      fetched.push(`${req.market}|${req.timeframe}`);
      return makeHtfCandles(500, req.timeframe, 100);
    },
  });

  const beforeEvict = snapshotPerformanceTelemetry().counters["indicator.htf.cache.evict"] ?? 0;
  const bars = makeChartBars();
  const baseState = {
    market: "BINANCE_FUTURES:m0",
    timeframe: "1m",
    scaleMode: "linear",
    chartType: "candlestick",
    candles: true,
    indicators: [htfIndicatorInstance()],
  };
  const mounted = await mountRuntimeForTest(t, {
    market: baseState.market,
    priceStep: 1,
    bars,
    panelState: baseState,
    panelId: "main-654-100",
  });

  await waitFor(() => mounted.runtime.pipeline.series.length > 0, "initial m0 series loaded");
  await waitFor(
    () => peekHigherTimeframeCandles("BINANCE_FUTURES:m0", "daily") !== null
      && peekHigherTimeframeCandles("BINANCE_FUTURES:m0", "weekly") !== null,
    "initial m0 daily/weekly",
  );

  for (let i = 1; i < 100; i++) {
    const market = `BINANCE_FUTURES:m${i}`;
    mounted.handle.updateState({ type: "chart", ...baseState, market });
    await mounted.settle();
    await waitFor(
      () => peekHigherTimeframeCandles(market, "daily") !== null
        && peekHigherTimeframeCandles(market, "weekly") !== null,
      `market ${i} daily/weekly`,
    );
    const stats = higherTimeframeCacheStats();
    assert.ok(stats.entries <= HIGHER_TIMEFRAME_MAX_ENTRIES, `entries ${stats.entries} exceeds ${HIGHER_TIMEFRAME_MAX_ENTRIES}`);
    assert.ok(stats.candles <= HIGHER_TIMEFRAME_MAX_CACHED_CANDLES, `candles ${stats.candles} exceeds ${HIGHER_TIMEFRAME_MAX_CACHED_CANDLES}`);
  }

  assert.equal(fetched.length, 200, "all 100 markets x 2 timeframes were fetched once");
  assert.equal(peekHigherTimeframeCandles("BINANCE_FUTURES:m99", "daily")?.length, 500);
  assert.equal(peekHigherTimeframeCandles("BINANCE_FUTURES:m99", "weekly")?.length, 500);
  assert.equal(peekHigherTimeframeCandles("BINANCE_FUTURES:m0", "daily"), null, "oldest market evicted");
  const afterEvict = snapshotPerformanceTelemetry().counters["indicator.htf.cache.evict"] ?? 0;
  assert.ok(afterEvict > beforeEvict, "eviction counter incremented");

  mounted.handle.dispose();
  const afterDispose = higherTimeframeCacheStats();
  assert.equal(afterDispose.entries, 0, "closing last chart prunes unpinned entries");
  assert.equal(afterDispose.candles, 0, "closing last chart frees all cached candles");
  assert.equal(peekHigherTimeframeCandles("BINANCE_FUTURES:m99", "daily"), null);
});

test("CE#654: worker runtime pins active market HTF series, enforces bounds across 100 markets, and prunes on dispose", async (t) => {
  installTestEnv(t);
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const workerMarket = "BINANCE_FUTURES:btcusdt";

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "worker-654",
    marketId: workerMarket,
    timeframe: "1m",
    intervalMs: MINUTE,
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordingCanvas(),
  });
  t.after(() => { runtime.dispose(); bridge.dispose(); });
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });

  const bridge = new WorkerChartHostBridge({ panelId: "worker-654", marketId: workerMarket });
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

  bridge.sendHigherTimeframeCandles(workerMarket, "daily", makeHtfCandles(500, "daily", 200));
  bridge.sendHigherTimeframeCandles(workerMarket, "weekly", makeHtfCandles(500, "weekly", 210));
  await new Promise((r) => setImmediate(r));

  for (let i = 0; i < 99; i++) {
    const other = `BINANCE_FUTURES:worker_other_${i}`;
    bridge.sendHigherTimeframeCandles(other, "daily", makeHtfCandles(500, "daily", 300 + i));
    bridge.sendHigherTimeframeCandles(other, "weekly", makeHtfCandles(500, "weekly", 400 + i));
  }
  await new Promise((r) => setImmediate(r));

  const stats = higherTimeframeCacheStats();
  assert.ok(stats.entries <= HIGHER_TIMEFRAME_MAX_ENTRIES, `worker entries ${stats.entries} bounded`);
  assert.ok(stats.candles <= HIGHER_TIMEFRAME_MAX_CACHED_CANDLES, `worker candles ${stats.candles} bounded`);
  assert.equal(peekHigherTimeframeCandles(workerMarket, "daily")?.length, 500, "active worker daily series stays pinned");
  assert.equal(peekHigherTimeframeCandles(workerMarket, "weekly")?.length, 500, "active worker weekly series stays pinned");

  runtime.dispose();
  bridge.dispose();
  const afterDispose = higherTimeframeCacheStats();
  assert.equal(afterDispose.entries, 0);
  assert.equal(afterDispose.candles, 0);
});

test("CE#654: closing one of two charts sharing a series keeps it pinned for the survivor until both close", async (t) => {
  installTestEnv(t);
  const sharedMarket = "BINANCE_FUTURES:ethusdt";
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async (req) => makeHtfCandles(300, req.timeframe, 150),
  });

  const bars = makeChartBars();
  const state = {
    market: sharedMarket,
    timeframe: "1m",
    scaleMode: "linear",
    chartType: "candlestick",
    candles: true,
    indicators: [htfIndicatorInstance()],
  };
  const chartA = await mountRuntimeForTest(t, {
    market: sharedMarket,
    priceStep: 1,
    bars,
    panelState: state,
    panelId: "share-a",
  });
  const chartB = await mountRuntimeForTest(t, {
    market: sharedMarket,
    priceStep: 1,
    bars,
    panelState: state,
    panelId: "share-b",
  });

  await waitFor(
    () => chartA.runtime.pipeline.series.length > 0 && chartB.runtime.pipeline.series.length > 0,
    "shared chart series loaded",
  );
  await waitFor(
    () => peekHigherTimeframeCandles(sharedMarket, "daily") !== null
      && peekHigherTimeframeCandles(sharedMarket, "weekly") !== null,
    "shared series populated",
  );

  chartA.handle.dispose();
  assert.equal(peekHigherTimeframeCandles(sharedMarket, "daily")?.length, 300, "closing chart A keeps shared daily series");
  assert.equal(peekHigherTimeframeCandles(sharedMarket, "weekly")?.length, 300, "closing chart A keeps shared weekly series");
  assert.equal(higherTimeframeCacheStats().pinnedEntries, 2);

  chartB.handle.dispose();
  assert.equal(peekHigherTimeframeCandles(sharedMarket, "daily"), null, "closing chart B unpins and prunes daily");
  assert.equal(peekHigherTimeframeCandles(sharedMarket, "weekly"), null, "closing chart B unpins and prunes weekly");
  assert.equal(higherTimeframeCacheStats().entries, 0);
});

test("CE#654: late unpinned responses never breach entry or candle budgets", async (t) => {
  installTestEnv(t);
  const owners = [];
  for (let i = 0; i < HIGHER_TIMEFRAME_MAX_ENTRIES; i++) {
    const owner = { id: i };
    const market = `PINNED:m${i}`;
    owners.push(owner);
    retainHigherTimeframeCandles(owner, [{ market, timeframe: "daily" }]);
    seedHigherTimeframeCandles(market, "daily", makeHtfCandles(400, "daily", 100 + i), 400);
  }
  assert.equal(higherTimeframeCacheStats().entries, HIGHER_TIMEFRAME_MAX_ENTRIES);

  let resolveLate;
  const latePromise = requestHigherTimeframeCandles(
    () => new Promise((resolve) => { resolveLate = resolve; }),
    { market: "LATE:unpinned", timeframe: "daily", bars: 400 },
    Date.now(),
  );
  assert.ok(latePromise);
  resolveLate(makeHtfCandles(400, "daily", 999));
  await latePromise;

  assert.equal(peekHigherTimeframeCandles("LATE:unpinned", "daily"), null, "late unpinned response rejected when pinned entries fill budget");
  assert.equal(higherTimeframeCacheStats().entries, HIGHER_TIMEFRAME_MAX_ENTRIES);

  for (const owner of owners) releaseHigherTimeframeCandles(owner, { pruneUnpinned: true });
  assert.equal(higherTimeframeCacheStats().entries, 0);

  seedHigherTimeframeCandles("OVERSIZED:unpinned", "daily", makeHtfCandles(HIGHER_TIMEFRAME_MAX_CACHED_CANDLES + 50, "daily", 50));
  assert.equal(peekHigherTimeframeCandles("OVERSIZED:unpinned", "daily"), null);
  assert.ok(higherTimeframeCacheStats().candles <= HIGHER_TIMEFRAME_MAX_CACHED_CANDLES);
});

test("CE#654: re-selecting an evicted market fetches fresh candles", async (t) => {
  installTestEnv(t);
  let version = 1;
  const m0 = "BINANCE_FUTURES:reselect0";
  const m0Calls = [];
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async (req) => {
      if (req.market === m0) m0Calls.push({ timeframe: req.timeframe, version });
      return makeHtfCandles(200, req.timeframe, req.market === m0 && version === 2 ? 777 : 100);
    },
  });

  const bars = makeChartBars();
  const baseState = {
    market: m0,
    timeframe: "1m",
    scaleMode: "linear",
    chartType: "candlestick",
    candles: true,
    indicators: [htfIndicatorInstance()],
  };
  const mounted = await mountRuntimeForTest(t, {
    market: m0,
    priceStep: 1,
    bars,
    panelState: baseState,
    panelId: "reselect-654",
  });

  await waitFor(() => mounted.runtime.pipeline.series.length > 0, "initial reselect0 series loaded");
  await waitFor(() => peekHigherTimeframeCandles(m0, "daily") !== null, "initial m0 cached");
  assert.equal(peekHigherTimeframeCandles(m0, "daily")[0].close, 100);

  for (let i = 1; i <= 10; i++) {
    const market = `BINANCE_FUTURES:other${i}`;
    mounted.handle.updateState({ type: "chart", ...baseState, market });
    await mounted.settle();
    await waitFor(
      () => peekHigherTimeframeCandles(market, "daily") !== null
        && peekHigherTimeframeCandles(market, "weekly") !== null,
      `other ${i} cached`,
    );
  }
  assert.equal(peekHigherTimeframeCandles(m0, "daily"), null, "m0 evicted after visiting 10 other markets (20 keys > 16)");

  version = 2;
  mounted.handle.updateState({ type: "chart", ...baseState, market: m0 });
  await mounted.settle();
  await waitFor(() => peekHigherTimeframeCandles(m0, "daily")?.[0]?.close === 777, "re-selected m0 fetched fresh data");
  assert.ok(m0Calls.some((c) => c.version === 2 && c.timeframe === "daily"));
});
