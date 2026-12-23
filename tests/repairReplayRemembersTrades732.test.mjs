// CE #732: a trade still in the live queue when a history load or repair lands is taken out
// of the queue and counted by the snapshot or its replay. Its id has to stay known, or a re-delivery counts twice.
import assert from "node:assert/strict";
import test from "node:test";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MINUTE = 60_000;
const MARKET = "BINANCE_FUTURES:btcusdt";
// Mid-minute and fixed, so no run crosses a bar boundary.
const NOW = Date.UTC(2026, 11, 21, 10, 0, 30);

const cellsBar = (startTime, volume) => ({
  startTime, open: 100, high: 100, low: 100, close: 100, volume, delta: volume, count: volume,
  cells: new Map([[100, { priceBin: 100, buyVol: volume, sellVol: 0, count: volume, buyCount: volume, sellCount: 0 }]]),
  hasRef: true, completeness: "complete", sources: ["history"], updatedAt: startTime,
});

test("CE#732 trades a recent repair consumed from the queue are not counted again on re-delivery", async (t) => {
  const listeners = new Set();
  let frame = null;
  let answer;
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const open = NOW - NOW % MINUTE;
  const closed = open - MINUTE;
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: MINUTE,
    priceStep: 1,
    services: {
      subscribeToTrades: (_market, cb) => { listeners.add(cb); return () => listeners.delete(cb); },
      fetchPriceStep: async () => 1,
      fetchPricePrecision: async () => undefined,
      triggerAutoSync() {},
      fetchHistory: (query) => new Promise((resolve) => {
        answer = () => {
          query.onMeta?.({
            schemaVersion: 2, generatedAt: Date.now(), footprint: { available: true },
            footprintCoverage: {
              schemaVersion: 1, source: "binance-usdm-aggTrade", instrument: MARKET, authority: "mixed", status: "complete",
              requestedFrom: query.from, requestedTo: query.to, coveredFrom: query.from, coveredThrough: query.to,
              durableThroughId: null, projectionThroughId: "100", authorityToken: "token", reasonCode: null,
            },
          });
          resolve([cellsBar(closed, 5)]);
        };
      }),
    },
    scheduler: { request: (cb) => { frame = cb; return 1; }, cancel: () => { frame = null; } },
  });
  t.after(() => pipeline.dispose());
  const flush = () => { const cb = frame; frame = null; cb?.(); };
  const emit = (trade) => { for (const cb of listeners) cb(trade); };
  const trade = (id, qty, time) => ({ id: String(id), time, price: 100, qty, tradeCount: 1, isBuy: true, market: MARKET, source: "live" });
  const total = (start) => {
    const bar = pipeline.series.get(start);
    return [bar.volume, bar.delta, bar.count, bar.cells.get(100).buyVol];
  };

  const run = pipeline.repairRecentFootprintCoverage(closed, open - 1);
  await Promise.resolve();
  const covered = trade(100, 1, closed + 59_000);
  const late = trade(101, 4, closed + 59_500);
  const applied = trade(102, 1, open + 10);
  const queued = trade(103, 2, open + 11);
  emit(applied);
  flush();
  for (const item of [covered, late, queued]) emit(item);
  answer();
  assert.equal(await run, "complete");
  flush();
  assert.deepEqual(total(closed), [9, 9, 6, 9], "snapshot plus the trade after its watermark");
  assert.deepEqual(total(open), [3, 3, 2, 3]);

  for (const item of [covered, late, applied, queued]) emit({ ...item });
  flush();
  assert.deepEqual(total(closed), [9, 9, 6, 9]);
  assert.deepEqual(total(open), [3, 3, 2, 3]);
  assert.equal(pipeline.series.identityConflictCount, 0);

  emit(trade(104, 3, open + 12));
  flush();
  assert.deepEqual(total(open), [6, 6, 3, 6], "new trades still count");
});

test("CE#732 trades a history load consumed from the queue are not counted again on re-delivery", async (t) => {
  const listeners = new Set();
  let frame = null;
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const open = NOW - NOW % MINUTE;
  const closed = open - MINUTE;
  const release = Promise.withResolvers();
  useFakeChartDataSource(t, {
    history: async (query) => {
      await release.promise;
      return {
        bars: [cellsBar(closed, 5)],
        meta: {
          schemaVersion: 2, generatedAt: Date.now(), footprint: { available: true },
          candleCoverage: {
            schemaVersion: 1, source: "binance-klines", instrument: MARKET, ownership: "snapshot", status: "verified",
            requestedFrom: query.from, requestedTo: query.to, snapshotAt: Date.now(), closedThrough: open - 1,
          },
          footprintCoverage: {
            schemaVersion: 1, source: "binance-usdm-aggTrade", instrument: MARKET, authority: "mixed", status: "complete",
            requestedFrom: query.from, requestedTo: query.to, coveredFrom: query.from, coveredThrough: query.to,
            durableThroughId: null, projectionThroughId: "100", authorityToken: "token", reasonCode: null,
          },
        },
      };
    },
  });
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: MINUTE,
    priceStep: 1,
    services: {
      subscribeToTrades: (_market, cb) => { listeners.add(cb); return () => listeners.delete(cb); },
      fetchPriceStep: async () => 1,
      fetchPricePrecision: async () => undefined,
      triggerAutoSync() {},
    },
    scheduler: { request: (cb) => { frame = cb; return 1; }, cancel: () => { frame = null; } },
  });
  t.after(() => pipeline.dispose());
  const flush = () => { const cb = frame; frame = null; cb?.(); };
  const emit = (trade) => { for (const cb of listeners) cb(trade); };
  const trade = (id, qty) => ({
    id: String(id), time: closed + 59_000 + id, price: 100, qty, tradeCount: 1, isBuy: true, market: MARKET, source: "live",
  });
  const state = () => {
    const bar = pipeline.series.get(closed);
    return [bar.volume, bar.count, bar.cells.get(100).buyVol];
  };

  const load = pipeline.loadHistory({ from: closed, to: open - 1 });
  emit(trade(99, 1));
  emit(trade(101, 2));
  release.resolve();
  await load;
  flush();
  assert.deepEqual(state(), [5, 5, 7], "the candle is the snapshot's; its cells end at the watermark and get trade 101");

  emit(trade(99, 1));
  emit(trade(101, 2));
  flush();
  assert.deepEqual(state(), [5, 5, 7]);
});

test("CE#732 remembering a trade counts nothing and leaves trades without an id alone", () => {
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  const base = { time: Date.UTC(2026, 11, 21), price: 100, qty: 1, isBuy: true, market: MARKET };
  const text = { ...base, id: "5d3f-a1" };
  const liquidation = { ...base, id: "7", liquidation: true };
  series.rememberTrades([text, base, liquidation]);
  assert.equal(series.length, 0);
  series.addTrades([text]);
  assert.equal(series.length, 0);
  series.addTrades([base, liquidation]);
  assert.equal(series.at(0).volume, 1);
  const cell = series.at(0).cells.get(100);
  assert.equal((cell.liquidationBuyVol ?? 0) + (cell.liquidationSellVol ?? 0), 1);
});
