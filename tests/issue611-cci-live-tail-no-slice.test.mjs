import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { cciIndicatorDefinition } = await import("../dist/features/indicators/builtins/cci.js");
const { cci, seriesOhlcv } = await import("../dist/core/analysis/calc/ta.js");

const MIN_5 = 5 * 60_000;
const T0 = Date.UTC(2026, 2, 1, 0, 0, 0);

function makeSeries(bars) {
  const series = new FootprintSeries({ intervalMs: MIN_5, priceStep: 0.5 });
  series.loadBars(bars.map((b, i) => ({
    startTime: T0 + i * MIN_5,
    open: b.close,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: 100,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  })));
  return series;
}

function makeCtx(series, period, id = "cci-611") {
  const settings = { ...cciIndicatorDefinition.defaultSettings(), period };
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
    instance: { id, type: "cci", title: "CCI", visible: true, paneId: "p-cci", order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: MIN_5 },
    requestRefresh() {},
  };
}

function fullCciTail(series, period) {
  const out = cci(seriesOhlcv(series), period);
  return out[out.length - 1]?.value ?? null;
}

test("#611: live tail CCI updates perform zero typical-window slices across periods 1, 20, 100, 300 and match full computation", () => {
  for (const period of [1, 20, 100, 300]) {
    const barCount = Math.max(400, period + 30);
    const bars = Array.from({ length: barCount }, (_, i) => {
      const close = 100 + Math.sin(0.41 * i) + (i % 47);
      return { high: close + 1, low: close - 0.5, close };
    });
    const series = makeSeries(bars);
    const id = `cci-p${period}`;

    // Initial full build
    const initPrepared = cciIndicatorDefinition.prepareData(makeCtx(series, period, id));
    assert.equal(initPrepared.points.at(-1)?.value ?? null, fullCciTail(series, period));

    // Repeated live tail ticks while spying on Array.prototype.slice
    const origSlice = Array.prototype.slice;
    let numericSliceCount = 0;
    Array.prototype.slice = function (...args) {
      if (Array.isArray(this) && typeof this[0] === "number") {
        numericSliceCount += 1;
      }
      return origSlice.apply(this, args);
    };
    try {
      for (let k = 0; k < 25; k++) {
        series.addTrade({
          time: T0 + (barCount - 1) * MIN_5 + (k + 1) * 1000,
          price: 100 + Math.sin(k * 0.7) * 5,
          qty: 1,
          isBuy: k % 2 === 0,
          source: "live",
          id: `t-${period}-${k}`,
        });
        const nextPrepared = cciIndicatorDefinition.prepareData(makeCtx(series, period, id));
        const actualTail = nextPrepared.points.at(-1)?.value ?? null;
        const expectedTail = fullCciTail(series, period);
        assert.equal(actualTail, expectedTail, `bit-exact parity for period=${period} step=${k}`);
      }
    } finally {
      Array.prototype.slice = origSlice;
    }
    assert.equal(numericSliceCount, 0, `expected 0 window slice calls for period=${period}`);
  }
});

test("#611: incremental CCI matches full CCI on constant series, zero deviation (null), insufficient data, and period change", () => {
  // 1a. Constant series (all null) reports no-data cleanly without dividing by zero
  const constBars = Array.from({ length: 30 }, () => ({ high: 100, low: 100, close: 100 }));
  const constSeries = makeSeries(constBars);
  const c0 = cciIndicatorDefinition.prepareData(makeCtx(constSeries, 20, "cci-const"));
  assert.equal(c0.status, "no-data");
  assert.equal(fullCciTail(constSeries, 20), null);

  // 1b. Varying history followed by 20-bar flat window -> tail CCI is null while status stays "ok"
  const flatTailBars = [
    ...Array.from({ length: 25 }, (_, i) => ({ high: 102 + (i % 5), low: 98 + (i % 5), close: 100 + (i % 5) })),
    ...Array.from({ length: 20 }, () => ({ high: 100, low: 100, close: 100 })),
  ];
  const flatTailSeries = makeSeries(flatTailBars);
  const ft0 = cciIndicatorDefinition.prepareData(makeCtx(flatTailSeries, 20, "cci-flat-tail"));
  assert.equal(ft0.status, "ok");
  assert.equal(ft0.points.at(-1)?.value, null);
  flatTailSeries.addTrade({ time: T0 + 44 * MIN_5 + 500, price: 100, qty: 1, isBuy: true, source: "live", id: "ft-1" });
  const ft1 = cciIndicatorDefinition.prepareData(makeCtx(flatTailSeries, 20, "cci-flat-tail"));
  assert.equal(ft1.points.at(-1)?.value, null);
  assert.equal(fullCciTail(flatTailSeries, 20), null);

  // 2. Insufficient data (< period) -> no-data / null
  const shortBars = Array.from({ length: 10 }, (_, i) => ({ high: 101 + i, low: 99 + i, close: 100 + i }));
  const shortSeries = makeSeries(shortBars);
  cciIndicatorDefinition.prepareData(makeCtx(shortSeries, 20, "cci-short"));
  shortSeries.addTrade({ time: T0 + 9 * MIN_5 + 500, price: 115, qty: 1, isBuy: true, source: "live", id: "s-1" });
  const shortAfter = cciIndicatorDefinition.prepareData(makeCtx(shortSeries, 20, "cci-short"));
  assert.equal(shortAfter.status, "no-data");
  assert.equal(fullCciTail(shortSeries, 20), null);

  // 3. Period change triggers fresh calculation matching full CCI
  const varBars = Array.from({ length: 60 }, (_, i) => {
    const close = 100 + (i % 6);
    return { high: close + 2 + (i % 3), low: close - 2 - (i % 2), close };
  });
  const varSeries = makeSeries(varBars);
  cciIndicatorDefinition.prepareData(makeCtx(varSeries, 14, "cci-switch"));
  const switched = cciIndicatorDefinition.prepareData(makeCtx(varSeries, 28, "cci-switch"));
  assert.equal(switched.points.at(-1)?.value, fullCciTail(varSeries, 28));
});

test("#611 rework: fractional CCI period (e.g. 20.5) on live tail matches full cci() without returning null", () => {
  const barCount = 50;
  const bars = Array.from({ length: barCount }, (_, i) => {
    const close = 100 + Math.sin(i * 0.35) * 4;
    return { high: close + 2, low: close - 2, close };
  });
  const series = makeSeries(bars);
  const period = 20.5;
  const initial = cciIndicatorDefinition.prepareData(makeCtx(series, period, "cci-fractional"));
  assert.equal(initial.points.at(-1)?.value, fullCciTail(series, period));
  assert.ok(Number.isFinite(initial.points.at(-1)?.value));

  for (let k = 0; k < 5; k++) {
    series.addTrade({
      time: T0 + (barCount - 1) * MIN_5 + (k + 1) * 1000,
      price: 103 + k * 0.5,
      qty: 1,
      isBuy: k % 2 === 0,
      source: "live",
      id: `frac-${k}`,
    });
    const updated = cciIndicatorDefinition.prepareData(makeCtx(series, period, "cci-fractional"));
    const actual = updated.points.at(-1)?.value ?? null;
    const expected = fullCciTail(series, period);
    assert.ok(Number.isFinite(actual), `expected finite CCI for fractional period step=${k}, got ${actual}`);
    assert.equal(actual, expected);
  }
});
