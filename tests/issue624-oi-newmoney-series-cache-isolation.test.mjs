import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { crossExchangeOpenInterestIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/crossExchangeOpenInterest.js"
);
const { newMoneyIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/newMoney.js"
);

const MIN_5 = 5 * 60_000;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeBars(count, close, volume) {
  const bars = new Array(count);
  for (let i = 0; i < count; i++) {
    bars[i] = {
      startTime: T0 + i * MIN_5,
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
  return bars;
}

function makeOiResponse() {
  const venues = ["binance", "bybit", "okx", "hyperliquid"].map((venue) => ({
    venue,
    points: Array.from({ length: 1001 }, (_, i) => ({
      time: T0 + i * MIN_5,
      value: 500 + i,
    })),
  }));
  return {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues,
    source: "backend",
  };
}

function withOiDataSource(resp, fn) {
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
    requestOpenInterestSeries: () => ({ status: "ready", data: resp }),
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

function makeCtx(def, series, id, overrides = {}) {
  const settings = { ...def.defaultSettings(), ...overrides };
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
    instance: {
      id,
      type: def.id,
      title: def.name,
      visible: true,
      paneId: "pane-1",
      order: 0,
      settings,
    },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: "5m",
      intervalMs: MIN_5,
      asOfTime: T0 + 1000 * MIN_5,
    },
    requestRefresh() {},
  };
}

test("#624: Cross Exchange OI and New Money isolate caches by FootprintSeries object (A -> B -> A)", () => {
  const seriesA = new FootprintSeries({ intervalMs: MIN_5, priceStep: 1 });
  seriesA.loadBars(makeBars(1000, 50_000, 100));

  const seriesB = new FootprintSeries({ intervalMs: MIN_5, priceStep: 1 });
  seriesB.loadBars(makeBars(1000, 50_050, 500));

  assert.equal(seriesA.revision, seriesB.revision);
  assert.equal(seriesA.length, seriesB.length);

  const resp = makeOiResponse();

  withOiDataSource(resp, () => {
    const sharedId = "shared-instance-624";

    // Cross Exchange OI: A -> B -> A with shared id, compared with fresh ids
    const oiDeltaA1 = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesA, sharedId, { mode: "openInterestDeltaUsd", unit: "usd" }),
    );
    const oiDeltaB = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesB, sharedId, { mode: "openInterestDeltaUsd", unit: "usd" }),
    );
    const oiDeltaA2 = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesA, sharedId, { mode: "openInterestDeltaUsd", unit: "usd" }),
    );
    const oiDeltaBRef = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesB, "fresh-oi-b", { mode: "openInterestDeltaUsd", unit: "usd" }),
    );

    assert.equal(oiDeltaA1.points[2].openInterestDeltaUsd, 200_000);
    assert.equal(oiDeltaB.points[2].openInterestDeltaUsd, oiDeltaBRef.points[2].openInterestDeltaUsd);
    assert.equal(oiDeltaB.points[2].openInterestDeltaUsd, 200_200);
    assert.equal(oiDeltaA2, oiDeltaA1, "same series cache hit must be preserved");
    assert.equal(oiDeltaA2.points[2].openInterestDeltaUsd, 200_000);

    // USD total mode
    const oiUsdA = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesA, sharedId, { mode: "openInterestUsd", unit: "usd" }),
    );
    const oiUsdB = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesB, sharedId, { mode: "openInterestUsd", unit: "usd" }),
    );
    assert.equal(oiUsdA.points[2].openInterestUsd, 100_400_000);
    assert.equal(oiUsdB.points[2].openInterestUsd, 100_500_400);

    // New Money: A -> B -> A with shared id
    const nmA1 = newMoneyIndicatorDefinition.prepareData(makeCtx(newMoneyIndicatorDefinition, seriesA, sharedId));
    const nmB = newMoneyIndicatorDefinition.prepareData(makeCtx(newMoneyIndicatorDefinition, seriesB, sharedId));
    const nmA2 = newMoneyIndicatorDefinition.prepareData(makeCtx(newMoneyIndicatorDefinition, seriesA, sharedId));
    const nmBRef = newMoneyIndicatorDefinition.prepareData(makeCtx(newMoneyIndicatorDefinition, seriesB, "fresh-nm-b"));

    assert.ok(Math.abs(nmA1.points[2].value - 1) < 1e-9);
    assert.ok(Math.abs(nmB.points[2].value - 0.2) < 1e-9);
    assert.equal(nmB.points[2].value, nmBRef.points[2].value);
    assert.equal(nmA2, nmA1, "New Money same-series cache hit must be preserved");
    assert.ok(Math.abs(nmA2.points[2].value - 1) < 1e-9);
  });
});
