import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { liquidationsIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/liquidations.js"
);
const { futuresPositioningIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/futuresPositioning.js"
);

const MIN_5 = 5 * 60_000;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeSeries(barCount = 1000, close = 50_000) {
  const series = new FootprintSeries({ intervalMs: MIN_5, priceStep: 1 });
  const bars = new Array(barCount);
  for (let i = 0; i < barCount; i++) {
    bars[i] = {
      startTime: T0 + i * MIN_5,
      open: close,
      high: close + 5,
      low: close - 5,
      close,
      volume: 100,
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

function makeLiqResp(overrides = {}, editIndex = -1, editVal = 100) {
  const points = Array.from({ length: 1000 }, (_, i) => {
    const val = i === editIndex ? editVal : 100;
    return {
      time: T0 + i * MIN_5,
      longLiquidationsUsd: val,
      shortLiquidationsUsd: 50,
      totalLiquidationsUsd: val + 50,
      liquidationDeltaUsd: 50 - val,
      components: [],
    };
  });
  return {
    source: "coinalyze",
    base: "BTC",
    interval: "5min",
    from: Math.floor(T0 / 1000),
    to: Math.floor((T0 + 999 * MIN_5) / 1000),
    selectedExchanges: ["binancef"],
    selectedMarketTypes: ["futuresUsdPerp"],
    symbols: ["BTCUSDT", "ETHUSDT"],
    points,
    truncated: false,
    ...overrides,
  };
}

function makePosResp(overrides = {}, editIndex = -1, editVal = 100) {
  const points = Array.from({ length: 1000 }, (_, i) => {
    const val = i === editIndex ? editVal : 100;
    return {
      time: T0 + i * MIN_5,
      symbol: "BTCUSDT",
      openInterest: val,
      openInterestUsd: val,
      topTraderAccountLongShortRatio: 1.1,
      topTraderPositionLongShortRatio: 1.2,
      globalLongShortRatio: 1.0,
      takerLongShortVolumeRatio: 0.9,
    };
  });
  return {
    source: "binance-vision",
    market: "BINANCE_FUTURES:btcusdt",
    symbol: "BTCUSDT",
    interval: "5m",
    intervalMs: MIN_5,
    from: T0,
    to: T0 + 1000 * MIN_5,
    points,
    count: points.length,
    missingDays: [],
    truncated: false,
    ...overrides,
  };
}

function withSources(getLiq, getPos, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "ready", data: getLiq() }),
    requestFuturesPositioningSeries: () => ({ status: "ready", data: getPos() }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestOpenInterestSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

function makeCtx(def, series, id, market = "BINANCE_FUTURES:btcusdt") {
  const settings = def.defaultSettings();
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 200 };
  view.colWidth = 8;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: [0, series.length],
    instance: { id, type: def.id, title: def.name, visible: true, paneId: "pane-1", order: 0, settings },
    settings,
    chart: { market, timeframe: "5m", intervalMs: MIN_5 },
    requestRefresh() {},
  };
}

test("#617: Liquidations detects head/middle/tail/interior corrections via new object or revision without scanning on cache hit", () => {
  const seriesA = makeSeries(1000);
  const seriesB = makeSeries(1000);
  let liq = makeLiqResp({}, 0, 100);

  withSources(() => liq, () => makePosResp(), () => {
    const id = "liq-617";
    const r0 = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.equal(r0.points[0].longLiquidationsUsd, 100);

    // Cache hit reads 0 times from interior point[37]
    let interiorReads = 0;
    const rawVal = liq.points[37].longLiquidationsUsd;
    Object.defineProperty(liq.points[37], "longLiquidationsUsd", {
      configurable: true,
      get() {
        interiorReads++;
        return rawVal;
      },
    });
    const rHit = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.equal(rHit, r0, "unchanged source must hit cache");
    assert.equal(interiorReads, 0, "cache hit must not scan interior points");

    // Same-length corrections via new objects at head (0), mid (500), interior (37), tail (999)
    for (const idx of [0, 500, 37, 999]) {
      liq = makeLiqResp({}, idx, 900 + idx);
      const updated = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
      assert.equal(updated.points[idx].longLiquidationsUsd, 900 + idx);
    }

    // In-place mutation signaled via revision increment
    liq = makeLiqResp({ revision: 1 }, 0, 100);
    const rev1 = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.equal(rev1.points[12].longLiquidationsUsd, 100);
    liq.points[12].longLiquidationsUsd = 777;
    liq.revision = 2;
    const rev2 = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.equal(rev2.points[12].longLiquidationsUsd, 777);

    // Same symbol count with different symbols, exchanges, marketTypes, truncated, market, and different series
    liq = makeLiqResp({ symbols: ["BTCUSDT", "SOLUSDT"] });
    const diffSym = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.notEqual(diffSym, rev2);

    liq = makeLiqResp({ selectedExchanges: ["bybitf"] });
    const diffEx = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.notEqual(diffEx, diffSym);

    liq = makeLiqResp({ selectedMarketTypes: ["futuresCoinPerp"] });
    const diffMt = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.notEqual(diffMt, diffEx);

    liq = makeLiqResp({ truncated: true });
    const diffTrunc = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id));
    assert.equal(diffTrunc.meta.truncated, true);

    const diffMarket = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesA, id, "BYBIT:btcusdt"));
    assert.notEqual(diffMarket, diffTrunc);

    const diffSeries = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesB, id));
    assert.notEqual(diffSeries, diffTrunc);
  });
});

test("#617: Futures Positioning detects head/middle/tail/interior corrections, missingDays, truncated, market and series swaps", () => {
  const seriesA = makeSeries(1000);
  const seriesB = makeSeries(1000);
  let pos = makePosResp({}, 0, 100);

  withSources(() => makeLiqResp(), () => pos, () => {
    const id = "pos-617";
    const r0 = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    assert.equal(r0.points[0].openInterestUsd, 100);

    // Cache hit reads 0 times from interior point[37]
    let interiorReads = 0;
    const rawVal = pos.points[37].openInterestUsd;
    Object.defineProperty(pos.points[37], "openInterestUsd", {
      configurable: true,
      get() {
        interiorReads++;
        return rawVal;
      },
    });
    const rHit = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    assert.equal(rHit, r0, "unchanged source must hit cache");
    assert.equal(interiorReads, 0, "cache hit must not scan interior points");

    for (const idx of [0, 500, 37, 999]) {
      pos = makePosResp({}, idx, 900 + idx);
      const updated = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
      assert.equal(updated.points[idx].openInterestUsd, 900 + idx);
    }

    // In-place mutation with revision increment
    pos = makePosResp({ revision: "v1" }, 0, 100);
    futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    pos.points[25].openInterestUsd = 555;
    pos.revision = "v2";
    const rev2 = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    assert.equal(rev2.points[25].openInterestUsd, 555);

    // missingDays, truncated, market, and different series
    pos = makePosResp({ missingDays: ["2026-03-31"] });
    const diffMissing = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    assert.equal(diffMissing.meta.missingDays, 1);

    pos = makePosResp({ missingDays: ["2026-03-31"], truncated: true });
    const diffTrunc = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    assert.equal(diffTrunc.meta.truncated, true);

    const diffMarket = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id, "BINANCE_FUTURES:ethusdt"));
    assert.notEqual(diffMarket, diffTrunc);

    const diffSeries = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesB, id));
    assert.notEqual(diffSeries, diffTrunc);

    // Rework #617: same revision (1) with distinct point values does not collide
    pos = makePosResp({ revision: 1 }, 0, 100);
    const sameRev1 = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    pos = makePosResp({ revision: 1 }, 0, 777);
    const sameRev2 = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesA, id));
    assert.notEqual(sameRev2, sameRev1);
    assert.equal(sameRev2.points[0].openInterestUsd, 777);
  });
});
