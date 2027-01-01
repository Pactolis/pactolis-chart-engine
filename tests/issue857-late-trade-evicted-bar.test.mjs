// CE #857: a trade that reaches a bar whose cells were dropped for memory. The bar stays "without
// cells" until they are read back, and the trade is then in them once, whatever the answer holds.
// Bars: real 15m BTCUSDT footprint bars of the /history endpoint (tests/fixtures/issue473-btc-real-bars.json).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { LATE_CELL_TRADE_CAP } from "../dist/core/model/lateCellTrades.js";
import { HistoryLoadCoordinator } from "../dist/features/chart/pipeline/historyLoad.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const { market: MARKET, priceStep, bars15m } = JSON.parse(
  readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"),
);
const M15 = 900_000;
const START = bars15m[0].t;

const realBars = () => bars15m.map((bar) => ({
  startTime: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v, delta: bar.d, count: bar.n,
  cells: new Map(bar.cells.map((cell) => [cell.priceBin, { ...cell }])),
  hasRef: true, completeness: "complete", sources: ["history"],
}));

/** A buy of the first bar: at the price of its busiest cell, 2.5 BTC. */
const busiest = bars15m[0].cells.reduce((a, b) => (b.buyVol > a.buyVol ? b : a));
const trade = (fields = {}) => ({
  id: "500", time: START + M15 - 1_000, price: busiest.priceBin, qty: 2.5, isBuy: true, market: MARKET, source: "live", ...fields,
});

/** The real first bar as it was before `trades` happened. */
function without(bar, ...trades) {
  const cells = new Map([...bar.cells].map(([price, cell]) => [price, { ...cell }]));
  let { volume, delta, count } = bar;
  for (const { price, qty } of trades) {
    const cell = cells.get(price);
    cell.buyVol -= qty;
    volume -= qty;
    delta -= qty;
    count -= 1;
  }
  return { ...bar, cells, volume, delta, count };
}

const cellVolume = (bar) => [...bar.cells.values()].reduce((sum, cell) => sum + cell.buyVol + cell.sellVol, 0);
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: ${actual}, expected ${expected}`);

/** A series whose first bar lacks `trades` and has lost its cells, and a loader answering with `answer`. */
function evictedChart(t, { answer, watermark, trades = [trade()], late = trades }) {
  const bars = realBars();
  const series = new FootprintSeries({ intervalMs: M15, priceStep, referenceMarket: MARKET });
  series.loadBars([without(bars[0], ...trades), ...bars.slice(1)]);
  series.setMaxFootprintCells(series.totalFootprintCells - 1);
  assert.equal(series.evictFootprintCellsToBudget(undefined, undefined, { protectedTailBars: 1 }), 1);
  assert.equal(series.isBarCellsEvicted(START), true);
  series.setMaxFootprintCells(Infinity);
  for (const item of late) series.addTrade(item);

  useFakeChartDataSource(t, {
    history: () => ({
      bars: [answer(realBars()[0])],
      meta: watermark === undefined
        ? { schemaVersion: 2, generatedAt: 0 }
        : { schemaVersion: 2, generatedAt: 0, footprintCoverage: { status: "complete", projectionThroughId: watermark } },
    }),
  });
  const loader = new HistoryLoadCoordinator({
    isDisposed: () => false, getMarket: () => MARKET, getIntervalMs: () => M15, getGeneration: () => 1,
    getSessionWindows: () => null, getTradeBarType: () => null, emitUpdate: () => {}, onMeta: () => {}, onError: () => {},
  }, series);
  t.after(() => loader.dispose());
  return { series, loader, bar: () => series.get(START), restore: () => loader.restoreEvictedCells(START, START) };
}

test("CE #857: a late trade leaves an evicted bar evicted and without cells", (t) => {
  const { series, bar } = evictedChart(t, { answer: (real) => real });
  near(bar().volume, bars15m[0].v, "the candle counts the trade");
  assert.equal(series.isBarCellsEvicted(START), true, "one trade does not bring the cells back");
  assert.equal(bar().cells.size, 0, "a single cell would read as the bar's whole footprint");
  assert.deepEqual(series.evictedCellRangesIn(START, START), [{ from: START, to: START }]);
});

const answers = {
  "holds the trade": (real) => real,
  "does not hold it yet": (real) => without(real, trade()),
};
for (const [name, answer] of Object.entries(answers)) {
  for (const watermark of [undefined, name === "holds the trade" ? "500" : "499"]) {
    test(`CE #857: restored cells add up to the bar when the answer ${name} (${watermark ? "watermark" : "no watermark"})`, async (t) => {
      const { series, bar, restore } = evictedChart(t, { answer, watermark });
      assert.equal(await restore(), true);
      assert.equal(series.isBarCellsEvicted(START), false);
      near(bar().volume, bars15m[0].v, "volume");
      near(cellVolume(bar()), bar().volume, "cells");
      near(bar().cells.get(busiest.priceBin).buyVol, busiest.buyVol, "the trade's own cell");
      assert.equal(series.totalFootprintCells, series.listReadonly().reduce((sum, item) => sum + item.cells.size, 0));
      series.addTrade(trade());
      near(cellVolume(bar()), bar().volume, "a repeat of the trade changes nothing");
    });
  }
}

test("CE #857: an answer that holds only the older of two late trades gets the newer one", async (t) => {
  const trades = [trade(), trade({ id: "501", qty: 1.25 })];
  for (const watermark of [undefined, "500"]) {
    // The newer trade came first: the answer goes by trade order, not by arrival.
    const { bar, restore } = evictedChart(t, { answer: (real) => without(real, trades[1]), watermark, trades, late: [...trades].reverse() });
    assert.equal(await restore(), true);
    near(bar().volume, bars15m[0].v, "volume");
    near(cellVolume(bar()), bar().volume, `cells with watermark ${watermark}`);
  }
});

test("CE #857: an answer whose cells never matched its candle does not get the trade twice", async (t) => {
  // The endpoint marks such bars as mismatched: here 7 BTC of the candle are not in the cells.
  const short = (real) => ({ ...real, volume: real.volume + 7 });
  for (const [held, expected] of [[(real) => short(real), bars15m[0].v], [(real) => short(without(real, trade())), bars15m[0].v]]) {
    const { series, bar, restore } = evictedChart(t, { answer: held, late: [] });
    series.reassertOHLC(START, bars15m[0].o, bars15m[0].h, bars15m[0].l);
    bar().volume += 7;
    series.addTrade(trade());
    assert.equal(await restore(), true);
    near(cellVolume(bar()), expected, "cells");
  }
});

test("CE #857: a trade that arrives after the restore that brought it is counted once", async (t) => {
  for (const watermark of [undefined, "500"]) {
    const { series, bar, restore } = evictedChart(t, { answer: (real) => real, watermark, late: [] });
    assert.equal(await restore(), true);
    near(cellVolume(bar()), bars15m[0].v, "the answer is one trade ahead of the chart");
    series.addTrade(trade());
    near(bar().volume, bars15m[0].v, "volume");
    near(cellVolume(bar()), bar().volume, `cells with watermark ${watermark}`);
    series.addTrade(trade({ id: "502", qty: 0.5 }));
    near(bar().volume, bars15m[0].v + 0.5, "a newer trade still counts");
    near(cellVolume(bar()), bar().volume, "in the cells, too");
  }
});

test("CE #857: a late liquidation comes back with the cells", async (t) => {
  const liquidation = trade({ id: undefined, qty: 3, isBuy: false, liquidation: true });
  const { series, bar, restore } = evictedChart(t, { answer: (real) => real, watermark: "500", trades: [], late: [] });
  series.addTrades([liquidation], { dedupe: false });
  assert.equal(series.isBarCellsEvicted(START), true);
  assert.equal(await restore(), true);
  assert.equal(bar().liquidationSellVol, 3);
  assert.equal(bar().cells.get(busiest.priceBin).liquidationSellVol, 3);
  near(cellVolume(bar()), bars15m[0].v, "a liquidation is no volume");
});

test("CE #857: replay gets the late trade with its own cells, and the series keeps waiting", async (t) => {
  const { series, loader } = evictedChart(t, { answer: answers["does not hold it yet"], watermark: "499" });
  let given = null;
  assert.equal(await loader.restoreEvictedCellsInto((bars) => { given = bars; }), true);
  near(cellVolume(given[0]), bars15m[0].v, "cells for replay");
  assert.equal(series.isBarCellsEvicted(START), true);
});

test("CE #857: the trades kept for evicted bars are bounded", (t) => {
  const late = Array.from({ length: LATE_CELL_TRADE_CAP + 5 }, (_, i) => trade({ id: String(1_000 + i), qty: 0.001 }));
  const { series } = evictedChart(t, { answer: (real) => real, trades: [], late });
  assert.equal(series.lateCellTradeCount, LATE_CELL_TRADE_CAP);
  series.clear();
  assert.equal(series.lateCellTradeCount, 0);
});
