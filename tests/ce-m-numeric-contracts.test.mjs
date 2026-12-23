import test from "node:test";
import assert from "node:assert/strict";
import { createLiquidationModel } from "../dist/core/analysis/liquidationModel.js";
import { aggregatePeriodCandles } from "../dist/core/analysis/periods.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TimeScaleModel } from "../dist/core/model/timeScale.js";
import { DAY_MS, MONTH_TOKEN_MS, WEEK_MS, projectBarOffset, projectBarTime } from "../dist/core/time.js";
import { formatBarType, parseBarType } from "../dist/core/tradeBars/barType.js";
import { formatBookProfileValue } from "../dist/features/orderbook/bookProfile.js";

const closeTo = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `${actual} != ${expected}`);

function bar(startTime, close = 100) {
  return {
    startTime, open: close, high: close + 1, low: close - 1, close, volume: 1, delta: 0, count: 1,
    cells: new Map(), hasRef: true, completeness: "complete", sources: ["history"],
  };
}

test("CE#682: a snapshot without a seam gives the same amounts and book as one with it", () => {
  const price = 80_000;
  const state = (seam) => ({
    schemaVersion: 1, modelVersion: 1, symbol: "BTCUSDT", asOf: 0, lastOi: 1_000,
    params: { lev: [10, 25], lw: [0.5, 0.5], mmr: 0.005, bw: 0.01, p0: 60_000, nbk: 60 },
    longb: Array.from({ length: 60 }, (_, i) => (i < 25 ? 8_000_000 : 0)),
    shortb: Array.from({ length: 60 }, (_, i) => (i > 35 ? 4_000_000 : 0)),
    v1: { passed: true, tested: true, fallingBp: 0, risingBp: 0, bestPlaceboBp: 0, days: 0 },
    seam,
  });
  const candle = (t, l, h, c, oi) => ({ t, l, h, c, v: 10, tb: 6, oi });
  const withSeam = createLiquidationModel(state([candle(0, price, price, price, 1_000)]));
  const without = createLiquidationModel(state([]));

  const total = (model) => { const book = model.book(); return [...book.longUsd, ...book.shortUsd].reduce((a, b) => a + b, 0); };
  closeTo(total(without), total(withSeam));

  for (const next of [
    candle(300_000, 74_000, 80_500, price, 990),
    candle(600_000, 78_000, 81_000, 80_500, 1_010),
    candle(900_000, 79_000, 80_600, 80_100, 900),
  ]) {
    const expected = withSeam.step(next);
    const actual = without.step(next);
    closeTo(actual.liqL, expected.liqL);
    closeTo(actual.liqS, expected.liqS);
    closeTo(total(without), total(withSeam));
  }
});

test("CE#682: liquidated amounts are in the base asset", () => {
  const model = createLiquidationModel({
    schemaVersion: 1, modelVersion: 1, symbol: "BTCUSDT", asOf: 0, lastOi: 1_000,
    params: { lev: [10], lw: [1], mmr: 0.005, bw: 0.01, p0: 100, nbk: 1 },
    longb: [5_000], shortb: [0],
    v1: { passed: true, tested: true, fallingBp: 0, risingBp: 0, bestPlaceboBp: 0, days: 0 },
    seam: [],
  });
  closeTo(model.step({ t: 0, h: 100, l: 100, c: 100, v: 1, tb: 0.5, oi: 1_000 }).liqL, 50);
});

test("CE#683: coarse source bars never complete a finer period", () => {
  const monday = Date.UTC(2026, 5, 1);
  const weekly = [bar(monday), bar(monday + WEEK_MS), bar(monday + 2 * WEEK_MS)];
  const now = monday + 60 * DAY_MS;
  assert.deepEqual(aggregatePeriodCandles(weekly, "daily", now, WEEK_MS).map((c) => c.complete), [false, false, false]);
  assert.deepEqual(aggregatePeriodCandles(weekly, "daily", now).map((c) => c.complete), [false, false, false]);
  assert.deepEqual(aggregatePeriodCandles(weekly, "weekly", now, WEEK_MS).map((c) => c.complete), [true, true, true]);
  // June 2026 starts on a Monday; its fifth week ends in July.
  const june = Array.from({ length: 5 }, (_, i) => bar(monday + i * WEEK_MS));
  assert.equal(aggregatePeriodCandles(june, "monthly", now, WEEK_MS)[0].complete, false);
  const days = Array.from({ length: 3 }, (_, i) => bar(monday + i * DAY_MS));
  assert.deepEqual(aggregatePeriodCandles(days, "daily", now).map((c) => c.complete), [true, true, true]);
});

test("CE#686: monthly series and time scale project the same calendar months", () => {
  for (const months of [1, 3]) {
    const intervalMs = months * MONTH_TOKEN_MS;
    const starts = [0, 1, 2].map((i) => Date.UTC(2026, i * months, 1));
    const series = new FootprintSeries({ intervalMs, priceStep: 1 });
    series.loadBars(starts.map((start) => bar(start)));
    const scale = TimeScaleModel.fromSeries(series);
    for (let index = -14; index <= 16; index++) {
      const time = series.timeOfIndex(index);
      assert.equal(time, Date.UTC(2026, index * months, 1));
      assert.equal(time, scale.timeAtIndex(index));
      closeTo(series.indexOfTime(time), index);
    }
    const middle = series.timeOfIndex(5.5);
    assert.ok(middle > series.timeOfIndex(5) && middle < series.timeOfIndex(6));
    closeTo(series.indexOfTime(middle), 5.5);
    closeTo(series.indexOfTime(series.timeOfIndex(-3.25)), -3.25);
  }
  assert.equal(projectBarTime(0, 2.5, 60_000), 150_000);
  assert.equal(projectBarOffset(0, 150_000, 60_000), 2.5);
});

test("CE#689: every bar amount survives a format and parse round trip", () => {
  const amounts = [1e-7, 1.5e-7, 5e-324, 1e21, 1.2345e25, Number.MAX_VALUE, 0.1, 100, 12.5];
  for (let exponent = -30; exponent <= 30; exponent++) amounts.push(Number(`1.2345678e${exponent}`));
  for (const kind of ["volume", "range"]) {
    for (const amount of amounts) {
      assert.deepEqual(parseBarType(formatBarType({ kind, amount })), { ok: true, barType: { kind, amount } });
    }
  }
  assert.equal(formatBarType({ kind: "volume", amount: 1e-7 }), "volume:0.0000001");
  assert.equal(formatBarType({ kind: "volume", amount: 1e21 }), "volume:1000000000000000000000");
});

test("CE#670: book profile labels keep whole-number zeros", () => {
  const cases = [[250, "250"], [100, "100"], [10, "10"], [1_000, "1K"], [10_000, "10K"], [100_500, "100.5K"], [1_250_000, "1.25M"], [10_000_000, "10M"], [2.5, "2.5"], [0.1, "0.1"], [0, "0"], [-250, "-250"]];
  for (const [value, text] of cases) assert.equal(formatBookProfileValue(value, "base"), text);
});

test("CE#682: wiping a side after a decay reports only what was left of it", () => {
  const model = createLiquidationModel({
    schemaVersion: 1, modelVersion: 1, symbol: "BTCUSDT", asOf: 0, lastOi: 1_000,
    params: { lev: [10], lw: [1], mmr: 0.005, bw: 0.01, p0: 90, nbk: 1 },
    longb: [100], shortb: [0],
    v1: { passed: true, tested: true, fallingBp: 0, risingBp: 0, bestPlaceboBp: 0, days: 0 },
    seam: [{ t: 0, h: 100, l: 100, c: 100, v: 1, tb: 0, oi: 1_000 }],
  });
  // All of the 0.5 decrease in open interest comes from the long side.
  model.step({ t: 300_000, h: 100, l: 100, c: 100, v: 1, tb: 0, oi: 999.5 });
  closeTo(model.step({ t: 600_000, h: 100, l: 80, c: 80, v: 1, tb: 0, oi: 999.5 }).liqL, 0.5);
});
