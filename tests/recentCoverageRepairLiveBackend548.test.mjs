import assert from "node:assert/strict";
import test, { mock } from "node:test";

// #548, measured end to end: the controller's repair ladder drives the real pipeline
// against a backend model of the live contract. Coverage can only reach the last
// processed trade (a little before "now"), and the status is `complete` only when that
// covers the requested `to`; otherwise it is `pending` with `coveredThrough` at the last
// trade. A window ending at "now" therefore never completed and the chart refetched the
// same 36 h window every minute. A window ending on the last closed bar completes at once.

globalThis.$state ??= (value) => value;

const { ChartHistoryController } = await import("../dist/features/chart/ChartHistoryController.js");
const { ChartDataPipeline } = await import("../dist/features/chart/ChartDataPipeline.js");

const MARKET = "BINANCE_FUTURES:btcusdt";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const INTERVAL = 15 * MINUTE;
// Mid-bar: 7 min 13.5 s into a 15m bucket, as in the field trace.
const NOW = Date.UTC(2026, 11, 10, 13, 7, 13, 500);
/** How far behind "now" the last processed trade is on a live market. */
const TRADE_LAG_MS = 2 * SECOND;
const WATCH_MS = 10 * MINUTE;

/** The backend's coverage answer for a request: proof stops at the last processed trade. */
function liveCoverage(q) {
  const lastTrade = Date.now() - TRADE_LAG_MS;
  const coveredThrough = Math.min(q.to, lastTrade);
  return {
    schemaVersion: 2,
    generatedAt: Date.now(),
    footprint: { available: true },
    footprintCoverage: {
      schemaVersion: 1,
      source: "binance-usdm-aggTrade",
      instrument: q.reference,
      authority: "mixed",
      status: coveredThrough === q.to ? "complete" : "pending",
      requestedFrom: q.from,
      requestedTo: q.to,
      coveredFrom: q.from,
      coveredThrough,
      durableThroughId: null,
      projectionThroughId: "100",
      authorityToken: "token",
      reasonCode: null,
    },
  };
}

/** The backend's closed bars in the window, each with one footprint cell. */
function closedBars(q) {
  const bars = [];
  const lastTrade = Date.now() - TRADE_LAG_MS;
  for (let t = q.from; t + INTERVAL - 1 <= Math.min(q.to, lastTrade); t += INTERVAL) {
    bars.push({
      startTime: t,
      open: 100, high: 101, low: 99, close: 100,
      volume: 5, delta: 5, count: 5,
      liquidationBuyVol: 0, liquidationSellVol: 0,
      cells: new Map([[88, {
        priceBin: 88, buyVol: 5, sellVol: 0, count: 5, buyCount: 5, sellCount: 0,
        liquidationBuyVol: 0, liquidationSellVol: 0,
      }]]),
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
      updatedAt: t,
    });
  }
  return bars;
}

const flush = () => new Promise(setImmediate);

test("on a live market the recent repair completes on its first request and stops refetching", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const requests = [];
  const statuses = [];
  const services = {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPricePrecision: async () => undefined,
    triggerAutoSync() {},
    fetchHistory: async (q) => {
      const meta = liveCoverage(q);
      requests.push({ at: Date.now() - NOW, from: q.from, to: q.to });
      statuses.push(meta.footprintCoverage.status);
      q.onMeta?.(meta);
      return closedBars(q);
    },
  };
  const pipeline = new ChartDataPipeline({ market: MARKET, intervalMs: INTERVAL, priceStep: 1, services });
  const calls = { footprintAvailable: [], settled: 0, analysis: 0 };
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
    session: { invalidate() {}, markLiveUpdate() {} },
    timeViewport: { applyDataUpdate: () => false, followsLatest: () => true },
    revealCandles() {},
    autoFit() {},
  };
  const controller = new ChartHistoryController(host);
  try {
    controller.scheduleRecentCoverageRetry(MARKET, "15m", INTERVAL);
    for (let elapsed = 0; elapsed < WATCH_MS; elapsed += SECOND) {
      mock.timers.tick(SECOND);
      await flush();
      await flush();
    }
    // Before the fix this model saw 15 requests in 10 minutes (at 1, 3, 7, 15, 30, 60 s and
    // then every minute), every one answered `pending`.
    assert.equal(
      requests.length, 1,
      `one request, answered complete: no repeated 36 h fetches (requests at s=${requests.map((r) => r.at / SECOND).join(",")})`,
    );
    assert.deepEqual(statuses, ["complete"]);
    assert.equal((requests[0].to + 1) % INTERVAL, 0, "the request ends on a bar boundary");
    assert.equal(controller.recentCoverageRetryPending, false);
    assert.deepEqual(calls.footprintAvailable, [true]);
    assert.equal(calls.settled, 1);
    assert.equal(calls.analysis, 1);
    assert.equal(pipeline.dataStateInputs().recentFootprintRepairActive, false);
  } finally {
    controller.dispose();
    pipeline.dispose();
    mock.timers.reset();
  }
});
