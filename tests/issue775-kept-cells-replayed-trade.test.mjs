// CE#775: a bar whose cells a reload keeps (#766) counts a re-delivered trade once, and replay
// takes a deferred cell window by the same rule, so it never gets less than the chart shows.
import test from "node:test";
import assert from "node:assert/strict";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const M1 = 60_000;
const M3 = 3 * M1;
const T0 = Date.UTC(2026, 0, 10, 0, 0, 0);
const PATHS = /** @type {const} */ (["two-phase", "single-phase", "deferred"]);
/** The bar under test is the last of 8 closed ones; the clock is 100 s past its end. */
const BAR = T0 + 7 * M3;
const NOW = BAR + M3 + 100_000;

const cellsOf = (volume) => [{ priceBin: 100, buyVol: volume, sellVol: 0, count: 3, buyCount: 3, sellCount: 0 }];

/** The 1m bars of the answer: 10 each, except the last minute of `BAR`, which has 4 in its cells. */
function answerBars() {
  return Array.from({ length: 24 }, (_, index) => historyBar(T0 + index * M1, {
    open: 100, high: 101, low: 99, close: 100, volume: 10, delta: 10, count: 1,
    cells: cellsOf(index === 23 ? 4 : 10),
  }));
}

/** Footprint coverage stops 30 s before the end of `BAR`, or the last minute is a mismatched one. */
function serve(t, fault = "uncovered") {
  const realNow = Date.now;
  Date.now = () => NOW;
  t.after(() => { Date.now = realNow; });
  return useFakeChartDataSource(t, {
    history: (query) => {
      const candlesOnly = query.includeFootprint === false;
      const bars = answerBars().filter((bar) => bar.startTime >= query.from && bar.startTime <= query.to);
      const meta = {
        schemaVersion: 2,
        generatedAt: NOW,
        candleCoverage: {
          schemaVersion: 1, source: "binance-klines", instrument: MARKET, ownership: "snapshot", status: "verified",
          requestedFrom: query.from, requestedTo: query.to, snapshotAt: NOW, closedThrough: BAR + M3 - 1, reasonCode: null,
        },
      };
      if (candlesOnly) return { bars: bars.map((bar) => ({ ...bar, cells: new Map() })), meta };
      const mismatch = fault === "mismatch";
      return {
        bars: mismatch ? bars.map((bar) => (bar.startTime === BAR + 2 * M1 ? { ...bar, completeness: "partial" } : bar)) : bars,
        meta: {
          ...meta,
          ...(mismatch ? { degraded: true } : {}),
          footprint: { allowed: true, available: true, droppedBars: 0, ...(mismatch ? { mismatchedBars: 1 } : {}) },
          footprintCoverage: {
            schemaVersion: 1, source: "binance-usdm-aggTrade", instrument: MARKET, authority: "mixed",
            status: mismatch ? "complete" : "pending",
            requestedFrom: query.from, requestedTo: query.to, coveredFrom: query.from,
            coveredThrough: mismatch ? query.to : BAR + M3 - 30_000,
            durableThroughId: null, projectionThroughId: "100", authorityToken: "token", reasonCode: null,
          },
        },
      };
    },
  });
}

/** A pipeline with `BAR` on the chart and a queue that only empties on `flush()`. */
function makePipeline(t, volume = 30) {
  let onTrade;
  let pendingFlush = null;
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: M3,
    priceStep: 1,
    services: {
      subscribeToTrades: (_market, cb) => { onTrade = cb; return () => {}; },
      fetchPriceStep: async () => 1,
      fetchPricePrecision: async () => 1,
      triggerAutoSync() {},
    },
    scheduler: { request: (cb) => { pendingFlush = cb; return 1; }, cancel() { pendingFlush = null; } },
  });
  t.after(() => pipeline.dispose());
  pipeline.series.replaceRange(BAR, BAR + M3, [historyBar(BAR, {
    open: 100, high: 101, low: 99, close: 100, volume, delta: volume, count: 3, cells: cellsOf(volume),
  })]);
  return {
    pipeline,
    emit: (fields) => onTrade({
      id: "90", time: BAR + M3 - 5_000, price: 100, qty: 2, isBuy: true, liquidation: false,
      market: MARKET, source: "live", receivedAt: NOW, ...fields,
    }),
    flush: () => { const run = pendingFlush; pendingFlush = null; run?.(); },
    bar: () => {
      const bar = pipeline.series.get(BAR);
      return { volume: bar.volume, cells: bar.cells.get(100)?.buyVol ?? 0, completeness: bar.completeness };
    },
  };
}

async function load(pipeline, path) {
  await pipeline.loadHistory({
    from: T0,
    to: BAR + M3 - 1,
    twoPhase: path !== "single-phase",
    deferFootprintCells: () => path === "deferred",
  });
  if (path === "deferred") await pipeline.loadDeferredCells(T0, BAR + M3 - 1);
}

/** Volumes only: a kept bar that a queued trade completes may still read `partial` until the next repair. */
const amounts = ({ volume, cells }) => ({ volume, cells });
const FULL = { volume: 30, cells: 30, completeness: "complete" };

for (const path of PATHS) {
  for (const fault of /** @type {const} */ (["uncovered", "mismatch"])) {
    test(`CE#775 ${path}: a re-delivered trade queued for a kept bar (${fault}) is not counted again`, async (t) => {
      serve(t, fault);
      const chart = makePipeline(t, 28);
      chart.emit();
      chart.flush();
      assert.deepEqual(chart.bar(), FULL, "the first delivery is on the chart");
      chart.emit();
      await load(chart.pipeline, path);
      chart.flush();
      assert.deepEqual(chart.bar(), FULL);
    });
  }

  test(`CE#775 ${path}: a new trade queued for a kept bar is added once, however often it was delivered`, async (t) => {
    serve(t);
    const chart = makePipeline(t, 25);
    chart.emit();
    chart.emit();
    chart.emit({ id: "101", qty: 3 });
    await load(chart.pipeline, path);
    chart.flush();
    assert.deepEqual(amounts(chart.bar()), amounts(FULL));
  });

  test(`CE#775 ${path}: trades the repair that owns a kept bar already holds are not counted again`, async (t) => {
    serve(t);
    const chart = makePipeline(t, 25);
    // The repair snapshot holds ids up to 95 and its tail was applied after it; neither is in the
    // series' memory of live trades.
    chart.pipeline.series.commitRepairOwnership([BAR], 95n, []);
    chart.pipeline.series.addTrades([{
      id: "97", time: BAR + M3 - 4_000, price: 100, qty: 3, isBuy: true, market: MARKET,
    }], { dedupe: false });
    chart.emit();
    chart.emit({ id: "97", time: BAR + M3 - 4_000, qty: 3 });
    chart.emit({ id: "98", time: BAR + M3 - 3_000 });
    await load(chart.pipeline, path);
    chart.flush();
    assert.deepEqual(amounts(chart.bar()), amounts(FULL));
  });

  test(`CE#775 ${path}: a liquidation queued for a kept bar is still added`, async (t) => {
    serve(t);
    const chart = makePipeline(t);
    chart.emit({ id: "", liquidation: true, qty: 5 });
    await load(chart.pipeline, path);
    chart.flush();
    assert.deepEqual(chart.bar(), FULL);
    assert.equal(chart.pipeline.series.get(BAR).liquidationBuyVol, 5);
  });
}

test("CE#775 repair ownership follows the footprint cells, not the candle around them", () => {
  const series = new FootprintSeries({ intervalMs: M3, priceStep: 1, referenceMarket: MARKET });
  const seed = (cells) => historyBar(BAR, { open: 100, high: 101, low: 99, close: 100, volume: 30, delta: 30, count: 3, cells });
  series.upsertBar(seed(cellsOf(30)));
  series.commitRepairOwnership([BAR], 95n, []);
  series.replaceRange(BAR, BAR + M3, [{ ...series.get(BAR), high: 107 }]);
  assert.equal(series.isRepairOwned(BAR), true, "the same cells under a corrected candle");
  series.replaceRange(BAR, BAR + M3, [seed([])], { preserveCells: true });
  assert.equal(series.isRepairOwned(BAR), true, "cells carried onto a candle-only bar");
  series.replaceRange(BAR, BAR + M3, [seed(cellsOf(30))]);
  assert.equal(series.isRepairOwned(BAR), false, "other cells, even equal ones, end it");
});

// ── Replay ───────────────────────────────────────────────────────────────────

for (const fault of /** @type {const} */ (["mismatch", "uncovered"])) {
  test(`CE#775 replay gets the cells on the chart, not the shorter ones of the answer (${fault})`, async (t) => {
    serve(t, fault);
    const { pipeline } = makePipeline(t);
    await pipeline.loadHistory({ from: T0, to: BAR + M3 - 1, twoPhase: true, deferFootprintCells: () => true });
    const taken = new Map();
    const loading = pipeline.loadDeferredCellsInto((bars) => { for (const bar of bars) taken.set(bar.startTime, bar); });
    // Replay owns the series from here on: picking a start leaves only the bars before it.
    pipeline.series.loadBars(pipeline.series.list().slice(0, 2));
    await loading;
    assert.equal(taken.get(BAR).cells.get(100).buyVol, 30);
    assert.equal(taken.get(BAR).volume, 30);
    assert.equal(taken.get(BAR).completeness, "complete");
    assert.equal(taken.get(T0).cells.get(100).buyVol, 30, "a bar without cells takes the answer's");
    assert.equal(taken.size, 8);
  });
}

test("CE#775 replay still takes a partial bar's cells for a bar that has none", async (t) => {
  serve(t, "mismatch");
  const { pipeline } = makePipeline(t);
  pipeline.series.replaceRange(BAR, BAR + M3, []);
  await pipeline.loadHistory({ from: T0, to: BAR + M3 - 1, twoPhase: true, deferFootprintCells: () => true });
  const taken = [];
  await pipeline.loadDeferredCellsInto((bars) => taken.push(...bars));
  const bar = taken.find((entry) => entry.startTime === BAR);
  assert.equal(bar.cells.get(100).buyVol, 24);
  assert.equal(bar.completeness, "partial");
});
