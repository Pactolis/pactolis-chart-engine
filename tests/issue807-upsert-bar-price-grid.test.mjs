import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { computeBarImbalances } from "../dist/core/render/footprintRenderer.js";

// CE#807: `upsertBar` puts cells on the series' price grid like `loadBars`, `upsertBars` and `replaceRange` do.
const MARKET = "BINANCE_FUTURES:xrpusdt";
const START = 1_796_366_700_000;
const MINUTE = 60_000;
const cell = (priceBin, buyVol, sellVol) => [priceBin, { priceBin, buyVol, sellVol, buyCount: 1, sellCount: 1, count: 2 }];

function bar(cells) {
  const list = cells.map(([, item]) => item);
  const buy = list.reduce((sum, item) => sum + item.buyVol, 0);
  const sell = list.reduce((sum, item) => sum + item.sellVol, 0);
  return {
    startTime: START, open: 0.2, high: 0.5, low: 0.1, close: 0.3, volume: buy + sell, delta: buy - sell, count: list.length * 2,
    cells: new Map(cells), hasRef: true, completeness: "partial", sources: ["live"],
  };
}

// 0.1 + 0.2 in floating point, a price between two steps, and the same step written plainly.
const NOISY = [cell(0.1 + 0.2, 1, 2), cell(0.3, 4, 1), cell(0.34, 2, 2), cell(0.4, 1, 3), cell(0.2, 1, 1)];

test("CE#807 float noise and prices between steps join the cell of their step", () => {
  const series = new FootprintSeries({ priceStep: 0.1, intervalMs: MINUTE });
  series.upsertBar(bar(NOISY));
  const bulk = new FootprintSeries({ priceStep: 0.1, intervalMs: MINUTE });
  bulk.upsertBars([bar(NOISY)]);
  const { cells } = series.at(0);
  assert.deepEqual([...cells.keys()].sort(), [0.2, 0.3, 0.4]);
  assert.deepEqual(cells.get(0.3), { priceBin: 0.3, buyVol: 7, sellVol: 5, buyCount: 3, sellCount: 3, count: 6 });
  assert.deepEqual(cells, bulk.at(0).cells, "one bar and a batch give the same cells");
});

test("CE#807 a live trade at that price adds to the cell, and POC and diagonal imbalances agree", () => {
  const series = new FootprintSeries({ priceStep: 0.1, intervalMs: MINUTE });
  series.upsertBar(bar(NOISY));
  series.addTrade({ id: "1", time: START + 30_000, price: 0.3, qty: 5, isBuy: true, market: MARKET, source: "live" });
  const live = series.at(0);
  assert.equal(live.cells.size, 3);
  assert.equal(live.cells.get(0.3).buyVol, 12);

  // The same volumes loaded on the grid from the start.
  const expected = new FootprintSeries({ priceStep: 0.1, intervalMs: MINUTE });
  expected.loadBars([bar([cell(0.2, 1, 1), cell(0.3, 12, 5), cell(0.4, 1, 3)])]);
  const facts = (item) => {
    const { cells, buyImb, sellImb } = computeBarImbalances(item, 0.1);
    const poc = [...cells].sort((a, b) => b.buyVol + b.sellVol - a.buyVol - a.sellVol)[0].priceBin;
    return { poc, rows: cells.map((entry, index) => [entry.priceBin, entry.buyVol, entry.sellVol, buyImb[index], sellImb[index]]) };
  };
  assert.deepEqual(facts(live), facts(expected.at(0)));
  assert.equal(facts(live).poc, 0.3);
});

test("CE#807 cells that already sit on the grid are kept as they are", () => {
  // Real 15m BTCUSDT cells from the live history endpoint (see the fixture's `source`).
  const { bars15m, priceStep } = JSON.parse(readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"));
  const series = new FootprintSeries({ priceStep, intervalMs: 900_000 });
  for (const raw of bars15m) {
    const cells = new Map(raw.cells.map((item) => [item.priceBin, { ...item }]));
    const before = structuredClone(cells);
    series.upsertBar({ startTime: raw.t, open: raw.o, high: raw.h, low: raw.l, close: raw.c, volume: raw.v, delta: raw.d, count: raw.n, cells, hasRef: true });
    assert.equal(series.at(series.length - 1).cells, cells, "no copy is made");
    assert.deepEqual(cells, before);
  }
  assert.equal(series.length, bars15m.length);
});
