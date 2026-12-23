import test from "node:test";
import assert from "node:assert/strict";
import { assertPriceStep, isValidPriceStep, neighbourBin, quantizeToStep } from "../dist/core/priceStep.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { dedupeAndAggregateFootprintBars } from "../dist/core/model/aggregateFootprintBars.js";
import { DataContractError } from "../dist/core/dataContracts.js";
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

function makeBar(startTime, cells = new Map()) {
  return {
    startTime,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 10,
    delta: 2,
    count: 5,
    cells,
    hasRef: false,
  };
}

test("CE#684: loaded cells are normalized onto cfg.priceStep grid and reject non-finite priceBin", () => {
  const start = 1_700_000_040_000;
  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  const offGrid = new Map([
    [100.3, { priceBin: 100.3, buyVol: 2, sellVol: 1, count: 3 }],
    [100.7, { priceBin: 100.7, buyVol: 4, sellVol: 5, count: 2 }],
  ]);
  series.loadBars([makeBar(start, offGrid)]);
  const loaded = series.at(0);
  assert.ok(loaded);
  assert.deepEqual([...loaded.cells.keys()], [100]);
  const cell = loaded.cells.get(100);
  assert.equal(cell.buyVol, 6);
  assert.equal(cell.sellVol, 6);
  assert.equal(cell.count, 5);

  const invalid = new Map([[Number.NaN, { priceBin: Number.NaN, buyVol: 1, sellVol: 0 }]]);
  assert.throws(
    () => series.upsertBars([makeBar(start + INTERVAL, invalid)]),
    (err) => err instanceof DataContractError && err.code === "INVALID_CELL_PRICE_BIN",
  );
});

test("CE#695: loadBars and upsertBars are atomic when a later bar fails validation", () => {
  const start = 1_700_000_040_000;
  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  series.loadBars([makeBar(start)]);
  const revBefore = series.revision;

  const badBar = { ...makeBar(start + 2 * INTERVAL), high: 90, low: 110 };
  assert.throws(() => series.loadBars([makeBar(start + INTERVAL), badBar]), DataContractError);
  assert.equal(series.length, 1);
  assert.equal(series.at(0).startTime, start);
  assert.equal(series.revision, revBefore);

  assert.throws(() => series.upsertBars([makeBar(start + INTERVAL), badBar]), DataContractError);
  assert.equal(series.length, 1);
  assert.equal(series.at(0).startTime, start);
  assert.equal(series.revision, revBefore);
});

test("CE#696: dedupeAndAggregateFootprintBars prefers newer updatedAt then better completeness", () => {
  const start = 1_700_000_040_000;
  const newer = { ...makeBar(start), volume: 99, updatedAt: 2000 };
  const older = { ...makeBar(start), volume: 11, updatedAt: 1000 };
  assert.equal(dedupeAndAggregateFootprintBars([newer, older], INTERVAL)[0].volume, 99);
  assert.equal(dedupeAndAggregateFootprintBars([older, newer], INTERVAL)[0].volume, 99);

  const completeBar = { ...makeBar(start), volume: 50, completeness: "complete" };
  const partialBar = { ...makeBar(start), volume: 5, completeness: "partial" };
  assert.equal(dedupeAndAggregateFootprintBars([completeBar, partialBar], INTERVAL)[0].volume, 50);
  assert.equal(dedupeAndAggregateFootprintBars([partialBar, completeBar], INTERVAL)[0].volume, 50);
});

test("CE#687: quantizeToStep preserves neighbourBin distinctness at high safe ticks and rejects overflow", () => {
  const step = 0.01;
  const value = 2e13; // tick = 2e15 (above MAX_EXACT_UNITS, below MAX_SAFE_INTEGER)
  const bin = quantizeToStep(value, step);
  assert.notEqual(neighbourBin(bin, step, 1), bin);
  assert.notEqual(neighbourBin(bin, step, -1), bin);
  assert.throws(() => quantizeToStep(1e18, step), RangeError);
  assert.throws(() => quantizeToStep(100, 0), RangeError);
});
