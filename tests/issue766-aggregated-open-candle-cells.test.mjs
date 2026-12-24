// CE#766: on an aggregated interval (3m from 1m, 10m from 5m) a response-wide "partial" flag or
// one mismatched minute must not drop the footprint of the bars it says nothing about.
import test from "node:test";
import assert from "node:assert/strict";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { classifyAggregatedBucket } from "../dist/features/chart/pipeline/historyLoad.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const M1 = 60_000;
const M3 = 3 * M1;
const T0 = Date.UTC(2026, 0, 10, 0, 0, 0);
const PATHS = /** @type {const} */ (["two-phase", "single-phase", "deferred"]);

function pinNow(t, now) {
  const realNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = realNow; });
}

function withTelemetry(t) {
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  t.after(() => {
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: false });
  });
}

const counter = (name) => snapshotPerformanceTelemetry().counters[name] ?? 0;

/** A 1m base bar: 10 traded at 100, high 101, low 99. */
function minute(startTime, fields = {}) {
  return historyBar(startTime, {
    open: 100, high: 101, low: 99, close: 100, volume: 10, delta: 10, count: 1,
    cells: [{ priceBin: 100, buyVol: 10, sellVol: 0, count: 1, buyCount: 1, sellCount: 0 }],
    ...fields,
  });
}

function minutes(from, count, fieldsAt = () => ({})) {
  return Array.from({ length: count }, (_, index) => minute(from + index * M1, fieldsAt(from + index * M1)));
}

const withoutCells = (bar) => ({ ...bar, cells: new Map() });

function candleCoverage(query, now) {
  return {
    schemaVersion: 1,
    source: "binance-klines",
    instrument: MARKET,
    ownership: "snapshot",
    status: "verified",
    requestedFrom: query.from,
    requestedTo: query.to,
    snapshotAt: now,
    closedThrough: Math.floor(now / M1) * M1 - 1,
    reasonCode: null,
  };
}

/** Coverage reaches the last processed trade; it is `pending` while the request goes past it. */
function footprintCoverage(query, lastTrade) {
  const coveredThrough = Math.min(query.to, lastTrade);
  return {
    schemaVersion: 1,
    source: "binance-usdm-aggTrade",
    instrument: MARKET,
    authority: "mixed",
    status: coveredThrough === query.to ? "complete" : "pending",
    requestedFrom: query.from,
    requestedTo: query.to,
    coveredFrom: query.from,
    coveredThrough,
    durableThroughId: null,
    projectionThroughId: "100",
    authorityToken: "token",
    reasonCode: null,
  };
}

/** The envelope the server sends for `bars`: one open or partial bar makes provenance `partial`. */
function envelope(query, bars, now, extra = {}) {
  const partial = bars.some((bar) => bar.completeness !== "complete");
  const completeness = partial ? "partial" : "complete";
  const meta = {
    schemaVersion: 2,
    generatedAt: now,
    provenance: [{ source: "binance-klines", market: MARKET, completeness, from: query.from, to: query.to }],
    candleCoverage: candleCoverage(query, now),
  };
  if (query.includeFootprint === false) return meta;
  meta.provenance.push({ source: "footprint-cache", completeness, from: query.from, to: query.to });
  const { footprint, provenanceError, ...rest } = extra;
  if (provenanceError) meta.provenance[1].error = provenanceError;
  return {
    ...meta,
    footprint: { allowed: true, available: true, droppedBars: 0, ...footprint },
    footprintCoverage: footprintCoverage(query, now - 2_000),
    ...rest,
  };
}

function makePipeline(t, services = {}, options = {}) {
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: M3,
    priceStep: 1,
    services: {
      subscribeToTrades: () => () => {},
      fetchPriceStep: async () => 1,
      fetchPricePrecision: async () => 1,
      triggerAutoSync() {},
      ...services,
    },
    ...options,
  });
  t.after(() => pipeline.dispose());
  return pipeline;
}

async function load(pipeline, path, from, to) {
  await pipeline.loadHistory({
    from,
    to,
    twoPhase: path !== "single-phase",
    deferFootprintCells: () => path === "deferred",
  });
  if (path === "deferred") await pipeline.loadDeferredCells(from, to);
}

/** `[from, from + count)` of the 1m bars, answered with the envelope `metaExtra` describes. */
function serve(t, bars, now, metaExtra = () => ({})) {
  return useFakeChartDataSource(t, {
    history: (query) => {
      const window = bars().filter((bar) => bar.startTime >= query.from && bar.startTime <= query.to);
      const candlesOnly = query.includeFootprint === false;
      const answered = candlesOnly
        // The candle read knows the open candle, not the footprint's own partial minutes.
        ? window.map((bar) => ({ ...withoutCells(bar), completeness: bar.completeness === "provisional" ? "provisional" : "complete" }))
        : window;
      return { bars: answered, meta: envelope(query, answered, now, candlesOnly ? {} : metaExtra(query, window)) };
    },
  });
}

// ── 24 x 1m in one newest chunk: 7 closed 3m bars and the open one ────────────

const OPEN_START = T0 + 7 * M3;
/** 100 s into the open 3m bar: its first minute is closed, its second is open. */
const LIVE_NOW = OPEN_START + 100_000;
const newestChunk = () => minutes(T0, 24, (time) => (
  time + M1 > LIVE_NOW ? { completeness: "provisional" } : {}
)).filter((bar) => bar.startTime <= LIVE_NOW);

for (const path of PATHS) {
  test(`CE#766 ${path}: an open candle in the newest chunk leaves the 7 closed bars with cells and complete`, async (t) => {
    withTelemetry(t);
    pinNow(t, LIVE_NOW);
    const source = serve(t, newestChunk, LIVE_NOW);
    const pipeline = makePipeline(t);
    await load(pipeline, path, T0, LIVE_NOW);

    for (let index = 0; index < 7; index++) {
      const bar = pipeline.series.get(T0 + index * M3);
      assert.ok(bar, `closed bar ${index}`);
      assert.equal(bar.cells.get(100)?.buyVol, 30, `closed bar ${index} has the cells of its three minutes`);
      assert.equal(bar.volume, 30);
      assert.equal(bar.completeness, "complete", `closed bar ${index} is not partial`);
    }
    assert.equal(pipeline.activeHistoryFootprintReceived, true);
    assert.equal(counter("pipeline.history.aggregated_partial_kept"), 0);
    if (path === "deferred") {
      assert.equal(pipeline.footprintCellsDeferred, false, "the chunk completes on its first attempt");
      assert.equal(source.queriesOf("stream").length, 1);
      assert.equal(counter("pipeline.history.deferred_partial_abandoned"), 0);
    }
  });

  test(`CE#766 ${path}: a closed bar past coveredThrough is still partial`, async (t) => {
    pinNow(t, LIVE_NOW);
    // The last processed trade is inside the last closed bar.
    const lastTrade = OPEN_START - 30_000;
    serve(t, newestChunk, LIVE_NOW, (query) => ({ footprintCoverage: footprintCoverage(query, lastTrade) }));
    const pipeline = makePipeline(t);
    await load(pipeline, path, T0, LIVE_NOW);
    assert.equal(pipeline.series.get(T0 + 5 * M3)?.completeness, "complete");
    assert.equal(pipeline.series.get(T0 + 6 * M3)?.completeness, "partial");
    if (path === "deferred") assert.equal(pipeline.footprintCellsDeferred, true, "an uncovered closed bar keeps the chunk pending");
  });
}

test("CE#766 phase 1: an open candle does not keep a closed bar's verified price correction out", async (t) => {
  pinNow(t, LIVE_NOW);
  let bars = newestChunk();
  serve(t, () => bars, LIVE_NOW);
  const pipeline = makePipeline(t);
  await load(pipeline, "two-phase", T0, LIVE_NOW);
  bars = bars.map((bar) => (bar.startTime === T0 + M1 ? { ...bar, high: 107 } : bar));
  // Only the candle phase runs: the cells stay deferred.
  await pipeline.loadHistory({ from: T0, to: LIVE_NOW, twoPhase: true, deferFootprintCells: () => true });
  assert.equal(pipeline.series.get(T0)?.high, 107);
  assert.equal(pipeline.series.get(T0)?.completeness, "complete");
});

// ── 133 closed 3m bars with one mismatched minute ────────────────────────────

const LONG_BARS = 133;
/** The newest 8 bars are their own chunk; the 133 bars before them share one. */
const LONG_TOTAL = LONG_BARS + 8;
const LONG_TO = T0 + LONG_TOTAL * M3 - 1;
const LONG_NOW = T0 + (LONG_TOTAL + 2) * M3;
const MISMATCH_BAR = T0 + 60 * M3;
const MISMATCH_MINUTE = MISMATCH_BAR + M1;
const longHistory = () => minutes(T0, LONG_TOTAL * 3, (time) => (time === MISMATCH_MINUTE ? { completeness: "partial" } : {}));
const mismatchMeta = (_query, window) => (window.some((bar) => bar.completeness === "partial")
  ? { degraded: true, footprint: { mismatchedBars: 1 } }
  : {});

for (const path of PATHS) {
  test(`CE#766 ${path}: one mismatched minute makes only its own bar partial in a ${LONG_BARS}-bar chunk`, async (t) => {
    withTelemetry(t);
    pinNow(t, LONG_NOW);
    const source = serve(t, longHistory, LONG_NOW, mismatchMeta);
    const pipeline = makePipeline(t);
    await load(pipeline, path, T0, LONG_TO);

    const bars = pipeline.series.listReadonly();
    assert.equal(bars.length, LONG_TOTAL);
    assert.deepEqual(bars.filter((bar) => bar.cells.get(100)?.buyVol !== 30).map((bar) => bar.startTime), [], "every bar has its cells");
    assert.deepEqual(bars.filter((bar) => bar.completeness === "partial").map((bar) => bar.startTime), [MISMATCH_BAR]);
    assert.equal(counter("pipeline.history.aggregated_partial_kept"), 0);
    if (path !== "single-phase") {
      assert.deepEqual(
        source.queriesOf("stream").map((query) => (query.to + 1 - query.from) / M3),
        [8, LONG_BARS],
        "the mismatched minute sits in the 133-bar chunk",
      );
    }
    if (path === "deferred") {
      assert.equal(pipeline.footprintCellsDeferred, false, "both chunks complete on their first attempt");
      assert.equal(counter("pipeline.history.deferred_partial_abandoned"), 0);
    }
  });
}

// ── A source fault keeps the whole response protected (#661) ─────────────────

const FAULTS = {
  "provenance error": { provenanceError: "shard timeout" },
  "dropped bars": { footprint: { mismatchedBars: 1, droppedBars: 2 } },
  "degraded coverage": { coverageStatus: "degraded" },
  "a degraded flag without a cause": { footprint: {} },
};

for (const [name, fault] of Object.entries(FAULTS)) {
  for (const path of PATHS) {
    test(`CE#766 ${path}: ${name} still protects every bar of the response`, async (t) => {
      withTelemetry(t);
      pinNow(t, LIVE_NOW);
      let faulty = false;
      const source = useFakeChartDataSource(t, {
        history: (query) => {
          const bars = newestChunk().filter((bar) => bar.startTime >= query.from && bar.startTime <= query.to);
          if (query.includeFootprint === false) {
            const candles = bars.map(withoutCells);
            return { bars: candles, meta: envelope(query, candles, LIVE_NOW) };
          }
          if (!faulty) return { bars, meta: envelope(query, bars, LIVE_NOW) };
          const { coverageStatus, ...extra } = fault;
          const meta = envelope(query, bars, LIVE_NOW, { degraded: true, footprint: { mismatchedBars: 1 }, ...extra });
          if (coverageStatus) meta.footprintCoverage.status = coverageStatus;
          // Values that must not reach the chart.
          return { bars: bars.map((bar) => ({ ...bar, high: 150, volume: 1 })), meta };
        },
      });
      const pipeline = makePipeline(t);
      if (path === "single-phase") await load(pipeline, path, T0, LIVE_NOW);
      faulty = true;
      await load(pipeline, path, T0, LIVE_NOW);

      for (let index = 0; index < 7; index++) {
        const bar = pipeline.series.get(T0 + index * M3);
        assert.equal(bar?.high, 101, `bar ${index} keeps its high`);
        assert.equal(bar?.volume, 30, `bar ${index} keeps its volume`);
        assert.equal(bar?.completeness, "partial");
      }
      assert.equal(counter("pipeline.history.aggregated_partial_kept"), 7);
      if (path === "deferred") {
        assert.equal(pipeline.footprintCellsDeferred, true, "the chunk stays pending");
        assert.equal(source.queriesOf("stream").length, 1);
      }
    });
  }
}

test("CE#766 classifyAggregatedBucket keeps a bucket with a missing base minute protected in a flagged response", () => {
  const query = { from: T0, to: T0 + 7 * M3 - 1 };
  const classify = (meta, baseCount) => classifyAggregatedBucket(meta, MARKET, T0, M3, baseCount, 3, true, query.to);
  const flagged = {
    "provenance partial": envelope(query, [minute(T0, { completeness: "partial" })], LIVE_NOW),
    mismatch: envelope(query, [minute(T0)], LIVE_NOW, { degraded: true, footprint: { mismatchedBars: 1 } }),
  };
  for (const [name, meta] of Object.entries(flagged)) {
    const full = classify(meta, 3);
    assert.equal(full.protectExistingOhlcv, false, `${name}: a full bucket is applied`);
    assert.equal(full.cellsIncomplete, false, `${name}: a full bucket is not partial`);
    assert.equal(classify(meta, 2).protectExistingOhlcv, true, `${name}: a bucket with 2/3 minutes is kept`);
  }
});

// ── 36 h repair ──────────────────────────────────────────────────────────────

const REPAIR_BARS = 36 * 20;
const REPAIR_TO = T0 + REPAIR_BARS * M3 - 1;
const REPAIR_NOW = REPAIR_TO + 1 + 30_000;

/**
 * Repairs 720 bars. `edit` changes the base bars of the answer, `pre` gives the bars already on
 * the chart extra fields (they hold candles only by default) and `before` runs ahead of the repair.
 */
async function repairWith(t, metaExtra, { edit = (bars) => bars, pre = () => ({}), before = () => {} } = {}) {
  pinNow(t, REPAIR_NOW);
  const base = edit(minutes(T0, REPAIR_BARS * 3, (time) => (time === MISMATCH_MINUTE ? { completeness: "partial" } : {})));
  const badge = [];
  const pipeline = makePipeline(t, {
    fetchHistory: async (query) => {
      query.onMeta?.(envelope(query, base, REPAIR_NOW, metaExtra));
      return base;
    },
  }, { onDataDegraded: (state) => badge.push(state) });
  pipeline.series.replaceRange(T0, REPAIR_TO + 1, Array.from({ length: REPAIR_BARS }, (_, index) => historyBar(T0 + index * M3, {
    open: 100, high: 101, low: 99, close: 100, volume: 30, delta: 30, count: 3, ...pre(T0 + index * M3),
  })));
  before(pipeline);
  const outcome = await pipeline.repairRecentFootprintCoverage(T0, REPAIR_TO);
  return { outcome, badge, bars: pipeline.series.listReadonly() };
}

test("CE#766 the 36 h repair fills the missing cells when the only fault is a mismatched minute", async (t) => {
  const { outcome, badge, bars } = await repairWith(t, { degraded: true, footprint: { mismatchedBars: 1 } });
  assert.equal(outcome, "complete");
  assert.equal(bars.length, REPAIR_BARS);
  assert.deepEqual(bars.filter((bar) => bar.cells.get(100)?.buyVol !== 30).map((bar) => bar.startTime), []);
  assert.deepEqual(bars.filter((bar) => bar.completeness === "partial").map((bar) => bar.startTime), [MISMATCH_BAR]);
  assert.deepEqual(badge, [], "the repair neither raises the partial-data badge nor clears one the mismatch still explains");
});

for (const [name, extra] of Object.entries({
  "a source error": { degraded: true, footprint: { mismatchedBars: 1 }, provenanceError: "shard timeout" },
  "a degraded flag without a cause": { degraded: true },
  "a failed candle read": { degraded: true, footprint: { mismatchedBars: 1 }, candleCoverage: { status: "error" } },
})) {
  test(`CE#766 the 36 h repair still stops on ${name}`, async (t) => {
    const { outcome, bars } = await repairWith(t, extra);
    assert.equal(outcome, "stop");
    assert.equal(bars.some((bar) => bar.cells.size > 0), false);
  });
}

// ── A sound bar on the chart is never replaced with less ─────────────────────

const MISMATCH_META = { degraded: true, footprint: { mismatchedBars: 1 } };
const fullCells = (volume) => ({ cells: [{ priceBin: 100, buyVol: volume, sellVol: 0, count: 3, buyCount: 3, sellCount: 0 }] });
const shortCells = (bar, volume) => ({ ...bar, cells: new Map([[100, { ...bar.cells.get(100), buyVol: volume }]]) });
const summary = (bar) => ({ volume: bar.volume, cells: bar.cells.get(100)?.buyVol ?? 0, completeness: bar.completeness });

const LAST_CLOSED = OPEN_START - M3;
/** The newest chunk while the footprint store lags: the last closed minute has 4 of its 10. */
const laggingChunk = () => newestChunk().map((bar) => (bar.startTime === OPEN_START - M1 ? shortCells(bar, 4) : bar));
const laggingCoverage = (query) => ({ footprintCoverage: footprintCoverage(query, OPEN_START - 30_000) });

function chartedBar(pipeline, startTime, fields) {
  pipeline.series.replaceRange(startTime, startTime + M3, [historyBar(startTime, {
    open: 100, high: 101, low: 99, close: 100, volume: 30, delta: 30, count: 3, ...fullCells(30), ...fields,
  })]);
}

for (const path of PATHS) {
  test(`CE#766 ${path}: a reload keeps the cells of a closed bar the footprint does not cover yet`, async (t) => {
    pinNow(t, LIVE_NOW);
    serve(t, laggingChunk, LIVE_NOW, laggingCoverage);
    const pipeline = makePipeline(t);
    chartedBar(pipeline, LAST_CLOSED);
    await load(pipeline, path, T0, LIVE_NOW);
    assert.deepEqual(summary(pipeline.series.get(LAST_CLOSED)), { volume: 30, cells: 30, completeness: "complete" });
    assert.deepEqual(summary(pipeline.series.get(LAST_CLOSED - M3)), { volume: 30, cells: 30, completeness: "complete" });
    if (path === "deferred") assert.equal(pipeline.footprintCellsDeferred, true, "the uncovered bar is asked for again");
  });

  test(`CE#766 ${path}: an uncovered bar without cells still shows the ones there are`, async (t) => {
    pinNow(t, LIVE_NOW);
    serve(t, laggingChunk, LIVE_NOW, laggingCoverage);
    const pipeline = makePipeline(t);
    chartedBar(pipeline, LAST_CLOSED, { cells: [] });
    await load(pipeline, path, T0, LIVE_NOW);
    assert.deepEqual(summary(pipeline.series.get(LAST_CLOSED)), { volume: 30, cells: 24, completeness: "partial" });
  });

  test(`CE#766 ${path}: a reload keeps a complete bar's cells over a mismatched minute that holds fewer`, async (t) => {
    pinNow(t, LONG_NOW);
    const short = () => longHistory().map((bar) => (bar.startTime === MISMATCH_MINUTE ? shortCells(bar, 4) : bar));
    serve(t, short, LONG_NOW, mismatchMeta);
    const pipeline = makePipeline(t);
    chartedBar(pipeline, MISMATCH_BAR);
    await load(pipeline, path, T0, LONG_TO);
    assert.deepEqual(summary(pipeline.series.get(MISMATCH_BAR)), { volume: 30, cells: 30, completeness: "complete" });
    if (path === "deferred") assert.equal(pipeline.footprintCellsDeferred, false);
  });
}

test("CE#766 kept cells take a verified candle correction and turn partial when they no longer add up to it", async (t) => {
  pinNow(t, LIVE_NOW);
  const corrected = () => laggingChunk().map((bar) => (bar.startTime === LAST_CLOSED ? { ...bar, high: 107, volume: 25 } : bar));
  serve(t, corrected, LIVE_NOW, laggingCoverage);
  const pipeline = makePipeline(t);
  chartedBar(pipeline, LAST_CLOSED);
  await load(pipeline, "single-phase", T0, LIVE_NOW);
  assert.equal(pipeline.series.get(LAST_CLOSED).high, 107);
  assert.deepEqual(summary(pipeline.series.get(LAST_CLOSED)), { volume: 45, cells: 30, completeness: "partial" });
});

test("CE#766 a trade still queued for a bar with kept cells is added to them, not taken as covered", async (t) => {
  pinNow(t, LIVE_NOW);
  let emitTrade;
  serve(t, laggingChunk, LIVE_NOW, laggingCoverage);
  const pipeline = makePipeline(t, {
    subscribeToTrades(_market, onTrade) {
      emitTrade = onTrade;
      return () => {};
    },
  }, { scheduler: { request: () => 1, cancel() {} } });
  chartedBar(pipeline, LAST_CLOSED, fullCells(28));
  // Its id is below the response's watermark (100), but the kept cells do not hold it.
  emitTrade({
    id: "90", time: OPEN_START - 5_000, price: 100, qty: 2, isBuy: true, liquidation: false,
    market: MARKET, source: "live", receivedAt: LIVE_NOW,
  });
  await load(pipeline, "single-phase", T0, LIVE_NOW);
  assert.equal(pipeline.series.get(LAST_CLOSED).volume, 30, "the candle comes from the snapshot, which holds the trade");
  assert.equal(pipeline.series.get(LAST_CLOSED).cells.get(100)?.buyVol, 30);
});

const GAP_BAR = T0 + 100 * M3;
const withoutGapMinute = (bars) => bars.filter((bar) => bar.startTime !== GAP_BAR + M1);

for (const [name, metaExtra, edit] of /** @type {const} */ ([
  ["flagged", MISMATCH_META, withoutGapMinute],
  ["clean-looking", {}, (bars) => withoutGapMinute(bars).map((bar) => ({ ...bar, completeness: "complete" }))],
])) {
  test(`CE#766 the 36 h repair does not apply a closed bar with a missing minute from a ${name} answer`, async (t) => {
    const { outcome, bars } = await repairWith(t, metaExtra, { edit, pre: () => fullCells(30) });
    assert.equal(outcome, "complete");
    assert.deepEqual(summary(bars.find((bar) => bar.startTime === GAP_BAR)), { volume: 30, cells: 30, completeness: "complete" });
  });
}

test("CE#766 a bar the repair could not fill for a missing minute is asked for again", async (t) => {
  const { outcome, bars } = await repairWith(t, MISMATCH_META, { edit: withoutGapMinute });
  assert.equal(outcome, "retry");
  assert.deepEqual(summary(bars.find((bar) => bar.startTime === GAP_BAR)), { volume: 30, cells: 0, completeness: "complete" });
  assert.equal(bars.filter((bar) => bar.cells.size === 0).length, 1, "every other bar is filled");
});

const shortMismatch = (bars) => bars.map((bar) => (bar.startTime === MISMATCH_MINUTE ? shortCells(bar, 4) : bar));

test("CE#766 the 36 h repair keeps a complete bar's cells over a partial answer that holds fewer", async (t) => {
  const { outcome, bars } = await repairWith(t, MISMATCH_META, { edit: shortMismatch, pre: () => fullCells(30) });
  assert.equal(outcome, "complete");
  assert.deepEqual(summary(bars.find((bar) => bar.startTime === MISMATCH_BAR)), { volume: 30, cells: 30, completeness: "complete" });
});

for (const completeness of /** @type {const} */ (["provisional", "partial"])) {
  test(`CE#766 over a ${completeness} bar the repair applies a partial answer only when it holds more`, async (t) => {
    const pre = (volume) => (time) => ({ ...fullCells(30), ...(time === MISMATCH_BAR ? { ...fullCells(volume), completeness } : {}) });
    const find = (bars) => bars.find((bar) => bar.startTime === MISMATCH_BAR);
    await t.test("the chart holds more", async (st) => {
      const { bars } = await repairWith(st, MISMATCH_META, { edit: shortMismatch, pre: pre(30) });
      assert.deepEqual(summary(find(bars)), { volume: 30, cells: 30, completeness });
    });
    await t.test("the answer holds more", async (st) => {
      const { bars } = await repairWith(st, MISMATCH_META, { edit: shortMismatch, pre: pre(12) });
      assert.deepEqual(summary(find(bars)), { volume: 30, cells: 24, completeness: "partial" });
    });
  });
}

test("CE#766 a mismatched answer leaves the badge up only when a mismatch raised it", async (t) => {
  const query = { from: T0, to: REPAIR_TO };
  const raise = (extra) => (pipeline) => pipeline.handleMeta(envelope(query, [minute(T0)], REPAIR_NOW, extra));
  await t.test("raised by a mismatch", async (st) => {
    const { outcome, badge } = await repairWith(st, MISMATCH_META, { before: raise(MISMATCH_META) });
    assert.equal(outcome, "complete");
    assert.deepEqual(badge, [true]);
  });
  await t.test("raised by a source error", async (st) => {
    const { outcome, badge } = await repairWith(st, MISMATCH_META, { before: raise({ degraded: true, provenanceError: "shard timeout" }) });
    assert.equal(outcome, "complete");
    assert.deepEqual(badge, [true, false]);
  });
});
