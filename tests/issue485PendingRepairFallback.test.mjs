import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import {
  LIVE_REPAIR_EVIDENCE_WAIT_MS,
  LIVE_REPAIR_UNRESOLVED_AFTER_MS,
} from "../dist/features/chart/recentCoverageRetryPolicy.js";
import { bucketStart } from "../dist/core/time.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const START = Date.UTC(2026, 0, 1);
const INTERVAL = 60_000;
const MARKET = "BINANCE_FUTURES:btcusdt";

async function settle() {
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
}

function repairBar(start, volume, price = 100) {
  return {
    startTime: start,
    open: price,
    high: price,
    low: price,
    close: price,
    volume,
    delta: volume,
    count: volume,
    cells: new Map([
      [price, { priceBin: price, buyVol: volume, sellVol: 0, count: volume, buyCount: volume, sellCount: 0 }],
    ]),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
  };
}

function coverageMeta(q, { projectionThroughId = "100", instrument = q.reference, available = true } = {}) {
  return {
    schemaVersion: 2,
    generatedAt: q.to,
    footprint: { allowed: true, available },
    footprintCoverage: {
      schemaVersion: 1,
      source: "binance-usdm-aggTrade",
      instrument,
      authority: "provisional",
      status: "pending",
      requestedFrom: q.from,
      requestedTo: q.to,
      coveredFrom: q.from,
      coveredThrough: q.to,
      durableThroughId: null,
      projectionThroughId,
      authorityToken: "cov-token-1",
      reasonCode: null,
    },
  };
}

function validSnapshotMeta(q, watermark, overrides = {}) {
  const prefix = {
    authority: "provisional",
    authorityToken: "snapshot-" + watermark,
    requestedFrom: overrides.requestedFrom ?? q.from,
    requestedTo: q.to,
    coveredFrom: q.from,
    coveredThrough: q.to,
  };
  return {
    schemaVersion: 2,
    generatedAt: q.to,
    footprint: { allowed: true, available: true },
    footprintCoverage: coverageMeta(q, { projectionThroughId: String(watermark) }).footprintCoverage,
    repairSnapshot: {
      schemaVersion: 2,
      mode: "trade-id-v1",
      source: "binance-usdm-aggTrade",
      instrument: overrides.instrument ?? MARKET,
      interval: q.interval,
      priceStep: overrides.priceStep ?? q.priceStep,
      ...prefix,
      watermark: String(watermark),
      bucketFrom: bucketStart(q.from, q.interval),
      bucketThrough: bucketStart(q.to, q.interval),
      coverageProof: {
        kind: "resolver-watermark-contiguous-v2",
        ...prefix,
        projectionThroughId: String(watermark),
        watermarkComplete: true,
      },
    },
  };
}

function captureTraces(t) {
  const originalLocation = globalThis.location;
  const originalInfo = console.info;
  const traces = [];
  globalThis.location = { search: "?loadTrace=1" };
  console.info = (msg, fields) => {
    if (typeof msg === "string" && msg.startsWith("[load-trace] ")) {
      traces.push({ stage: msg.slice("[load-trace] ".length), fields });
    }
  };
  t.after(() => {
    if (originalLocation === undefined) delete globalThis.location;
    else globalThis.location = originalLocation;
    console.info = originalInfo;
  });
  return traces;
}

function fixture(fetchHistory, intervalMs = INTERVAL) {
  let trade;
  let session;
  let scheduled = null;
  let handle = 0;
  const reports = [];
  const degraded = [];
  const retry = [];
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs,
    priceStep: 1,
    services: {
      subscribeToTrades(_market, cb) {
        trade = cb;
        return () => {};
      },
      subscribeToTradeSessions(cb) {
        session = cb;
        return () => {};
      },
      fetchHistory,
      fetchPriceStep: async () => 1,
      fetchPricePrecision: async () => undefined,
      acquirePipelineIntegrityReporter() {
        return {
          report(state, detail) {
            reports.push({ state, detail });
          },
          dispose() {},
        };
      },
    },
    scheduler: {
      request(cb) {
        scheduled = cb;
        return ++handle;
      },
      cancel() {
        scheduled = null;
      },
    },
    onDataDegraded(value, detail) {
      degraded.push({ value, detail });
    },
  });
  pipeline.activeHistoryTraceId = "trace-485";
  pipeline.setRecentCoverageRetryScheduler((attempt, run, reason) => retry.push({ attempt, run, reason }));
  return {
    pipeline,
    reports,
    degraded,
    retry,
    session(boundaryAt = START + 1_000) {
      session({ generation: 1, epoch: 1, session: "s1", boundaryAt });
    },
    emit(id, time = START + 1_000 + Number(id), price = 101) {
      trade({ id: String(id), market: MARKET, time, price, qty: 1, isBuy: true });
    },
    drain() {
      let turns = 0;
      while (scheduled) {
        const cb = scheduled;
        scheduled = null;
        cb();
        assert.ok(++turns < 2000, "queue must make bounded progress");
      }
    },
    dispose() {
      pipeline.setRecentCoverageRetryScheduler(null);
      pipeline.dispose();
    },
  };
}

test("unresolved pending repair past LIVE_REPAIR_UNRESOLVED_AFTER_MS falls back to history without double-counting <= projectionThroughId and reconciles later", async (t) => {
  useFakeChartDataSource(t);
  const traces = captureTraces(t);
  mock.timers.enable({ apis: ["Date"], now: START + 10_000 });
  t.after(() => mock.timers.reset());

  let returnSnapshot = false;
  const f = fixture(async (q) => {
    if (!returnSnapshot) {
      q.onMeta?.(coverageMeta(q, { projectionThroughId: "100" }));
      return [repairBar(START, 100, 100)];
    }
    q.onMeta?.(validSnapshotMeta(q, "101"));
    return [repairBar(START, 101, 100)];
  });

  try {
    f.session(START + 1_000);
    f.emit(99, START + 1_001, 101);
    f.emit(100, START + 1_002, 101);
    f.emit(101, START + 1_003, 101);
    f.emit(102, START + 1_004, 101);
    f.drain();
    await settle();

    // Before LIVE_REPAIR_UNRESOLVED_AFTER_MS: no fallback yet.
    for (let minute = 1; minute <= 3; minute++) {
      mock.timers.tick(60_000);
      assert.equal(f.retry.at(-1).run(), true);
      await settle();
      f.drain();
      assert.notEqual(f.pipeline.series.get(START)?.completeness, "partial");
      assert.equal(traces.some((e) => e.stage === "repair.snapshot.fallback"), false);
    }

    // Past LIVE_REPAIR_UNRESOLVED_AFTER_MS: fallback applies history + trades > projectionThroughId (101, 102).
    mock.timers.tick(60_000);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    f.drain();

    const partial = f.pipeline.series.get(START);
    assert.ok(partial, "open bar should exist after pending_unresolved fallback");
    assert.equal(partial.completeness, "partial");
    assert.equal(partial.count, 102, "trades <= projectionThroughId (99, 100) must not be double-counted; 101 & 102 added once");
    assert.equal(partial.volume, 102);
    assert.equal(partial.cells.get(100)?.count, 100);
    assert.equal(partial.cells.get(101)?.count, 2);

    const fallbackTrace = traces.find((e) => e.stage === "repair.snapshot.fallback");
    assert.ok(fallbackTrace, "must emit repair.snapshot.fallback trace");
    assert.equal(fallbackTrace.fields.reason, "pending_unresolved");
    assert.equal(fallbackTrace.fields.watermark, "100");
    assert.equal(fallbackTrace.fields.bufferedTrades, 2);
    assert.equal(fallbackTrace.fields.start, START);
    assert.equal(f.reports.at(-1).state, "error");
    assert.equal(f.degraded.at(-1).value, true);

    // Subsequent valid repairSnapshot transitions cleanly via repair.reconciled to complete.
    f.emit(103, START + 1_005, 101);
    returnSnapshot = true;
    mock.timers.tick(60_000);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    f.drain();

    const complete = f.pipeline.series.get(START);
    assert.ok(complete);
    assert.equal(complete.completeness, "complete");
    assert.equal(complete.count, 103, "snapshot (101) + tail (102, 103) = 103");
    assert.equal(complete.volume, 103);
    assert.equal(traces.some((e) => e.stage === "repair.reconciled"), true);
    assert.equal(f.reports.at(-1).state, "healthy");
    assert.equal(f.degraded.at(-1).value, false);
  } finally {
    f.dispose();
  }
});

test("unresolved pending repair fallback filters by boundaryAt when projectionThroughId is null", async (t) => {
  useFakeChartDataSource(t);
  const traces = captureTraces(t);
  mock.timers.enable({ apis: ["Date"], now: START + 10_000 });
  t.after(() => mock.timers.reset());

  const f = fixture(async (q) => {
    q.onMeta?.(coverageMeta(q, { projectionThroughId: null }));
    return [repairBar(START, 100, 100)];
  });

  try {
    f.session(START + 5_000);
    f.emit(99, START + 4_000, 101);
    f.emit(101, START + 5_001, 101);
    f.drain();
    await settle();

    mock.timers.tick(LIVE_REPAIR_UNRESOLVED_AFTER_MS);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    f.drain();

    const partial = f.pipeline.series.get(START);
    assert.equal(partial?.completeness, "partial");
    assert.equal(partial?.count, 101, "pre-boundary trade filtered out; post-boundary trade added once");
    assert.equal(partial?.volume, 101);

    const fallbackTrace = traces.find((e) => e.stage === "repair.snapshot.fallback");
    assert.ok(fallbackTrace);
    assert.equal(fallbackTrace.fields.reason, "pending_unresolved");
    assert.equal(fallbackTrace.fields.watermark, null);
    assert.equal(fallbackTrace.fields.bufferedTrades, 1);
  } finally {
    f.dispose();
  }
});

test("negative guard: footprint.available === false does not enter pending_unresolved fallback", async (t) => {
  useFakeChartDataSource(t);
  const traces = captureTraces(t);
  mock.timers.enable({ apis: ["Date"], now: START + 10_000 });
  t.after(() => mock.timers.reset());

  const f = fixture(async (q) => {
    q.onMeta?.(coverageMeta(q, { projectionThroughId: "100", available: false }));
    return [repairBar(START, 100, 100)];
  });

  try {
    f.session(START + 1_000);
    f.emit(101, START + 1_002, 101);
    f.drain();
    await settle();

    mock.timers.tick(LIVE_REPAIR_UNRESOLVED_AFTER_MS);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    f.drain();

    const bar = f.pipeline.series.get(START);
    assert.notEqual(bar?.completeness, "partial");
    assert.equal(bar?.count, 1);
    assert.equal(traces.some((e) => e.stage === "repair.snapshot.fallback"), false);
  } finally {
    f.dispose();
  }
});

test("negative guard: snapshot identity/bucket mismatch and footprintCoverage.instrument mismatch do not enter pending_unresolved fallback", async (t) => {
  useFakeChartDataSource(t);
  const scenarios = [
    (q) => validSnapshotMeta(q, "100", { instrument: "OTHER:btcusdt" }),
    (q) => validSnapshotMeta(q, "100", { requestedFrom: q.from - INTERVAL }),
    (q) => coverageMeta(q, { projectionThroughId: "100", instrument: "OTHER:btcusdt" }),
  ];

  for (const buildMeta of scenarios) {
    const traces = captureTraces(t);
    mock.timers.enable({ apis: ["Date"], now: START + 10_000 });
    const f = fixture(async (q) => {
      q.onMeta?.(buildMeta(q));
      return [repairBar(START, 100, 100)];
    });
    try {
      f.session(START + 1_000);
      f.emit(101, START + 1_002, 101);
      f.drain();
      await settle();

      mock.timers.tick(LIVE_REPAIR_UNRESOLVED_AFTER_MS);
      assert.equal(f.retry.at(-1).run(), true);
      await settle();
      f.drain();

      const bar = f.pipeline.series.get(START);
      assert.notEqual(bar?.completeness, "partial");
      assert.equal(bar?.count, 1);
      assert.equal(traces.some((e) => e.stage === "repair.snapshot.fallback"), false);
    } finally {
      f.dispose();
      mock.timers.reset();
    }
  }
});

test("negative guard: waitForLiveEvidence pending does not enter pending_unresolved fallback", async (t) => {
  useFakeChartDataSource(t);
  const traces = captureTraces(t);
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: START + 10_000 });
  t.after(() => mock.timers.reset());

  const f = fixture(async (q) => {
    q.onMeta?.(validSnapshotMeta(q, "100"));
    return [repairBar(START, 100, 100)];
  });

  try {
    f.session(START + 1_000);
    await settle();
    mock.timers.tick(LIVE_REPAIR_EVIDENCE_WAIT_MS);
    await settle();

    mock.timers.tick(LIVE_REPAIR_UNRESOLVED_AFTER_MS);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    mock.timers.tick(LIVE_REPAIR_EVIDENCE_WAIT_MS);
    await settle();

    assert.equal(f.pipeline.series.get(START), undefined);
    assert.equal(traces.some((e) => e.stage === "repair.snapshot.fallback"), false);
    assert.equal(f.reports.at(-1).state, "error");
  } finally {
    f.dispose();
  }
});

test("issue485: overflow resync preserves repairFailingSince so pending_unresolved fallback triggers within LIVE_REPAIR_UNRESOLVED_AFTER_MS", async (t) => {
  useFakeChartDataSource(t);
  const traces = captureTraces(t);
  mock.timers.enable({ apis: ["Date"], now: START + 10_000 });
  t.after(() => mock.timers.reset());

  let returnSnapshot = false;
  // Use 1D intervalMs so +90s overflow ticks remain within the START open bar.
  const f = fixture(async (q) => {
    if (!returnSnapshot) {
      q.onMeta?.(coverageMeta(q, { projectionThroughId: "100" }));
      return [repairBar(START, 100, 100)];
    }
    q.onMeta?.(validSnapshotMeta(q, "20105"));
    return [repairBar(START, 20105, 100)];
  }, 86_400_000);

  try {
    f.session(START + 1_000);
    await settle();

    // Two overflow cycles at +90s and +180s (elapsed 90s + 90s = 180s < LIVE_REPAIR_UNRESOLVED_AFTER_MS).
    let nextId = 101;
    let timeMs = START + 1_000;
    for (let cycle = 0; cycle < 2; cycle++) {
      for (let i = 0; i < 10_000; i++) {
        f.emit(nextId++, timeMs, 101);
      }
      mock.timers.tick(90_000);
      timeMs += 90_000;
      f.emit(nextId++, timeMs, 101); // triggers restartAfterOverflow
      f.drain();
      await settle();
      assert.equal(traces.some((e) => e.stage === "repair.snapshot.fallback"), false);
    }

    // Advance past LIVE_REPAIR_UNRESOLVED_AFTER_MS (remaining 60s of the 240s budget) and run retry.
    mock.timers.tick(LIVE_REPAIR_UNRESOLVED_AFTER_MS - 180_000);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    f.drain();

    const partial = f.pipeline.series.get(START);
    assert.ok(partial, "open bar must fall back within LIVE_REPAIR_UNRESOLVED_AFTER_MS despite overflow resyncs");
    assert.equal(partial.completeness, "partial");
    const fallbackTrace = traces.find((e) => e.stage === "repair.snapshot.fallback");
    assert.ok(fallbackTrace, "must emit repair.snapshot.fallback trace");
    assert.equal(fallbackTrace.fields.reason, "pending_unresolved");

    // Subsequent valid repairSnapshot reconciles cleanly to complete.
    returnSnapshot = true;
    mock.timers.tick(60_000);
    assert.equal(f.retry.at(-1).run(), true);
    await settle();
    f.drain();

    const complete = f.pipeline.series.get(START);
    assert.equal(complete?.completeness, "complete");
    assert.equal(traces.some((e) => e.stage === "repair.reconciled"), true);
  } finally {
    f.dispose();
  }
});
