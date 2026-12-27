import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  constrainChartTypeForMarket,
  getFootprintSupport,
  isFootprintAvailable,
  isFootprintSyncAllowed,
  isHostFootprintMarket,
  persistableChartTypeForMarket,
  recordFootprintSupport,
  resetFootprintSupport,
  setHostFootprintSupport,
} from "../dist/core/syncAllowlist.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { FootprintRenderer } from "../dist/core/render/footprintRenderer.js";
import { View } from "../dist/core/engine/view.js";
import { settings } from "../dist/core/settings.js";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { HostFootprintFeed } from "../dist/features/chart/pipeline/hostFootprint.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

// CE#804: the host application supplies the footprint cells of a market the server does not
// collect. Trades use the engine's own `AggTrade` shape (core/types.ts): `id` is the exchange's
// aggregate trade number as text, `qty` is in base units, `isBuy` is the taker side.

const MARKET = "BINANCE_FUTURES:ondousdt";
const M = 60_000;
const T0 = Date.UTC(2026, 11, 20, 10, 0);

after(() => resetFootprintSupport());

function candle(startTime, over = {}) {
  return {
    startTime, open: 100, high: 104, low: 99, close: 102, volume: 50, delta: 10, count: 12,
    cells: new Map(), hasRef: true, completeness: "complete", sources: ["history"], ...over,
  };
}

const cell = (priceBin, buyVol, sellVol) => ({ priceBin, buyVol, sellVol, count: 2, buyCount: 1, sellCount: 1 });

function trade(id, time, price = 100 + (id % 5), over = {}) {
  return {
    id: String(id), time, price, qty: 1 + (id % 3), isBuy: id % 2 === 0, tradeCount: 1 + (id % 2),
    market: MARKET, source: "live", receivedAt: time + 5, ...over,
  };
}

/** `count` trades with consecutive numbers, one every `every` ms. */
const stream = (firstId, count, from, every) => Array.from({ length: count }, (_, i) => trade(firstId + i, from + i * every));

/** The cells one bar has when each of its trades is counted exactly once. */
function truth(trades, startTime, intervalMs = M) {
  const cells = new Map();
  for (const t of trades) {
    if (Math.floor(t.time / intervalMs) * intervalMs !== startTime) continue;
    const bin = Math.floor(t.price);
    const c = cells.get(bin) ?? { priceBin: bin, buyVol: 0, sellVol: 0, count: 0, buyCount: 0, sellCount: 0 };
    c.count += t.tradeCount;
    if (t.isBuy) { c.buyVol += t.qty; c.buyCount += t.tradeCount; } else { c.sellVol += t.qty; c.sellCount += t.tradeCount; }
    cells.set(bin, c);
  }
  return cells;
}

const plain = (cells) => [...cells.values()].map((c) => ({ ...c })).sort((a, b) => a.priceBin - b.priceBin);

function feedFor(market = MARKET, bars = []) {
  const series = new FootprintSeries({ intervalMs: M, priceStep: 1, referenceMarket: market });
  series.loadBars(bars);
  const feed = new HostFootprintFeed(series);
  feed.configure(market, true);
  const give = (now, starts, cellsOf, throughTradeId) => {
    const { result, changed } = feed.apply({
      market, intervalMs: M, priceStep: 1,
      bars: starts.map((startTime) => ({ startTime, cells: cellsOf(startTime) })),
      ...(throughTradeId === undefined ? {} : { throughTradeId }),
    }, now);
    series.syncHostCells(changed);
    return result;
  };
  return { series, feed, give };
}

test("#804: host support is separate from the server's, and one function decides", () => {
  resetFootprintSupport();
  assert.equal(constrainChartTypeForMarket(MARKET, "footprint"), "candlestick");

  setHostFootprintSupport("binance_futures:ONDOUSDT", true);
  assert.equal(getFootprintSupport(MARKET), undefined, "the server's answer stays unknown");
  assert.equal(isFootprintSyncAllowed(MARKET), false, "no server request is opened for it");
  assert.equal(isHostFootprintMarket(MARKET), true);
  assert.equal(isFootprintAvailable(MARKET), true);
  assert.equal(constrainChartTypeForMarket(MARKET, "footprint"), "footprint");
  assert.equal(constrainChartTypeForMarket(MARKET, "footprintProfile"), "footprintProfile");

  recordFootprintSupport(MARKET, false);
  assert.equal(persistableChartTypeForMarket(MARKET, "footprint"), "footprint", "the saved choice survives the server's no");

  recordFootprintSupport(MARKET, true);
  assert.equal(isHostFootprintMarket(MARKET), false, "a market the server supports reads the server's cells");
  assert.equal(isFootprintAvailable(MARKET), true);

  recordFootprintSupport(MARKET, false);
  setHostFootprintSupport(MARKET, false);
  assert.equal(isFootprintAvailable(MARKET), false);
  assert.equal(constrainChartTypeForMarket(MARKET, "footprint"), "candlestick");
  assert.equal(persistableChartTypeForMarket(MARKET, "footprint"), "candlestick");
});

test("#804: a part changes only its own bars, in whatever order parts come", () => {
  const starts = Array.from({ length: 6 }, (_, i) => T0 + i * M);
  const { series, give } = feedFor(MARKET, starts.map((s) => candle(s)));
  const now = T0 + 6 * M;
  const cellsOf = (s) => [cell(100, (s - T0) / M + 1, 2), cell(101, 3, 4)];

  const before = starts.map((s) => ({ ...series.get(s) }));
  const structure = series.structureRevision;
  assert.deepEqual(give(now, [starts[5], starts[4]], cellsOf), { applied: 2, rejected: [], stale: false });
  assert.deepEqual(starts.map((s) => series.get(s).cells.size), [0, 0, 0, 0, 2, 2]);
  assert.deepEqual(plain(series.get(starts[4]).cells), plain(new Map([[100, cell(100, 5, 2)], [101, cell(101, 3, 4)]])));
  assert.equal(series.structureRevision, structure, "no bar was added or replaced");
  give(now, [starts[2], starts[1]], cellsOf);
  assert.deepEqual(starts.map((s) => series.get(s).cells.size), [0, 2, 2, 0, 2, 2]);
  for (const [i, s] of starts.entries()) {
    const { open, high, low, close, volume, delta, count } = series.get(s);
    assert.deepEqual({ open, high, low, close, volume, delta, count }, {
      open: before[i].open, high: before[i].high, low: before[i].low, close: before[i].close,
      volume: before[i].volume, delta: before[i].delta, count: before[i].count,
    }, "the candle is the server's");
  }
});

test("#804: cells that come before their candle wait for it, through every way a candle can arrive", () => {
  const { series, give } = feedFor();
  const starts = Array.from({ length: 5 }, (_, i) => T0 + i * M);
  give(T0 + 5 * M, starts, (s) => [cell(100, (s - T0) / M + 1, 0)]);
  const buy = (s) => series.get(s)?.cells.get(100)?.buyVol;
  series.loadBars([candle(starts[0])]);
  series.upsertBar(candle(starts[1]));
  series.upsertBars([candle(starts[2])]);
  series.replaceRange(starts[3], starts[3] + 1, [candle(starts[3])]);
  series.addTrade(trade(900, starts[4] + 10));
  assert.deepEqual(starts.map(buy), [1, 2, 3, 4, 5]);
  // A refresh of the candles keeps the cells, also when the answer carries none or foreign ones.
  series.replaceRange(starts[0], starts[2], [candle(starts[0], { close: 101 }), candle(starts[1], { cells: new Map([[90, cell(90, 1, 1)]]) })], { preserveCells: true });
  assert.deepEqual([buy(starts[0]), buy(starts[1]), series.get(starts[1]).cells.size], [1, 2, 1]);
});

test("#804: at the seam every trade is counted once, wherever the host's cells end", () => {
  const trades = stream(1_000, 180, T0 + 20_000, 1_000); // 40 s of the first bar, then two full bars and more
  const open = T0;
  for (const heardFrom of [0, 5, 25]) {
    for (const through of [1_000 + heardFrom - 1, 1_010, 1_024, 1_030]) {
      const { series, feed, give } = feedFor(MARKET, [candle(open)]);
      if (through + 1 < 1_000 + heardFrom) continue;
      const host = trades.filter((t) => Number(t.id) <= through);
      // Part of the live stream is heard before the host's cells come, the rest after.
      const heard = trades.slice(heardFrom, 33);
      for (const t of heard) feed.record(t);
      const result = give(T0 + 55_000, [open], () => truth(host, open).values(), String(through));
      assert.deepEqual(result, { applied: 1, rejected: [], stale: false });
      for (const t of trades.slice(30)) feed.record(t); // three of them are delivered twice
      for (const start of [T0, T0 + M, T0 + 2 * M]) {
        if (start !== T0) series.upsertBar(candle(start));
        assert.deepEqual(plain(series.get(start).cells), plain(truth(trades, start)), `heardFrom=${heardFrom} through=${through} bar=${(start - T0) / M}`);
      }
    }
  }
});

test("#804: the host's cells may arrive before the first live trade, which then has to follow them", () => {
  const trades = stream(1_000, 60, T0, 1_000);
  const first = feedFor(MARKET, [candle(T0)]);
  first.give(T0 + 30_000, [T0], () => truth(trades.slice(0, 20), T0).values(), 1_019);
  for (const t of trades.slice(15)) first.feed.record(t);
  assert.deepEqual(plain(first.series.get(T0).cells), plain(truth(trades, T0)));

  // Trade 1020 never came: the open bar goes back to a candle instead of showing a hole.
  const second = feedFor(MARKET, [candle(T0)]);
  second.give(T0 + 30_000, [T0], () => truth(trades.slice(0, 20), T0).values(), 1_019);
  second.feed.record(trades[21]);
  assert.equal(second.series.get(T0).cells.size, 0);
  assert.deepEqual(second.feed.gaps(T0 + 30_000), [T0]);
});

test("#804: cells that end before the live trades known so far are refused, not patched over", () => {
  const trades = stream(1_000, 40, T0 + 10_000, 1_000);
  const { series, feed, give } = feedFor(MARKET, [candle(T0 - M), candle(T0)]);
  for (const t of trades.slice(20)) feed.record(t);
  const result = give(T0 + 50_000, [T0, T0 - M], (s) => truth(trades.slice(0, 10), s).values(), 1_009);
  assert.deepEqual(result, { applied: 1, rejected: [T0], stale: false }, "trades 1010-1019 are in neither");
  assert.equal(series.get(T0).cells.size, 0);
  // An open bar without a trade number cannot be continued either.
  assert.deepEqual(give(T0 + 50_000, [T0], () => [cell(100, 1, 1)]).rejected, [T0]);
  assert.equal(give(T0 + 50_000, [T0], () => truth(trades.slice(0, 20), T0).values(), 1_019).applied, 1);
  assert.deepEqual(plain(series.get(T0).cells), plain(truth(trades, T0)));
  // Once the bar has closed its full cells need no trade number.
  assert.equal(give(T0 + M, [T0], () => [cell(100, 7, 0)]).applied, 1);
  assert.deepEqual(plain(series.get(T0).cells).map((c) => c.buyVol), [7]);
});

test("#804: a hole in the live stream empties only the bars it touched", () => {
  const trades = stream(1_000, 300, T0, 1_000);
  const { series, feed, give } = feedFor(MARKET, [0, 1, 2, 3, 4].map((i) => candle(T0 + i * M)));
  give(T0 + 10_000, [T0], () => truth(trades.slice(0, 5), T0).values(), 1_004);
  for (const t of trades) if (Number(t.id) < 1_150 || Number(t.id) > 1_200) feed.record(t);
  // 1150-1200 are missing: they belong to the bars at +2 min and +3 min.
  assert.deepEqual([0, 1, 4].map((i) => plain(series.get(T0 + i * M).cells)), [0, 1, 4].map((i) => plain(truth(trades, T0 + i * M))));
  assert.deepEqual([2, 3].map((i) => series.get(T0 + i * M).cells.size), [0, 0]);
  assert.deepEqual(feed.gaps(T0 + 5 * M), [T0 + 3 * M, T0 + 2 * M]);
});

test("#804: a market whose trade numbers have holes gets a bar's cells once the bar has closed", () => {
  const market = "OKX:ONDO-USDT-SWAP";
  const { series, feed, give } = feedFor(market, [candle(T0)]);
  feed.record(trade(5, T0 + 10, 100, { market }));
  assert.deepEqual(give(T0 + 30_000, [T0], () => [cell(100, 1, 0)], 5).rejected, [T0]);
  assert.deepEqual(feed.gaps(T0 + 30_000), [], "it is not asked for while it is open");
  assert.deepEqual(feed.gaps(T0 + M), [T0]);
  assert.equal(give(T0 + M, [T0], () => [cell(100, 1, 0)]).applied, 1);
  assert.equal(series.get(T0).cells.size, 1);
});

test("#804: parts are checked before anything changes, and put on the chart's price grid", () => {
  const { series, feed, give } = feedFor(MARKET, [candle(T0), candle(T0 + M)]);
  const now = T0 + 2 * M;
  const revision = series.revision;
  const part = { market: MARKET, intervalMs: M, priceStep: 1, bars: [{ startTime: T0, cells: [cell(100, 1, 1)] }] };
  for (const stale of [{ market: "BINANCE_FUTURES:ethusdt" }, { intervalMs: 5 * M }, { priceStep: 0.5 }]) {
    assert.deepEqual(feed.apply({ ...part, ...stale }, now).result, { applied: 0, rejected: [], stale: true });
  }
  assert.throws(() => give(now, [T0, T0 + M + 1], () => [cell(100, 1, 1)]), { code: "INVALID_BAR_TIME" });
  assert.throws(() => give(now, [T0], () => [cell(100, 1, 1), cell(101, Number.NaN, 1)]), { code: "INVALID_CELL_VOLUME" });
  assert.throws(() => give(now, [T0], () => [cell(Infinity, 1, 1)]), { code: "INVALID_CELL_PRICE_BIN" });
  assert.throws(() => give(now, [T0], () => [cell(100, 1, 1)], "12x"), { code: "INVALID_TRADE_ID" });
  assert.equal(series.revision, revision);

  assert.equal(feed.apply({ ...part, market: "binance_futures:ONDOUSDT" }, now).result.applied, 1, "the market is compared as the engine writes it");
  const own = cell(100.2, 1, 1);
  give(now, [T0], () => [own, cell(100.7, 2, 3)]);
  assert.deepEqual(plain(series.get(T0).cells), [{ priceBin: 100, buyVol: 3, sellVol: 4, count: 4, buyCount: 2, sellCount: 2 }]);
  assert.equal(own.buyVol, 1, "the host's own objects are left alone");
});

test("#804: a price step or timeframe change drops the host's cells and recounts the live trades", () => {
  const trades = stream(1_000, 150, T0 + 50_000, 1_000);
  const { series, feed, give } = feedFor(MARKET, [candle(T0)]);
  for (const t of trades) feed.record(t);
  give(T0 + 4 * M, [T0], () => [cell(100, 1, 1)]);
  series.setPriceStep(1);
  series.loadBars([candle(T0)]);
  assert.equal(series.get(T0).cells.size, 1, "the same step keeps them");
  series.setPriceStep(2);
  series.loadBars([candle(T0), candle(T0 + M)]);
  assert.equal(series.get(T0).cells.size, 0);
  const even = [...series.get(T0 + M).cells.keys()].sort();
  assert.deepEqual(even, [100, 102, 104], "live trades are counted again on the new grid");
  assert.deepEqual(feed.gaps(T0 + 4 * M), [T0]);
});

// ---------------------------------------------------------------------------------------------
// Rendering

function draw(series, cfg) {
  const quads = [];
  const surface = {
    kind: "canvas2d",
    canvas: { width: 600, height: 300 },
    beginFrame() {
      quads.length = 0;
      return { quads: { rect: (x, y, w, h, color) => quads.push({ x, w, h, color }) }, flushQuads() {}, end() {} };
    },
    resize() {}, onLost: () => () => {}, dispose() {},
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 600, height: 300 };
  view.colWidth = 100;
  view.offsetX = 0;
  view.priceTop = 110;
  view.pricePerPx = 0.05;
  view.pixelRatio = 1;
  const grid = settings.grid;
  settings.grid = false;
  try {
    const renderer = new FootprintRenderer(surface);
    renderer.setChartConfig({ ...settings, candles: true, stackedImbalance: false, ...cfg });
    renderer.render(view, series);
  } finally {
    settings.grid = grid;
  }
  return [0, 1].map((column) => quads.filter((q) => q.x >= view.xOfIndex(column) && q.x + q.w <= view.xOfIndex(column) + view.colWidth));
}

for (const chartType of ["footprint", "footprintProfile"]) {
  test(`#804: in ${chartType} a bar whose cells have not come is a full candle`, () => {
    const { series, give } = feedFor(MARKET, [candle(T0), candle(T0 + M)]);
    give(T0 + 2 * M, [T0 + M], () => [cell(100, 5, 3), cell(101, 2, 6)]);
    const plainSeries = new FootprintSeries({ intervalMs: M, priceStep: 1, referenceMarket: MARKET });
    plainSeries.loadBars([candle(T0), candle(T0 + M)]);
    const [asCandle] = draw(plainSeries, { chartType: "candlestick" });
    for (const candles of [true, false]) {
      const [missing, supplied] = draw(series, { chartType, candles });
      assert.deepEqual(missing, asCandle, "the same shapes a candlestick chart draws");
      assert.ok(supplied.length >= 2, "the supplied bar shows its cells");
      assert.notDeepEqual(supplied.map((q) => q.w), missing.map((q) => q.w));
    }
    // Without host cells a bar with no cells keeps today's thin strip candle.
    const [today] = draw(plainSeries, { chartType });
    assert.ok(Math.max(...today.map((q) => q.w)) < Math.max(...asCandle.map((q) => q.w)));
  });
}

// ---------------------------------------------------------------------------------------------
// Pipeline and runtime

function pipelineFor(t, now, market = MARKET) {
  t.mock.timers.enable({ apis: ["Date"], now });
  let emitTrade = () => {};
  const flushes = [];
  const pipeline = new ChartDataPipeline({
    market, intervalMs: M, priceStep: 1,
    services: {
      subscribeToTrades(_market, listener) { emitTrade = listener; return () => { emitTrade = () => {}; }; },
      fetchPriceStep: async () => 1, fetchPricePrecision: async () => 1, triggerAutoSync() {},
    },
    scheduler: { request(cb) { flushes.push(cb); return flushes.length; }, cancel() {} },
  });
  t.after(() => pipeline.dispose());
  const updates = [];
  pipeline.onUpdate = (event) => updates.push(event);
  return { pipeline, updates, emit: (x) => emitTrade(x), flush: () => { while (flushes.length) flushes.shift()(); } };
}

test("#804: live trades go on from the host's cells through the real queue", (t) => {
  resetFootprintSupport();
  recordFootprintSupport(MARKET, false);
  setHostFootprintSupport(MARKET, true);
  const trades = stream(1_000, 130, T0, 1_000);
  const { pipeline, updates, emit, flush } = pipelineFor(t, T0 + 30_000);
  pipeline.series.loadBars([candle(T0 - M), candle(T0)]);
  for (const x of trades.slice(20, 30)) emit(x);
  flush();
  updates.length = 0;
  const result = pipeline.applyHostFootprintCells({
    market: MARKET, intervalMs: M, priceStep: 1, throughTradeId: 1_024,
    bars: [{ startTime: T0, cells: truth(trades.slice(0, 25), T0).values() }, { startTime: T0 - M, cells: [cell(100, 1, 1)] }],
  });
  assert.deepEqual(result, { applied: 2, rejected: [], stale: false });
  assert.deepEqual(updates.map((u) => [u.kind, u.source, u.priceChanged]), [["history-patched", "history", false]], "one repaint, no price fit");
  for (const x of trades.slice(30)) emit(x);
  emit(trade(77, T0 + 131_000, 100, { liquidation: true }));
  flush();
  t.mock.timers.setTime(T0 + 131_000);
  for (const start of [T0, T0 + M, T0 + 2 * M]) {
    assert.deepEqual(plain(pipeline.series.get(start).cells), plain(truth(trades, start)));
  }
  assert.deepEqual(pipeline.hostFootprintGaps(), []);

  setHostFootprintSupport(MARKET, false);
  pipeline.syncHostFootprintSupport();
  assert.deepEqual(pipeline.series.listReadonly().map((bar) => bar.cells.size), [0, 0, 0, 0]);
});

test("#804: a market the server supports never reads host cells", (t) => {
  resetFootprintSupport();
  recordFootprintSupport(MARKET, true);
  setHostFootprintSupport(MARKET, true);
  const { pipeline } = pipelineFor(t, T0 + 2 * M);
  pipeline.series.loadBars([candle(T0, { cells: new Map([[100, cell(100, 9, 9)]]) })]);
  const part = { market: MARKET, intervalMs: M, priceStep: 1, bars: [{ startTime: T0, cells: [cell(100, 1, 1)] }] };
  assert.equal(pipeline.applyHostFootprintCells(part).stale, true);
  assert.equal(pipeline.series.get(T0).cells.get(100).buyVol, 9);
  assert.equal(pipeline.series.hostProvidesCells, false);
});

async function mountChart(t, panelState) {
  // issue485PendingRepairFallback leaves its load-trace address behind when the suite runs in one process.
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  if (location) {
    delete globalThis.location;
    t.after(() => Object.defineProperty(globalThis, "location", location));
  }
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
  configureOrderbookHeatmapSettingsSource({ settingsFor: () => ({ mode: "off" }), onChange: () => () => {} });
  const end = Math.floor(Date.now() / M) * M;
  const bars = Array.from({ length: 300 }, (_, i) => candle(end - (300 - i) * M, { open: 100 + (i % 9), low: 99, high: 112, close: 101 + (i % 9) }));
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET, priceStep: 1, bars, panelId: "ce804",
    history: async () => ({ bars: bars.map((bar) => ({ ...bar, cells: new Map() })), meta: { schemaVersion: 2, footprint: { allowed: false, available: false } } }),
    panelState: { market: MARKET, timeframe: "1m", scaleMode: "linear", candles: true, ...panelState },
  });
  await mounted.settle();
  await mounted.settle();
  return { ...mounted, bars };
}

test("#804: a saved footprint chart opens as footprint, takes parts without moving, and goes back to candles", async (t) => {
  resetFootprintSupport();
  setHostFootprintSupport(MARKET, true);
  const { runtime, bars, dataSource } = await mountChart(t, { chartType: "footprint" });
  assert.equal(getFootprintSupport(MARKET), false, "the server said no");
  assert.equal(runtime.getState().chartType, "footprint");
  const now = Date.now();
  assert.equal(runtime.getDataState(now, false).footprint.reason, "NOT_COLLECTED");

  runtime.setVisibleTimeRange({ from: bars[100].startTime, to: bars[140].startTime });
  const range = runtime.getVisibleTimeRange();
  const queries = dataSource.queries?.length;
  const waiting = runtime.getHostFootprintGaps();
  assert.equal(waiting.length, bars.length);
  assert.equal(waiting[0], bars.at(-1).startTime, "newest first");
  for (let i = 0; i < waiting.length; i += 50) {
    const starts = waiting.slice(i, i + 50);
    const result = runtime.applyHostFootprintCells({
      market: MARKET, intervalMs: M, priceStep: 1, bars: starts.map((startTime) => ({ startTime, cells: [cell(100, 2, 1)] })),
    });
    assert.deepEqual(result, { applied: starts.length, rejected: [], stale: false });
    assert.deepEqual(runtime.getVisibleTimeRange(), range, "the view stays where it was");
  }
  assert.deepEqual(runtime.getHostFootprintGaps(), []);
  assert.equal(runtime.getDataState(now, false).footprint.state, "complete");
  assert.equal(dataSource.queries?.length, queries, "no request was made for the cells");
  assert.equal(runtime.getPersistableState().chartType, "footprint");

  const states = [];
  runtime.onStateChange = (next) => states.push(next.chartType);
  setHostFootprintSupport(MARKET, false);
  assert.equal(runtime.getState().chartType, "candlestick");
  assert.equal(runtime.pipeline.series.listReadonly().some((bar) => bar.cells.size > 0), false);
  assert.equal(runtime.getDataState(now, false).footprint.state, "unsupported");
});

test("#804: footprint becomes selectable once host support opens", async (t) => {
  resetFootprintSupport();
  const { runtime } = await mountChart(t, { chartType: "candlestick" });
  runtime.setChartType("footprint");
  assert.equal(runtime.getState().chartType, "candlestick", "not selectable without a source");
  setHostFootprintSupport(MARKET, true);
  runtime.setChartType("footprint");
  assert.equal(runtime.getState().chartType, "footprint");
});

test("#804: replay shows host cells, also those that come while it runs", async (t) => {
  resetFootprintSupport();
  setHostFootprintSupport(MARKET, true);
  const { runtime, bars } = await mountChart(t, { chartType: "footprint" });
  const give = (starts) => runtime.applyHostFootprintCells({
    market: MARKET, intervalMs: M, priceStep: 1, bars: starts.map((startTime) => ({ startTime, cells: [cell(100, 2, 1)] })),
  });
  give(bars.slice(200).map((bar) => bar.startTime));
  runtime.startReplay();
  runtime.replaySeek(bars[210].startTime);
  const shown = runtime.getBarCount();
  assert.ok(shown > 200 && shown < 220, `replay holds the bars up to its clock, got ${shown}`);
  assert.equal(runtime.pipeline.series.get(bars[205].startTime).cells.size, 1);
  assert.equal(runtime.pipeline.series.get(bars[150].startTime).cells.size, 0);
  give(bars.slice(100, 200).map((bar) => bar.startTime));
  assert.equal(runtime.pipeline.series.get(bars[150].startTime).cells.size, 1);
  assert.equal(runtime.getBarCount(), shown, "no later bar slipped in");
});

test("#804: trade bar mode reports no host footprint gaps and leaves data state unaffected", async (t) => {
  resetFootprintSupport();
  setHostFootprintSupport(MARKET, true);
  const { runtime, bars } = await mountChart(t, { chartType: "footprint" });
  const now = Date.now();
  runtime.applyHostFootprintCells({
    market: MARKET,
    intervalMs: M,
    priceStep: 1,
    bars: [{ startTime: bars[0].startTime, cells: [cell(100, 2, 1)] }],
  });
  assert.equal(runtime.getHostFootprintGaps().length, bars.length - 1);
  assert.equal(runtime.getDataState(now, false).footprint.state, "partial");
  assert.match(runtime.getDataState(now, false).footprint.detail, /wait for the host's cells/);

  // Switch to tick bar mode: series.hostProvidesCells becomes false.
  runtime.pipeline.series.setTradeBarType({ kind: "tick", count: 100 });
  assert.equal(runtime.pipeline.series.hostProvidesCells, false);
  assert.deepEqual(runtime.getHostFootprintGaps(), []);
  assert.doesNotMatch(runtime.getDataState(now, false).footprint.detail, /wait for the host's cells/);

  // Switch back to time bars: missing bars are listed again.
  runtime.pipeline.series.setTradeBarType(null);
  assert.equal(runtime.pipeline.series.hostProvidesCells, true);
  runtime.pipeline.series.loadBars(bars);
  assert.equal(runtime.getHostFootprintGaps().length, bars.length - 1);
  assert.match(runtime.getDataState(now, false).footprint.detail, /wait for the host's cells/);
});
