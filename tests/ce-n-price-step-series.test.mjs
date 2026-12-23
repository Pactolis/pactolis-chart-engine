import test from "node:test";
import assert from "node:assert/strict";
import { assertPriceStep, assertSafeQuantizeRange, isValidPriceStep, neighbourBin, quantizeToStep } from "../dist/core/priceStep.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { dedupeAndAggregateFootprintBars } from "../dist/core/model/aggregateFootprintBars.js";
import { calculateTpoProfile } from "../dist/core/analysis/tpoProfile.js";
import { calculateOrderFlowProfile } from "../dist/core/analysis/orderFlowProfile.js";
import { clampValueAreaPercent } from "../dist/core/analysis/valueArea.js";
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
  assert.throws(() => neighbourBin(1e18, step, 1), RangeError);
  assert.throws(() => assertSafeQuantizeRange(1e18, step), RangeError);
  assert.throws(() => assertSafeQuantizeRange(100, 0), RangeError);
});

test("CE#688: TPO and order-flow profiles share identical valueAreaPercent clamping", () => {
  assert.equal(clampValueAreaPercent(0.3), 0.3);
  assert.equal(clampValueAreaPercent(0), 0.01);
  assert.equal(clampValueAreaPercent(1.5), 0.99);
  assert.equal(clampValueAreaPercent(Number.NaN), 0.7);
  assert.equal(clampValueAreaPercent(undefined), 0.7);

  const start = 1_700_000_040_000;
  // 5 equal bins at 100..104 so 30% VA stays strictly narrower than 50% VA.
  const cells = new Map([
    [100, { priceBin: 100, buyVol: 1, sellVol: 1 }],
    [101, { priceBin: 101, buyVol: 1, sellVol: 1 }],
    [102, { priceBin: 102, buyVol: 2, sellVol: 2 }],
    [103, { priceBin: 103, buyVol: 1, sellVol: 1 }],
    [104, { priceBin: 104, buyVol: 1, sellVol: 1 }],
  ]);
  const bar = { ...makeBar(start, cells), low: 100, high: 104, volume: 12 };
  const tpo30 = calculateTpoProfile([bar], 1, 0.3);
  const tpo50 = calculateTpoProfile([bar], 1, 0.5);
  assert.ok(tpo30.vah !== null && tpo30.val !== null && tpo50.vah !== null && tpo50.val !== null);
  assert.ok(tpo30.vah - tpo30.val < tpo50.vah - tpo50.val);

  const of30 = calculateOrderFlowProfile([bar], { priceStep: 1, valueAreaPercent: 0.3 });
  assert.equal(of30.vah, 102);
  assert.equal(of30.val, 102);
});
