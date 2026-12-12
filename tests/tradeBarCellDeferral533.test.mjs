// CE #533 with CE #549: footprint cell deferral belongs to the two-phase time history load.
// A trade-bar chart never runs that load, so nothing is deferred there and no phase-2 cell
// request is made, even for a footprint chart; its cells come with the trade-bar pages.
// Leaving trade-bar mode starts a new time load, and the #549 rule applies to it again.
import test from "node:test";
import assert from "node:assert/strict";
import { TradeBarBuilder, tradeBarInputFromAggTrade } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { tradeBarToWire } from "../dist/core/tradeBars/tradeBarContract.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL = 60_000;
const STEP = 0.5;
const META = { schemaVersion: 2, footprint: { allowed: true, available: true } };

function withHeatmapOff(t) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ mode: "off", unit: "usd", bucketStep: 0, single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }),
    onChange: () => () => {},
  });
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
}

/** Closed 1m bars ending one bucket before now, each with its own cells. */
function timeBars(count = 600) {
  const end = Math.floor(Date.now() / INTERVAL) * INTERVAL;
  const bars = [];
  for (let i = count; i >= 1; i--) {
    const k = count - i;
    const low = 42_000 + (k % 7);
    const cells = new Map();
    for (let p = low; p <= low + 3; p++) cells.set(p, { priceBin: p, buyVol: 1 + ((k + p) % 5), sellVol: 1 + ((k + p) % 4), buyCount: 2, sellCount: 1 });
    let buy = 0;
    let sell = 0;
    for (const cell of cells.values()) { buy += cell.buyVol; sell += cell.sellVol; }
    bars.push({
      startTime: end - i * INTERVAL, open: low + 1, high: low + 3, low, close: low + 2,
      volume: buy + sell, delta: buy - sell, count: cells.size * 3,
      cells, hasRef: true, completeness: "complete", sources: ["history"],
    });
  }
  return bars;
}

/** Phase 1 (candles) answers without cells, phase 2 (`stream`) with them, as in the #549 tests. */
function timeHistory(bars) {
  return async (query) => {
    const withCells = query.kind === "stream" || query.kind === "collect" || query.includeFootprint === true;
    return {
      bars: bars
        .filter((bar) => bar.startTime >= query.from && bar.startTime <= query.to)
        .map((bar) => ({ ...bar, cells: withCells ? new Map([...bar.cells].map(([p, c]) => [p, { ...c }])) : new Map() })),
      meta: META,
    };
  };
}

function tickBars(barType, tradeCount) {
  const start = Date.now() - 30 * 60_000;
  const builder = new TradeBarBuilder(barType, STEP);
  const closed = [];
  for (let i = 1; i <= tradeCount; i++) {
    builder.push(tradeBarInputFromAggTrade({
      id: String(1000 + i), time: start + i * 1000, price: 42_000 + ((i * 7) % 11) * STEP,
      qty: 0.1 * ((i % 3) + 1), isBuy: i % 2 === 0, market: MARKET, tradeCount: 1,
    }), closed);
  }
  return builder.openBar ? [...closed, builder.openBar] : closed;
}

function tradeBarPage(barTypeText, bars) {
  return (query) => {
    const from = Number(query.from);
    const to = Number(query.to);
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          market: MARKET, barType: barTypeText, priceStep: STEP, from, to,
          bars: bars.map((bar) => tradeBarToWire(bar, STEP)).filter((bar) => bar.ot >= from && bar.ot < to),
          truncated: false, nextTo: null, degraded: false, days: [], limits: { maxBars: 5000, maxDays: 3 },
        },
      },
    };
  };
}

async function settle(mounted, rounds = 6) {
  for (let i = 0; i < rounds; i++) await mounted.settle();
}

const cellRequests = (mounted) => mounted.dataSource.queriesOf("stream").length;
const timeRequests = (mounted) => ["stream", "collect", "fetch"].reduce((sum, kind) => sum + mounted.dataSource.queriesOf(kind).length, 0);

test("CE#533 + CE#549: a saved tick footprint chart defers nothing and asks for no phase-2 cells; its cells come with the trade bars", async (t) => {
  withHeatmapOff(t);
  const history = tickBars({ kind: "tick", count: 4 }, 30);
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET, priceStep: STEP, bars: [],
    history: timeHistory(timeBars()),
    tradeBars: tradeBarPage("tick:4", history),
    panelState: { market: MARKET, timeframe: "1m", chartType: "footprint", barType: "tick:4" },
  });
  const { runtime } = mounted;
  await settle(mounted);

  assert.equal(runtime.getDeferFootprintCells(), true, "deferral stays on by default");
  assert.equal(runtime.getBarType(), "tick:4");
  assert.equal(runtime.needsFootprintCells(), true, "the footprint chart reads cells");
  assert.equal(runtime.pipeline.footprintCellsDeferred, false, "a trade-bar chart has no deferred cells");
  assert.equal(timeRequests(mounted), 0, "no time-bucket history, phase 1 or 2, runs in trade-bar mode");
  const bars = runtime.pipeline.series.listReadonly();
  assert.equal(bars.length, history.length);
  assert.ok(bars.every((bar) => bar.cells.size > 0), "the trade-bar pages carry the cells");
});

test("CE#533 + CE#549: cells deferred by a time load are dropped on entering trade-bar mode and the rule applies again on leaving it", async (t) => {
  withHeatmapOff(t);
  const history = tickBars({ kind: "tick", count: 4 }, 30);
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET, priceStep: STEP, bars: [],
    history: timeHistory(timeBars()),
    tradeBars: tradeBarPage("tick:4", history),
    panelState: { market: MARKET, timeframe: "1m", chartType: "candlestick" },
  });
  const { runtime } = mounted;
  await settle(mounted);
  assert.equal(runtime.pipeline.footprintCellsDeferred, true, "a candle time chart defers its cells (CE #549)");
  assert.equal(cellRequests(mounted), 0);

  // Into tick bars as a footprint chart: a cell reader appears, but the deferred time cells are gone
  // with the time history, so no phase-2 request is made and the trade-bar cells are on the chart.
  assert.equal(runtime.setBarType("tick:4"), true);
  runtime.setChartType("footprint");
  await settle(mounted);
  assert.equal(runtime.getBarType(), "tick:4");
  assert.equal(runtime.pipeline.footprintCellsDeferred, false);
  assert.equal(cellRequests(mounted), 0, "no phase-2 cell request in trade-bar mode");
  assert.ok(runtime.pipeline.series.listReadonly().every((bar) => bar.tradeBar && bar.cells.size > 0));

  // Back to time bars as a candle chart: a new two-phase load runs and defers its cells again.
  runtime.setChartType("candlestick");
  assert.equal(runtime.setBarType("time"), true);
  await settle(mounted);
  assert.equal(runtime.getBarType(), "time");
  assert.equal(runtime.pipeline.footprintCellsDeferred, true, "the time load defers cells again");
  assert.equal(cellRequests(mounted), 0);

  // A footprint time chart then loads its visible cells, as in CE #549.
  runtime.setChartType("footprint");
  await settle(mounted, 10);
  assert.ok(cellRequests(mounted) > 0, "a cell reader on time bars loads phase 2");
});
