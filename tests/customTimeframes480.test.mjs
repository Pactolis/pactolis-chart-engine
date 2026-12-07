import test from "node:test";
import assert from "node:assert/strict";

import * as timeframesMod from "../dist/core/timeframes.js";
import * as parseTfMod from "../dist/features/chart/parseTimeframeInput.js";
import { bucketStart, bucketEnd, DAY_MS } from "../dist/core/time.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { HISTORY_MAX_WINDOW_BARS } from "../dist/features/chart/historyWindowPolicy.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { View } from "../dist/core/engine/view.js";
import { configureIndicatorDataSource, indicatorDataSource } from "../dist/features/indicators/indicatorDataSource.js";
import { liquidationsIndicatorDefinition } from "../dist/features/indicators/builtins/liquidations.js";
import { crossExchangeOpenInterestIndicatorDefinition } from "../dist/features/indicators/builtins/crossExchangeOpenInterest.js";
import { newMoneyIndicatorDefinition } from "../dist/features/indicators/builtins/newMoney.js";
import { volumeProfileIndicatorDefinition } from "../dist/features/indicators/builtins/volumeProfile.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeServices({ priceStep = 1 } = {}) {
  const subscribers = new Map();
  return {
    subscribeToTrades(market, cb) {
      if (!subscribers.has(market)) subscribers.set(market, new Set());
      subscribers.get(market).add(cb);
      return () => subscribers.get(market)?.delete(cb);
    },
    fetchPriceStep: async () => priceStep,
    fetchPricePrecision: async () => 2,
    triggerAutoSync: () => {},
    _emit(market, trade) {
      for (const cb of subscribers.get(market) ?? []) cb(trade);
    },
  };
}

function makeIndicatorCtx(series, def, settingsOverrides = {}, chartOverrides = {}) {
  const settings = { ...def.defaultSettings(), ...settingsOverrides };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 200 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: [0, series.length],
    instance: {
      id: `test-${def.type}`,
      type: def.type,
      title: def.name,
      visible: true,
      paneId: `pane-${def.type}`,
      order: 0,
      settings,
    },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: chartOverrides.timeframe ?? "45m",
      intervalMs: chartOverrides.intervalMs ?? series.config.intervalMs,
      ...chartOverrides,
    },
    requestRefresh: () => {},
  };
}

function withMockIndicatorDataSource(mock, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource(mock);
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

async function loadAggregateModule() {
  return import("../dist/core/model/aggregateFootprintBars.js").catch(() => null);
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  return {
    portA: {
      postMessage(data) {
        for (const fn of [...listenersB]) fn({ data });
      },
      addEventListener(_type, fn) { listenersA.add(fn); },
      removeEventListener(_type, fn) { listenersA.delete(fn); },
      start() {},
      close() {},
    },
    portB: {
      postMessage(data) {
        for (const fn of [...listenersA]) fn({ data });
      },
      addEventListener(_type, fn) { listenersB.add(fn); },
      removeEventListener(_type, fn) { listenersB.delete(fn); },
      start() {},
      close() {},
    },
  };
}

function makeMockCanvas(width = 640, height = 360) {
  const ctx2d = {
    canvas: null,
    fillStyle: "",
    strokeStyle: "",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    setTransform() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    fillText() {},
    strokeText() {},
    measureText(text) { return { width: String(text ?? "").length * 6 }; },
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    closePath() {},
    setLineDash() {},
    drawImage() {},
    createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    getImageData(_x, _y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData() {},
  };
  const canvas = {
    width,
    height,
    getContext(kind) {
      if (kind === "2d") {
        ctx2d.canvas = canvas;
        return ctx2d;
      }
      return null;
    },
  };
  return canvas;
}

// ── 1. Pure base-timeframe selector & TIMEFRAMES regression ──────────────────

test("CE#480 regression: all listed TIMEFRAMES (1m..12M) stay unchanged with factor=1", () => {
  const expectedLabels = [
    "1m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h",
    "1d", "3d", "1w", "2w", "1M", "2M", "3M", "6M", "12M",
  ];
  assert.deepEqual(timeframesMod.TIMEFRAMES.map((tf) => tf.label), expectedLabels);
  assert.equal(typeof timeframesMod.selectBaseTimeframe, "function", "selectBaseTimeframe must be exported");
  for (const tf of timeframesMod.TIMEFRAMES) {
    assert.equal(parseTfMod.parseTimeframeInput(tf.label), tf.label);
    const selected = timeframesMod.selectBaseTimeframe(tf.ms);
    assert.ok(selected, `selectBaseTimeframe must resolve ${tf.label}`);
    assert.equal(selected.isCustom, false);
    assert.equal(selected.baseLabel, tf.label);
    assert.equal(selected.baseMs, tf.ms);
    assert.equal(selected.factor, 1);
  }
});

test("CE#480 pure base-timeframe selector picks largest dividing BE-supported listed timeframe", () => {
  assert.equal(typeof timeframesMod.selectBaseTimeframe, "function", "selectBaseTimeframe must be exported");
  assert.equal(typeof timeframesMod.resolveTimeframeSpec, "function", "resolveTimeframeSpec must be exported");

  const cases = [
    ["45m", 45 * MIN_MS, "15m", 15 * MIN_MS, 3],
    ["90m", 90 * MIN_MS, "30m", 30 * MIN_MS, 3],
    ["3h", 3 * HOUR_MS, "1h", HOUR_MS, 3],
    ["2d", 2 * DAY_MS, "1d", DAY_MS, 2],
    ["6d", 6 * DAY_MS, "3d", 3 * DAY_MS, 2],
    ["3m", 3 * MIN_MS, "1m", MIN_MS, 3],
    ["10m", 10 * MIN_MS, "5m", 5 * MIN_MS, 2],
    ["20m", 20 * MIN_MS, "5m", 5 * MIN_MS, 4],
    ["4d", 4 * DAY_MS, "1d", DAY_MS, 4],
  ];

  for (const [label, targetMs, baseLabel, baseMs, factor] of cases) {
    const byMs = timeframesMod.selectBaseTimeframe(targetMs);
    const byLabel = timeframesMod.resolveTimeframeSpec(label);
    assert.deepEqual(byMs, { label, ms: targetMs, isCustom: true, baseLabel, baseMs, factor });
    assert.deepEqual(byLabel, byMs);
  }
  assert.equal(timeframesMod.selectBaseTimeframe(16 * HOUR_MS), null);
  assert.equal(timeframesMod.selectBaseTimeframe(34 * MIN_MS), null);
});

// ── 2. Parser acceptance, rejection messages & canonical labels ──────────────

test("CE#480 parser accepts valid custom timeframes and rejects invalid ones with explicit error messages", () => {
  assert.equal(typeof parseTfMod.parseTimeframeInputResult, "function", "parseTimeframeInputResult must be exported");

  const valid = [
    ["3m", "3m"],
    ["10m", "10m"],
    ["10", "10m"],
    ["20m", "20m"],
    ["45m", "45m"],
    ["90m", "90m"],
    ["3h", "3h"],
    ["3H", "3h"],
    ["6h", "6h"],
    ["8h", "8h"],
    ["12h", "12h"],
    ["2d", "2d"],
    ["2D", "2d"],
    ["4d", "4d"],
    ["5d", "5d"],
    ["6d", "6d"],
  ];
  for (const [raw, expected] of valid) {
    assert.equal(parseTfMod.parseTimeframeInput(raw), expected);
    const res = parseTfMod.parseTimeframeInputResult(raw);
    assert.equal(res.ok, true);
    assert.equal(res.label, expected);
  }

  const rejected = ["34m", "50m", "5h", "16h", "36h", "3w", "4M", "2y", "1.5h", "0", "-5m", "366d", ""];
  for (const raw of rejected) {
    assert.equal(parseTfMod.parseTimeframeInput(raw), null, `expected null for ${raw}`);
    const res = parseTfMod.parseTimeframeInputResult(raw);
    assert.equal(res.ok, false, `expected ok=false for ${raw}`);
    assert.equal(typeof res.code, "string");
    assert.equal(typeof res.message, "string");
    assert.ok(res.message.length > 0, `expected non-empty message for ${raw}`);
  }

  // Keyboard submission exposes explicit error/message when rejected (e.g. 16h, 34m)
  let state = { buffer: "", invalid: false };
  let submission = null;
  for (const key of ["1", "6", "h", "Enter"]) {
    const t = parseTfMod.nextTimeframeInputState(state, { key });
    state = t.state;
    if (t.submission) submission = t.submission;
  }
  assert.equal(submission?.raw, "16h");
  assert.equal(submission?.label, null);
  assert.equal(typeof submission?.message, "string");
  assert.ok((submission?.message?.length ?? 0) > 0);
});

test("CE#480 timeframeLabelForInterval returns canonical custom labels instead of raw ms strings", async () => {
  assert.equal(typeof timeframesMod.timeframeLabelForInterval, "function", "timeframeLabelForInterval must be exported");
  assert.equal(timeframesMod.timeframeLabelForInterval(45 * MIN_MS), "45m");
  assert.equal(timeframesMod.timeframeLabelForInterval(90 * MIN_MS), "90m");
  assert.equal(timeframesMod.timeframeLabelForInterval(3 * HOUR_MS), "3h");
  assert.equal(timeframesMod.timeframeLabelForInterval(2 * DAY_MS), "2d");
  assert.equal(timeframesMod.timeframeLabelForInterval(6 * DAY_MS), "6d");

  const svc = makeServices();
  const pipeline = new ChartDataPipeline({
    market: "BINANCE_FUTURES:btcusdt",
    intervalMs: 45 * MIN_MS,
    priceStep: 1,
    services: svc,
  });
  const bar = historyBar(T0, { open: 100, high: 101, low: 99, close: 100, volume: 1, delta: 0, count: 1 });
  const readiness = pipeline.getOpenBucketReadiness(bar, { now: T0 + 60_000 });
  assert.equal(readiness.timeframe, "45m");
  pipeline.dispose();
});

// ── 3. Deterministic aggregation & parity ────────────────────────────────────

test("CE#480 aggregation equivalence: 1m->45m matches 15m->45m across OHLC, volume, delta, count, liquidations, deltaBySize, cells", async () => {
  const aggMod = await loadAggregateModule();
  assert.ok(aggMod && typeof aggMod.aggregateFootprintBars === "function", "aggregateFootprintBars must be exported");
  const { aggregateFootprintBars } = aggMod;

  const oneMinBars = [];
  for (let m = 0; m < 45; m++) {
    const startTime = T0 + m * MIN_MS;
    const basePrice = 100 + (m % 5);
    const isBuy = m % 2 === 0;
    const qty = m + 1;
    const liqBuy = m === 10 ? 2 : 0;
    const liqSell = m === 25 ? 3 : 0;
    const dbs = new Array(10).fill(0);
    dbs[m % 10] = isBuy ? qty : -qty;
    oneMinBars.push(historyBar(startTime, {
      open: basePrice,
      high: basePrice + 2,
      low: basePrice - 1,
      close: basePrice + 1,
      volume: qty,
      delta: isBuy ? qty : -qty,
      count: 2,
      liquidationBuyVol: liqBuy,
      liquidationSellVol: liqSell,
      deltaBySize: dbs,
      cells: [{
        priceBin: basePrice,
        buyVol: isBuy ? qty : 0,
        sellVol: isBuy ? 0 : qty,
        count: 2,
        buyCount: isBuy ? 2 : 0,
        sellCount: isBuy ? 0 : 2,
        liquidationBuyVol: liqBuy,
        liquidationSellVol: liqSell,
      }],
    }));
  }

  const fifteenMinBars = aggregateFootprintBars(oneMinBars, 15 * MIN_MS);
  assert.equal(fifteenMinBars.length, 3);

  const from1m = aggregateFootprintBars(oneMinBars, 45 * MIN_MS);
  const from15m = aggregateFootprintBars(fifteenMinBars, 45 * MIN_MS);
  const fromReversed15m = aggregateFootprintBars([...fifteenMinBars].reverse(), 45 * MIN_MS);

  assert.equal(from1m.length, 1);
  assert.deepEqual(from1m[0], from15m[0]);
  assert.deepEqual(from15m[0], fromReversed15m[0]);
  assert.equal(from1m[0].startTime, T0);
  assert.equal(from1m[0].open, oneMinBars[0].open);
  assert.equal(from1m[0].close, oneMinBars[44].close);
});

test("CE#480 1d->2d aggregation aligns to bucketStart and carries worst-component completeness status", async () => {
  const aggMod = await loadAggregateModule();
  assert.ok(aggMod && typeof aggMod.aggregateFootprintBars === "function", "aggregateFootprintBars must be exported");
  const { aggregateFootprintBars } = aggMod;

  const targetMs = 2 * DAY_MS;
  const anchor = bucketStart(T0, targetMs);
  const day1 = historyBar(anchor, {
    open: 100, high: 110, low: 95, close: 105, volume: 10, delta: 4, count: 5,
    completeness: "complete",
    cells: [{ priceBin: 100, buyVol: 7, sellVol: 3, count: 5 }],
  });
  const day2 = historyBar(anchor + DAY_MS, {
    open: 105, high: 115, low: 102, close: 112, volume: 20, delta: 6, count: 8,
    completeness: "partial",
    cells: [{ priceBin: 100, buyVol: 6, sellVol: 4, count: 3 }, { priceBin: 110, buyVol: 7, sellVol: 3, count: 5 }],
  });
  const day3 = historyBar(anchor + 2 * DAY_MS, {
    open: 112, high: 120, low: 110, close: 118, volume: 15, delta: 3, count: 4,
    completeness: "provisional",
    cells: [{ priceBin: 115, buyVol: 9, sellVol: 6, count: 4 }],
  });

  const agg = aggregateFootprintBars([day3, day2, day1], targetMs);
  assert.equal(agg.length, 2);
  assert.equal(agg[0].startTime, anchor);
  assert.equal(agg[0].open, 100);
  assert.equal(agg[0].high, 115);
  assert.equal(agg[0].low, 95);
  assert.equal(agg[0].close, 112);
  assert.equal(agg[0].volume, 30);
  assert.equal(agg[0].delta, 10);
  assert.equal(agg[0].count, 13);
  assert.equal(agg[0].completeness, "partial");
  assert.equal(agg[0].cells.get(100)?.buyVol, 13);
  assert.equal(agg[0].cells.get(100)?.sellVol, 7);
  assert.equal(agg[0].cells.get(100)?.count, 8);
  assert.equal(agg[1].startTime, anchor + targetMs);
  assert.equal(agg[1].completeness, "provisional");
});

// ── 4. History loading, alignment, load-order invariance & max-bar cap ───────

test("CE#480 ChartDataPipeline loads base timeframe, aligns boundaries, and produces identical bars under two load orders", async (t) => {
  const targetMs = 45 * MIN_MS;
  const baseMs = 15 * MIN_MS;
  const baseBars = [];
  for (let i = 0; i < 9; i++) {
    const startTime = T0 + i * baseMs;
    baseBars.push(historyBar(startTime, {
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
      volume: 10 + i,
      delta: i % 2 === 0 ? 4 : -2,
      count: 3,
      cells: [{ priceBin: 100 + (i % 3), buyVol: 6 + i, sellVol: 4, count: 3 }],
    }));
  }

  const queries = [];
  useFakeChartDataSource(t, {
    history: (q) => {
      queries.push({ kind: q.kind, interval: q.interval, from: q.from, to: q.to });
      return baseBars.filter((bar) => bar.startTime >= q.from && bar.startTime <= q.to);
    },
  });

  const runOrder = async (windows) => {
    const pipeline = new ChartDataPipeline({
      market: "BINANCE_FUTURES:btcusdt",
      intervalMs: targetMs,
      priceStep: 1,
      services: makeServices(),
    });
    for (const w of windows) {
      await pipeline.loadHistory(w);
    }
    const result = pipeline.series.list();
    pipeline.dispose();
    return result;
  };

  // Order 1: older-then-newer with unaligned boundaries inside target buckets
  const barsOrder1 = await runOrder([
    { from: T0 + 15 * MIN_MS, to: T0 + 75 * MIN_MS },
    { from: T0 + 45 * MIN_MS, to: T0 + 120 * MIN_MS },
  ]);
  // Order 2: newer-then-older with unaligned boundaries
  const barsOrder2 = await runOrder([
    { from: T0 + 45 * MIN_MS, to: T0 + 120 * MIN_MS },
    { from: T0 + 15 * MIN_MS, to: T0 + 75 * MIN_MS },
  ]);

  assert.ok(queries.length >= 4);
  for (const q of queries) {
    assert.equal(q.interval, baseMs, "ChartDataPipeline must request base 15m interval from chartDataSource");
    assert.equal(bucketStart(q.from, targetMs), q.from, "request from must align to target 45m boundary");
    assert.equal(q.to + 1, bucketEnd(bucketStart(q.to, targetMs), targetMs), "request to must align to target 45m end");
  }

  assert.equal(barsOrder1.length, 3);
  assert.deepEqual(barsOrder1, barsOrder2);
  assert.equal(barsOrder1[0].startTime, T0);
  assert.equal(barsOrder1[0].open, 100);
  assert.equal(barsOrder1[0].close, 103);
  assert.equal(barsOrder1[0].volume, 10 + 11 + 12);
});

test("CE#480 base history load never exceeds HISTORY_MAX_WINDOW_BARS per request", async (t) => {
  const targetMs = 45 * MIN_MS;
  const baseMs = 15 * MIN_MS;
  const targetBarCount = Math.floor(HISTORY_MAX_WINDOW_BARS / 3) + 100;
  const from = T0;
  const to = T0 + targetBarCount * targetMs - 1;

  const seenRequests = [];
  useFakeChartDataSource(t, {
    history: (q) => {
      seenRequests.push({ interval: q.interval, from: q.from, to: q.to });
      return [];
    },
  });

  const pipeline = new ChartDataPipeline({
    market: "BINANCE_FUTURES:btcusdt",
    intervalMs: targetMs,
    priceStep: 1,
    services: makeServices(),
  });
  await pipeline.loadHistory({ from, to });
  pipeline.dispose();

  assert.ok(seenRequests.length >= 2, "must split oversized custom-timeframe window into multiple base requests");
  for (const req of seenRequests) {
    assert.equal(req.interval, baseMs);
    const requestedBaseBars = Math.floor((req.to - req.from) / baseMs) + 1;
    assert.ok(
      requestedBaseBars <= HISTORY_MAX_WINDOW_BARS,
      `requested ${requestedBaseBars} base bars > ${HISTORY_MAX_WINDOW_BARS}`,
    );
  }
});

// ── 5. Live trade bucketing at arbitrary intervalMs ──────────────────────────

test("CE#480 live trades bucket directly at custom intervalMs (45m and 2d)", () => {
  for (const intervalMs of [45 * MIN_MS, 2 * DAY_MS]) {
    const svc = makeServices({ priceStep: 1 });
    const pipeline = new ChartDataPipeline({
      market: "BINANCE_FUTURES:btcusdt",
      intervalMs,
      priceStep: 1,
      services: svc,
    });
    const baseBucket = bucketStart(T0, intervalMs);
    svc._emit("BINANCE_FUTURES:btcusdt", {
      time: baseBucket + 5 * MIN_MS,
      price: 100,
      qty: 2,
      isBuy: true,
      market: "BINANCE_FUTURES:btcusdt",
      source: "live",
    });
    svc._emit("BINANCE_FUTURES:btcusdt", {
      time: baseBucket + intervalMs - 1_000,
      price: 100.2,
      qty: 3,
      isBuy: false,
      market: "BINANCE_FUTURES:btcusdt",
      source: "live",
    });
    assert.equal(pipeline.series.length, 1);
    const bar = pipeline.series.at(0);
    assert.ok(bar);
    assert.equal(bar.startTime, baseBucket);
    assert.equal(bar.open, 100);
    assert.equal(bar.close, 100.2);
    assert.equal(bar.volume, 5);
    assert.equal(bar.delta, -1);
    pipeline.dispose();
  }
});

// ── 6. Indicators resampling & unsupported handling ──────────────────────────

test("CE#480 indicators fetch dividing base timeframe for custom timeframes and return unsupported for unscalable ones", () => {
  const targetMs = 45 * MIN_MS;
  const series = new FootprintSeries({ intervalMs: targetMs, priceStep: 1 });
  series.loadBars([
    historyBar(T0, { open: 100, high: 105, low: 98, close: 103, volume: 30, delta: 5, count: 10 }),
    historyBar(T0 + targetMs, { open: 103, high: 108, low: 101, close: 106, volume: 40, delta: 8, count: 12 }),
  ]);

  const liqRequests = [];
  const oiRequests = [];

  withMockIndicatorDataSource({
    requestLiquidationSeries(input) {
      liqRequests.push({ timeframe: input.timeframe, intervalMs: input.intervalMs });
      return {
        status: "ready",
        data: {
          source: "coinalyze",
          base: "BTC",
          interval: "15min",
          from: T0,
          to: T0 + 2 * targetMs,
          selectedExchanges: ["binancef"],
          selectedMarketTypes: ["futuresUsdPerp"],
          symbols: ["BTCUSDT_PERP.A"],
          points: [
            { time: T0, longLiquidationsUsd: 100, shortLiquidationsUsd: 50, totalLiquidationsUsd: 150, liquidationDeltaUsd: -50, components: [] },
            { time: T0 + 15 * MIN_MS, longLiquidationsUsd: 200, shortLiquidationsUsd: 25, totalLiquidationsUsd: 225, liquidationDeltaUsd: -175, components: [] },
            { time: T0 + 30 * MIN_MS, longLiquidationsUsd: 0, shortLiquidationsUsd: 125, totalLiquidationsUsd: 125, liquidationDeltaUsd: 125, components: [] },
          ],
        },
      };
    },
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => { throw new Error("unused"); },
    requestOpenInterestSeries(input) {
      oiRequests.push({ timeframe: input.timeframe, intervalMs: input.intervalMs });
      return {
        status: "ready",
        data: {
          status: "ok",
          unit: "base",
          resolution: "15m",
          venues: [{
            venue: "binance",
            points: [
              { time: T0, value: 1000 },
              { time: T0 + 15 * MIN_MS, value: 1020 },
              { time: T0 + 30 * MIN_MS, value: 1050 },
              { time: T0 + 45 * MIN_MS, value: 1080 },
              { time: T0 + 60 * MIN_MS, value: 1100 },
              { time: T0 + 75 * MIN_MS, value: 1150 },
            ],
          }],
        },
      };
    },
  }, () => {
    const liqPrepared = liquidationsIndicatorDefinition.prepareData(
      makeIndicatorCtx(series, liquidationsIndicatorDefinition, {}, { timeframe: "45m", intervalMs: targetMs }),
    );
    assert.equal(liqPrepared.status, "ok");
    assert.equal(liqRequests[0].timeframe, "15m");
    assert.equal(liqRequests[0].intervalMs, 15 * MIN_MS);
    assert.equal(liqPrepared.points[0].longLiquidationsUsd, 300);
    assert.equal(liqPrepared.points[0].shortLiquidationsUsd, 200);

    const oiPrepared = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeIndicatorCtx(series, crossExchangeOpenInterestIndicatorDefinition, { unit: "base" }, { timeframe: "45m", intervalMs: targetMs }),
    );
    assert.equal(oiPrepared.status, "ok");
    assert.equal(oiRequests[0].timeframe, "15m");
    assert.equal(oiPrepared.points[0].openInterestBase, 1050);
    assert.equal(oiPrepared.points[1].openInterestBase, 1150);
    assert.equal(oiPrepared.points[1].openInterestDeltaBase, 100);

    const nmPrepared = newMoneyIndicatorDefinition.prepareData(
      makeIndicatorCtx(series, newMoneyIndicatorDefinition, {}, { timeframe: "45m", intervalMs: targetMs }),
    );
    assert.equal(nmPrepared.status, "ok");

    const vpPrepared = volumeProfileIndicatorDefinition.prepareData(
      makeIndicatorCtx(series, volumeProfileIndicatorDefinition, { profileMetric: "oi-delta" }, { timeframe: "45m", intervalMs: targetMs }),
    );
    assert.equal(vpPrepared.status, "ok");

    // Unscalable / invalid interval (16h or 34m) must return unsupported without throwing
    const badSeries = new FootprintSeries({ intervalMs: 34 * MIN_MS, priceStep: 1 });
    const badLiq = liquidationsIndicatorDefinition.prepareData(
      makeIndicatorCtx(badSeries, liquidationsIndicatorDefinition, {}, { timeframe: "34m", intervalMs: 34 * MIN_MS }),
    );
    assert.equal(badLiq.status, "unsupported");
    const badOi = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeIndicatorCtx(badSeries, crossExchangeOpenInterestIndicatorDefinition, {}, { timeframe: "16h", intervalMs: 16 * HOUR_MS }),
    );
    assert.equal(badOi.status, "unsupported");
  });
});

// ── 7. Worker runtime parity for custom timeframes ───────────────────────────

test("CE#480 ChartWorkerPanelRuntime supports custom timeframe (45m) with base history aggregation, cells, and live ticks", async () => {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "worker-custom-tf-480",
    marketId: "BINANCE_FUTURES:btcusdt",
    timeframe: "45m",
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeMockCanvas(640, 360),
  });
  runtime.attachPorts({
    mainPort: mainPorts.portB,
    historyPort: historyPorts.portB,
  });

  const bridge = new WorkerChartHostBridge({
    panelId: "worker-custom-tf-480",
    marketId: "BINANCE_FUTURES:btcusdt",
  });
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

  assert.equal(runtime.getDiagnostics().intervalMs, 45 * MIN_MS);

  // Send 3 base 15m bars for the 45m bucket starting at T0
  historyPorts.portA.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId: "worker-custom-tf-480",
    marketId: "BINANCE_FUTURES:btcusdt",
    generation: 0,
    seq: 1,
    revision: 1,
    payload: {
      timeframe: "15m",
      hasMore: false,
      chunkIndex: 0,
      bars: [
        { time: T0, open: 100, high: 103, low: 99, close: 102, volume: 10, delta: 2, count: 3, cells: [[100, 6, 4]] },
        { time: T0 + 15 * MIN_MS, open: 102, high: 106, low: 101, close: 104, volume: 12, delta: 4, count: 4, cells: [[100, 3, 1], [104, 5, 3]] },
        { time: T0 + 30 * MIN_MS, open: 104, high: 105, low: 100, close: 101, volume: 8, delta: -2, count: 2, cells: [[104, 3, 5]] },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 0));

  const diag = runtime.getDiagnostics();
  assert.equal(diag.barCount, 1);
  assert.equal(diag.oldestBarTime, T0);
  assert.equal(diag.cellCount, 2);

  runtime.dispose();
  bridge.dispose();
});
