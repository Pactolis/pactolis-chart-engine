// CE #731: tick, volume and range bars after live trades were lost. The bars from the gap
// on are loaded again and the trades received since are replayed, so the chart ends up with
// the bars an uninterrupted stream gives.
import test from "node:test";
import assert from "node:assert/strict";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TradeBarBuilder, tradeBarBuilderKit, tradeBarInputFromAggTrade } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { tradeBarFromWire, tradeBarToWire } from "../dist/core/tradeBars/tradeBarContract.js";
import { TRADE_BAR_REPAIR_DELAYS_MS, TRADE_BAR_REPAIR_MAX_PAGES } from "../dist/core/tradeBars/tradeBarHistory.js";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { ChartTradeBarController } from "../dist/features/chart/ChartTradeBarController.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const STEP = 0.5;
const START = Date.UTC(2026, 11, 21, 10);
const TYPES = [
  ["tick:7", { kind: "tick", count: 7 }],
  ["volume:3", { kind: "volume", amount: 3 }],
  ["range:4", { kind: "range", amount: 4 }],
];

/** Deterministic trades: several share a millisecond, price walks, size and fills vary. */
function makeTrades(count, firstId = 5000, start = START) {
  const trades = [];
  let price = 42_000;
  let seed = 7;
  for (let i = 0; i < count; i++) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    price += ((seed >> 8) % 5 - 2) * STEP;
    trades.push({
      id: String(firstId + i),
      time: start + Math.floor(i / 2) * 250,
      price,
      qty: ((seed >> 4) % 9 + 1) / 10,
      tradeCount: 1 + (seed >> 6) % 3,
      isBuy: ((seed >> 12) & 1) === 0,
      market: MARKET,
      source: "live",
    });
  }
  return trades;
}

function referenceBars(barType, trades) {
  const builder = new TradeBarBuilder(barType, STEP);
  const bars = [];
  for (const trade of trades) builder.push(tradeBarInputFromAggTrade(trade), bars);
  if (builder.openBar) bars.push(builder.openBar);
  return bars;
}

const wireBars = (barType, trades) => referenceBars(barType, trades).map((bar) => tradeBarToWire(bar, STEP));

function shape(bar) {
  const wire = tradeBarToWire(bar, STEP);
  const round = (value) => Number(value.toFixed(9));
  return { ...wire, v: round(wire.v), bv: round(wire.bv), sv: round(wire.sv), cells: wire.cells.map((row) => row.map(round)) };
}

const settle = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };

/**
 * One panel's pipeline and trade-bar controller. The backend serves the bars of
 * `h.served`; sleeps wait for `h.wake()`.
 */
function mount(t, barTypeText, barType, options = {}) {
  const tradeListeners = new Set();
  const readinessListeners = new Set();
  const h = { served: [], requests: [], updates: [], closes: [], now: null, fetch: true, sleeps: [], degraded: [], reports: [], answer: null, maxBars: 5000 };
  let frame = null;
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: 60_000,
    priceStep: STEP,
    services: {
      subscribeToTrades: (_market, cb) => { tradeListeners.add(cb); return () => tradeListeners.delete(cb); },
      subscribeToTradeMarketReadiness: (cb) => { readinessListeners.add(cb); return () => readinessListeners.delete(cb); },
      fetchPriceStep: async () => STEP,
      fetchPricePrecision: async () => undefined,
      fetchHistory: async () => [],
      triggerAutoSync() {},
      acquirePipelineIntegrityReporter: () => ({ report: (state, detail = "") => h.reports.push([state, detail]), dispose() {} }),
    },
    scheduler: { request: (cb) => { frame = cb; return 1; }, cancel: () => { frame = null; } },
    onDataDegraded: (degraded, detail) => h.degraded.push([degraded, detail]),
  });
  pipeline.onUpdate = (event) => h.updates.push(event.kind);
  pipeline.onBarClose = (bar) => h.closes.push(bar.tradeBar.firstId);
  const now = () => h.now ?? (h.served.at(-1)?.time ?? START) + 1;
  const controller = new ChartTradeBarController({
    pipeline,
    fetchTradeBars: () => !h.fetch ? null : async (query) => {
      h.requests.push({ from: query.from, to: query.to });
      if (h.answer) return h.answer(query);
      const inWindow = wireBars(barType, h.served).filter((bar) => bar.ot >= query.from && bar.ot < query.to);
      const bars = inWindow.slice(-h.maxBars);
      const truncated = bars.length < inWindow.length;
      return {
        status: 200,
        body: { ok: true, data: {
          market: MARKET, barType: barTypeText, priceStep: STEP, from: query.from, to: query.to, bars, days: [],
          degraded: false, truncated, nextTo: truncated ? bars[0].ot : null, limits: { maxBars: h.maxBars, maxDays: 3 },
        } },
      };
    },
    visibleBarCount: () => 50,
    firstVisibleIndex: () => 1000,
    isDisposed: () => false,
    onStatusChange: () => undefined,
    now,
    sleep: (ms, signal) => new Promise((resolve) => {
      const entry = { ms, resolve };
      h.sleeps.push(entry);
      signal.addEventListener("abort", resolve, { once: true });
    }),
  });
  pipeline.onTradeBarGap = () => controller.repairGap();
  controller.setMode(barType);
  t.after(() => { controller.dispose(); pipeline.dispose(); });
  Object.assign(h, {
    pipeline,
    controller,
    series: pipeline.series,
    emit(trades) { for (const trade of trades) for (const cb of tradeListeners) cb(trade); },
    flush() { for (let i = 0; frame && i < 1000; i++) { const cb = frame; frame = null; cb(); } },
    reconnect() { for (const cb of readinessListeners) cb({ market: MARKET, generation: 2, epoch: 2, session: "s2", boundaryAt: now() }); },
    /** Ends the wait the repair is in and lets its request finish. */
    async wake() { h.sleeps.shift()?.resolve(); await settle(); },
    bars: () => pipeline.series.listReadonly().map(shape),
    lastReport: () => h.reports.at(-1),
  });
  return h;
}

/** Loads history for the first `n` trades, then streams the rest except `lost`. */
async function openChart(h, trades, n) {
  h.served = trades.slice(0, n);
  await h.controller.reload();
}

for (const [text, barType] of TYPES) {
  test(`CE#731 ${text}: bars after a disconnect equal an uninterrupted stream`, async (t) => {
    const trades = makeTrades(400);
    const h = mount(t, text, barType);
    await openChart(h, trades, 100);
    h.emit(trades.slice(100, 150));
    h.flush();
    // 150..189 never arrive.
    h.emit(trades.slice(190, 250));
    h.flush();
    assert.equal(h.degraded.at(-1)[0], true, "missing trades are reported at once");
    assert.equal(h.lastReport()[0], "pending");
    const spanning = h.series.listReadonly().find((bar) => bar.tradeBar.firstId <= 5149 && bar.tradeBar.lastId >= 5190);
    if (spanning) assert.equal(spanning.completeness, "partial", "a bar with a hole is not complete");
    assert.notDeepEqual(h.bars(), wireBars(barType, trades.slice(0, 250)).map((bar) => shape(tradeBarFromWire(bar, STEP))));

    // More trades arrive while the page is on its way; it ends inside them.
    h.served = trades.slice(0, 220);
    const before = h.requests.length;
    const release = Promise.withResolvers();
    h.answer = async (query) => { h.answer = null; await release.promise; return h.controller.host.fetchTradeBars()(query); };
    await h.wake();
    h.emit(trades.slice(250, 300));
    h.flush();
    release.resolve();
    await settle();
    h.emit(trades.slice(300));
    h.flush();

    assert.deepEqual(h.bars(), referenceBars(barType, trades).map(shape));
    assert.equal(h.requests.length - before, 2, "one page (its request was forwarded once by the test)");
    assert.deepEqual(h.degraded.at(-1), [false, ""]);
    assert.equal(h.lastReport()[0], "healthy");
    assert.ok(h.series.listReadonly().every((bar) => bar.completeness !== "partial"));
    assert.equal(h.sleeps.length, 0, "the repair ended");
  });
}

test("CE#731 a page that does not reach the gap changes nothing and is asked for again", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.emit(trades.slice(120, 160));
  h.flush();
  h.served = trades.slice(0, 110);
  const bars = h.bars();
  await h.wake();
  assert.deepEqual(h.bars(), bars);
  assert.equal(h.degraded.at(-1)[0], true);
  h.served = trades.slice(0, 160);
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades.slice(0, 160)).map(shape));
  assert.equal(h.degraded.at(-1)[0], false);
});

test("CE#731 repeated disconnects share one repair and its bounded retries", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(600);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  const loads = h.requests.length;
  for (let at = 110; at < 500; at += 20) {
    h.reconnect();
    h.emit(trades.slice(at, at + 10));
    h.flush();
  }
  assert.equal(h.sleeps.length, 1, "one repair is waiting");
  assert.equal(h.sleeps[0].ms, TRADE_BAR_REPAIR_DELAYS_MS[0]);
  h.answer = async () => ({ status: 200, body: null });
  for (let i = 0; i < TRADE_BAR_REPAIR_DELAYS_MS.length + 3; i++) await h.wake();
  assert.equal(h.requests.length - loads, TRADE_BAR_REPAIR_DELAYS_MS.length);
  assert.equal(h.lastReport()[0], "error", "a gap that could not be repaired stays visible");
  assert.equal(h.degraded.at(-1)[0], true);

  // The next connection tries again.
  h.answer = null;
  h.served = trades.slice(0, 500);
  h.reconnect();
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades.slice(0, 500)).map(shape));
  assert.equal(h.degraded.at(-1)[0], false);
});

test("CE#731 a reconnect that lost nothing asks for nothing", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(150);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  const loads = h.requests.length;
  h.reconnect();
  h.emit(trades.slice(100));
  h.flush();
  assert.equal(h.requests.length, loads);
  assert.equal(h.sleeps.length, 0);
  assert.deepEqual(h.bars(), referenceBars(barType, trades).map(shape));
});

test("CE#731 trades a full queue dropped come back the same way", async (t) => {
  const [text, barType] = ["tick:500", { kind: "tick", count: 500 }];
  const trades = makeTrades(12_000);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.emit(trades.slice(100, 11_000));
  assert.match(h.degraded.at(-1)[1], /PENDING_TRADE_BUFFER_OVERFLOW/);
  h.flush();
  assert.equal(h.degraded.at(-1)[0], true, "draining the queue does not hide the loss");
  h.emit(trades.slice(11_000));
  h.flush();
  h.served = trades;
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades).map(shape));
  assert.deepEqual(h.degraded.at(-1), [false, ""]);
  assert.equal(h.lastReport()[0], "healthy");
});

test("CE#731 a gap across midnight marks both bars and is repaired", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200, 5000, Date.UTC(2026, 11, 22) - 60 * 250);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.emit(trades.slice(100, 110));
  h.emit(trades.slice(130));
  h.flush();
  assert.equal(h.series.listReadonly().filter((bar) => bar.completeness === "partial").length, 2);
  h.served = trades;
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades).map(shape));
});

test("CE#731 a gap too long for one repair, and a chart without history, load the bars anew", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(900);
  const long = mount(t, text, barType);
  await openChart(long, trades, 100);
  long.emit(trades.slice(800));
  long.flush();
  long.served = trades;
  long.maxBars = 10;
  const before = long.requests.length;
  await long.wake();
  assert.equal(long.requests[before].from, long.requests[before + TRADE_BAR_REPAIR_MAX_PAGES - 1].from);
  assert.equal(long.degraded.at(-1)[0], false);
  const tail = referenceBars(barType, trades).map(shape);
  assert.deepEqual(long.bars(), tail.slice(-long.bars().length));

  const live = mount(t, text, barType);
  live.answer = async () => ({ status: 400, body: null });
  await live.controller.reload();
  live.emit(trades.slice(50, 80));
  live.emit(trades.slice(90, 100));
  live.flush();
  live.answer = null;
  live.served = trades.slice(0, 100);
  await live.wake();
  assert.deepEqual(live.bars(), referenceBars(barType, trades.slice(0, 100)).map(shape));
  assert.equal(live.degraded.at(-1)[0], false);
});

test("CE#731 a repair keeps the bars before the gap and refuses a page that would cut one", () => {
  const barType = { kind: "tick", count: 5 };
  const trades = makeTrades(60);
  const wire = wireBars(barType, trades).map((bar) => tradeBarFromWire(bar, STEP));
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: STEP, referenceMarket: MARKET });
  series.setTradeBarType(barType, tradeBarBuilderKit);
  series.loadTradeBars(wire.slice(0, 6), "latest");
  for (const trade of trades.slice(38, 42)) series.addTrade(trade);
  assert.deepEqual(series.tradeBarGap, { afterId: 5029, beforeId: 5038, from: wire[5].tradeBar.openTime });
  const kept = series.at(4);
  const cut = wireBars({ kind: "tick", count: 7 }, trades).map((bar) => tradeBarFromWire(bar, STEP));
  assert.equal(series.loadTradeBars(cut.slice(1), "repair"), 0);
  assert.notEqual(series.tradeBarGap, null);
  assert.equal(series.loadTradeBars(wire.slice(5, 8), "repair"), 3);
  assert.equal(series.tradeBarGap, null);
  assert.equal(series.at(4), kept);
  assert.deepEqual(series.listReadonly().map(shape), referenceBars(barType, trades.slice(0, 42)).map(shape));
});

test("CE#731 a page with a hole of its own, or one that starts after the gap, repairs nothing", () => {
  const barType = { kind: "tick", count: 5 };
  const trades = makeTrades(60);
  const bars = () => wireBars(barType, trades).map((bar) => tradeBarFromWire(bar, STEP));
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: STEP, referenceMarket: MARKET });
  series.setTradeBarType(barType, tradeBarBuilderKit);
  series.loadTradeBars(bars().slice(0, 4), "latest");
  for (const trade of trades.slice(30, 34)) series.addTrade(trade);
  const gap = series.tradeBarGap;
  assert.deepEqual([gap.afterId, gap.beforeId], [5019, 5030]);
  const held = series.listReadonly().map(shape);
  assert.equal(series.loadTradeBars(bars().slice(7), "repair"), 0, "starts after the gap");
  assert.equal(series.loadTradeBars(bars().filter((_, i) => i >= 3 && i !== 4), "repair"), 0, "a bar is missing");
  const short = bars().slice(3);
  short[1].tradeBar.aggTrades -= 1;
  assert.equal(series.loadTradeBars(short, "repair"), 0, "a trade inside a bar is missing");
  assert.equal(series.loadTradeBars([], "latest"), 0);
  assert.equal(series.loadTradeBars(bars().slice(0, 5), "latest"), 0, "ends before the gap does");
  assert.equal(series.tradeBarGap, gap);
  assert.deepEqual(series.listReadonly().map(shape), held);
  series.loadTradeBars(bars().slice(3, 7), "repair");
  assert.equal(series.tradeBarGap, null);
  assert.deepEqual(series.listReadonly().map(shape), referenceBars(barType, trades.slice(0, 35)).map(shape));
});

test("CE#731 a page the series rejects counts as a failed try", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.emit(trades.slice(120, 160));
  h.flush();
  const broken = async (query) => {
    const bars = wireBars(barType, trades).filter((bar) => bar.ot >= query.from && bar.ot < query.to);
    bars[0] = { ...bars[0], c: bars[0].h + 10 };
    return { status: 200, body: { ok: true, data: {
      market: MARKET, barType: text, priceStep: STEP, from: query.from, to: query.to, bars, days: [],
      degraded: false, truncated: false, nextTo: null, limits: { maxBars: 5000, maxDays: 3 },
    } } };
  };
  h.answer = broken;
  for (let i = 0; i < TRADE_BAR_REPAIR_DELAYS_MS.length; i++) await h.wake();
  assert.equal(console.warn.mock.callCount(), TRADE_BAR_REPAIR_DELAYS_MS.length);
  assert.equal(h.lastReport()[0], "error");
  h.answer = null;
  h.served = trades.slice(0, 160);
  h.reconnect();
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades.slice(0, 160)).map(shape));
});

test("CE#731 a chart without trade-bar history goes on after a lost trade", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200);
  const h = mount(t, text, barType);
  h.fetch = false;
  await h.controller.reload();
  h.emit(trades.slice(0, 50));
  h.emit(trades.slice(60, 120));
  h.flush();
  await settle();
  assert.equal(h.series.tradeBarGap, null);
  assert.equal(h.series.tradeBarDiagnostics().pending, 0);
  assert.deepEqual(h.degraded.at(-1), [false, ""]);
  assert.equal(h.lastReport()[0], "healthy");
  assert.equal(h.series.listReadonly().filter((bar) => bar.completeness === "partial").length, 1);

  // The backend turning the endpoint off while a repair runs ends the same way.
  const off = mount(t, text, barType);
  await openChart(off, trades, 100);
  off.answer = async () => ({ status: 404, body: { ok: false, error: { code: "TRADE_BARS_DISABLED", message: "off" } } });
  off.emit(trades.slice(120, 160));
  off.flush();
  await off.wake();
  assert.equal(off.series.tradeBarGap, null);
  assert.equal(off.lastReport()[0], "healthy");
  off.emit(trades.slice(170));
  off.flush();
  assert.equal(off.series.tradeBarGap, null);
  assert.equal(off.sleeps.length, 0);
});

test("CE#731 bars that closed during the gap still report their close", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.emit(trades.slice(100, 102));
  h.flush();
  h.closes.length = 0;
  h.emit(trades.slice(140, 142));
  h.flush();
  h.served = trades.slice(0, 142);
  await h.wake();
  h.emit(trades.slice(142, 148));
  h.flush();
  const missed = referenceBars(barType, trades.slice(0, 148)).slice(0, -1).map((bar) => bar.tradeBar.firstId).filter((id) => id >= 5098);
  assert.deepEqual(h.closes.filter((id) => missed.includes(id)), missed);
});

test("CE#731 a second gap gets its own tries", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(300);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.emit(trades.slice(110, 150));
  h.flush();
  h.answer = async () => ({ status: 400, body: null });
  for (let i = 0; i < TRADE_BAR_REPAIR_DELAYS_MS.length - 1; i++) await h.wake();
  h.emit(trades.slice(200, 220));
  h.flush();
  h.answer = null;
  h.served = trades.slice(0, 150);
  await h.wake();
  assert.equal(h.series.tradeBarGap.afterId, 5149, "the last try closed the first gap only");
  assert.notEqual(h.lastReport()[0], "error");
  assert.deepEqual(h.sleeps.map((entry) => entry.ms), [TRADE_BAR_REPAIR_DELAYS_MS[0]]);
  h.served = trades.slice(0, 220);
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades.slice(0, 220)).map(shape));
});

test("CE#731 a slow local clock does not keep a gap open", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200);
  const h = mount(t, text, barType);
  await openChart(h, trades, 100);
  h.now = START - 5 * 60_000;
  h.emit(trades.slice(120, 160));
  h.flush();
  h.served = trades.slice(0, 160);
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades.slice(0, 160)).map(shape));
});

test("CE#731 a gap that needs the newest bars again keeps the view, and older bars load on from there", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(900);
  const h = mount(t, text, barType);
  h.answer = async () => ({ status: 400, body: null });
  await h.controller.reload();
  h.emit(trades.slice(500, 520));
  h.emit(trades.slice(530));
  h.flush();
  h.answer = null;
  // The bar that is filling opened before the first window: the load looks further back for it.
  h.now = trades.at(-1).time + 90 * 60_000;
  h.served = trades.slice(0, 525);
  h.updates.length = 0;
  await h.wake();
  assert.notEqual(h.series.tradeBarGap, null, "the page ended before the lost trades did");
  h.served = trades;
  await h.wake();
  assert.equal(h.series.tradeBarGap, null);
  assert.ok(h.updates.length > 0 && h.updates.every((kind) => kind === "history-patched"), "no reset to the newest bar");
  assert.deepEqual(h.bars(), referenceBars(barType, trades).map(shape));
  assert.equal(h.controller.status.history, "ready");
});

test("CE#731 the bar that opened before the first history window is the one live trades continue", async (t) => {
  const [text, barType] = ["tick:500", { kind: "tick", count: 500 }];
  const trades = makeTrades(700);
  for (const trade of trades.slice(560)) trade.time += 2 * 60 * 60_000;
  const h = mount(t, text, barType);
  h.served = trades.slice(0, 600);
  const loading = h.controller.reload();
  h.emit(trades.slice(590));
  h.flush();
  await loading;
  assert.deepEqual(h.bars(), referenceBars(barType, trades).map(shape));
});

test("CE#731 bars started after an empty history are loaded from scratch once history is there", async (t) => {
  const [text, barType] = TYPES[0];
  const trades = makeTrades(200);
  const h = mount(t, text, barType);
  await h.controller.reload();
  assert.equal(h.controller.status.history, "ready");
  h.emit(trades.slice(50, 80));
  h.emit(trades.slice(90, 120));
  h.flush();
  assert.equal(h.series.tradeBarGap.from, null);
  h.served = trades.slice(0, 120);
  await h.wake();
  assert.deepEqual(h.bars(), referenceBars(barType, trades.slice(0, 120)).map(shape));
  assert.equal(h.lastReport()[0], "healthy");
});
