import test from "node:test";
import assert from "node:assert/strict";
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
