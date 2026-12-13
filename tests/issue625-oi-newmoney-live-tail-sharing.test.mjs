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

function makeSeries(barCount = 1000, close = 50_000, volume = 100) {
  const series = new FootprintSeries({ intervalMs: MIN_5, priceStep: 1 });
  const bars = new Array(barCount);
  for (let i = 0; i < barCount; i++) {
    bars[i] = {
      startTime: T0 + i * MIN_5,
      open: close,
      high: close + 5,
      low: close - 5,
      close,
      volume,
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

function makeOiResp(step = 0) {
  const venues = ["binance", "bybit", "okx", "hyperliquid"].map((venue) => ({
    venue,
    points: Array.from({ length: 1001 }, (_, i) => ({
      time: T0 + i * MIN_5,
      value: 500 + i + (i >= 999 ? step : 0),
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

function makeCtx(def, series, id, overrides = {}, extra = {}) {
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
    range: extra.range ?? [0, series.length],
    instance: { id, type: def.id, title: def.name, visible: true, paneId: "pane-1", order: 0, settings },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: "5m",
      intervalMs: MIN_5,
      asOfTime: extra.asOfTime ?? T0 + 1000 * MIN_5,
    },
    requestRefresh() {},
  };
}

test("#625: Cross Exchange OI and New Money share historical point objects across 64 and 1,000 live updates", () => {
  const series = makeSeries(1000, 50_000, 100);
  const seriesIso = makeSeries(1000, 50_000, 100);
  let oiStep = 0;

  withOi(() => makeOiResp(oiStep), () => {
    const oi0 = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625", { mode: "openInterestUsd", unit: "usd" }),
    );
    const nm0 = newMoneyIndicatorDefinition.prepareData(
      makeCtx(newMoneyIndicatorDefinition, series, "nm-625"),
    );

    const uniqueOiPts = new Set(oi0.points);
    const uniqueNmPts = new Set(nm0.points);

    // 64 fixed-price live tail trades -> OI reuses 100% of points; New Money shares 0..998
    for (let k = 0; k < 64; k++) {
      series.addTrade({
        time: T0 + 999 * MIN_5 + (k + 1) * 100,
        price: 50_000,
        qty: 1,
        isBuy: true,
        source: "live",
        id: `live-625-a-${k}`,
      });
      const oiK = crossExchangeOpenInterestIndicatorDefinition.prepareData(
        makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625", { mode: "openInterestUsd", unit: "usd" }),
      );
      const nmK = newMoneyIndicatorDefinition.prepareData(
        makeCtx(newMoneyIndicatorDefinition, series, "nm-625"),
      );

      for (const p of oiK.points) uniqueOiPts.add(p);
      for (const p of nmK.points) uniqueNmPts.add(p);

      assert.equal(oiK, oi0, "fixed close tail trade reuses exact OI prepared result");
      assert.equal(nmK.points[0], nm0.points[0]);
      assert.equal(nmK.points[998], nm0.points[998]);
      assert.notEqual(nmK.points[999].value, nm0.points[999].value);
    }

    assert.equal(uniqueOiPts.size, 1000, "64 fixed-price live updates retain only 1,000 unique OI point objects");
    assert.equal(uniqueNmPts.size, 1064, "64 live volume updates share 999 historical points + 65 tail revisions");

    // Continue up to 1,000 total updates with changing close price as well
    for (let k = 64; k < 1000; k++) {
      series.addTrade({
        time: T0 + 999 * MIN_5 + ((k + 1) % 250) * 100,
        price: 50_000 + (k + 1),
        qty: 1,
        isBuy: k % 2 === 0,
        source: "live",
        id: `live-625-b-${k}`,
      });
      const oiK = crossExchangeOpenInterestIndicatorDefinition.prepareData(
        makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625", { mode: "openInterestUsd", unit: "usd" }),
      );
      const nmK = newMoneyIndicatorDefinition.prepareData(
        makeCtx(newMoneyIndicatorDefinition, series, "nm-625"),
      );
      for (const p of oiK.points) uniqueOiPts.add(p);
      for (const p of nmK.points) uniqueNmPts.add(p);
      assert.equal(oiK.points[0], oi0.points[0]);
      assert.equal(oiK.points[998], oi0.points[998]);
      assert.equal(nmK.points[0], nm0.points[0]);
      assert.equal(nmK.points[998], nm0.points[998]);
    }

    // Instead of 1,000 * 1,000 = 1,000,000 objects, retained unique objects remain linear in update count
    assert.ok(uniqueOiPts.size < 2000, `expected <2000 unique OI points across 1000 updates, got ${uniqueOiPts.size}`);
    assert.ok(uniqueNmPts.size <= 2000, `expected <=2000 unique NM points across 1000 updates, got ${uniqueNmPts.size}`);

    // Parity against fresh uncached computation (fresh instance id + second series)
    const oiLatest = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625", { mode: "openInterestUsd", unit: "usd" }),
    );
    const oiRef = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625-fresh", { mode: "openInterestUsd", unit: "usd" }),
    );
    assert.deepEqual(oiLatest, oiRef);

    const nmLatest = newMoneyIndicatorDefinition.prepareData(
      makeCtx(newMoneyIndicatorDefinition, series, "nm-625"),
    );
    const nmRef = newMoneyIndicatorDefinition.prepareData(
      makeCtx(newMoneyIndicatorDefinition, series, "nm-625-fresh"),
    );
    assert.deepEqual(nmLatest, nmRef);

    // Multi-series isolation unaffected
    const isoOi = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, seriesIso, "oi-625", { mode: "openInterestUsd", unit: "usd" }),
    );
    assert.notEqual(isoOi.points[999].openInterestUsd, oiLatest.points[999].openInterestUsd);

    // Historical reassertOHLC invalidates and recomputes accurately
    series.reassertOHLC(T0 + 500 * MIN_5, 51_000, 51_100, 50_900, { preferIncomingClose: true, close: 51_000 });
    const oiAfterHist = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625", { mode: "openInterestUsd", unit: "usd" }),
    );
    const oiAfterHistRef = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625-hist-ref", { mode: "openInterestUsd", unit: "usd" }),
    );
    assert.deepEqual(oiAfterHist, oiAfterHistRef);
    assert.notEqual(oiAfterHist.points[500].openInterestUsd, oiLatest.points[500].openInterestUsd);

    // Replay asOfTime & OI change & venue selection parity
    oiStep = 5;
    const oiAfterResp = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625", {
        mode: "openInterestUsd",
        unit: "usd",
        exchanges: { binance: true, bybit: false, okx: true, hyperliquid: false },
      }, { asOfTime: T0 + 998 * MIN_5 }),
    );
    const oiAfterRespRef = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-625-replay-ref", {
        mode: "openInterestUsd",
        unit: "usd",
        exchanges: { binance: true, bybit: false, okx: true, hyperliquid: false },
      }, { asOfTime: T0 + 998 * MIN_5 }),
    );
    assert.deepEqual(oiAfterResp, oiAfterRespRef);
  });
});

test("#625 rework: X -> Y (tail close/volume change + metadata step) -> X never serves stale close or volume", () => {
  const series = makeSeries(1000);
  const resp = makeOiResp(1);

  withOi(() => resp, () => {
    const oiCtxX = () => makeCtx(
      crossExchangeOpenInterestIndicatorDefinition,
      series,
      "oi-xyx",
      { mode: "openInterestUsd", unit: "usd" },
      { range: [900, 1000] },
    );
    const oiCtxY = () => makeCtx(
      crossExchangeOpenInterestIndicatorDefinition,
      series,
      "oi-xyx",
      { mode: "openInterestUsd", unit: "usd" },
      { range: [0, 100] },
    );
    const nmCtxX = () => makeCtx(newMoneyIndicatorDefinition, series, "nm-xyx", {}, { range: [900, 1000] });
    const nmCtxY = () => makeCtx(newMoneyIndicatorDefinition, series, "nm-xyx", {}, { range: [0, 100] });

    // r1: Cache range X
    const oiX1 = crossExchangeOpenInterestIndicatorDefinition.prepareData(oiCtxX());
    const nmX1 = newMoneyIndicatorDefinition.prepareData(nmCtxX());

    // Scroll to range Y, mutate tail close & volume (r2), then advance metadata revision (r3) via setPricePrecision
    crossExchangeOpenInterestIndicatorDefinition.prepareData(oiCtxY());
    newMoneyIndicatorDefinition.prepareData(nmCtxY());
    series.addTrade({
      time: T0 + 999 * MIN_5 + 5_000,
      price: 50_100,
      qty: 80,
      isBuy: true,
      source: "live",
      id: "xyx-tail-trade",
    });
    series.setPricePrecision(2);

    // Return to range X: must reflect new close (50,100) and volume (100 + 80 = 180)
    const oiX2 = crossExchangeOpenInterestIndicatorDefinition.prepareData(oiCtxX());
    const nmX2 = newMoneyIndicatorDefinition.prepareData(nmCtxX());
    const oiRef = crossExchangeOpenInterestIndicatorDefinition.prepareData(
      makeCtx(crossExchangeOpenInterestIndicatorDefinition, series, "oi-xyx-ref", { mode: "openInterestUsd", unit: "usd" }, { range: [900, 1000] }),
    );
    const nmRef = newMoneyIndicatorDefinition.prepareData(
      makeCtx(newMoneyIndicatorDefinition, series, "nm-xyx-ref", {}, { range: [900, 1000] }),
    );

    assert.notEqual(oiX2.points.at(-1).openInterestUsd, oiX1.points.at(-1).openInterestUsd);
    assert.notEqual(nmX2.points.at(-1).volumeBase, nmX1.points.at(-1).volumeBase);
    assert.deepEqual(oiX2.points.at(-1), oiRef.points.at(-1));
    assert.deepEqual(nmX2.points.at(-1), nmRef.points.at(-1));
  });
});
