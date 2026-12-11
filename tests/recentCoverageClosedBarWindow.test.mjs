import assert from "node:assert/strict";
import test, { mock } from "node:test";

// #548: the recent footprint repair asks for proof only through the last closed bar.
// A window ending at "now" can never be proven complete on a live market (coverage stops
// at the last processed trade), so the ladder used to refetch the same 36 h every minute.

globalThis.$state ??= (value) => value;

const { ChartHistoryController, recentCoverageRepairTo } = await import("../dist/features/chart/ChartHistoryController.js");
const { ChartDataPipeline } = await import("../dist/features/chart/ChartDataPipeline.js");

const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;
// Mid-bar: 7 min 13.5 s into a 15m bucket.
const NOW = Date.UTC(2026, 11, 10, 13, 7, 13, 500);
const OPEN_BAR = Date.UTC(2026, 11, 10, 13, 0);

function coverageMeta(q, overrides = {}) {
  return {
    schemaVersion: 2,
    generatedAt: q.to,
    footprint: { available: true },
    footprintCoverage: {
      schemaVersion: 1,
      source: "binance-usdm-aggTrade",
      instrument: q.reference,
      authority: "mixed",
      status: "complete",
      requestedFrom: q.from,
      requestedTo: q.to,
      coveredFrom: q.from,
      coveredThrough: q.to,
      durableThroughId: null,
      projectionThroughId: "100",
      authorityToken: "token",
      reasonCode: null,
      ...overrides,
    },
  };
}

function cellsBar(startTime, priceBin, count) {
  return {
    startTime,
    open: 100, high: 101, low: 99, close: 100,
    volume: count, delta: count, count,
    liquidationBuyVol: 0, liquidationSellVol: 0,
    cells: new Map([[priceBin, {
      priceBin, buyVol: count, sellVol: 0, count, buyCount: count, sellCount: 0,
      liquidationBuyVol: 0, liquidationSellVol: 0,
    }]]),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    updatedAt: startTime,
  };
}

test("the repair window ends on the last closed bar's final millisecond", () => {
  assert.equal(recentCoverageRepairTo(NOW, INTERVAL), OPEN_BAR - 1);
  assert.equal(recentCoverageRepairTo(OPEN_BAR, INTERVAL), OPEN_BAR - 1, "exactly on a boundary: the bar that just closed");
  assert.equal(recentCoverageRepairTo(OPEN_BAR + 1, MINUTE), OPEN_BAR - 1);
});

test("a window ending on a bar's last millisecond repairs that bar and completes", async () => {
  const lastClosed = OPEN_BAR - INTERVAL;
  const from = OPEN_BAR - 4 * INTERVAL;
  const to = OPEN_BAR - 1;
  const queries = [];
  const services = {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPricePrecision: async () => undefined,
    triggerAutoSync() {},
    fetchHistory: async (q) => {
      queries.push({ from: q.from, to: q.to });
      q.onMeta?.(coverageMeta(q));
      return [cellsBar(lastClosed, 88, 5)];
    },
  };
  const pipeline = new ChartDataPipeline({ market: MARKET, intervalMs: INTERVAL, priceStep: 1, services });
  try {
    assert.equal(await pipeline.repairRecentFootprintCoverage(from, to), "complete");
    assert.deepEqual(queries, [{ from, to }]);
    const bar = pipeline.series.get(lastClosed);
    assert.ok(bar, "the last closed bar is part of the repaired range");
    assert.deepEqual([...bar.cells.keys()], [88]);
    assert.equal(pipeline.dataStateInputs().recentFootprintRepairActive, false);
  } finally {
    pipeline.dispose();
  }
});

function controllerSetup(outcomes) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const repairs = [];
  const calls = { footprintAvailable: [], settled: 0, analysis: 0 };
  const pipeline = {
    series: { length: 0, config: { priceStep: 1 } },
    intervalMs: INTERVAL,
    activeHistoryFootprintReceived: true,
    activeHistoryCandleSourceGap: null,
    setRecentCoverageRetryScheduler() {},
    cancelRecentFootprintCoverageRepair() {},
    cancelLiveBarOHLCRefresh() {},
    repairRecentFootprintCoverage: async (from, to) => {
      repairs.push({ from, to });
      return outcomes.shift() ?? "retry";
    },
  };
  const host = {
    pipeline,
    view: {},
    replay: { isActive: () => false },
    isDisposed: () => false,
    getState: () => ({ market: MARKET, timeframe: "15m" }),
    setFootprintAvailable(value) { calls.footprintAvailable.push(value); },
    svc: {
      notifyInteractiveHistorySettled() { calls.settled++; },
      updateAnalysisFromSeries() { calls.analysis++; },
    },
    session: { invalidate() {} },
  };
  const controller = new ChartHistoryController(host);
  return {
    controller, repairs, calls,
    teardown() {
      controller.dispose();
      mock.timers.reset();
    },
  };
}

const flush = () => new Promise(setImmediate);

test("the controller asks for closed bars only, and a complete repair ends the ladder", async () => {
  const h = controllerSetup(["retry", "complete"]);
  try {
    h.controller.scheduleRecentCoverageRetry(MARKET, "15m", INTERVAL);
    for (let i = 0; i < 30; i++) {
      mock.timers.tick(MINUTE);
      await flush();
    }
    assert.equal(h.repairs.length, 2, "one retry, then complete: no further fetches");
    for (const { from, to } of h.repairs) {
      assert.equal((to + 1) % INTERVAL, 0, "`to` is aligned to a bar boundary");
      assert.ok(to < Date.now(), "the open bar is not requested");
      assert.ok(from <= to);
    }
    assert.equal(h.repairs[0].to, OPEN_BAR - 1);
    assert.equal(h.controller.recentCoverageRetryPending, false);
    assert.deepEqual(h.calls.footprintAvailable, [true]);
    assert.equal(h.calls.settled, 1, "the complete branch notifies the settled history once");
    assert.equal(h.calls.analysis, 1, "the complete branch refreshes the analysis once");
  } finally {
    h.teardown();
  }
});
