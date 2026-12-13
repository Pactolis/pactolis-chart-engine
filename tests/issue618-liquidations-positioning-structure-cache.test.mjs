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
const { findPointByIndex } = await import(
  "../dist/features/indicators/builtins/pointLookup.js"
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

function makeLiqResp(revision = 1) {
  return {
    source: "coinalyze",
    base: "BTC",
    interval: "5min",
    from: Math.floor(T0 / 1000),
    to: Math.floor((T0 + 1005 * MIN_5) / 1000),
    selectedExchanges: ["binancef"],
    selectedMarketTypes: ["futuresUsdPerp"],
    symbols: ["BTCUSDT"],
    revision,
    points: Array.from({ length: 1002 }, (_, i) => ({
      time: T0 + i * MIN_5,
      longLiquidationsUsd: 100 + i,
      shortLiquidationsUsd: 50,
      totalLiquidationsUsd: 150 + i,
      liquidationDeltaUsd: -50 - i,
      components: [],
    })),
  };
}

function makePosResp(revision = 1) {
  return {
    source: "binance-vision",
    market: "BINANCE_FUTURES:btcusdt",
    symbol: "BTCUSDT",
    interval: "5m",
    intervalMs: MIN_5,
    from: T0,
    to: T0 + 1005 * MIN_5,
    revision,
    points: Array.from({ length: 1002 }, (_, i) => ({
      time: T0 + i * MIN_5,
      symbol: "BTCUSDT",
      openInterest: 100 + i,
      openInterestUsd: 100 + i,
      topTraderAccountLongShortRatio: 1.1,
      topTraderPositionLongShortRatio: 1.2,
      globalLongShortRatio: 1.0,
      takerLongShortVolumeRatio: 0.9,
    })),
    count: 1002,
    missingDays: [],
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

function makeCtx(def, series, id = "ind-618") {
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
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: MIN_5 },
    requestRefresh() {},
  };
}

test("#618: Liquidations and Futures Positioning reuse single cached result across 64 intra-bar trades and invalidate on structural/source changes", () => {
  const series = makeSeries(1000);
  const seriesB = makeSeries(1000, 51_000);
  let liqRev = 1;
  let posRev = 1;

  withSources(() => makeLiqResp(liqRev), () => makePosResp(posRev), () => {
    const liqFirst = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, series, "liq-618"));
    const posFirst = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, series, "pos-618"));
    const baseStructRev = series.structureRevision;

    // 64 intra-bar trades advance series.revision while structureRevision remains constant
    for (let k = 0; k < 64; k++) {
      series.addTrade({
        time: T0 + 999 * MIN_5 + (k + 1) * 1000,
        price: 50_000 + (k % 3),
        qty: 0.01,
        isBuy: k % 2 === 0,
        source: "live",
        id: `intra-618-${k}`,
      });
      assert.equal(series.structureRevision, baseStructRev);

      const liqNext = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, series, "liq-618"));
      const posNext = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, series, "pos-618"));
      assert.equal(liqNext, liqFirst, `Liquidations must reuse cached result on intra-bar trade #${k}`);
      assert.equal(posNext, posFirst, `Futures Positioning must reuse cached result on intra-bar trade #${k}`);
    }

    // Hover point lookup & scale range remain valid and identical
    assert.deepEqual(liqFirst.range, { min: -1099, max: 50, baseline: 0 });
    assert.equal(findPointByIndex(liqFirst.points, 500)?.longLiquidationsUsd, 600);
    assert.equal(findPointByIndex(posFirst.points, 500)?.openInterestUsd, 600);

    // Independent chart series isolates cleanly
    const liqB = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, seriesB, "liq-618"));
    const posB = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, seriesB, "pos-618"));
    assert.notEqual(liqB, liqFirst);
    assert.notEqual(posB, posFirst);

    // Opening a new candle bar invalidates cache
    series.addTrade({
      time: T0 + 1000 * MIN_5 + 1000,
      price: 50_010,
      qty: 1,
      isBuy: true,
      source: "live",
      id: "new-bar-618",
    });
    const liqAfterNewBar = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, series, "liq-618"));
    const posAfterNewBar = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, series, "pos-618"));
    assert.notEqual(liqAfterNewBar, liqFirst);
    assert.notEqual(posAfterNewBar, posFirst);
    assert.equal(liqAfterNewBar.points.length, 1001);
    assert.equal(posAfterNewBar.points.length, 1001);

    // Backfilling older bar invalidates cache
    series.upsertBar({
      startTime: T0 - MIN_5,
      open: 49_900,
      high: 49_910,
      low: 49_890,
      close: 49_905,
      volume: 50,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
      cellRevision: 0,
    });
    const liqAfterBackfill = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, series, "liq-618"));
    const posAfterBackfill = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, series, "pos-618"));
    assert.notEqual(liqAfterBackfill, liqAfterNewBar);
    assert.notEqual(posAfterBackfill, posAfterNewBar);
    assert.equal(liqAfterBackfill.points.length, 1002);

    // Replacing bar timestamp / range invalidates cache
    series.replaceRange(T0, T0 + MIN_5, [{
      startTime: T0 + 60_000,
      open: 50_000,
      high: 50_005,
      low: 49_995,
      close: 50_000,
      volume: 100,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
      cellRevision: 0,
    }]);
    const liqAfterTimeEdit = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, series, "liq-618"));
    assert.notEqual(liqAfterTimeEdit, liqAfterBackfill);

    // Source revision bump invalidates cache
    liqRev = 2;
    posRev = 2;
    const liqAfterSrc = liquidationsIndicatorDefinition.prepareData(makeCtx(liquidationsIndicatorDefinition, series, "liq-618"));
    const posAfterSrc = futuresPositioningIndicatorDefinition.prepareData(makeCtx(futuresPositioningIndicatorDefinition, series, "pos-618"));
    assert.notEqual(liqAfterSrc, liqAfterTimeEdit);
    assert.notEqual(posAfterSrc, posAfterBackfill);
  });
});
