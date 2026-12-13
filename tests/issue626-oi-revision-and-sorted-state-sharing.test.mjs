import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { volumeProfileIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/volumeProfile.js"
);
const { buildOiSeriesRevisionKey } = await import(
  "../dist/core/analysis/oiDeltaProfile.js"
);

const MIN_5 = 5 * 60_000;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeSeries(barCount = 1000) {
  const series = new FootprintSeries({ intervalMs: MIN_5, priceStep: 1 });
  const bars = new Array(barCount);
  for (let i = 0; i < barCount; i++) {
    bars[i] = {
      startTime: T0 + i * MIN_5,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 100,
      delta: 0,
      count: 2,
      hasRef: true,
      cellRevision: 1,
      cells: new Map([[100, { priceBin: 100, buyVol: 50, sellVol: 50, count: 2, buyCount: 1, sellCount: 1 }]]),
    };
  }
  series.loadBars(bars);
  return series;
}

function makeCountingOiResponse({ revision, editIndex = -1, editValue = 0, gaps } = {}) {
  let timeReads = 0;
  let valueReads = 0;
  const venues = ["binance", "bybit", "okx", "hyperliquid"].map((venue) => {
    const points = new Array(1001);
    for (let i = 0; i < 1001; i++) {
      const rawTime = T0 + i * MIN_5;
      const rawValue = i === editIndex ? editValue : 1000 + i;
      const pt = {};
      Object.defineProperty(pt, "time", {
        enumerable: true,
        get() {
          timeReads++;
          return rawTime;
        },
      });
      Object.defineProperty(pt, "value", {
        enumerable: true,
        get() {
          valueReads++;
          return rawValue;
        },
      });
      points[i] = pt;
    }
    return { venue, points, ...(gaps ? { gaps } : {}) };
  });
  const resp = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues,
    source: "backend",
    ...(revision !== undefined ? { revision } : {}),
  };
  return {
    resp,
    counters: () => ({ timeReads, valueReads }),
    resetCounters: () => {
      timeReads = 0;
      valueReads = 0;
    },
  };
}

function withOi(getResp, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    requestOpenInterestSeries: () => ({ status: "ready", data: getResp() }),
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

function makeVpCtx(series, id = "vp-626", overrides = {}) {
  const settings = {
    ...volumeProfileIndicatorDefinition.defaultSettings(),
    profileMetric: "oi-delta",
    scope: "visible",
    oiVenues: { binancef: true, bybitf: true, okxf: true, hyperliquid: true },
    ...overrides,
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 320 };
  view.colWidth = 8;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: view.area,
    range: [0, series.length],
    instance: { id, type: "volume-profile", visible: true, paneId: "main", order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: MIN_5 },
    requestRefresh() {},
  };
}

test("#626: trusted response revision eliminates full OI hashing on cache hit and sorting scan on tail trade", () => {
  const series = makeSeries(1000);
  const counted = makeCountingOiResponse({ revision: 1 });
  let currentResp = counted.resp;

  withOi(() => currentResp, () => {
    // 1. Initial prepare
    const r0 = volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series, "vp-626"));
    assert.equal(r0.status, "ok");

    // 2. Unchanged cache hit -> 0 time/value reads (was 4,004 / 4,004)
    counted.resetCounters();
    const rHit = volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series, "vp-626"));
    assert.equal(rHit, r0);
    const hitCounts = counted.counters();
    assert.equal(hitCounts.timeReads, 0, "hot cache hit must read 0 point.time fields");
    assert.equal(hitCounts.valueReads, 0, "hot cache hit must read 0 point.value fields");

    // 3. Single tail bar trade -> reuses cached sorted venue states without scanning all 4,004 points
    series.addTrade({
      time: T0 + 999 * MIN_5 + 5000,
      price: 100,
      qty: 1,
      isBuy: true,
      source: "live",
      id: "tail-626-1",
    });
    counted.resetCounters();
    const rTail = volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series, "vp-626"));
    assert.equal(rTail.status, "ok");
    const tailCounts = counted.counters();
    assert.ok(tailCounts.timeReads < 200, `expected <200 time reads on tail trade, got ${tailCounts.timeReads}`);
    assert.ok(tailCounts.valueReads <= 16, `expected <=16 value reads on tail trade, got ${tailCounts.valueReads}`);

    // Parity on historical edit with new revision
    const edited = makeCountingOiResponse({ revision: 2, editIndex: 500, editValue: 2500 });
    currentResp = edited.resp;
    const rEdited = volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series, "vp-626"));
    const rEditedRef = volumeProfileIndicatorDefinition.prepareData(makeVpCtx(series, "vp-626-fresh"));
    assert.deepEqual(rEdited.meta.result, rEditedRef.meta.result);

    // Gap and venue selection parity
    const gapped = makeCountingOiResponse({
      revision: 3,
      gaps: [{ from: T0 + 100 * MIN_5, to: T0 + 102 * MIN_5 }],
    });
    currentResp = gapped.resp;
    const rGap = volumeProfileIndicatorDefinition.prepareData(
      makeVpCtx(series, "vp-626", { oiVenues: { binancef: true, bybitf: false, okxf: true, hyperliquid: false } }),
    );
    const rGapRef = volumeProfileIndicatorDefinition.prepareData(
      makeVpCtx(series, "vp-626-gap-fresh", { oiVenues: { binancef: true, bybitf: false, okxf: true, hyperliquid: false } }),
    );
    assert.deepEqual(rGap.meta.result, rGapRef.meta.result);
  });
});

test("#626: mutable response without revision preserves #463 interior point mutation detection", () => {
  const points = [
    { time: T0 + 0 * MIN_5, value: 1000 },
    { time: T0 + 1 * MIN_5, value: 1020 },
    { time: T0 + 2 * MIN_5, value: 1040 },
    { time: T0 + 3 * MIN_5, value: 1060 },
  ];
  const resp = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [{ venue: "binance", points }],
  };
  const k1 = buildOiSeriesRevisionKey(resp, ["binance"]);
  points[1].value = 1999; // Interior mutation on mutable unversioned input (#463)
  const k2 = buildOiSeriesRevisionKey(resp, ["binance"]);
  assert.notEqual(k2, k1, "unversioned mutable response must still detect interior edits");
});

test("#626 rework: frozen responses without revision get unique keys, same revision+different bounds differ, and unfrozen gaps stay untrusted", () => {
  const freezeResp = (val, truncated = false) => Object.freeze({
    status: "ok",
    unit: "base",
    resolution: "5m",
    truncated,
    gaps: Object.freeze([{ from: T0 + MIN_5, to: T0 + 2 * MIN_5 }]),
    venues: Object.freeze([
      Object.freeze({
        venue: "binance",
        gaps: Object.freeze([]),
        points: Object.freeze([
          Object.freeze({ time: T0, value: 1000 }),
          Object.freeze({ time: T0 + MIN_5, value: val }),
        ]),
      }),
    ]),
  });

  // 1) Distinct frozen responses with identical length & timestamps but different tail values get distinct keys
  const f1 = freezeResp(1200);
  const f2 = freezeResp(1500);
  assert.equal(buildOiSeriesRevisionKey(f1, ["binance"]), buildOiSeriesRevisionKey(f1, ["binance"]));
  assert.notEqual(buildOiSeriesRevisionKey(f1, ["binance"]), buildOiSeriesRevisionKey(f2, ["binance"]));

  // 2) Same explicit revision with different endpoint value or truncated flag produces distinct keys
  const r1 = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    revision: 1,
    truncated: false,
    venues: [{ venue: "binance", points: [{ time: T0, value: 1000 }, { time: T0 + MIN_5, value: 1100 }] }],
  };
  const r2 = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    revision: 1,
    truncated: false,
    venues: [{ venue: "binance", points: [{ time: T0, value: 1000 }, { time: T0 + MIN_5, value: 2200 }] }],
  };
  const r3 = { ...r1, truncated: true };
  assert.notEqual(buildOiSeriesRevisionKey(r1, ["binance"]), buildOiSeriesRevisionKey(r2, ["binance"]));
  assert.notEqual(buildOiSeriesRevisionKey(r1, ["binance"]), buildOiSeriesRevisionKey(r3, ["binance"]));

  // 3) Frozen response with mutable (unfrozen) gaps array is NOT trusted as immutable
  const mutableGaps = [{ from: T0, to: T0 + MIN_5 }];
  const semiFrozen = Object.freeze({
    status: "ok",
    unit: "base",
    resolution: "5m",
    gaps: mutableGaps,
    venues: Object.freeze([
      Object.freeze({
        venue: "binance",
        points: Object.freeze([Object.freeze({ time: T0, value: 1000 })]),
      }),
    ]),
  });
  const kg1 = buildOiSeriesRevisionKey(semiFrozen, ["binance"]);
  mutableGaps[0].to = T0 + 2 * MIN_5;
  const kg2 = buildOiSeriesRevisionKey(semiFrozen, ["binance"]);
  assert.notEqual(kg2, kg1, "unfrozen gaps array mutation must invalidate key");
});
