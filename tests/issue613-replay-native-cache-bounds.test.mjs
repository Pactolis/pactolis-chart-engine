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
const {
  buildHourlyFundingTimeline,
  fundingRegimeIndicatorDefinition,
  getFundingRegimeNativeCacheStats,
  resetFundingRegimeCachesForTests,
} = await import("../dist/features/indicators/builtins/fundingRegime.js");

const MIN_MS = 60_000;
const MIN_5 = 5 * MIN_MS;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.UTC(2026, 2, 1, 0, 0, 0);

function makeSeries(startTime, count, intervalMs) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  const bars = new Array(count);
  for (let i = 0; i < count; i++) {
    bars[i] = {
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
    };
  }
  series.loadBars(bars);
  return series;
}

function makeWhaleCtx(series, asOfTime, settingsOverrides = {}) {
  const settings = {
    ...whaleVsCrowdIndicatorDefinition.defaultSettings(),
    mode: "zScore",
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
    range: [Math.max(0, series.length - 60), series.length],
    instance: {
      id: "wc-replay-613",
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

function makeFundingCtx(series, asOfTime, settingsOverrides = {}) {
  const settings = {
    ...fundingRegimeIndicatorDefinition.defaultSettings(),
    mode: "zScore",
    zSource: "aggregate",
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
    range: [Math.max(0, series.length - 60), series.length],
    instance: {
      id: "fr-replay-613",
      type: "funding-regime",
      title: "Funding Regime",
      visible: true,
      paneId: "p-fr",
      order: 0,
      settings,
    },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS, asOfTime },
    requestRefresh() {},
  };
}

test("#613: Whale vs Crowd bounds replay entries/bytes across 96 forward+backward steps, excludes future, and preserves live cache", () => {
  resetWhaleCrowdCachesForTests();
  const totalPts = 2_016; // 7d @ 5m + spike tail
  const startMs = T0;
  const points = Array.from({ length: totalPts }, (_, i) => ({
    t: startMs + i * MIN_5,
    whaleRatio: i >= 1998 ? 99.0 : 1.3 + Math.sin(i * 0.09) * 0.25,
    crowdRatio: i >= 1998 ? 0.01 : 0.95 + Math.cos(i * 0.07) * 0.15,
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
    const series = makeSeries(startMs + (totalPts - 200) * MIN_5, 200, MIN_5);

    // Warm live entry first
    const liveInitial = whaleVsCrowdIndicatorDefinition.prepareData(makeWhaleCtx(series, undefined));
    assert.equal(liveInitial.status, "ok");
    const statsAfterLive = getWhaleCrowdNativeCacheStats();
    assert.equal(statsAfterLive.liveEntries, 1);
    assert.equal(statsAfterLive.replayEntries, 0);

    // 96 forward replay steps separated by 1 minute each
    const baseReplayT = points[1980].t + 1;
    const replayTimes = Array.from({ length: 96 }, (_, k) => baseReplayT + k * MIN_MS);
    for (const asOf of replayTimes) {
      const got = whaleVsCrowdIndicatorDefinition.prepareData(makeWhaleCtx(series, asOf));
      assert.equal(got.status, "ok");
      // Direct future exclusion check
      const nativeDirect = computeVenueNativeZSeries(rawSeries, 30, asOf);
      assert.ok(nativeDirect.points.every((p) => p.t < asOf));
      if (asOf <= points[1998].t) {
        assert.ok(got.meta.venues.binance.points.every((p) => p.time < asOf && p.whaleRatio < 10));
      }
      const stats = getWhaleCrowdNativeCacheStats();
      assert.ok(stats.replayEntries <= 8, `replayEntries=${stats.replayEntries} must stay <= 8`);
      assert.ok(stats.replayBytes <= 4 * 1024 * 1024);
      assert.equal(stats.liveEntries, 1, "replay traffic must not evict the live cache entry");
    }

    // Rewind over the last 8 steps hits LRU replay cache without recompute and matches fresh uncached reference
    const beforeRewindComputes = getWhaleCrowdNativeCacheStats().computes;
    for (let k = replayTimes.length - 1; k >= replayTimes.length - 8; k--) {
      const asOf = replayTimes[k];
      const replayGot = whaleVsCrowdIndicatorDefinition.prepareData(makeWhaleCtx(series, asOf));
      const direct = computeVenueNativeZSeries(rawSeries, 30, asOf);
      const lastDirect = direct.points[direct.points.length - 1];
      const lastGot = replayGot.meta.venues.binance.points.at(-1);
      assert.equal(lastGot?.zScore, lastDirect?.zScore);
    }
    assert.equal(getWhaleCrowdNativeCacheStats().computes, beforeRewindComputes);

    // Longer rewind outside 8-entry window matches uncached reference accurately
    const earlyAsOf = replayTimes[10];
    const rewoundEarly = whaleVsCrowdIndicatorDefinition.prepareData(makeWhaleCtx(series, earlyAsOf));
    const expectedEarly = computeVenueNativeZSeries(rawSeries, 30, earlyAsOf);
    assert.equal(
      rewoundEarly.meta.venues.binance.points.at(-1)?.zScore,
      expectedEarly.points.at(-1)?.zScore,
    );

    // Returning to live reuses preserved live cache entry
    const computesBeforeLive = getWhaleCrowdNativeCacheStats().computes;
    const liveAgain = whaleVsCrowdIndicatorDefinition.prepareData(makeWhaleCtx(series, undefined));
    assert.deepEqual(liveAgain.points, liveInitial.points);
    assert.equal(getWhaleCrowdNativeCacheStats().computes, computesBeforeLive);
  } finally {
    if (prev) configureIndicatorDataSource(prev);
  }
});

test("#613: Funding Regime bounds replay entries/bytes across 96 steps, excludes future, and preserves live cache", () => {
  resetFundingRegimeCachesForTests();
  const fromMs = T0;
  const totalHours = 35 * 24;
  const toMs = fromMs + totalHours * HOUR_MS;
  const aggPoints = Array.from({ length: totalHours }, (_, i) => ({
    t: fromMs + (i + 1) * HOUR_MS,
    rate8h: i >= totalHours - 5 ? 0.99 : 0.0001 + Math.sin(i * 0.13) * 0.00004,
    venues: ["binancef", "bybitf", "okxf", "hyperliquid"],
  }));
  const response = {
    market: "BTCUSDT",
    from: fromMs,
    to: toMs,
    venues: ["binancef", "bybitf", "okxf", "hyperliquid"],
    series: [
      { venue: "binancef", intervalHours: 8, settled: aggPoints.map((p) => ({ t: p.t, rate8h: p.rate8h })) },
    ],
    aggregate: {
      points: aggPoints,
      current: { t: toMs, rate8h: 0.99, venues: ["binancef"] },
      excludedVenues: [],
      source: "backend-oi",
    },
  };

  let prev = null;
  try { prev = indicatorDataSource(); } catch {}
  configureIndicatorDataSource({ requestVenueFundingSeries: () => ({ status: "ready", data: response }) });
  try {
    const series = makeSeries(fromMs + 28 * DAY_MS, 240, HOUR_MS);
    const liveInitial = fundingRegimeIndicatorDefinition.prepareData(makeFundingCtx(series, undefined));
    assert.equal(liveInitial.status, "ok");

    const baseReplayT = toMs - 60 * HOUR_MS + 1;
    for (let k = 0; k < 96; k++) {
      const asOf = baseReplayT + k * (15 * MIN_MS);
      const got = fundingRegimeIndicatorDefinition.prepareData(makeFundingCtx(series, asOf));
      assert.equal(got.status, "ok");
      const lastBarEnd = got.points[got.points.length - 1]?.candleStart ?? 0;
      const hourlyRef = buildHourlyFundingTimeline(
        response,
        ["binancef", "bybitf", "okxf", "hyperliquid"],
        "aggregate",
        fromMs,
        Math.min(toMs, asOf),
        asOf,
      );
      assert.ok(hourlyRef.every((h) => h.fundingRate < 0.5 || !Number.isFinite(h.fundingRate)), `future spike must not leak at asOf=${asOf}, lastBar=${lastBarEnd}`);
      const stats = getFundingRegimeNativeCacheStats();
      assert.ok(stats.replayEntries <= 8, `funding replayEntries=${stats.replayEntries} <= 8`);
      assert.ok(stats.replayBytes <= 4 * 1024 * 1024);
      assert.equal(stats.liveEntries, 1);
    }

    const computesBeforeLive = getFundingRegimeNativeCacheStats().computes;
    const liveAgain = fundingRegimeIndicatorDefinition.prepareData(makeFundingCtx(series, undefined));
    assert.deepEqual(liveAgain.points, liveInitial.points);
    assert.equal(getFundingRegimeNativeCacheStats().computes, computesBeforeLive);
  } finally {
    if (prev) configureIndicatorDataSource(prev);
  }
});
