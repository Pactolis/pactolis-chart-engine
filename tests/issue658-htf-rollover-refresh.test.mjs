// CE#658: Open intraday chart refreshes daily/weekly HTF candles on UTC rollover,
// wake-from-sleep visibilitychange, bounded retry when close lags, shared consumer dedup,
// worker transfer update, and Replay asOfTime isolation.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const {
  HIGHER_TIMEFRAME_MS,
  HIGHER_TIMEFRAME_ROLLOVER_RETRY_DELAYS_MS,
  peekHigherTimeframeCandles,
  releaseHigherTimeframeCandles,
  requestHigherTimeframeCandles,
  resetHigherTimeframeCandlesForTests,
  retainHigherTimeframeCandles,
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
const { mountChartRuntime } = await import("../dist/features/chart/ChartRuntime.js");
const { chartHost, configureChartHost } = await import("../dist/features/chart/chartHost.js");
const { DrawingManager } = await import("../dist/features/drawings/drawingManager.js");
const { createIndicatorPaneHeadersModel } = await import("../dist/features/indicators/indicatorPaneHeaders.js");
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { ChartWorkerPanelRuntime } = await import("../dist/features/chart/worker/chartWorkerRuntime.js");
const { WorkerChartHostBridge } = await import("../dist/features/chart/worker/workerRuntimeAdapter.js");
const { useFakeChartDataSource } = await import("./support/fakeChartDataSource.mjs");

const MINUTE = 60_000;
const M15 = 15 * MINUTE;
const DAY = HIGHER_TIMEFRAME_MS.daily;
const WEEK = HIGHER_TIMEFRAME_MS.weekly;
const MARKET = "BINANCE_FUTURES:btcusdt";

function makeBar(startTime, close) {
  return {
    startTime,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 10,
    delta: 1,
    count: 2,
    liquidationBuyVol: 0,
    liquidationSellVol: 0,
    sources: ["history"],
    updatedAt: startTime,
    cells: new Map([[Math.round(close), { priceBin: Math.round(close), buyVol: 6, sellVol: 4, count: 2, buyCount: 1, sellCount: 1, liquidationBuyVol: 0, liquidationSellVol: 0 }]]),
    hasRef: true,
    completeness: "complete",
  };
}

function makeIntradayBars(startTime, count, intervalMs = M15, close = 100) {
  return Array.from({ length: count }, (_, i) => makeBar(startTime + i * intervalMs, close));
}

function makeCandlesFromCloses(lastEnd, step, closes) {
  return closes.map((close, i) => {
    const startTime = lastEnd - (closes.length - i) * step;
    return {
      startTime,
      endTime: startTime + step,
      open: close,
      high: close + 2,
      low: close - 2,
      close,
    };
  });
}

function makeRecording2dContext(canvas, logTarget) {
  let tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const record = (op, ...args) => logTarget.ops.push({ op, args });
  const base = {
    canvas,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    save: () => record("save"),
    restore: () => record("restore"),
    beginPath: () => record("beginPath"),
    closePath: () => record("closePath"),
    moveTo: (x, y) => record("moveTo", x, y),
    lineTo: (x, y) => record("lineTo", x, y),
    rect: () => {},
    roundRect: () => {},
    arc: () => {},
    clip: () => {},
    fill: () => record("fill"),
    stroke: () => record("stroke"),
    fillRect: () => {},
    strokeRect: () => {},
    clearRect: () => {},
    setLineDash: () => {},
    fillText: (text, x, y) => record("fillText", String(text), x, y),
    strokeText: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => {},
    measureText: (text) => ({ width: String(text).length * 6 }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    setTransform(a, b, c, d, e, f) {
      if (typeof a === "number") tx = { a, b, c, d, e, f };
    },
    getTransform: () => ({ ...tx }),
    drawImage: () => {},
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: () => {},
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    isContextLost: () => false,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => {};
    },
  });
}

function makeFakeDom(width = 800, height = 600) {
  let nextRafId = 1;
  const rafs = new Map();
  const docListeners = new Map();
  const canvasLogs = new Map();
  let doc;

  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      dataset: {},
      className: "",
      tabIndex: -1,
      textContent: "",
      width: tag === "canvas" ? width : 0,
      height: tag === "canvas" ? height : 0,
      get ownerDocument() { return doc; },
      parentNode: null,
      parentElement: null,
      children,
      style: { cssText: "", width: "", height: "", cursor: "" },
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      appendChild(child) {
        child.parentNode = el;
        child.parentElement = el;
        children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) el.appendChild(n); },
      insertBefore(child, refNode) {
        child.parentNode = el;
        child.parentElement = el;
        const idx = refNode ? children.indexOf(refNode) : -1;
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        return child;
      },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children[idx] = next;
        next.parentNode = el.parentNode;
        next.parentElement = el.parentElement;
        el.parentNode = null;
        el.parentElement = null;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
        el.parentElement = null;
      },
      contains(target) { return target === el || children.some((c) => c === target || c.contains?.(target)); },
      getContext(kind) {
        if (kind !== "2d") return null;
        let log = canvasLogs.get(el);
        if (!log) {
          log = { ops: [] };
          canvasLogs.set(el, log);
        }
        return makeRecording2dContext(el, log);
      },
      getBoundingClientRect() { return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0 }; },
      setPointerCapture() {},
      releasePointerCapture() {},
      hasPointerCapture() { return false; },
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatchEvent(ev) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
        return true;
      },
    };
    return el;
  };

  doc = {
    visibilityState: "visible",
    defaultView: null,
    head: null,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => doc.head.children.find((n) => n.id === id) ?? null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    dispatchEvent(ev) {
      for (const fn of [...(docListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
  };
  doc.head = makeNode("head");

  const win = {
    devicePixelRatio: 1,
    location: { search: "?gpu=canvas2d" },
    performance: { now: () => Date.now() },
    document: doc,
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) { rafs.delete(id); },
    runAllFrames() {
      const entries = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of entries) cb(Date.now());
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  return { doc, win, panelRoot: makeNode("div"), canvasLogs };
}

function installSharedHost(t) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }
  const runtimes = new Map();
  configureChartHost({
    registerRuntime(id, rt) { runtimes.set(id, rt); },
    unregisterRuntime(id, rt) { if (runtimes.get(id) === rt) runtimes.delete(id); },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => false,
    displayOptions: () => ({}),
  });
  t.after(() => configureChartHost(prevHost));
  return runtimes;
}

function installCommonEnv(t) {
  const prevLocation = globalThis.location;
  if (prevLocation !== undefined) {
    globalThis.location = { ...prevLocation, search: "" };
    t.after(() => {
      globalThis.location = prevLocation;
    });
  }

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

async function mountIntradayChart(t, runtimes, { panelId, market = MARKET, timeframe = "15m", bars, lines }) {
  useFakeChartDataSource(t, {
    history: (query) => ({
      bars: bars
        .filter((bar) => (query.from === undefined || bar.startTime >= query.from) && (query.to === undefined || bar.startTime <= query.to))
        .map((bar) => ({ ...bar, cells: new Map(bar.cells) })),
      meta: { schemaVersion: 2, footprint: { allowed: true, available: true } },
    }),
  });
  const env = makeFakeDom();
  const drawings = new DrawingManager(() => {});
  drawings.setMarket(market);
  let tradeCb = null;
  const services = {
    subscribeToTrades(_market, cb) {
      tradeCb = cb;
      return () => { tradeCb = null; };
    },
    fetchPriceStep: async () => 1,
    fetchPriceStepResult: async () => ({ step: 1, resolved: true }),
    fetchPricePrecision: async () => 2,
    getAnalysisContext: () => ({
      market,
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
      market,
      revision: 1,
      canonical: { status: "complete", market, runKey: `${market}|1`, generation: 1, revision: 1, failedPeriods: [] },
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
  };
  const surface = {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };
  const indicator = {
    id: `ma-${panelId}`,
    type: "moving-average",
    title: "MA",
    visible: true,
    paneId: "price",
    order: 0,
    placement: "price-overlay",
    settings: {
      ...movingAverageIndicatorDefinition.defaultSettings(),
      showLastValueLabel: true,
      lines,
    },
  };
  const handle = mountChartRuntime(
    env.panelRoot,
    {
      type: "chart",
      market,
      timeframe,
      scaleMode: "linear",
      chartType: "candlestick",
      candles: true,
      indicators: [indicator],
    },
    services,
    panelId,
    surface,
    () => {},
  );
  t.after(() => handle.dispose());

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setImmediate(r));
    env.win.runAllFrames();
    const candidate = runtimes.get(panelId);
    if (surface.status === "ready" && candidate && candidate.pipeline.series.length > 0) break;
  }
  await new Promise((r) => setImmediate(r));
  env.win.runAllFrames();
  await new Promise((r) => setImmediate(r));

  const runtime = runtimes.get(panelId);
  assert.ok(runtime, `expected runtime ${panelId}`);
  assert.ok(runtime.pipeline.series.length > 0, `expected series bars loaded for ${panelId}`);
  const annotationCanvas = env.panelRoot.children.find((el) => el.dataset.chartSurface === "annotation");
  const annotationLog = env.canvasLogs.get(annotationCanvas);

  return {
    handle,
    runtime,
    env,
    indicator,
    annotationLog,
    async settle() {
      for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
      env.win.runAllFrames();
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    },
    emitTrade(time, price) {
      assert.ok(tradeCb, "trade callback must be attached");
      tradeCb({ time, price, qty: 1, isBuy: true, market, id: `${time}-${price}`, source: "live" });
    },
    latestMaValue(lineKey) {
      const series = runtime.pipeline.series;
      const prepared = movingAverageIndicatorDefinition.prepareData({
        ctx: {},
        view: {},
        series,
        rect: { top: 0, height: 100 },
        range: [0, series.length],
        instance: indicator,
        settings: indicator.settings,
        chart: { market, timeframe, intervalMs: runtime.pipeline.intervalMs },
        requestRefresh() {},
      });
      const plot = lineKey
        ? prepared.meta.series.find((s) => s.key === lineKey)
        : prepared.meta.series[0];
      return plot?.points.at(-1)?.value ?? null;
    },
  };
}

async function waitFor(predicate, label, rounds = 200) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${label}`);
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

test("CE#658: daily SMA(2) refreshes at 00:00 UTC rollover (105 -> 120) with zero per-tick fetches", async (t) => {
  installCommonEnv(t);
  const runtimes = installSharedHost(t);
  const dec11Close = Date.UTC(2026, 11, 11, 0, 0);
  const dec11Start = Date.UTC(2026, 11, 11, 23, 45);
  t.mock.timers.enable({ apis: ["Date"], now: dec11Start });
  t.after(() => t.mock.timers.reset());

  let dailyCloses = [100, 110];
  let dailyLastEnd = dec11Close;
  const fetchCalls = [];
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async (req) => {
      fetchCalls.push({ ...req, at: Date.now() });
      return makeCandlesFromCloses(dailyLastEnd, DAY, dailyCloses);
    },
  });

  const chart = await mountIntradayChart(t, runtimes, {
    panelId: "rollover-daily",
    bars: makeIntradayBars(dec11Start - 10 * M15, 11, M15, 110),
    lines: [{ id: "d2", method: "sma", period: 2, timeframe: "daily", color: "#44aaff", enabled: true }],
  });

  await waitFor(() => peekHigherTimeframeCandles(MARKET, "daily") !== null, "initial daily candles");
  await chart.settle();
  assert.equal(fetchCalls.length, 1);
  assert.equal(chart.latestMaValue("ma-d2"), 105);

  // Live ticks before midnight must NOT trigger HTF fetches.
  for (const offsetMin of [1, 5, 10, 14]) {
    t.mock.timers.setTime(dec11Start + offsetMin * MINUTE);
    chart.emitTrade(dec11Start + offsetMin * MINUTE, 112);
    await chart.settle();
  }
  assert.equal(fetchCalls.length, 1, "zero per-tick fetches before midnight UTC");

  // Cross 00:00 UTC into Dec 12: source now includes Dec 11 close = 130.
  const dec12 = Date.UTC(2026, 11, 12, 0, 0);
  dailyCloses = [100, 110, 130];
  dailyLastEnd = dec12;
  const opsBeforeRollover = chart.annotationLog.ops.length;
  t.mock.timers.setTime(dec12 + 5_000);
  chart.emitTrade(dec12 + 5_000, 131);

  await waitFor(() => fetchCalls.length === 2, "daily rollover fetch");
  await chart.settle();
  assert.equal(chart.latestMaValue("ma-d2"), 120, "SMA(2) updates from (100+110)/2=105 to (110+130)/2=120");
  assert.ok(chart.annotationLog.ops.length > opsBeforeRollover, "chart redrawn after rollover");

  // Subsequent ticks on Dec 12 must NOT re-fetch.
  t.mock.timers.setTime(dec12 + 60_000);
  chart.emitTrade(dec12 + 60_000, 132);
  await chart.settle();
  assert.equal(fetchCalls.length, 2, "zero per-tick fetches after midnight rollover");
});

test("CE#658: Monday 00:00 UTC refreshes weekly; Tuesday 00:00 UTC refreshes daily ONLY", async (t) => {
  installCommonEnv(t);
  const runtimes = installSharedHost(t);
  // Sunday 2026-12-13 23:45 UTC.
  const sunNight = Date.UTC(2026, 11, 13, 23, 45);
  const monDec14 = Date.UTC(2026, 11, 14, 0, 0);
  const tueDec15 = Date.UTC(2026, 11, 15, 0, 0);
  t.mock.timers.enable({ apis: ["Date"], now: sunNight });
  t.after(() => t.mock.timers.reset());

  let dailyCloses = [100, 110];
  let dailyLastEnd = Date.UTC(2026, 11, 13, 0, 0);
  let weeklyCloses = [200, 220];
  let weeklyLastEnd = Date.UTC(2026, 11, 7, 0, 0);
  const callsByTf = { daily: 0, weekly: 0 };

  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async (req) => {
      callsByTf[req.timeframe]++;
      return req.timeframe === "weekly"
        ? makeCandlesFromCloses(weeklyLastEnd, WEEK, weeklyCloses)
        : makeCandlesFromCloses(dailyLastEnd, DAY, dailyCloses);
    },
  });

  const chart = await mountIntradayChart(t, runtimes, {
    panelId: "rollover-weekly",
    bars: makeIntradayBars(sunNight - 8 * M15, 9, M15, 220),
    lines: [
      { id: "d2", method: "sma", period: 2, timeframe: "daily", color: "#44aaff", enabled: true },
      { id: "w2", method: "sma", period: 2, timeframe: "weekly", color: "#ffaa44", enabled: true },
    ],
  });

  await waitFor(() => callsByTf.daily === 1 && callsByTf.weekly === 1, "initial daily & weekly");
  await chart.settle();
  assert.equal(chart.latestMaValue("ma-d2"), 105);
  assert.equal(chart.latestMaValue("ma-w2"), 210);

  // Cross Monday 00:00 UTC -> both daily and weekly roll over.
  dailyCloses = [100, 110, 130];
  dailyLastEnd = monDec14;
  weeklyCloses = [200, 220, 260];
  weeklyLastEnd = monDec14;
  t.mock.timers.setTime(monDec14 + 5_000);
  chart.emitTrade(monDec14 + 5_000, 260);
  await waitFor(() => callsByTf.daily === 2 && callsByTf.weekly === 2, "Monday daily & weekly rollover");
  await chart.settle();
  assert.equal(chart.latestMaValue("ma-d2"), 120);
  assert.equal(chart.latestMaValue("ma-w2"), 240);

  // Cross Tuesday 00:00 UTC -> ONLY daily rolls over, weekly must stay untouched.
  dailyCloses = [100, 110, 130, 150];
  dailyLastEnd = tueDec15;
  t.mock.timers.setTime(tueDec15 + 5_000);
  chart.emitTrade(tueDec15 + 5_000, 265);
  await waitFor(() => callsByTf.daily === 3, "Tuesday daily rollover");
  await chart.settle();
  assert.equal(callsByTf.weekly, 2, "Tuesday midnight must NOT refresh weekly");
  assert.equal(chart.latestMaValue("ma-d2"), 140);
  assert.equal(chart.latestMaValue("ma-w2"), 240);
});

test("CE#658: visibilitychange wake-from-sleep refreshes overdue HTF candles without live trades", async (t) => {
  installCommonEnv(t);
  const runtimes = installSharedHost(t);
  const dec11 = Date.UTC(2026, 11, 11, 23, 45);
  const dec12Morning = Date.UTC(2026, 11, 12, 8, 15);
  t.mock.timers.enable({ apis: ["Date"], now: dec11 });
  t.after(() => t.mock.timers.reset());

  let closes = [100, 110];
  let lastEnd = Date.UTC(2026, 11, 11, 0, 0);
  let calls = 0;
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async () => {
      calls++;
      return makeCandlesFromCloses(lastEnd, DAY, closes);
    },
  });

  const chart = await mountIntradayChart(t, runtimes, {
    panelId: "rollover-wake",
    bars: makeIntradayBars(dec11 - 6 * M15, 7, M15, 110),
    lines: [{ id: "d2", method: "sma", period: 2, timeframe: "daily", color: "#44aaff", enabled: true }],
  });

  await waitFor(() => calls === 1, "initial fetch");
  await chart.settle();
  assert.equal(chart.latestMaValue("ma-d2"), 105);

  chart.env.doc.visibilityState = "hidden";
  t.mock.timers.setTime(dec12Morning);
  closes = [100, 110, 130];
  lastEnd = Date.UTC(2026, 11, 12, 0, 0);

  chart.env.doc.visibilityState = "visible";
  chart.env.doc.dispatchEvent({ type: "visibilitychange" });
  await waitFor(() => calls === 2, "wake visibilitychange fetch");
  await chart.settle();
  const refreshed = peekHigherTimeframeCandles(MARKET, "daily");
  assert.equal(refreshed?.length, 3, "visibilitychange refreshes overdue daily cache without live trades");
  assert.equal(refreshed?.at(-1)?.close, 130);
  assert.equal(refreshed?.at(-1)?.endTime, Date.UTC(2026, 11, 12, 0, 0));
  assert.equal(chart.latestMaValue("ma-d2"), 105, "Dec 11 bar keeps Dec 10 close without lookahead");
  chart.runtime.pipeline.series.upsertBar(makeIntradayBars(dec12Morning, 1, M15, 131)[0]);
  assert.equal(chart.latestMaValue("ma-d2"), 120, "Dec 12 bar immediately reads refreshed daily close");
  assert.equal(calls, 2, "no extra fetch needed after visibilitychange refresh");
});

test("CE#658: consumers on the same market share one in-flight rollover request", async (t) => {
  installCommonEnv(t);
  const runtimes = installSharedHost(t);
  const dec11Night = Date.UTC(2026, 11, 11, 23, 45);
  const dec12 = Date.UTC(2026, 11, 12, 0, 0);
  t.mock.timers.enable({ apis: ["Date"], now: dec11Night });
  t.after(() => t.mock.timers.reset());

  let rolloverCalls = 0;
  let resolveRollover;
  let initial = true;
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async () => {
      if (initial) {
        return makeCandlesFromCloses(Date.UTC(2026, 11, 11, 0, 0), DAY, [100, 110]);
      }
      rolloverCalls++;
      return new Promise((resolve) => { resolveRollover = resolve; });
    },
  });

  const bars = makeIntradayBars(dec11Night - 6 * M15, 7, M15, 110);
  const line = [{ id: "d2", method: "sma", period: 2, timeframe: "daily", color: "#44aaff", enabled: true }];
  const chartA = await mountIntradayChart(t, runtimes, { panelId: "shared-a", bars, lines: line });
  const chartB = await mountIntradayChart(t, runtimes, { panelId: "shared-b", bars, lines: line });
  await waitFor(() => peekHigherTimeframeCandles(MARKET, "daily") !== null, "initial shared cache");
  await chartA.settle();
  await chartB.settle();

  initial = false;
  t.mock.timers.setTime(dec12 + 5_000);
  chartA.emitTrade(dec12 + 5_000, 130);
  chartB.emitTrade(dec12 + 5_000, 130);

  assert.equal(rolloverCalls, 1, "both charts on the same market share one in-flight rollover fetch");
  resolveRollover(makeCandlesFromCloses(dec12, DAY, [100, 110, 130]));
  await chartA.settle();
  await chartB.settle();
  assert.equal(chartA.latestMaValue("ma-d2"), 120);
  assert.equal(chartB.latestMaValue("ma-d2"), 120);
});

test("CE#658: bounded retry retries stale rollover up to [5s, 15s, 45s] and stops when fresh or exhausted", async (t) => {
  installCommonEnv(t);
  assert.deepEqual(HIGHER_TIMEFRAME_ROLLOVER_RETRY_DELAYS_MS, [5_000, 15_000, 45_000]);
  const dec12 = Date.UTC(2026, 11, 12, 0, 0);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: dec12 });
  t.after(() => t.mock.timers.reset());

  const beforeRetries = snapshotPerformanceTelemetry().counters["indicator.htf.rollover.retry"] ?? 0;
  let calls = 0;
  let readyAfter = 3; // initial + 2 retries stale, 3rd fetch (2nd retry) returns fresh.
  const owner = {};
  retainHigherTimeframeCandles(owner, [{ market: "RETRY:A", timeframe: "daily" }]);
  const fetchA = async () => {
    calls++;
    const end = calls >= readyAfter ? dec12 : Date.UTC(2026, 11, 11, 0, 0);
    const closes = calls >= readyAfter ? [100, 110, 130] : [100, 110];
    return makeCandlesFromCloses(end, DAY, closes);
  };

  await requestHigherTimeframeCandles(
    fetchA,
    { market: "RETRY:A", timeframe: "daily", bars: 32 },
    Date.now(),
    { retryOnStale: true, now: () => Date.now() },
  );
  assert.equal(calls, 1);

  t.mock.timers.tick(5_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2, "retry #1 at 5s");

  t.mock.timers.tick(15_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3, "retry #2 at 15s returns fresh close");
  assert.equal(peekHigherTimeframeCandles("RETRY:A", "daily")?.at(-1)?.close, 130);

  t.mock.timers.tick(120_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3, "retries stop once close is ready");
  const afterRetries = snapshotPerformanceTelemetry().counters["indicator.htf.rollover.retry"] ?? 0;
  assert.equal(afterRetries - beforeRetries, 2);

  // Exhaustion case: always stale -> capped at 3 retries (4 total calls).
  let callsB = 0;
  const fetchB = async () => {
    callsB++;
    return makeCandlesFromCloses(Date.UTC(2026, 11, 11, 0, 0), DAY, [100, 110]);
  };
  await requestHigherTimeframeCandles(
    fetchB,
    { market: "RETRY:B", timeframe: "daily", bars: 32 },
    Date.now(),
    { retryOnStale: true, now: () => Date.now() },
  );
  assert.equal(callsB, 1);
  for (const delay of HIGHER_TIMEFRAME_ROLLOVER_RETRY_DELAYS_MS) {
    t.mock.timers.tick(delay);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(callsB, 4, "1 initial + 3 bounded retries");
  t.mock.timers.tick(120_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(callsB, 4, "no further retries after exhaustion");

  // Release clears armed timer cleanly.
  let callsC = 0;
  const ownerC = {};
  retainHigherTimeframeCandles(ownerC, [{ market: "RETRY:C", timeframe: "daily" }]);
  await requestHigherTimeframeCandles(
    async () => {
      callsC++;
      return makeCandlesFromCloses(Date.UTC(2026, 11, 11, 0, 0), DAY, [100, 110]);
    },
    { market: "RETRY:C", timeframe: "daily", bars: 32 },
    Date.now(),
    { retryOnStale: true, now: () => Date.now() },
  );
  assert.equal(callsC, 1);
  releaseHigherTimeframeCandles(ownerC, { pruneUnpinned: true });
  t.mock.timers.tick(60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(callsC, 1, "releasing owner cancels armed retry timer");
});

test("CE#658: worker transfer updates HTF series and triggers indicator redraw", async (t) => {
  installCommonEnv(t);
  const prevWorkerRaf = globalThis.requestAnimationFrame;
  const prevWorkerCaf = globalThis.cancelAnimationFrame;
  const rafQueue = [];
  let nextWorkerRafId = 1;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextWorkerRafId++;
    rafQueue.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx !== -1) rafQueue.splice(idx, 1);
  };
  const flushRaf = () => {
    const batch = rafQueue.splice(0);
    for (const item of batch) item.cb();
    return batch.length;
  };
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const canvases = [];
  const canvasLogs = [];

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "worker-658",
    marketId: MARKET,
    timeframe: "15m",
    intervalMs: M15,
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    createScratchCanvas: () => {
      const log = { ops: [] };
      const c = {
        width: 640,
        height: 360,
        getContext: (kind) => (kind === "2d" ? makeRecording2dContext(c, log) : null),
      };
      canvases.push(c);
      canvasLogs.push(log);
      return c;
    },
  });
  t.after(() => {
    try {
      runtime.dispose();
      bridge.dispose();
    } finally {
      if (prevWorkerRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevWorkerRaf;
      if (prevWorkerCaf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = prevWorkerCaf;
    }
  });
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });

  const bridge = new WorkerChartHostBridge({ panelId: "worker-658", marketId: MARKET });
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

  const dec11 = Date.UTC(2026, 11, 11, 0, 0);
  const dec12 = Date.UTC(2026, 11, 12, 0, 0);
  const bars = makeIntradayBars(dec12, 8, M15, 130);
  historyPorts.portA.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId: "worker-658",
    marketId: MARKET,
    generation: 0,
    seq: 1,
    revision: 1,
    payload: {
      timeframe: "15m",
      hasMore: false,
      chunkIndex: 0,
      bars: bars.map((bar) => ({
        time: bar.startTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        delta: bar.delta,
        count: bar.count,
      })),
    },
  });

  const maIndicator = {
    id: "w-ma",
    type: "moving-average",
    title: "MA",
    visible: true,
    paneId: "price",
    order: 0,
    placement: "price-overlay",
    settings: {
      ...movingAverageIndicatorDefinition.defaultSettings(),
      lines: [{ id: "d2", method: "sma", period: 2, timeframe: "daily", color: "#44aaff", enabled: true }],
    },
  };
  bridge.sendStateUpdate({ indicators: [maIndicator] });
  bridge.sendHigherTimeframeCandles(MARKET, "daily", makeCandlesFromCloses(dec11, DAY, [100, 110]));
  await waitFor(() => peekHigherTimeframeCandles(MARKET, "daily") !== null, "worker initial seed");
  flushRaf();
  await new Promise((r) => setImmediate(r));
  flushRaf();
  const opsBefore = canvasLogs[1].ops.length;
  assert.ok(opsBefore > 0, "worker rendered initial frame");

  bridge.sendHigherTimeframeCandles(MARKET, "daily", makeCandlesFromCloses(dec12, DAY, [100, 110, 130]));
  await waitFor(() => peekHigherTimeframeCandles(MARKET, "daily")?.length === 3, "worker rollover seed");
  flushRaf();
  await new Promise((r) => setImmediate(r));
  flushRaf();
  assert.ok(canvasLogs[1].ops.length > opsBefore, "worker redraw after HTF update");

  const prepared = movingAverageIndicatorDefinition.prepareData({
    ctx: {},
    view: {},
    series: runtime.series,
    rect: { top: 0, height: 100 },
    range: [0, runtime.series.length],
    instance: maIndicator,
    settings: maIndicator.settings,
    chart: { market: MARKET, timeframe: "15m", intervalMs: M15 },
    requestRefresh() {},
  });
  assert.equal(prepared.meta.series[0].points.at(-1).value, 120);
});

test("CE#658: Replay asOfTime prevents future HTF closes from leaking in host and derived paths", (t) => {
  installCommonEnv(t);
  const dec9 = Date.UTC(2026, 11, 9, 0, 0);
  const dec12 = Date.UTC(2026, 11, 12, 0, 0);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 12, 0) });
  t.after(() => t.mock.timers.reset());

  // Host path: cache already has Dec 9 (100), Dec 10 (110), Dec 11 (130 -> closed at Dec 12 00:00).
  const owner = {};
  retainHigherTimeframeCandles(owner, [{ market: MARKET, timeframe: "daily" }]);
  t.after(() => releaseHigherTimeframeCandles(owner, { pruneUnpinned: true }));
  const candles = makeCandlesFromCloses(dec12, DAY, [100, 110, 130]);
  // Seed directly via requestHigherTimeframeCandles so cache holds all 3 closed days.
  // Use synchronous series spanning Dec 9..Dec 12.
  const bars = [];
  for (let d = 0; d < 4; d++) {
    const dayStart = dec9 + d * DAY;
    const close = d === 0 ? 100 : d === 1 ? 110 : d === 2 ? 130 : 140;
    for (let q = 0; q < 96; q++) {
      bars.push(makeBar(dayStart + q * M15, close));
    }
  }
  const series = new FootprintSeries({ intervalMs: M15, priceStep: 1 });
  series.loadBars(bars);

  const instance = {
    id: "replay-ma",
    type: "moving-average",
    title: "MA",
    visible: true,
    paneId: "price",
    order: 0,
    placement: "price-overlay",
    settings: {
      ...movingAverageIndicatorDefinition.defaultSettings(),
      lines: [{ id: "d2", method: "sma", period: 2, timeframe: "daily", color: "#44aaff", enabled: true }],
    },
  };

  // Populate host cache via fetch.
  return requestHigherTimeframeCandles(
    async () => candles,
    { market: MARKET, timeframe: "daily", bars: 32 },
    Date.now(),
  ).then(() => {
    const replayMidDec11 = Date.UTC(2026, 11, 11, 12, 0);
    const hostDuringReplay = movingAverageIndicatorDefinition.prepareData({
      ctx: {},
      view: {},
      series,
      rect: { top: 0, height: 100 },
      range: [0, series.length],
      instance,
      settings: instance.settings,
      chart: { market: MARKET, timeframe: "15m", intervalMs: M15, asOfTime: replayMidDec11 },
      requestRefresh() {},
    });
    assert.equal(
      hostDuringReplay.meta.series[0].points.at(-1).value,
      105,
      "host HTF path must filter out future close at Dec 12 00:00 when asOfTime is Dec 11 12:00",
    );

    // Advance asOfTime past Dec 12 00:00 on the same series: incremental cache must invalidate and update to 120.
    const hostAfterDec12 = movingAverageIndicatorDefinition.prepareData({
      ctx: {},
      view: {},
      series,
      rect: { top: 0, height: 100 },
      range: [0, series.length],
      instance,
      settings: instance.settings,
      chart: { market: MARKET, timeframe: "15m", intervalMs: M15, asOfTime: Date.UTC(2026, 11, 12, 1, 0) },
      requestRefresh() {},
    });
    assert.equal(hostAfterDec12.meta.series[0].points.at(-1).value, 120);

    // Derived fallback path (market with no host cache) must also enforce asOfTime cutoff.
    const derivedDuringReplay = movingAverageIndicatorDefinition.prepareData({
      ctx: {},
      view: {},
      series,
      rect: { top: 0, height: 100 },
      range: [0, series.length],
      instance: { ...instance, id: "replay-ma-derived" },
      settings: instance.settings,
      chart: { market: "FIXTURE:no-host", timeframe: "15m", intervalMs: M15, asOfTime: replayMidDec11 },
      requestRefresh() {},
    });
    assert.equal(
      derivedDuringReplay.meta.series[0].points.at(-1).value,
      105,
      "derived HTF fallback must respect asOfTime cutoff",
    );
  });
});
