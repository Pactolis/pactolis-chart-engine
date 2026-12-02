import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { uiColor } = await import("../dist/core/ui/seriesPalette.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { buildOiRevisionKey } = await import("../dist/features/indicators/builtins/oiDeltaProfile.js");
const { volumeProfileIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/volumeProfile.js"
);
const {
  aggregateOpenInterestToChartCandles,
  crossExchangeOpenInterestIndicatorDefinition,
} = await import("../dist/features/indicators/builtins/crossExchangeOpenInterest.js");

const MIN = 60_000;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeExactBar(time, priceBin, vol) {
  const half = vol / 2;
  return {
    startTime: time,
    open: priceBin,
    high: priceBin + 1,
    low: priceBin,
    close: priceBin + 0.5,
    volume: vol,
    delta: 0,
    count: 2,
    hasRef: true,
    cellRevision: 1,
    completeness: "complete",
    sources: ["history"],
    cells: new Map([[priceBin, { priceBin, buyVol: half, sellVol: half }]]),
  };
}

function makeSimpleBar(index, close = 100, volume = 100) {
  return {
    startTime: T0 + index * MIN,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  };
}

function withOiDataSource(reqFn, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    requestOpenInterestSeries: reqFn,
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

function makeVpCtx(series, range, id = "vp-463-464") {
  const settings = {
    ...volumeProfileIndicatorDefinition.defaultSettings(),
    profileMetric: "oi-delta",
    scope: "visible",
    oiVenues: { binancef: true, bybitf: false, okxf: false, hyperliquid: false },
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 320 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: view.area,
    range,
    instance: { id, type: "volume-profile", visible: true, paneId: "main", order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: MIN },
    requestRefresh() {},
  };
}

function makeCeOiCtx(series, overrides = {}, extra = {}) {
  const settings = {
    ...crossExchangeOpenInterestIndicatorDefinition.defaultSettings(),
    ...overrides,
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 200 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: extra.ctx ?? {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: extra.range ?? [0, series.length],
    instance: {
      id: extra.id ?? "ce-oi-463-465",
      type: "cross-exchange-open-interest",
      title: "Cross-Exchange OI",
      visible: true,
      paneId: "pane-ce-oi",
      order: 0,
      settings,
    },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: extra.timeframe ?? "1m",
      intervalMs: series.config.intervalMs,
      ...(extra.asOfTime !== undefined ? { asOfTime: extra.asOfTime } : {}),
    },
    requestRefresh() {},
  };
}

test("#463: buildOiRevisionKey and OI caches detect interior point value edits, first point value edits, and gap boundary shifts", () => {
  const makeResp = (interiorVal, firstVal = 1000, gapTo = T0 + 3 * MIN) => ({
    status: "ok",
    unit: "base",
    resolution: "1m",
    gaps: [{ from: T0 + 2 * MIN, to: gapTo }],
    venues: [
      {
        venue: "binance",
        gaps: [{ from: T0 + 2 * MIN, to: gapTo }],
        points: [
          { time: T0 + 0 * MIN, value: firstVal },
          { time: T0 + 1 * MIN, value: interiorVal },
          { time: T0 + 2 * MIN, value: 1050 },
          { time: T0 + 3 * MIN, value: 1100 },
        ],
      },
    ],
  });

  const baseKey = buildOiRevisionKey(makeResp(1020), ["binance"], "net");
  const interiorEditedKey = buildOiRevisionKey(makeResp(1999), ["binance"], "net");
  const firstEditedKey = buildOiRevisionKey(makeResp(1020, 950), ["binance"], "net");
  const gapShiftedKey = buildOiRevisionKey(makeResp(1020, 1000, T0 + 4 * MIN), ["binance"], "net");

  assert.notEqual(interiorEditedKey, baseKey, "interior OI value change must invalidate buildOiRevisionKey");
  assert.notEqual(firstEditedKey, baseKey, "first OI point value change must invalidate buildOiRevisionKey");
  assert.notEqual(gapShiftedKey, baseKey, "same-length gap boundary shift must invalidate buildOiRevisionKey");

  // End-to-end cache invalidation check on Cross-Exchange OI indicator
  let interior = 1020;
  const ceSeries = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  ceSeries.loadBars([makeSimpleBar(0), makeSimpleBar(1), makeSimpleBar(2), makeSimpleBar(3)]);
  const firstCe = withOiDataSource(
    () => ({ status: "ready", data: makeResp(interior) }),
    () => crossExchangeOpenInterestIndicatorDefinition.prepareData(makeCeOiCtx(ceSeries, { mode: "openInterestUsd", unit: "base" }, { id: "ce-oi-rev-463" })),
  );
  assert.equal(firstCe.points[1].openInterestBase, 1020);

  interior = 1880;
  const secondCe = withOiDataSource(
    () => ({ status: "ready", data: makeResp(interior) }),
    () => crossExchangeOpenInterestIndicatorDefinition.prepareData(makeCeOiCtx(ceSeries, { mode: "openInterestUsd", unit: "base" }, { id: "ce-oi-rev-463" })),
  );
  assert.equal(secondCe.points[1].openInterestBase, 1880, "crossExchangeOpenInterest cache must recompute on interior value edit");
});

test("#464: coarse 5m OI delta across 1m bars preserves full-slot weighting when viewport crops mid-slot and updates on boundary slot ticks", () => {
  const series = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  // 5 equal-volume 1m bars covering one 5m slot [T0, T0+5m)
  series.loadBars([
    makeExactBar(T0 + 0 * MIN, 100, 100),
    makeExactBar(T0 + 1 * MIN, 100, 100),
    makeExactBar(T0 + 2 * MIN, 100, 100),
    makeExactBar(T0 + 3 * MIN, 100, 100),
    makeExactBar(T0 + 4 * MIN, 100, 100),
  ]);

  const oiResp = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [
      {
        venue: "binance",
        points: [
          { time: T0, value: 1000 },
          { time: T0 + 5 * MIN, value: 1100 }, // +100 OI across [T0, T0+5m) -> 20 per equal-vol 1m bar
        ],
      },
    ],
  };

  // Cropping viewport to ONLY the last 1m bar [4, 5) MUST still weight against all 5 bars (+20, NOT +100!)
  const croppedPrep = withOiDataSource(
    () => ({ status: "ready", data: oiResp }),
    () => volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series, [4, 5], "vp-464-crop")),
  );
  assert.equal(croppedPrep.status, "ok");
  assert.ok(
    Math.abs(croppedPrep.meta.result.summaryValue - 20) < 1e-6,
    `cropped single-bar view inside 5m slot must allocate +20 (full-slot context), got ${croppedPrep.meta.result.summaryValue}`,
  );

  // Now check when viewport crops [0, 3) (first 3 bars, +60 expected) and tail bar (bar 4, outside visible!) receives volume tick
  const series2 = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  series2.loadBars([
    makeExactBar(T0 + 0 * MIN, 100, 100),
    makeExactBar(T0 + 1 * MIN, 100, 100),
    makeExactBar(T0 + 2 * MIN, 100, 100),
    makeExactBar(T0 + 3 * MIN, 100, 100),
    makeExactBar(T0 + 4 * MIN, 100, 100),
  ]);
  const prepVisibleEarly = withOiDataSource(
    () => ({ status: "ready", data: oiResp }),
    () => volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series2, [0, 3], "vp-464-boundary-tick")),
  );
  assert.ok(Math.abs(prepVisibleEarly.meta.result.summaryValue - 60) < 1e-6);

  // Add +500 volume to offscreen tail bar 4 (total slot volume becomes 1000; first 3 bars now hold 300/1000 = +30 OI)
  series2.addTrades([
    { time: T0 + 4 * MIN + 5_000, price: 100, qty: 500, isBuy: true, id: "464-tail-vol" },
  ]);
  const afterBoundaryTick = withOiDataSource(
    () => ({ status: "ready", data: oiResp }),
    () => volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series2, [0, 3], "vp-464-boundary-tick")),
  );
  assert.ok(
    Math.abs(afterBoundaryTick.meta.result.summaryValue - 30) < 1e-6,
    `offscreen tail tick in shared 5m slot must invalidate cache and update weight to +30, got ${afterBoundaryTick.meta.result.summaryValue}`,
  );
});

test("#465: crossExchangeOpenInterest enforces resolution-aware carry cap, marks stale age, and separates no-overlap unavailable from real 0 delta", () => {
  // 1. Freshness cap + grace period on 5m OI over 1m candles (resolutionMs = 5m, max carry cap = 2 * 5m = 10m)
  // Sample ONLY at T0 = 0m -> valid fresh carry at T0+1m..T0+4m, stale grace at T0+5m..T0+9m, EXPIRED (>10m) at T0+10m+!
  const series1m = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  series1m.loadBars(Array.from({ length: 12 }, (_, i) => makeSimpleBar(i, 100)));
  const staleResp = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [{ venue: "binance", points: [{ time: T0, value: 1000 }] }],
  };
  const cePrep = withOiDataSource(
    () => ({ status: "ready", data: staleResp }),
    () =>
      crossExchangeOpenInterestIndicatorDefinition.prepareData(
        makeCeOiCtx(series1m, { mode: "openInterestUsd", unit: "base" }, { id: "ce-465-freshness" }),
      ),
  );
  // Bars 1..4: fresh carry (ageMs 1m..4m <= 5m) -> stale: false
  assert.equal(cePrep.points.find((p) => p.index === 4)?.stale, false);
  // Bar 6: carried age (candleEnd = 7m > 5m) -> stale: true, maxSampleAgeMs === 6m
  const bar6 = cePrep.points.find((p) => p.index === 6);
  assert.ok(bar6 && bar6.openInterestBase === 1000 && bar6.stale === true);
  assert.equal(bar6.maxSampleAgeMs, 6 * MIN);
  // Bar 10+ (candleEnd = 11m > 10m = 2 * resolutionMs): expired, must NOT carry 1000 forever!
  assert.equal(cePrep.points.find((p) => p.index === 10), undefined);
  assert.equal(cePrep.meta.hasStaleData, true);
  assert.ok(cePrep.meta.stalePointCount > 0);
  assert.equal(cePrep.meta.resolutionMs, 5 * MIN);

  // 2. No-overlap unavailable delta vs real 0 delta
  const deltaSeries = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  deltaSeries.loadBars([makeSimpleBar(0, 100), makeSimpleBar(1, 150), makeSimpleBar(2, 150)]);
  const deltaResp = {
    status: "ok",
    unit: "base",
    resolution: "1m",
    venues: [
      {
        venue: "binance",
        points: [
          { time: T0 + 0 * MIN, value: 1000 }, // Bar 0: overlapCount = 0 -> UNAVAILABLE!
          { time: T0 + 1 * MIN, value: 1000 }, // Bar 1: overlapCount = 1, real delta = 0!
          { time: T0 + 2 * MIN, value: 1020 }, // Bar 2: overlapCount = 1, delta = +20
        ],
      },
    ],
  };
  const deltaPrep = withOiDataSource(
    () => ({ status: "ready", data: deltaResp }),
    () =>
      crossExchangeOpenInterestIndicatorDefinition.prepareData(
        makeCeOiCtx(deltaSeries, { mode: "openInterestDeltaUsd", unit: "usd" }, { id: "ce-465-no-overlap" }),
      ),
  );
  // Bar 0: unavailable delta (NOT fake 0!)
  assert.equal(deltaPrep.points[0].openInterestDeltaBase, null);
  assert.equal(deltaPrep.points[0].openInterestDeltaUsd, null);
  assert.equal(deltaPrep.points[0].hasDelta, false);
  assert.equal(deltaPrep.points[0].hasData, false);
  assert.equal(Number.isNaN(deltaPrep.points[0].value), true);
  // Bar 1: real zero delta
  assert.equal(deltaPrep.points[1].openInterestDeltaBase, 0);
  assert.equal(deltaPrep.points[1].openInterestDeltaUsd, 0);
  assert.equal(deltaPrep.points[1].hasDelta, true);
  assert.equal(deltaPrep.points[1].hasData, true);
  assert.equal(deltaPrep.points[1].value, 0);

  // Readout on Bar 0 formats delta as missing ("—"), not "$0"
  const bar0Readout = crossExchangeOpenInterestIndicatorDefinition.getReadout(
    makeCeOiCtx(deltaSeries, { mode: "openInterestDeltaUsd", unit: "usd" }),
    deltaPrep,
    0,
  );
  assert.equal(
    bar0Readout.items.some((item) => item.value === "—"),
    true,
    "no-overlap bar readout must display '—' for unavailable delta",
  );
});
