// #745: the chart prepares indicators before its first candles arrive, so every built-in
// has to accept an empty series.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { listIndicatorDefinitions, listTradeBarIndicatorDefinitions, preloadIndicatorDefinition } = await import("../dist/features/indicators/registry.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import("../dist/features/indicators/indicatorDataSource.js");

const idleSource = {
  requestLiquidationSeries: () => ({ status: "idle" }),
  requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
  requestFuturesPositioningSeries: () => ({ status: "idle" }),
  fetchOptionsGexSurface: () => new Promise(() => {}),
};

// Test files share one process: put back whatever source another file configured.
function useIdleSource(t) {
  let previous = null;
  try { previous = indicatorDataSource(); } catch { /* not configured yet */ }
  configureIndicatorDataSource(idleSource);
  t.after(() => { if (previous !== null) configureIndicatorDataSource(previous); });
}

const MIN = 60_000;
const chart = { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: MIN };

for (const { type } of [...listIndicatorDefinitions(), ...listTradeBarIndicatorDefinitions()]) {
  test(`${type}: preparing an empty series does not throw`, async (t) => {
    useIdleSource(t);
    const definition = await preloadIndicatorDefinition(type);
    const settings = definition.defaultSettings();
    const series = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
    const context = {
      ctx: {}, view: { area: { left: 0, top: 0, width: 800, height: 400 }, indexOfX: () => 0, xOfIndex: () => 0, colWidth: 6 },
      series, rect: { top: 0, height: 100 }, range: [0, 0], chart, settings, requestRefresh() {},
      instance: { id: `empty-${type}`, type, title: type, visible: true, paneId: "p", order: 0, settings },
    };
    const prepared = definition.prepareData?.(context);
    assert.notEqual(prepared?.status, "ok");
    if (type === "dmi") assert.equal(prepared.status, "no-data");
  });
}
