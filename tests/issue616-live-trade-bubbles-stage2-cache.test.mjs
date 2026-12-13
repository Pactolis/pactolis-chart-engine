import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { tradeBarBuilderKit } = await import("../dist/core/tradeBars/tradeBarBuilder.js");
const { View } = await import("../dist/core/engine/view.js");
const {
  configurePerformanceTelemetry,
  isPerformanceTelemetryEnabled,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} = await import("../dist/core/performanceTelemetry.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const {
  liveTradeBubblesIndicatorDefinition,
  pushLiveTradeEvents,
  clearLiveTradeEvents,
} = await import("../dist/features/indicators/builtins/liveTradeBubbles.js");

const MIN_MS = 60_000;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeBars(count, price = 50_050) {
  const bars = new Array(count);
  for (let i = 0; i < count; i++) {
    bars[i] = {
      startTime: T0 + i * MIN_MS,
      open: price,
      high: price + 60,
      low: price - 60,
      close: price,
      volume: 10,
      delta: 0,
      count: 2,
      hasRef: true,
      cellRevision: 1,
      cells: new Map(),
    };
  }
  return bars;
}

function makeView(barCount, minPrice = 49_950, maxPrice = 50_150) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 320 };
  view.colWidth = 800 / Math.max(1, barCount);
  view.offsetX = 0;
  view.priceTop = maxPrice;
  view.pricePerPx = (maxPrice - minPrice) / 320;
  return view;
}

function withBubblesSource(fn) {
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
    requestOpenInterestSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    subscribeLiveTradeEvents: () => () => {},
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

function makeCtx(series, view, id, overrides = {}) {
  const settings = {
    ...liveTradeBubblesIndicatorDefinition.defaultSettings(),
    thresholdMode: "fixed",
    minTradeNotionalUsd: 50_000,
    ...(overrides.settings ?? {}),
  };
  return {
    ctx: {},
    view,
    series,
    rect: view.area,
    range: [0, series.length],
    instance: { id, type: "live-trade-bubbles", visible: true, paneId: "main", order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: series.config.intervalMs },
    requestRefresh() {},
    ...(overrides.crosshair ? { crosshair: overrides.crosshair } : {}),
  };
}

for (const eventCount of [500, 5000]) {
  test(`#616: Live Trade Bubbles skips Stage 2 projection across 60 intra-bar trades (${eventCount} events)`, () => {
    clearLiveTradeEvents();
    const wasEnabled = isPerformanceTelemetryEnabled();
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: true });

    try {
      withBubblesSource(() => {
        const series = new FootprintSeries({ intervalMs: MIN_MS, priceStep: 1 });
        series.loadBars(makeBars(120, 50_050));

        const events = new Array(eventCount);
        for (let i = 0; i < eventCount; i++) {
          const price = 50_000 + (i % 100);
          events[i] = {
            id: `ev-${eventCount}-${i}`,
            kind: "trade",
            time: T0 + i * 1_400,
            price,
            qty: 2,
            notionalUsd: 100_000,
            side: i % 2 === 0 ? "buy" : "sell",
            venue: "binance",
          };
        }
        pushLiveTradeEvents("BINANCE_FUTURES:btcusdt", events);

        const view = makeView(120);
        let yOfPriceCalls = 0;
        const origYOfPrice = view.yOfPrice.bind(view);
        view.yOfPrice = (p) => {
          yOfPriceCalls++;
          return origYOfPrice(p);
        };

        const first = liveTradeBubblesIndicatorDefinition.prepareData(makeCtx(series, view, `ltb-${eventCount}`));
        assert.equal(first.status, "ok");
        assert.equal(yOfPriceCalls, eventCount);
        const structRevStart = series.structureRevision;

        const hitsBefore = snapshotPerformanceTelemetry().counters["liveTradeBubbles.stage2.hit"] ?? 0;
        const missesBefore = snapshotPerformanceTelemetry().counters["liveTradeBubbles.stage2.miss"] ?? 0;
        yOfPriceCalls = 0;

        for (let k = 0; k < 60; k++) {
          series.addTrade({
            time: T0 + 119 * MIN_MS + (k + 1) * 500,
            price: 50_050 + (k % 5),
            qty: 0.01,
            isBuy: k % 2 === 0,
            source: "live",
            id: `intra-616-${eventCount}-${k}`,
          });
          const next = liveTradeBubblesIndicatorDefinition.prepareData(makeCtx(series, view, `ltb-${eventCount}`));
          assert.strictEqual(next.meta.bubbles, first.meta.bubbles, "intra-bar trade must reuse cached bubble array");
        }

        const counters = snapshotPerformanceTelemetry().counters;
        assert.equal(series.structureRevision, structRevStart);
        assert.equal((counters["liveTradeBubbles.stage2.hit"] ?? 0) - hitsBefore, 60);
        assert.equal((counters["liveTradeBubbles.stage2.miss"] ?? 0) - missesBefore, 0);
        assert.equal(yOfPriceCalls, 0, "0 yOfPrice re-projections during 60 intra-bar volume updates");
      });
    } finally {
      clearLiveTradeEvents();
      configurePerformanceTelemetry({ enabled: wasEnabled });
      resetPerformanceTelemetry();
    }
  });
}

test("#616: invalidations (new bar, backfill, replaceRange, reset, trade bars, pan/zoom, threshold, events) match fresh parity and hover", () => {
  clearLiveTradeEvents();
  try {
    withBubblesSource(() => {
      const series = new FootprintSeries({ intervalMs: MIN_MS, priceStep: 1 });
      series.loadBars(makeBars(20, 50_050));

      pushLiveTradeEvents("BINANCE_FUTURES:btcusdt", [
        { id: "e1", kind: "trade", time: T0 + 2 * MIN_MS + 10_000, price: 50_040, qty: 2, notionalUsd: 100_000, side: "buy", venue: "binance" },
        { id: "e2", kind: "trade", time: T0 + 10 * MIN_MS + 20_000, price: 50_060, qty: 1.2, notionalUsd: 60_000, side: "sell", venue: "bybit" },
        { id: "e3", kind: "trade", time: T0 + 20 * MIN_MS + 10_000, price: 50_080, qty: 2, notionalUsd: 100_000, side: "buy", venue: "binance" },
      ]);

      const view = makeView(20);
      const id = "ltb-parity-616";
      const assertParity = (overrides = {}) => {
        const cur = liveTradeBubblesIndicatorDefinition.prepareData(makeCtx(series, view, id, overrides));
        const ref = liveTradeBubblesIndicatorDefinition.prepareData(makeCtx(series, view, `${id}-ref`, overrides));
        assert.deepEqual(cur, ref);
        return cur;
      };

      const p0 = assertParity();
      assert.ok(p0.meta.bubbles.length >= 2);
      const target = p0.meta.bubbles[0];
      assertParity({ crosshair: { x: target.x, y: target.y, visible: true } });

      // 1. Open new bar that captures event e3
      series.addTrade({
        time: T0 + 20 * MIN_MS + 1_000,
        price: 50_080,
        qty: 1,
        isBuy: true,
        source: "live",
        id: "new-bar-616",
      });
      const afterNewBar = assertParity();
      assert.notStrictEqual(afterNewBar.meta.bubbles, p0.meta.bubbles);

      // 2. Backfill older bar -> bar indices shift, must invalidate
      series.upsertBar({
        startTime: T0 - MIN_MS,
        open: 50_000,
        high: 50_020,
        low: 49_980,
        close: 50_000,
        volume: 5,
        delta: 0,
        count: 1,
        hasRef: true,
        cells: new Map(),
      });
      assertParity();

      // 3. replaceRange edits aligned history bar inside existing series
      series.replaceRange(T0, T0 + 2 * MIN_MS, [{
        startTime: T0,
        open: 50_040,
        high: 50_060,
        low: 50_020,
        close: 50_040,
        volume: 5,
        delta: 0,
        count: 1,
        hasRef: true,
        cells: new Map(),
      }]);
      assertParity();

      // 4. Price scale & pan change
      view.panX(15);
      view.panY(10);
      view.pricePerPx *= 1.1;
      assertParity();

      // 5. Threshold change & new live event
      assertParity({ settings: { minTradeNotionalUsd: 80_000 } });
      pushLiveTradeEvents("BINANCE_FUTURES:btcusdt", [
        { id: "e4", kind: "trade", time: T0 + 5 * MIN_MS + 5_000, price: 50_050, qty: 3, notionalUsd: 150_000, side: "buy", venue: "binance" },
      ]);
      assertParity();

      // 6. Trade bar mode + irregular trade-bar timestamps
      series.setTradeBarType({ kind: "tick", count: 2 }, tradeBarBuilderKit);
      series.loadTradeBars([
        {
          startTime: T0,
          open: 50_000,
          high: 50_100,
          low: 49_990,
          close: 50_050,
          volume: 4,
          delta: 2,
          count: 2,
          cells: new Map(),
          tradeBar: { openTime: T0, closeTime: T0 + 5 * MIN_MS, firstId: 1, lastId: 2, trades: 2 },
        },
        {
          startTime: T0 + 5 * MIN_MS,
          open: 50_050,
          high: 50_100,
          low: 50_000,
          close: 50_070,
          volume: 2,
          delta: 0,
          count: 2,
          cells: new Map(),
          tradeBar: { openTime: T0 + 5 * MIN_MS, closeTime: T0 + 12 * MIN_MS, firstId: 3, lastId: 4, trades: 2 },
        },
      ], "latest");
      assertParity();

      // Reset clears cleanly
      series.setTradeBarType(null);
      series.loadBars(makeBars(10, 50_050));
      assertParity();
    });
  } finally {
    clearLiveTradeEvents();
  }
});
