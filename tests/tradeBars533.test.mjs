// CE #533: tick, volume and range bars. Core rules checked against the backend's
// own contract fixture (tests/fixtures/tradeBars/backendHttpTradeBars.json).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseBarType,
  formatBarType,
  barTypeOrTime,
  isTradeBarType,
  TIME_BAR_TYPE,
} from "../dist/core/tradeBars/barType.js";
import { TradeBarBuilder, utcDayStart, DAY_MS } from "../dist/core/tradeBars/tradeBarBuilder.js";
import {
  classifyTradeBarsAnswer,
  readTradeBarsPage,
  tradeBarFromWire,
  tradeBarToWire,
  priceBinKey,
} from "../dist/core/tradeBars/tradeBarContract.js";
import { summarizeBarDurations, barDurationMs, formatBarDuration } from "../dist/core/tradeBars/barDuration.js";
import { tradeBarIndicatorSupport, chartTypeSupportsTradeBars } from "../dist/core/tradeBars/tradeBarSupport.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/tradeBars/backendHttpTradeBars.json", import.meta.url), "utf8"));
const fixtureCase = (id) => fixture.cases.find((entry) => entry.id === id);

// The five trades the backend fixture was built from (backend market-data tests, `write_archive_day`).
const ARCHIVE_DAY = 1796083200000;
const FIXTURE_TRADES = [
  [101, 0, 42000.0, 0.5, true, 2],
  [102, 1000, 42000.4, 0.25, false, 1],
  [103, 2000, 41999.5, 1.0, true, 3],
  [104, 3000, 42001.0, 0.75, false, 1],
  [105, 4000, 42002.0, 0.1, true, 1],
].map(([aggId, offset, price, qty, isBuy, fills]) => ({ aggId, time: ARCHIVE_DAY + offset, price, qty, isBuy, fills }));

function build(barType, step, trades, { finishDay = false } = {}) {
  const builder = new TradeBarBuilder(barType, step);
  const closed = [];
  for (const trade of trades) builder.push(trade, closed);
  if (finishDay) builder.finishDay(closed);
  return { builder, closed };
}

test("bar types parse and print like the backend", () => {
  assert.deepEqual(parseBarType(undefined), { ok: true, barType: TIME_BAR_TYPE });
  assert.deepEqual(parseBarType(""), { ok: true, barType: TIME_BAR_TYPE });
  assert.deepEqual(parseBarType("time"), { ok: true, barType: TIME_BAR_TYPE });
  assert.deepEqual(parseBarType("tick:1000"), { ok: true, barType: { kind: "tick", count: 1000 } });
  assert.deepEqual(parseBarType("volume:12.5"), { ok: true, barType: { kind: "volume", amount: 12.5 } });
  assert.deepEqual(parseBarType("range:50"), { ok: true, barType: { kind: "range", amount: 50 } });
  for (const bad of ["tick:0", "tick:1000001", "tick:1.5", "tick:-1", "volume:0", "range:-2", "range:1e3", "volume:", "bars:5", "tick"]) {
    assert.equal(parseBarType(bad).ok, false, bad);
  }
  assert.equal(parseBarType("tick:0").error, "tick:N must be between 1 and 1000000");
  assert.equal(formatBarType({ kind: "tick", count: 2 }), "tick:2");
  assert.equal(formatBarType({ kind: "volume", amount: 100 }), "volume:100");
  assert.equal(formatBarType({ kind: "range", amount: 0.5 }), "range:0.5");
  assert.equal(formatBarType(TIME_BAR_TYPE), "time");
  assert.equal(isTradeBarType(barTypeOrTime("garbage")), false, "an unreadable stored value opens as time bars");
});

test("the fixed trade sequence gives the backend fixture's tick:2 bars", () => {
  const success = fixtureCase("history-trade-bars-success");
  const page = readTradeBarsPage(success.response.data);
  assert.ok(page);
  const { closed } = build({ kind: "tick", count: 2 }, 0.5, FIXTURE_TRADES, { finishDay: true });
  assert.deepEqual(closed.map((bar) => tradeBarToWire(bar, 0.5)), success.response.data.bars);
  // Wire -> chart bar -> wire is lossless.
  assert.deepEqual(page.bars.map((wire) => tradeBarToWire(tradeBarFromWire(wire, 0.5), 0.5)), success.response.data.bars);
});

test("tick, volume and range bars are deterministic for a fixed trade sequence", () => {
  const trades = [];
  for (let i = 0; i < 400; i++) {
    trades.push({
      aggId: 1000 + i,
      time: ARCHIVE_DAY + i * 250,
      price: 42000 + Math.round(Math.sin(i / 7) * 40) / 2,
      qty: 0.01 + (i % 13) * 0.07,
      isBuy: i % 3 !== 0,
      fills: 1 + (i % 4),
    });
  }
  for (const barType of [{ kind: "tick", count: 25 }, { kind: "volume", amount: 5 }, { kind: "range", amount: 8 }]) {
    const first = build(barType, 0.5, trades).closed.map((bar) => tradeBarToWire(bar, 0.5));
    const second = build(barType, 0.5, trades).closed.map((bar) => tradeBarToWire(bar, 0.5));
    assert.ok(first.length > 3, `${formatBarType(barType)} closes bars`);
    assert.deepEqual(first, second);
    for (const bar of first) {
      assert.equal(bar.close, "threshold");
      if (barType.kind === "tick") assert.equal(bar.n, 25);
      if (barType.kind === "volume") {
        assert.ok(bar.v >= 5, "a volume bar reaches its size");
        // A trade is never split: without its last trade the bar is still under size.
        const last = trades.find((trade) => trade.aggId === bar.lid);
        assert.ok(bar.v - last.qty < 5);
      }
      if (barType.kind === "range") assert.ok(bar.h - bar.l >= 8);
    }
    // Consecutive bars hand over on consecutive aggregate ids.
    for (let i = 1; i < first.length; i++) assert.equal(first[i].fid, first[i - 1].lid + 1);
  }
});

test("the first trade of a new UTC day closes the open bar as session", () => {
  const dayEnd = ARCHIVE_DAY + DAY_MS;
  const trades = [
    { aggId: 1, time: dayEnd - 2000, price: 100, qty: 1, isBuy: true, fills: 1 },
    { aggId: 2, time: dayEnd - 1000, price: 101, qty: 1, isBuy: false, fills: 1 },
    { aggId: 3, time: dayEnd, price: 102, qty: 1, isBuy: true, fills: 1 },
  ];
  const { builder, closed } = build({ kind: "tick", count: 10 }, 1, trades);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].tradeBar.close, "session");
  assert.equal(closed[0].tradeBar.lastId, 2);
  assert.equal(builder.openBar.tradeBar.openTime, dayEnd);
  assert.equal(utcDayStart(builder.openBar.tradeBar.openTime), dayEnd);
});

test("live building after a backend page closes bars on the same trades (parity)", () => {
  const trades = [];
  for (let i = 0; i < 300; i++) {
    trades.push({ aggId: 5000 + i, time: ARCHIVE_DAY + DAY_MS - 60_000 + i * 400, price: 50000 + (i % 17) - 8, qty: 0.05 + (i % 5) * 0.1, isBuy: i % 2 === 0, fills: 1 });
  }
  for (const barType of [{ kind: "tick", count: 7 }, { kind: "volume", amount: 1.7 }, { kind: "range", amount: 9 }]) {
    const reference = build(barType, 1, trades);
    const all = [...reference.closed, ...(reference.builder.openBar ? [reference.builder.openBar] : [])].map((bar) => tradeBarToWire(bar, 1));
    // The backend built the first 180 trades (its newest bar still open); the chart continues live.
    const backend = build(barType, 1, trades.slice(0, 180));
    const page = [...backend.closed, ...(backend.builder.openBar ? [backend.builder.openBar] : [])].map((bar) => tradeBarToWire(bar, 1));
    const historyBars = page.map((wire) => tradeBarFromWire(wire, 1));
    const live = new TradeBarBuilder(barType, 1);
    live.resumeAfter(historyBars[historyBars.length - 1]);
    const liveClosed = [];
    // Live delivery overlaps history: repeats are skipped by aggregate id.
    for (const trade of trades.slice(150)) live.push(trade, liveClosed);
    const combined = [...historyBars];
    for (const bar of liveClosed) if (!combined.includes(bar)) combined.push(bar);
    if (live.openBar && !combined.includes(live.openBar)) combined.push(live.openBar);
    assert.deepEqual(combined.map((bar) => tradeBarToWire(bar, 1)), all, formatBarType(barType));
    if (barType.kind === "tick") assert.ok(all.some((bar) => bar.close === "session"), "the sequence crosses 00:00 UTC");
  }
});

test("repeated and earlier-day trades are skipped, missing ids count as gaps", () => {
  const builder = new TradeBarBuilder({ kind: "tick", count: 100 }, 1);
  const closed = [];
  assert.equal(builder.push({ aggId: 10, time: ARCHIVE_DAY + 5, price: 1, qty: 1, isBuy: true, fills: 1 }, closed), "applied");
  assert.equal(builder.push({ aggId: 10, time: ARCHIVE_DAY + 5, price: 1, qty: 1, isBuy: true, fills: 1 }, closed), "duplicate");
  assert.equal(builder.push({ aggId: 9, time: ARCHIVE_DAY + 6, price: 1, qty: 1, isBuy: true, fills: 1 }, closed), "duplicate");
  assert.equal(builder.push({ aggId: 14, time: ARCHIVE_DAY + 7, price: 1, qty: 1, isBuy: true, fills: 1 }, closed), "applied");
  assert.equal(builder.gaps, 3);
  assert.equal(builder.push({ aggId: 15, time: ARCHIVE_DAY - 1, price: 1, qty: 1, isBuy: true, fills: 1 }, closed), "earlier-day");
  assert.equal(builder.push({ aggId: 16, time: ARCHIVE_DAY + 8, price: Number.NaN, qty: 1, isBuy: true, fills: 1 }, closed), "invalid");
  assert.equal(builder.openBar.tradeBar.aggTrades, 2);
});

test("error answers from the backend fixture are classified without retry loops", () => {
  const disabled = fixtureCase("history-trade-bars-disabled");
  assert.deepEqual(classifyTradeBarsAnswer({ status: disabled.status, body: disabled.response }), {
    kind: "unsupported", code: "TRADE_BARS_DISABLED", message: disabled.response.error.message,
  });
  const notAllowed = fixtureCase("history-trade-bars-market-not-allowed");
  assert.equal(classifyTradeBarsAnswer({ status: notAllowed.status, body: notAllowed.response }).kind, "unsupported");
  const invalid = fixtureCase("history-trade-bars-invalid-bar-type");
  assert.deepEqual(classifyTradeBarsAnswer({ status: invalid.status, body: invalid.response }), {
    kind: "error", code: "INVALID_BAR_TYPE", message: "tick:N must be between 1 and 1000000", retryable: false,
  });
  const tooLarge = fixtureCase("history-trade-bars-range-too-large");
  assert.equal(classifyTradeBarsAnswer({ status: tooLarge.status, body: tooLarge.response }).code, "RANGE_TOO_LARGE");
  const limited = classifyTradeBarsAnswer({
    status: 429,
    body: { ok: false, error: { code: "RATE_LIMITED", message: "slow down", details: { retryAfterSeconds: 3 } } },
    retryAfterSeconds: 7,
  });
  assert.deepEqual(limited, { kind: "rate-limited", retryAfterMs: 7000, message: "slow down" });
  assert.equal(classifyTradeBarsAnswer({ status: 429, body: { ok: false, error: { code: "RATE_LIMITED", message: "x", details: { retryAfterSeconds: 2 } } } }).retryAfterMs, 2000);
  assert.equal(classifyTradeBarsAnswer({ status: 503, body: { ok: false, error: { code: "PRICE_STEP_UNAVAILABLE", message: "x" } } }).retryable, true);
  const success = fixtureCase("history-trade-bars-success");
  const answer = classifyTradeBarsAnswer({ status: 200, body: success.response });
  assert.equal(answer.kind, "page");
  assert.equal(answer.page.bars.length, 3);
  assert.equal(answer.page.truncated, false);
  assert.equal(answer.page.nextTo, null);
  assert.deepEqual(answer.page.limits, { maxBars: 5000, maxDays: 3 });
});

test("price bin keys match the backend rule", () => {
  assert.equal(priceBinKey(42000.4, 0.5), 84000);
  assert.equal(priceBinKey(41999.5, 0.5), 83999);
  assert.equal(priceBinKey(0.30000000000000004, 0.1), 3);
});

test("bar durations add up to the real time the range covers", () => {
  const page = readTradeBarsPage(fixtureCase("history-trade-bars-success").response.data);
  const bars = page.bars.map((wire) => tradeBarFromWire(wire, 0.5));
  assert.deepEqual(bars.map((_, i) => barDurationMs(bars, i, ARCHIVE_DAY + 10_000)), [2000, 2000, 0]);
  const all = summarizeBarDurations(bars, 0, bars.length, ARCHIVE_DAY + 10_000);
  assert.equal(all.totalMs, all.endTime - all.startTime);
  assert.equal(all.totalMs, 4000);
  // An open newest bar runs to now.
  const trades = FIXTURE_TRADES.slice(0, 3);
  const { builder, closed } = build({ kind: "tick", count: 2 }, 0.5, trades);
  const live = [...closed, builder.openBar];
  const now = ARCHIVE_DAY + 9000;
  const summary = summarizeBarDurations(live, 0, live.length, now);
  assert.equal(summary.totalMs, now - ARCHIVE_DAY);
  assert.equal(summary.endTime, now);
  const middle = summarizeBarDurations(live, 1, 2, now);
  assert.equal(middle.totalMs, now - (ARCHIVE_DAY + 2000));
  assert.equal(formatBarDuration(850), "850ms");
  assert.equal(formatBarDuration(12_400), "12.4s");
  assert.equal(formatBarDuration(185_000), "3m 05s");
  assert.equal(formatBarDuration(8_040_000), "2h 14m");
});

test("time-aligned indicators are marked unsupported, bar-index ones are not", () => {
  for (const type of ["cross-exchange-open-interest", "funding-regime", "volume-profile", "vwap", "liquidations"]) {
    assert.equal(tradeBarIndicatorSupport(type).supported, false, type);
  }
  for (const type of ["rsi", "macd", "volume", "delta", "cvd", "bar-duration"]) {
    assert.equal(tradeBarIndicatorSupport(type).supported, true, type);
  }
  assert.equal(chartTypeSupportsTradeBars("candlestick"), true);
  assert.equal(chartTypeSupportsTradeBars("footprint"), true);
  assert.equal(chartTypeSupportsTradeBars("tpo"), false);
  assert.equal(chartTypeSupportsTradeBars("footprintProfile"), false);
});
