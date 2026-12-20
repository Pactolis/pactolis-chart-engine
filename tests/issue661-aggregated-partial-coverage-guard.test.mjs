import test from "node:test";
import assert from "node:assert/strict";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { aggregateFootprintBars } from "../dist/core/model/aggregateFootprintBars.js";
import { classifyAggregatedBucket } from "../dist/features/chart/pipeline/historyLoad.js";
import { bucketEnd, bucketStart } from "../dist/core/time.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MIN_MS = 60_000;
const INTERVAL_15M = 15 * MIN_MS;
const INTERVAL_45M = 45 * MIN_MS;
const DAY_MS = 24 * 60 * 60 * 1000;
const INTERVAL_2D = 2 * DAY_MS;

const MARKET = "BINANCE_FUTURES:btcusdt";

function makeServices() {
  return {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPricePrecision: async () => 1,
    triggerAutoSync() {},
  };
}

function barWithCell(startTime, { open, high, low, close, volume, priceBin = close, completeness = "complete" }) {
  return historyBar(startTime, {
    open,
    high,
    low,
    close,
    volume,
    delta: volume,
    count: 1,
    completeness,
    cells: [{
      priceBin,
      buyVol: volume,
      sellVol: 0,
      count: 1,
      buyCount: 1,
      sellCount: 0,
    }],
  });
}

function verifiedCandleCoverage(from, to) {
  return {
    schemaVersion: 1,
    source: "binance-klines",
    instrument: MARKET,
    ownership: "snapshot",
    status: "verified",
    requestedFrom: from,
    requestedTo: to,
    snapshotAt: to + 1,
    closedThrough: to,
    reasonCode: null,
  };
}

function errorCandleCoverage(from, to) {
  return {
    schemaVersion: 1,
    source: "binance-klines",
    instrument: MARKET,
    ownership: null,
    status: "error",
    requestedFrom: from,
    requestedTo: to,
    snapshotAt: null,
    closedThrough: null,
    reasonCode: "source_unavailable",
  };
}

function verifiedFootprintCoverage(from, to) {
  return {
    schemaVersion: 1,
    source: "binance-usdm-aggTrade",
    instrument: MARKET,
    authority: "canonical",
    status: "verified",
    requestedFrom: from,
    requestedTo: to,
    coveredFrom: from,
    coveredThrough: to,
    durableThroughId: null,
    projectionThroughId: null,
    authorityToken: "canonical",
    reasonCode: null,
  };
}

function withTelemetry(t) {
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  t.after(() => {
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: false });
  });
}

function make45mThreeBaseBars(t0) {
  return [
    barWithCell(t0, { open: 100, high: 101, low: 99, close: 100, volume: 10, priceBin: 100 }),
    barWithCell(t0 + INTERVAL_15M, { open: 100, high: 150, low: 100, close: 101, volume: 20, priceBin: 150 }),
    barWithCell(t0 + 2 * INTERVAL_15M, { open: 101, high: 102, low: 100, close: 101, volume: 30, priceBin: 101 }),
  ];
}

test("CE#661 aggregateFootprintBars: coverageComplete=false downgrades completeness and reports bucket base counts", () => {
  const t0 = Date.UTC(2026, 0, 10, 0, 0, 0);
  const all3 = make45mThreeBaseBars(t0);
  const only2 = [all3[0], all3[2]];

  const defaultAgg = aggregateFootprintBars(only2, INTERVAL_45M);
  assert.equal(defaultAgg.length, 1);
  assert.equal(defaultAgg[0].completeness, "complete", "2-arg call keeps existing behavior");

  let observedCounts;
  const guardedAgg = aggregateFootprintBars(only2, INTERVAL_45M, {
    baseIntervalMs: INTERVAL_15M,
    coverageComplete: false,
    onBucketBaseCounts: (counts) => {
      observedCounts = counts;
    },
  });
  assert.equal(guardedAgg.length, 1);
  assert.equal(guardedAgg[0].completeness, "partial");
  assert.equal(observedCounts?.get(t0), 2);
});

test("CE#661 classifyAggregatedBucket distinguishes verified tradeless/correction from degraded/unverified missing base", () => {
  const t0 = Date.UTC(2026, 0, 10, 0, 0, 0);
  const end = bucketEnd(t0, INTERVAL_45M) - 1;

  // Source error / degraded -> protectExistingOhlcv + cellsIncomplete
  const sourceError = classifyAggregatedBucket(
    {
      schemaVersion: 2,
      generatedAt: end,
      degraded: true,
      candleCoverage: errorCandleCoverage(t0, end),
      footprintCoverage: { ...verifiedFootprintCoverage(t0, end), status: "degraded" },
    },
    MARKET,
    t0,
    INTERVAL_45M,
    2,
    3,
  );
  assert.equal(sourceError.protectExistingOhlcv, true);
  assert.equal(sourceError.cellsIncomplete, true);

  // Unverified missing base even when meta claims complete -> protectExistingOhlcv + cellsIncomplete
  const unverifiedPartial = classifyAggregatedBucket(
    {
      schemaVersion: 2,
      generatedAt: end,
      degraded: false,
      footprint: { available: true },
      footprintCoverage: verifiedFootprintCoverage(t0, end),
    },
    MARKET,
    t0,
    INTERVAL_45M,
    2,
    3,
  );
  assert.equal(unverifiedPartial.protectExistingOhlcv, true);
  assert.equal(unverifiedPartial.cellsIncomplete, true);

  // Verified tradeless sub-bar (candleVerified && !metaDegraded) -> allowed!
  const verifiedTradeless = classifyAggregatedBucket(
    {
      schemaVersion: 2,
      generatedAt: end,
      degraded: false,
      candleCoverage: verifiedCandleCoverage(t0, end),
      footprintCoverage: verifiedFootprintCoverage(t0, end),
    },
    MARKET,
    t0,
    INTERVAL_45M,
    2,
    3,
  );
  assert.equal(verifiedTradeless.candleVerified, true);
  assert.equal(verifiedTradeless.metaDegraded, false);
  assert.equal(verifiedTradeless.protectExistingOhlcv, false);
  assert.equal(verifiedTradeless.cellsIncomplete, false);
});

for (const partialMode of ["degraded-error", "unverified-complete-claim"]) {
  test(`CE#661 45m/15m deferred Phase 2 (${partialMode}) protects H=150 V=60, marks partial, keeps pending, and recovers on full reload`, async (t) => {
    withTelemetry(t);
    const t0 = Date.UTC(2026, 0, 10, 0, 0, 0);
    const bucketEndMs = bucketEnd(t0, INTERVAL_45M) - 1;
    const realNow = Date.now;
    Date.now = () => t0 + 3 * INTERVAL_45M;
    t.after(() => { Date.now = realNow; });

    const all3 = make45mThreeBaseBars(t0);
    let cellPhaseMode = "partial";

    useFakeChartDataSource(t, {
      history: (query) => {
        if (query.includeFootprint === false) {
          return {
            bars: all3.map((b) => ({ ...b, cells: new Map() })),
            meta: {
              schemaVersion: 2,
              generatedAt: query.to,
              candleCoverage: verifiedCandleCoverage(query.from, query.to),
              footprint: { allowed: true, available: true },
            },
          };
        }
        if (cellPhaseMode === "partial") {
          const partialBars = [all3[0], all3[2]];
          const meta = partialMode === "degraded-error"
            ? {
                schemaVersion: 2,
                generatedAt: query.to,
                degraded: true,
                provenance: [{ source: "footprint-store", error: "partial shard" }],
                candleCoverage: errorCandleCoverage(query.from, query.to),
                footprint: { allowed: true, available: true },
                footprintCoverage: { ...verifiedFootprintCoverage(query.from, query.to), status: "degraded" },
              }
            : {
                schemaVersion: 2,
                generatedAt: query.to,
                degraded: false,
                footprint: { allowed: true, available: true },
                footprintCoverage: verifiedFootprintCoverage(query.from, query.to),
              };
          return { bars: partialBars, meta };
        }
        return {
          bars: all3,
          meta: {
            schemaVersion: 2,
            generatedAt: query.to,
            degraded: false,
            candleCoverage: verifiedCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
            footprintCoverage: verifiedFootprintCoverage(query.from, query.to),
          },
        };
      },
    });

    const pipeline = new ChartDataPipeline({
      market: MARKET,
      intervalMs: INTERVAL_45M,
      priceStep: 1,
      services: makeServices(),
    });
    t.after(() => pipeline.dispose());

    await pipeline.loadHistory({
      from: t0,
      to: bucketEndMs,
      twoPhase: true,
      deferFootprintCells: () => true,
    });

    const afterPhase1 = pipeline.series.get(t0);
    assert.ok(afterPhase1);
    assert.equal(afterPhase1.high, 150);
    assert.equal(afterPhase1.volume, 60);
    assert.equal(afterPhase1.completeness, "complete");
    assert.equal(pipeline.footprintCellsDeferred, true);

    // Deferred cell load receives only 2/3 base bars (H=102, V=40)
    const appliedPartial = await pipeline.loadDeferredCells(t0, bucketEndMs);
    assert.equal(appliedPartial, true);

    const afterPartial = pipeline.series.get(t0);
    assert.ok(afterPartial);
    assert.equal(afterPartial.high, 150, "high must remain 150");
    assert.equal(afterPartial.volume, 60, "volume must remain 60");
    assert.equal(afterPartial.cells.size, 0, "incomplete partial cells must not replace phase-1 bar");
    assert.equal(afterPartial.completeness, "partial", "missing cells must mark bar partial");
    assert.equal(pipeline.activeHistoryFootprintReceived, false, "all-protected response must not mark footprint received");
    assert.equal(pipeline.footprintCellsDeferred, true, "incomplete range must remain in deferred pending");
    assert.ok(pipeline.deferredCellRanges().length > 0);
    assert.ok((snapshotPerformanceTelemetry().counters["pipeline.history.aggregated_partial_kept"] ?? 0) >= 1);

    // Replay sink omits protected bars
    const sinkBatches = [];
    await pipeline.loadDeferredCellsInto((bars) => sinkBatches.push(bars));
    assert.equal(sinkBatches.length, 0, "replay sink must omit protected aggregated bars");

    // Subsequent full-coverage reload applies cells and completes
    cellPhaseMode = "full";
    const appliedFull = await pipeline.loadDeferredCells(t0, bucketEndMs);
    assert.equal(appliedFull, true);

    const afterFull = pipeline.series.get(t0);
    assert.ok(afterFull);
    assert.equal(afterFull.high, 150);
    assert.equal(afterFull.volume, 60);
    assert.equal(afterFull.completeness, "complete");
    assert.equal(afterFull.cells.size, 3);
    assert.equal(afterFull.cells.get(150)?.buyVol, 20);
    assert.equal(pipeline.activeHistoryFootprintReceived, true);
    assert.equal(pipeline.footprintCellsDeferred, false);
  });
}

test("CE#661 45m/15m non-deferred Phase 2 protects H=150 V=60 and recovers on subsequent full reload", async (t) => {
  withTelemetry(t);
  const t0 = Date.UTC(2026, 0, 10, 0, 0, 0);
  const bucketEndMs = bucketEnd(t0, INTERVAL_45M) - 1;
  const realNow = Date.now;
  Date.now = () => t0 + 3 * INTERVAL_45M;
  t.after(() => { Date.now = realNow; });

  const all3 = make45mThreeBaseBars(t0);
  let phase2Mode = "partial";

  useFakeChartDataSource(t, {
    history: (query) => {
      if (query.includeFootprint === false) {
        return {
          bars: all3.map((b) => ({ ...b, cells: new Map() })),
          meta: {
            schemaVersion: 2,
            generatedAt: query.to,
            candleCoverage: verifiedCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
          },
        };
      }
      if (phase2Mode === "partial") {
        return {
          bars: [all3[0], all3[2]],
          meta: {
            schemaVersion: 2,
            generatedAt: query.to,
            degraded: true,
            provenance: [{ source: "footprint-store", error: "shard timeout" }],
            candleCoverage: errorCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
            footprintCoverage: { ...verifiedFootprintCoverage(query.from, query.to), status: "degraded" },
          },
        };
      }
      return {
        bars: all3,
        meta: {
          schemaVersion: 2,
          generatedAt: query.to,
          degraded: false,
          candleCoverage: verifiedCandleCoverage(query.from, query.to),
          footprint: { allowed: true, available: true },
          footprintCoverage: verifiedFootprintCoverage(query.from, query.to),
        },
      };
    },
  });

  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: INTERVAL_45M,
    priceStep: 1,
    services: makeServices(),
  });
  t.after(() => pipeline.dispose());

  await pipeline.loadHistory({
    from: t0,
    to: bucketEndMs,
    twoPhase: true,
    deferFootprintCells: () => false,
  });

  const afterPartial = pipeline.series.get(t0);
  assert.ok(afterPartial);
  assert.equal(afterPartial.high, 150);
  assert.equal(afterPartial.volume, 60);
  assert.equal(afterPartial.completeness, "partial");
  assert.equal(pipeline.activeHistoryFootprintReceived, false);
  assert.ok((snapshotPerformanceTelemetry().counters["pipeline.history.aggregated_partial_kept"] ?? 0) >= 1);

  // Subsequent full-coverage load applies cells
  phase2Mode = "full";
  await pipeline.loadHistory({
    from: t0,
    to: bucketEndMs,
    twoPhase: true,
    deferFootprintCells: () => false,
  });

  const afterFull = pipeline.series.get(t0);
  assert.ok(afterFull);
  assert.equal(afterFull.high, 150);
  assert.equal(afterFull.volume, 60);
  assert.equal(afterFull.completeness, "complete");
  assert.equal(afterFull.cells.size, 3);
  assert.equal(pipeline.activeHistoryFootprintReceived, true);
});

for (const deferredMode of [true, false]) {
  test(`CE#661 2d/1d aggregation (deferred=${deferredMode}) protects complete 2d bar from incomplete 1d response`, async (t) => {
    withTelemetry(t);
    const t0 = bucketStart(Date.UTC(2026, 0, 10, 0, 0, 0), INTERVAL_2D);
    const bucketEndMs = bucketEnd(t0, INTERVAL_2D) - 1;
    const realNow = Date.now;
    Date.now = () => t0 + 3 * INTERVAL_2D;
    t.after(() => { Date.now = realNow; });

    const twoDays = [
      barWithCell(t0, { open: 100, high: 101, low: 99, close: 100, volume: 10, priceBin: 100 }),
      barWithCell(t0 + DAY_MS, { open: 100, high: 150, low: 100, close: 145, volume: 50, priceBin: 150 }),
    ];
    let mode = "partial";

    useFakeChartDataSource(t, {
      history: (query) => {
        if (query.includeFootprint === false) {
          return {
            bars: twoDays.map((b) => ({ ...b, cells: new Map() })),
            meta: {
              schemaVersion: 2,
              generatedAt: query.to,
              candleCoverage: verifiedCandleCoverage(query.from, query.to),
              footprint: { allowed: true, available: true },
            },
          };
        }
        if (mode === "partial") {
          return {
            bars: [twoDays[0]],
            meta: {
              schemaVersion: 2,
              generatedAt: query.to,
              degraded: true,
              candleCoverage: errorCandleCoverage(query.from, query.to),
              footprint: { allowed: true, available: true },
              footprintCoverage: { ...verifiedFootprintCoverage(query.from, query.to), status: "error" },
            },
          };
        }
        return {
          bars: twoDays,
          meta: {
            schemaVersion: 2,
            generatedAt: query.to,
            degraded: false,
            candleCoverage: verifiedCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
            footprintCoverage: verifiedFootprintCoverage(query.from, query.to),
          },
        };
      },
    });

    const pipeline = new ChartDataPipeline({
      market: MARKET,
      intervalMs: INTERVAL_2D,
      priceStep: 1,
      services: makeServices(),
    });
    t.after(() => pipeline.dispose());

    await pipeline.loadHistory({
      from: t0,
      to: bucketEndMs,
      twoPhase: true,
      deferFootprintCells: () => deferredMode,
    });

    if (deferredMode) {
      await pipeline.loadDeferredCells(t0, bucketEndMs);
    }

    const bar = pipeline.series.get(t0);
    assert.ok(bar);
    assert.equal(bar.high, 150, "2d high must remain 150");
    assert.equal(bar.volume, 60, "2d volume must remain 60");
    assert.equal(bar.completeness, "partial");
    assert.equal(pipeline.activeHistoryFootprintReceived, false);

    mode = "full";
    if (deferredMode) {
      await pipeline.loadDeferredCells(t0, bucketEndMs);
    } else {
      await pipeline.loadHistory({
        from: t0,
        to: bucketEndMs,
        twoPhase: true,
        deferFootprintCells: () => false,
      });
    }
    const recovered = pipeline.series.get(t0);
    assert.ok(recovered);
    assert.equal(recovered.high, 150);
    assert.equal(recovered.volume, 60);
    assert.equal(recovered.completeness, "complete");
    assert.equal(recovered.cells.size, 2);
  });
}

test("CE#661 verified tradeless sub-bar and verified price correction are NOT blocked", async (t) => {
  const t0 = Date.UTC(2026, 0, 10, 0, 0, 0);
  const bucketEndMs = bucketEnd(t0, INTERVAL_45M) - 1;
  const realNow = Date.now;
  Date.now = () => t0 + 3 * INTERVAL_45M;
  t.after(() => { Date.now = realNow; });

  const initial3 = make45mThreeBaseBars(t0);
  const corrected3 = [
    barWithCell(t0, { open: 100, high: 101, low: 99, close: 100, volume: 10, priceBin: 100 }),
    barWithCell(t0 + INTERVAL_15M, { open: 100, high: 155, low: 100, close: 101, volume: 25, priceBin: 155 }),
    barWithCell(t0 + 2 * INTERVAL_15M, { open: 101, high: 102, low: 100, close: 101, volume: 30, priceBin: 101 }),
  ];
  const verifiedTradeless2 = [initial3[0], initial3[2]];
  let scenario = "tradeless";

  useFakeChartDataSource(t, {
    history: (query) => {
      if (query.includeFootprint === false) {
        const fastBars = scenario === "tradeless" ? verifiedTradeless2 : initial3;
        return {
          bars: fastBars.map((b) => ({ ...b, cells: new Map() })),
          meta: {
            schemaVersion: 2,
            generatedAt: query.to,
            candleCoverage: verifiedCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
          },
        };
      }
      return {
        bars: scenario === "tradeless" ? verifiedTradeless2 : corrected3,
        meta: {
          schemaVersion: 2,
          generatedAt: query.to,
          degraded: false,
          candleCoverage: verifiedCandleCoverage(query.from, query.to),
          footprint: { allowed: true, available: true },
          footprintCoverage: verifiedFootprintCoverage(query.from, query.to),
        },
      };
    },
  });

  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: INTERVAL_45M,
    priceStep: 1,
    services: makeServices(),
  });
  t.after(() => pipeline.dispose());

  // 1. Verified tradeless sub-bar (2 of 3 sub-bars, candleCoverage=verified, !degraded)
  await pipeline.loadHistory({
    from: t0,
    to: bucketEndMs,
    twoPhase: true,
    deferFootprintCells: () => true,
  });
  await pipeline.loadDeferredCells(t0, bucketEndMs);
  const tradelessBar = pipeline.series.get(t0);
  assert.ok(tradelessBar);
  assert.equal(tradelessBar.high, 102);
  assert.equal(tradelessBar.volume, 40);
  assert.equal(tradelessBar.completeness, "complete");
  assert.equal(tradelessBar.cells.size, 2);
  assert.equal(pipeline.activeHistoryFootprintReceived, true);

  // 2. Verified price correction in deferred Phase 2 (H: 150 -> 155, V: 60 -> 65)
  scenario = "correction";
  await pipeline.loadHistory({
    from: t0,
    to: bucketEndMs,
    twoPhase: true,
    deferFootprintCells: () => true,
  });
  await pipeline.loadDeferredCells(t0, bucketEndMs);
  const deferredCorrectedBar = pipeline.series.get(t0);
  assert.ok(deferredCorrectedBar);
  assert.equal(deferredCorrectedBar.high, 155, "deferred verified price correction must update high");
  assert.equal(deferredCorrectedBar.volume, 65, "deferred verified price correction must update volume");
  assert.equal(deferredCorrectedBar.completeness, "complete");

  // 3. Verified price correction in non-deferred Phase 2
  await pipeline.loadHistory({
    from: t0,
    to: bucketEndMs,
    twoPhase: true,
    deferFootprintCells: () => false,
  });
  const correctedBar = pipeline.series.get(t0);
  assert.ok(correctedBar);
  assert.equal(correctedBar.high, 155, "verified price correction must update high");
  assert.equal(correctedBar.volume, 65, "verified price correction must update volume");
  assert.equal(correctedBar.completeness, "complete");
  assert.equal(correctedBar.cells.get(155)?.buyVol, 25);
});

test("CE#661 single-phase reload protects existing complete aggregated bar against incomplete response", async (t) => {
  withTelemetry(t);
  const t0 = Date.UTC(2026, 0, 10, 0, 0, 0);
  const bucketEndMs = bucketEnd(t0, INTERVAL_45M) - 1;
  const realNow = Date.now;
  Date.now = () => t0 + 3 * INTERVAL_45M;
  t.after(() => { Date.now = realNow; });

  const all3 = make45mThreeBaseBars(t0);
  let mode = "full";

  useFakeChartDataSource(t, {
    history: (query) => ({
      bars: mode === "full" ? all3 : [all3[0], all3[2]],
      meta: mode === "full"
        ? {
            schemaVersion: 2,
            generatedAt: query.to,
            degraded: false,
            candleCoverage: verifiedCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
            footprintCoverage: verifiedFootprintCoverage(query.from, query.to),
          }
        : {
            schemaVersion: 2,
            generatedAt: query.to,
            degraded: true,
            candleCoverage: errorCandleCoverage(query.from, query.to),
            footprint: { allowed: true, available: true },
            footprintCoverage: { ...verifiedFootprintCoverage(query.from, query.to), status: "error" },
          },
    }),
  });

  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: INTERVAL_45M,
    priceStep: 1,
    services: makeServices(),
  });
  t.after(() => pipeline.dispose());

  await pipeline.loadHistory({ from: t0, to: bucketEndMs, twoPhase: false });
  assert.equal(pipeline.series.get(t0)?.high, 150);
  assert.equal(pipeline.series.get(t0)?.volume, 60);
  assert.equal(pipeline.series.get(t0)?.completeness, "complete");

  mode = "partial";
  await pipeline.loadHistory({ from: t0, to: bucketEndMs, twoPhase: false });
  const protectedBar = pipeline.series.get(t0);
  assert.ok(protectedBar);
  assert.equal(protectedBar.high, 150);
  assert.equal(protectedBar.volume, 60);
  assert.equal(protectedBar.cells.size, 3);
  assert.equal(protectedBar.completeness, "partial");
  assert.equal(pipeline.activeHistoryFootprintReceived, false);
  assert.ok((snapshotPerformanceTelemetry().counters["pipeline.history.aggregated_partial_kept"] ?? 0) >= 1);
});
