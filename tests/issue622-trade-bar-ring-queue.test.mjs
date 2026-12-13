import test from "node:test";
import assert from "node:assert/strict";
import { FootprintSeries, TRADE_BAR_PENDING_TRADE_CAP } from "../dist/core/model/footprint.js";
import { tradeBarBuilderKit } from "../dist/core/tradeBars/tradeBarBuilder.js";

const DAY0 = 1_796_083_200_000;
const MARKET = "BINANCE_FUTURES:btcusdt";

function aggTrade(id, timeOffsetMs = id, price = 100) {
  return {
    id: String(id),
    time: DAY0 + timeOffsetMs,
    price,
    qty: 1,
    isBuy: true,
    market: MARKET,
    tradeCount: 1,
  };
}

function makeHistoryPageBar(lastId) {
  return {
    startTime: DAY0,
    open: 99,
    high: 101,
    low: 98,
    close: 100,
    volume: 50,
    delta: 10,
    count: 100,
    cells: new Map(),
    hasRef: true,
    tradeBar: {
      ruleVersion: 1,
      openTime: DAY0,
      closeTime: DAY0 + lastId,
      firstId: 1,
      lastId,
      aggTrades: 100,
      close: "threshold",
      closed: true,
    },
  };
}

test("CE#622 held queue avoids Array.shift on multi-lap overflow and replays newest 100k trades in exact FIFO order", () => {
  const s = new FootprintSeries({ intervalMs: 60_000, priceStep: 1, referenceMarket: MARKET });
  const totalTrades = TRADE_BAR_PENDING_TRADE_CAP * 2 + 50_000; // 250,000 = 2.5 laps

  const origShift = Array.prototype.shift;
  let shiftCalls = 0;
  Array.prototype.shift = function (...args) {
    shiftCalls++;
    return origShift.apply(this, args);
  };

  try {
    s.setTradeBarType({ kind: "tick", count: 100 }, null);

    // Below cap (97,000)
    for (let id = 1; id <= 97_000; id++) s.addTrade(aggTrade(id));
    assert.deepEqual(s.tradeBarDiagnostics(), { gaps: 0, trades: 0, pending: 97_000, droppedPending: 0 });

    // Exact cap (100,000)
    for (let id = 97_001; id <= TRADE_BAR_PENDING_TRADE_CAP; id++) s.addTrade(aggTrade(id));
    assert.deepEqual(s.tradeBarDiagnostics(), {
      gaps: 0,
      trades: 0,
      pending: TRADE_BAR_PENDING_TRADE_CAP,
      droppedPending: 0,
    });

    // Multi-lap overflow up to 250,000 trades
    for (let id = TRADE_BAR_PENDING_TRADE_CAP + 1; id <= totalTrades; id++) s.addTrade(aggTrade(id));
    assert.equal(shiftCalls, 0, "bounded ring queue must never call Array.prototype.shift");
    assert.deepEqual(s.tradeBarDiagnostics(), {
      gaps: 0,
      trades: 0,
      pending: TRADE_BAR_PENDING_TRADE_CAP,
      droppedPending: totalTrades - TRADE_BAR_PENDING_TRADE_CAP,
    });

    // Attach builder while still awaiting history -> held moves cleanly into pending
    s.attachTradeBarBuilder(tradeBarBuilderKit);
    assert.equal(s.tradeBarBuilderAttached, true);
    assert.equal(s.tradeBarsAwaitingHistory, true);
    assert.equal(s.tradeBarDiagnostics().pending, TRADE_BAR_PENDING_TRADE_CAP);
    assert.equal(s.tradeBarDiagnostics().droppedPending, totalTrades - TRADE_BAR_PENDING_TRADE_CAP);

    // History arrives -> replays only retained 100,000 trades once in strict FIFO order
    const histLastId = totalTrades - TRADE_BAR_PENDING_TRADE_CAP; // 150,000
    s.loadTradeBars([makeHistoryPageBar(histLastId)], "latest");
    assert.equal(s.tradeBarsAwaitingHistory, false);
    assert.equal(s.tradeBarDiagnostics().pending, 0);
    assert.equal(s.tradeBarDiagnostics().droppedPending, 0);

    const bars = s.listReadonly();
    assert.equal(bars.length, 1 + TRADE_BAR_PENDING_TRADE_CAP / 100);
    assert.equal(bars[1].tradeBar.firstId, histLastId + 1);
    assert.equal(bars[1].tradeBar.lastId, histLastId + 100);
    assert.equal(bars[bars.length - 1].tradeBar.lastId, totalTrades);

    let replayedTrades = 0;
    for (let i = 1; i < bars.length; i++) {
      assert.equal(bars[i].tradeBar.firstId, histLastId + (i - 1) * 100 + 1);
      assert.equal(bars[i].tradeBar.lastId, histLastId + i * 100);
      assert.equal(bars[i].tradeBar.aggTrades, 100);
      replayedTrades += bars[i].tradeBar.aggTrades;
    }
    assert.equal(replayedTrades, TRADE_BAR_PENDING_TRADE_CAP);
  } finally {
    Array.prototype.shift = origShift;
  }
});

test("CE#622 pending queue with attached kit preserves last 100k trades in FIFO order without Array.shift", () => {
  const s = new FootprintSeries({ intervalMs: 60_000, priceStep: 1, referenceMarket: MARKET });
  const totalTrades = TRADE_BAR_PENDING_TRADE_CAP + 3_000;

  const origShift = Array.prototype.shift;
  let shiftCalls = 0;
  Array.prototype.shift = function (...args) {
    shiftCalls++;
    return origShift.apply(this, args);
  };

  try {
    s.setTradeBarType({ kind: "tick", count: 100 }, tradeBarBuilderKit);
    for (let id = 1; id <= totalTrades; id++) s.addTrade(aggTrade(id));

    assert.equal(shiftCalls, 0, "pending ring queue must not call Array.prototype.shift");
    assert.deepEqual(s.tradeBarDiagnostics(), {
      gaps: 0,
      trades: 0,
      pending: TRADE_BAR_PENDING_TRADE_CAP,
      droppedPending: 3_000,
    });

    s.startTradeBarsWithoutHistory();
    assert.deepEqual(s.tradeBarDiagnostics(), {
      gaps: 0,
      trades: TRADE_BAR_PENDING_TRADE_CAP,
      pending: 0,
      droppedPending: 3_000,
    });

    const bars = s.listReadonly();
    assert.equal(bars.length, TRADE_BAR_PENDING_TRADE_CAP / 100);
    assert.equal(bars[0].tradeBar.firstId, 3_001);
    assert.equal(bars[bars.length - 1].tradeBar.lastId, totalTrades);

    s.clear();
    assert.deepEqual(s.tradeBarDiagnostics(), { gaps: 0, trades: 0, pending: 0, droppedPending: 0 });
  } finally {
    Array.prototype.shift = origShift;
  }
});
