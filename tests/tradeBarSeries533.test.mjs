// CE #533: a FootprintSeries holding tick, volume or range bars, and the paged
// history loader with the backend's limits, 404 and 429 answers.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TradeBarBuilder, tradeBarBuilderKit } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { tradeBarFromWire, tradeBarToWire } from "../dist/core/tradeBars/tradeBarContract.js";
import {
  TradeBarHistoryLoader,
  earliestTradeBarFrom,
  planTradeBarWindow,
  tradeBarLoadTarget,
  TRADE_BAR_INITIAL_WINDOW_MS,
} from "../dist/core/tradeBars/tradeBarHistory.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/tradeBars/backendHttpTradeBars.json", import.meta.url), "utf8"));
const fixtureCase = (id) => fixture.cases.find((entry) => entry.id === id);
const DAY = 86_400_000;
const DAY0 = 1796083200000;
const MARKET = "BINANCE_FUTURES:btcusdt";

function aggTrade(id, time, price, qty = 1, isBuy = true) {
  return { id: String(id), time, price, qty, isBuy, market: MARKET, tradeCount: 1 };
}

function series(step = 1) {
  return new FootprintSeries({ intervalMs: 60_000, priceStep: step, referenceMarket: MARKET });
}

test("a time series is unchanged until a trade-bar type is set", () => {
  const s = series();
  assert.equal(s.tradeBarType, null);
  s.addTrade(aggTrade(1, DAY0 + 5, 100));
  s.addTrade(aggTrade(2, DAY0 + 70_000, 101));
  assert.equal(s.length, 2);
  assert.equal(s.at(1).startTime, DAY0 + 60_000);
  assert.equal(s.at(1).tradeBar, undefined);
  // Setting null again is a no-op and keeps the bars.
  s.setTradeBarType(null);
  assert.equal(s.length, 2);
});

test("live trades build tick bars on the series and repeats are skipped", () => {
  const s = series();
  s.setTradeBarType({ kind: "tick", count: 3 }, tradeBarBuilderKit);
  assert.equal(s.length, 0);
  assert.equal(s.tradeBarsAwaitingHistory, true);
  s.addTrade(aggTrade(1, DAY0 + 1, 100));
  assert.equal(s.length, 0, "trades wait for history");
  s.startTradeBarsWithoutHistory();
  assert.equal(s.length, 1);
  for (let id = 2; id <= 7; id++) s.addTrade(aggTrade(id, DAY0 + id, 100 + id));
  s.addTrade(aggTrade(7, DAY0 + 7, 107));
  assert.equal(s.length, 3);
  assert.deepEqual(s.listReadonly().map((bar) => [bar.tradeBar.firstId, bar.tradeBar.lastId, bar.tradeBar.close]), [
    [1, 3, "threshold"], [4, 6, "threshold"], [7, 7, "open"],
  ]);
  // Liquidation prints are not aggregate trades.
  s.addTrade({ ...aggTrade(8, DAY0 + 8, 1), liquidation: true });
  assert.equal(s.at(2).tradeBar.aggTrades, 1);
  // A trade from another market does not count.
  s.addTrade({ ...aggTrade(9, DAY0 + 9, 1), market: "BINANCE_FUTURES:ethusdt" });
  assert.equal(s.at(2).tradeBar.aggTrades, 1);
});

test("bars that open in the same millisecond get unique, ordered keys", () => {
  const s = series();
  s.setTradeBarType({ kind: "tick", count: 1 }, tradeBarBuilderKit);
  s.startTradeBarsWithoutHistory();
  for (let id = 1; id <= 4; id++) s.addTrade(aggTrade(id, DAY0 + 500, 100));
  assert.equal(s.length, 4);
  assert.deepEqual(s.listReadonly().map((bar) => bar.startTime), [DAY0 + 500, DAY0 + 501, DAY0 + 502, DAY0 + 503]);
  assert.ok(s.listReadonly().every((bar) => bar.tradeBar.openTime === DAY0 + 500), "labels keep the real open time");
});

test("the latest page replaces held live trades and the builder continues after it", () => {
  const success = fixtureCase("history-trade-bars-success").response.data;
  const s = series(0.5);
  s.setTradeBarType({ kind: "tick", count: 2 }, tradeBarBuilderKit);
  // Live trades that overlap the page (ids 104, 105) and continue after it.
  s.addTrade(aggTrade(104, DAY0 + 3000, 42001, 0.75, false));
  s.addTrade(aggTrade(105, DAY0 + 4000, 42002, 0.1, true));
  s.addTrade(aggTrade(106, DAY0 + 5000, 42003, 0.2, true));
  // The page's newest bar is reopened as the live edge here (as a journal page would serve it).
  const wires = success.bars.map((wire, i, all) => (i === all.length - 1 ? { ...wire, close: "open" } : wire));
  s.loadTradeBars(wires.map((wire) => tradeBarFromWire(wire, 0.5)), "latest");
  assert.equal(s.tradeBarsAwaitingHistory, false);
  assert.equal(s.length, 3);
  const last = s.at(2);
  assert.deepEqual([last.tradeBar.firstId, last.tradeBar.lastId, last.tradeBar.close], [105, 106, "threshold"]);
  assert.equal(s.tradeBarDiagnostics().gaps, 0);
});

test("older pages go in front, skip overlap and keep keys unique", () => {
  const builder = new TradeBarBuilder({ kind: "tick", count: 2 }, 1);
  const closed = [];
  for (let id = 1; id <= 20; id++) builder.push({ aggId: id, time: DAY0 + Math.floor(id / 3), price: 100 + id, qty: 1, isBuy: true, fills: 1 }, closed);
  const wires = closed.map((bar) => tradeBarToWire(bar, 1));
  const s = series();
  s.setTradeBarType({ kind: "tick", count: 2 }, tradeBarBuilderKit);
  s.loadTradeBars(wires.slice(5).map((wire) => tradeBarFromWire(wire, 1)), "latest");
  const added = s.loadTradeBars(wires.slice(0, 7).map((wire) => tradeBarFromWire(wire, 1)), "older");
  assert.equal(added, 5, "two overlapping bars are dropped");
  assert.equal(s.length, 10);
  const keys = s.listReadonly().map((bar) => bar.startTime);
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i] > keys[i - 1]);
  assert.deepEqual(s.listReadonly().map((bar) => tradeBarToWire(bar, 1)), wires);
  assert.equal(s.indexOfTime(s.at(4).startTime), 4);
});

test("time-bar writers do nothing while the series holds trade bars", () => {
  const s = series();
  s.setTradeBarType({ kind: "tick", count: 2 }, tradeBarBuilderKit);
  s.startTradeBarsWithoutHistory();
  s.addTrade(aggTrade(1, DAY0 + 1, 100));
  const timeBar = { startTime: DAY0, open: 1, high: 1, low: 1, close: 1, volume: 1, delta: 0, count: 1, cells: new Map(), hasRef: true };
  s.loadBars([timeBar]);
  assert.equal(s.upsertBars([timeBar]), 0);
  assert.equal(s.upsertBar(timeBar), false);
  s.replaceRange(DAY0, DAY0 + DAY, [timeBar]);
  assert.equal(s.length, 1);
  assert.ok(s.at(0).tradeBar);
  // The timeframe changing underneath keeps the trade bars.
  s.setInterval(300_000);
  assert.equal(s.length, 1);
  // Back to time bars empties the series.
  s.setTradeBarType(null);
  assert.equal(s.length, 0);
  assert.equal(s.config.intervalMs, 300_000);
});

test("load target and window planning respect the backend limits", () => {
  assert.equal(tradeBarLoadTarget(100), 150);
  assert.equal(tradeBarLoadTarget(40), 90);
  const to = DAY0 + 10 * 3_600_000;
  assert.equal(earliestTradeBarFrom(to), DAY0 - 2 * DAY);
  assert.deepEqual(planTradeBarWindow(to, 150, null, TRADE_BAR_INITIAL_WINDOW_MS), { from: to - TRADE_BAR_INITIAL_WINDOW_MS, to });
  // 1 bar a minute, 150 bars wanted: about 187.5 minutes.
  const plan = planTradeBarWindow(to, 150, 1 / 60_000, TRADE_BAR_INITIAL_WINDOW_MS);
  assert.equal(plan.to - plan.from, Math.ceil(150 * 60_000 * 1.25));
  // Never more than 3 UTC days.
  assert.equal(planTradeBarWindow(to, 1e9, 1 / 60_000, 0).from, DAY0 - 2 * DAY);
});

function pageBody(bars, { from, to, truncated = false, nextTo = null } = {}) {
  return {
    ok: true,
    data: {
      market: MARKET, barType: "tick:2", priceStep: 1, from, to, bars, days: [], degraded: false, truncated, nextTo,
      limits: { maxBars: 5000, maxDays: 3 },
    },
  };
}

function wireBar(id, ot) {
  return { ot, ct: ot, o: 1, h: 1, l: 1, c: 1, v: 1, bv: 1, sv: 0, n: 1, tc: 1, fid: id, lid: id, close: "threshold", cells: [[1, 1, 0, 0, 0, 1, 1, 0]] };
}

function harness(answer) {
  const requests = [];
  const pages = [];
  const states = [];
  const sleeps = [];
  let now = DAY0 + 12 * 3_600_000;
  const loader = new TradeBarHistoryLoader({
    fetch: async (query) => {
      requests.push({ from: query.from, to: query.to, barType: query.barType, market: query.market, priceStep: query.priceStep });
      return answer(query, requests.length);
    },
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
  }, {
    market: MARKET,
    barType: "tick:2",
    priceStep: 1,
    onPage: (bars, placement, page) => pages.push({ count: bars.length, placement, truncated: page.truncated }),
    onState: (state) => states.push(state.state),
  });
  return { loader, requests, pages, states, sleeps, get now() { return now; } };
}

test("the first load asks for a short window, then widens it until the target is met", async () => {
  // 1 bar every 2 minutes.
  const h = harness((query) => {
    const bars = [];
    for (let t = Math.ceil(query.from / 120_000) * 120_000; t < query.to; t += 120_000) bars.push(wireBar(t / 1000, t));
    return { status: 200, body: pageBody(bars, query) };
  });
  await h.loader.loadLatest(100);
  assert.equal(h.requests[0].to - h.requests[0].from, TRADE_BAR_INITIAL_WINDOW_MS);
  assert.equal(h.requests[0].priceStep, 1);
  assert.equal(h.pages[0].placement, "latest");
  assert.ok(h.pages.slice(1).every((page) => page.placement === "older"));
  const total = h.pages.reduce((sum, page) => sum + page.count, 0);
  assert.ok(total >= 100, `loaded ${total}`);
  assert.ok(h.requests.length <= 3, `${h.requests.length} requests`);
  for (const request of h.requests) assert.ok(request.from >= earliestTradeBarFrom(request.to));
  assert.deepEqual(h.states.at(-1), "ready");
});

test("a truncated page continues from nextTo inside the same window", async () => {
  const h = harness((query, n) => {
    if (n === 1) {
      return { status: 200, body: pageBody([wireBar(10, query.to - 1000), wireBar(11, query.to - 500)], { ...query, truncated: true, nextTo: query.to - 1000 }) };
    }
    return { status: 200, body: pageBody([wireBar(5, query.to - 2000)], query) };
  });
  await h.loader.loadLatest(3);
  assert.equal(h.requests[1].to, h.requests[0].to - 1000);
  assert.equal(h.requests[1].from, h.requests[0].from);
});

test("404 TRADE_BARS_DISABLED stops for good: one request, no retry", async () => {
  const disabled = fixtureCase("history-trade-bars-disabled");
  const h = harness(() => ({ status: disabled.status, body: disabled.response }));
  await h.loader.loadLatest(100);
  await h.loader.loadLatest(100);
  await h.loader.loadOlder(DAY0, 100);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.loader.state, { state: "unsupported", code: "TRADE_BARS_DISABLED", message: disabled.response.error.message });
  assert.equal(h.sleeps.length, 0);
});

test("429 waits for Retry-After and backs off, then succeeds", async () => {
  const h = harness((query, n) => {
    if (n <= 2) return { status: 429, body: { ok: false, error: { code: "RATE_LIMITED", message: "budget spent" } }, retryAfterSeconds: 2 };
    return { status: 200, body: pageBody([wireBar(1, query.to - 10), wireBar(2, query.to - 5)], query) };
  });
  await h.loader.loadLatest(2);
  assert.deepEqual(h.sleeps, [2000, 4000]);
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.requests[2], h.requests[0], "the same window is asked for again");
  assert.ok(h.states.includes("rate-limited"));
  assert.equal(h.states.at(-1), "ready");
});

test("429 gives up after a bounded number of retries", async () => {
  const h = harness(() => ({ status: 429, body: { ok: false, error: { code: "RATE_LIMITED", message: "x" } }, retryAfterSeconds: 30 }));
  await h.loader.loadLatest(10);
  assert.equal(h.requests.length, 7);
  assert.ok(h.sleeps.every((ms) => ms <= 60_000));
  assert.equal(h.loader.state.state, "error");
});

test("empty history ends the walk back after three days", async () => {
  const h = harness((query) => ({ status: 200, body: pageBody([], query) }));
  await h.loader.loadLatest(10);
  assert.equal(h.loader.isExhausted, true);
  assert.ok(h.requests.length < 10);
  const before = h.requests.length;
  await h.loader.loadOlder(DAY0, 10);
  assert.equal(h.requests.length, before, "no more requests once history ran out");
});

test("cancel stops a load in flight", async () => {
  let release;
  const h = harness(() => new Promise((resolve) => { release = resolve; }));
  const load = h.loader.loadLatest(10);
  h.loader.cancel();
  release({ status: 200, body: pageBody([wireBar(1, DAY0)], { from: 0, to: 1 }) });
  await load;
  assert.equal(h.pages.length, 0);
});
