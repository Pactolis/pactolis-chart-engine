import test from "node:test";
import assert from "node:assert/strict";
import { assertPriceStep, isValidPriceStep } from "../dist/core/priceStep.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TradeBarBuilder } from "../dist/core/tradeBars/tradeBarBuilder.js";

const INTERVAL = 60_000;

test("CE#685: priceStep validation rejects non-finite and non-positive values consistently", () => {
  for (const ok of [0.0001, 0.05, 1, 50]) {
    assert.equal(isValidPriceStep(ok), true);
    assert.equal(assertPriceStep(ok), ok);
  }
  for (const bad of [0, -0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(isValidPriceStep(bad), false);
    assert.throws(() => assertPriceStep(bad), RangeError);
    assert.throws(() => new FootprintSeries({ intervalMs: INTERVAL, priceStep: bad }), RangeError);
    assert.throws(() => new TradeBarBuilder({ kind: "tick", count: 10 }, bad), RangeError);
    const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
    assert.throws(() => series.setPriceStep(bad), RangeError);
    assert.equal(series.config.priceStep, 1);
  }
});
