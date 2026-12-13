import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const {
  computeVenueNativeZSeries,
  whaleVsCrowdIndicatorDefinition,
  getWhaleCrowdNativeCacheStats,
  resetWhaleCrowdCachesForTests,
} = await import("../dist/features/indicators/builtins/whaleVsCrowd.js");

const MIN_5 = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 1, 1, 0, 0, 0);

function makeSeries(startTime, count, intervalMs = MIN_5) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  const bars = Array.from({ length: count }, (_, i) => ({
    startTime: startTime + i * intervalMs,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 10,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  }));
  series.loadBars(bars);
  return series;
}

function makeCtx(series, instanceId, settingsOverrides = {}, asOfTime = undefined) {
  const settings = {
    ...whaleVsCrowdIndicatorDefinition.defaultSettings(),
    venueOkx: false,
    venueHyperliquid: false,
    ...settingsOverrides,
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 120 };
  view.colWidth = 8;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: [0, series.length],
    instance: {
      id: instanceId,
      type: "whale-vs-crowd",
      title: "Whale vs Crowd",
      visible: true,
      paneId: "p-wc",
      order: 0,
      settings,
    },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: MIN_5, asOfTime },
    requestRefresh() {},
  };
}

test("#608: skips rollingPercentile in non-percentile modes and computes lazily once across mode switch and multiple charts", () => {
  resetWhaleCrowdCachesForTests();
  const count = 2_400; // >8 days @ 5m
  const points = Array.from({ length: count }, (_, i) => ({
    t: T0 + i * MIN_5,
    whaleRatio: 1.4 + Math.sin(i * 0.41) * 0.35 + (i % 13 === 0 ? 0.2 : 0),
    crowdRatio: 0.9 + Math.cos(i * 0.27) * 0.15,
    resolution: "5m",
  }));
  const rawSeries = { venue: "binance", status: "ready", points };
  const response = {
    status: "ready",
    source: "coinalyze",
    venues: [
      rawSeries,
      { venue: "okx", status: "disabled", points: [] },
      { venue: "hyperliquid", status: "disabled", points: [] },
    ],
  };
  let prev = null;
  try { prev = indicatorDataSource(); } catch {}
  configureIndicatorDataSource({ requestWhaleCrowdSeries: () => ({ status: "ready", data: response }) });
  try {
    const seriesA = makeSeries(T0 + (count - 80) * MIN_5, 80);
    const seriesB = makeSeries(T0 + (count - 80) * MIN_5, 80);

    // Non-percentile modes never run rollingPercentile
    const zPrepared = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesA, "chart-a", { mode: "zScore" }));
    const spreadPrepared = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesA, "chart-a", { mode: "spread" }));
    const ratioPrepared = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesA, "chart-a", { mode: "ratios" }));
    assert.equal(zPrepared.status, "ok");
    assert.equal(spreadPrepared.status, "ok");
    assert.equal(ratioPrepared.status, "ok");
    assert.equal(getWhaleCrowdNativeCacheStats().computes, 1);
    assert.equal(getWhaleCrowdNativeCacheStats().percentileComputes, 0);

    // Switching chart A to percentile computes rollingPercentile once on cached Z entry
    const pctCtxA = makeCtx(seriesA, "chart-a", { mode: "percentile" });
    const pctPreparedA = whaleVsCrowdIndicatorDefinition.prepareData(pctCtxA);
    assert.equal(pctPreparedA.status, "ok");
    assert.equal(getWhaleCrowdNativeCacheStats().computes, 1);
    assert.equal(getWhaleCrowdNativeCacheStats().percentileComputes, 1);

    // Second chart reading percentile hits the already-filled entry without recomputing Z or percentile
    const pctPreparedB = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesB, "chart-b", { mode: "percentile" }));
    assert.equal(pctPreparedB.status, "ok");
    assert.equal(getWhaleCrowdNativeCacheStats().computes, 1);
    assert.equal(getWhaleCrowdNativeCacheStats().percentileComputes, 1);

    // Parity against eager computeVenueNativeZSeries + valid cursor readout
    const eager = computeVenueNativeZSeries(rawSeries, 30, undefined, { includePercentile: true });
    assert.equal(
      pctPreparedA.meta.venues.binance.points.at(-1)?.percentile,
      eager.points.at(-1)?.percentile,
    );
    const readout = whaleVsCrowdIndicatorDefinition.getReadout(pctCtxA, pctPreparedA, pctPreparedA.points.at(-1).index);
    assert.ok(readout?.items.some((item) => item.value.includes("P:")));
  } finally {
    if (prev) configureIndicatorDataSource(prev);
  }
});

test("#608: cursor & merged-gap binary search match reference on unsorted, overlapping, boundary, equal values, warming, and replay", () => {
  resetWhaleCrowdCachesForTests();
  const count = 2_600;
  const rawGaps = [
    { from: T0 + 300 * MIN_5, to: T0 + 305 * MIN_5 },
    { from: T0 + 303 * MIN_5, to: T0 + 310 * MIN_5 }, // overlapping
    { from: T0 + 100 * MIN_5, to: T0 + 102 * MIN_5 }, // unsorted earlier
    { from: T0 + 102 * MIN_5, to: T0 + 104 * MIN_5 }, // touching boundary
    // Add many extra gaps to verify bounded read count
    ...Array.from({ length: 120 }, (_, g) => ({
      from: T0 + (500 + g * 12) * MIN_5,
      to: T0 + (502 + g * 12) * MIN_5,
    })),
  ];
  let gapReads = 0;
  const proxiedGaps = rawGaps.map((gap) => new Proxy(gap, {
    get(target, prop, receiver) {
      if (prop === "from" || prop === "to") gapReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  }));
  const points = Array.from({ length: count }, (_, i) => ({
    t: T0 + i * MIN_5,
    whaleRatio: i === 250 || i === 251 ? 2.0 : 1.5 + Math.sin(i * 0.2) * 0.2,
    crowdRatio: i === 250 || i === 251 ? 1.0 : 0.9,
    resolution: "5m",
  }));

  const rawSeries = { venue: "binance", status: "ready", points, gaps: proxiedGaps };
  const asOf = T0 + 2500 * MIN_5 + 10_000;
  const computed = computeVenueNativeZSeries(rawSeries, 30, asOf);
  assert.ok(computed.points.every((p) => p.t < asOf));

  // Verify boundary exclusivity & overlapping exclusion via brute force
  const isBruteInGap = (t) => rawGaps.some((g) => t >= g.from && t <= g.to);
  for (const pt of computed.points) {
    if (isBruteInGap(pt.t)) {
      assert.ok(Number.isNaN(pt.spread), `gap time ${pt.t} must mask spread`);
      assert.ok(Number.isNaN(pt.whaleRatio));
    } else {
      assert.ok(Number.isFinite(pt.spread), `non-gap time ${pt.t} must keep spread`);
    }
  }
  // Exact boundary check around touching [100,102]+[102,104] -> [100,104]
  assert.ok(Number.isFinite(computed.points[99].spread));
  assert.ok(Number.isNaN(computed.points[100].spread));
  assert.ok(Number.isNaN(computed.points[102].spread));
  assert.ok(Number.isNaN(computed.points[104].spread));
  assert.ok(Number.isFinite(computed.points[105].spread));
  // normalizeGaps reads rawGaps once (~2*124 reads); must not scan 2500*124 (~310k) times
  assert.ok(gapReads < 1_000, `expected O(G) gap normalization reads, got ${gapReads}`);

  // Warming guard: short series (< 7d) reports isWarming=true and no finite percentile/zScore
  const shortSeries = { venue: "binance", status: "ready", points: points.slice(0, 40) };
  const shortNative = computeVenueNativeZSeries(shortSeries, 30, undefined, { includePercentile: true });
  assert.equal(shortNative.isWarming, true);
  assert.equal(shortNative.hasFinitePercentile, false);
});

test("#608 rework: flat spread (std=0) produces identical ready status regardless of mode call order and uncached calls do not skew percentileComputes", () => {
  const count = 2_400; // >8 days @ 5m
  const makeFlatResponse = () => ({
    status: "ready",
    source: "coinalyze",
    venues: [
      {
        venue: "binance",
        status: "ready",
        points: Array.from({ length: count }, (_, i) => ({
          t: T0 + i * MIN_5,
          whaleRatio: 1.5,
          crowdRatio: 1.0,
          resolution: "5m",
        })),
      },
      { venue: "okx", status: "disabled", points: [] },
      { venue: "hyperliquid", status: "disabled", points: [] },
    ],
  });

  let prev = null;
  try { prev = indicatorDataSource(); } catch {}
  try {
    // Order A: zScore -> percentile
    resetWhaleCrowdCachesForTests();
    const respA = makeFlatResponse();
    configureIndicatorDataSource({ requestWhaleCrowdSeries: () => ({ status: "ready", data: respA }) });
    const seriesA = makeSeries(T0 + (count - 80) * MIN_5, 80);
    const zFirst = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesA, "flat-z-first", { mode: "zScore" }));
    const pAfterZ = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesA, "flat-z-first", { mode: "percentile" }));
    assert.equal(zFirst.meta.venues.binance.isWarming, false);
    assert.equal(zFirst.meta.venues.binance.status, "ready");
    assert.equal(pAfterZ.meta.venues.binance.isWarming, false);
    assert.equal(pAfterZ.meta.venues.binance.status, "ready");

    // Uncached direct call does not inflate cached percentileComputes metric
    const beforeUncached = getWhaleCrowdNativeCacheStats().percentileComputes;
    const directFlat = computeVenueNativeZSeries(respA.venues[0], 30, undefined, { includePercentile: true });
    assert.equal(directFlat.isWarming, false);
    assert.equal(directFlat.hasFinitePercentile, true);
    assert.equal(getWhaleCrowdNativeCacheStats().percentileComputes, beforeUncached);

    // Order B: percentile -> zScore
    resetWhaleCrowdCachesForTests();
    const respB = makeFlatResponse();
    configureIndicatorDataSource({ requestWhaleCrowdSeries: () => ({ status: "ready", data: respB }) });
    const seriesB = makeSeries(T0 + (count - 80) * MIN_5, 80);
    const pFirst = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesB, "flat-p-first", { mode: "percentile" }));
    const zAfterP = whaleVsCrowdIndicatorDefinition.prepareData(makeCtx(seriesB, "flat-p-first", { mode: "zScore" }));
    assert.equal(pFirst.meta.venues.binance.isWarming, false);
    assert.equal(pFirst.meta.venues.binance.status, "ready");
    assert.equal(zAfterP.meta.venues.binance.isWarming, false);
    assert.equal(zAfterP.meta.venues.binance.status, "ready");
    assert.deepEqual(
      { zW: zFirst.meta.venues.binance.isWarming, pW: pAfterZ.meta.venues.binance.isWarming },
      { zW: zAfterP.meta.venues.binance.isWarming, pW: pFirst.meta.venues.binance.isWarming },
    );
  } finally {
    if (prev) configureIndicatorDataSource(prev);
  }
});
