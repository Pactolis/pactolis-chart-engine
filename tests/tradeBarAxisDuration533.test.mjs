// CE #533: the index-based time axis and the bar-duration panel on tick, volume and
// range bars. Bars come from a fixed trade sequence, so every expected value is known.
import test from "node:test";
import assert from "node:assert/strict";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TimeScaleModel } from "../dist/core/model/timeScale.js";
import { DEFAULT_TIME_SCALE_OPTIONS } from "../dist/core/model/timeScaleOptions.js";
import { crosshairTimeLabel } from "../dist/core/render/timeAxisRenderer.js";
import { tzDateTimeHud } from "../dist/core/tzFormat.js";
import { barDurationIndicatorDefinition, readBarDurationSummary } from "../dist/features/indicators/builtins/barDuration.js";
import {
  listIndicatorDefinitions,
  listTradeBarIndicatorDefinitions,
  preloadIndicatorDefinition,
} from "../dist/features/indicators/registry.js";
import { formatBarDuration } from "../dist/core/tradeBars/barDuration.js";
import { tradeBarBuilderKit } from "../dist/core/tradeBars/tradeBarBuilder.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const DAY0 = 1796083200000;
// Irregular gaps between trades: bars fill at very different speeds.
const GAPS_MS = Array.from({ length: 32 }, (_, i) => [400, 1200, 50, 9000, 300, 30000, 700, 2500, 100, 61000, 4000, 800][i % 12] + i * 37);

function trades() {
  const out = [];
  let time = DAY0 + 1000;
  for (let i = 0; i < GAPS_MS.length; i++) {
    time += GAPS_MS[i];
    out.push({ id: String(500 + i), time, price: 100 + (i % 4), qty: 1, isBuy: i % 2 === 0, market: MARKET, tradeCount: 1 });
  }
  return out;
}

function tickSeries(count = 5) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1, referenceMarket: MARKET });
  series.setTradeBarType({ kind: "tick", count }, tradeBarBuilderKit);
  series.startTradeBarsWithoutHistory();
  for (const trade of trades()) series.addTrade(trade);
  return series;
}

function viewFor(series, colWidth = 40) {
  const width = colWidth * (series.length + 4);
  return {
    area: { left: 0, top: 0, width, height: 200 },
    colWidth,
    offsetX: 0,
    xOfIndex: (index) => index * colWidth,
    indexOfX: (x) => x / colWidth,
    timeScaleOptions: DEFAULT_TIME_SCALE_OPTIONS,
  };
}

function prepare(series, range, asOfTime) {
  const settings = barDurationIndicatorDefinition.defaultSettings();
  return barDurationIndicatorDefinition.prepareData({
    ctx: {}, view: {}, series, rect: { top: 0, height: 100 }, range,
    instance: { id: "bar-duration-533", type: "bar-duration", title: "Bar Duration", visible: true, paneId: "p", order: 0, settings },
    settings,
    chart: { market: MARKET, timeframe: "1m", intervalMs: 60_000, barType: "tick:5", asOfTime },
    requestRefresh() {},
  });
}

test("CE#533 axis labels sit on bar indices and read each bar's open time; nothing is projected past the bars", () => {
  const series = tickSeries();
  const bars = series.listReadonly();
  const model = TimeScaleModel.fromSeries(series);
  assert.equal(model.projectsWhitespace, false);
  for (let i = 0; i < bars.length; i++) {
    assert.equal(model.timeAtIndex(i), bars[i].tradeBar.openTime, `index ${i} reads the bar's open time`);
  }
  assert.equal(model.timeAtIndex(-1), null);
  assert.equal(model.timeAtIndex(bars.length + 3), null);

  const marks = model.marks(viewFor(series));
  assert.ok(marks.length > 0);
  for (const mark of marks) {
    assert.ok(Number.isInteger(mark.index) && mark.index >= 0 && mark.index < bars.length, "every label sits on a bar");
    assert.equal(mark.time, bars[mark.index].tradeBar.openTime);
    assert.equal(mark.whitespace, false);
  }

  // The crosshair names the hovered bar's open time to the second, and nothing past the bars.
  const label = crosshairTimeLabel(series, 3);
  const seconds = String(new Date(bars[3].tradeBar.openTime).getUTCSeconds()).padStart(2, "0");
  assert.ok(label.endsWith(`:${seconds}`), `${label} ends with the open second`);
  assert.equal(crosshairTimeLabel(series, bars.length + 1), null);
});

test("CE#533 time bars keep the projected axis and the minute crosshair label", () => {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1, referenceMarket: MARKET });
  for (const trade of trades()) series.addTrade(trade);
  const model = TimeScaleModel.fromSeries(series);
  assert.equal(model.projectsWhitespace, true);
  const last = series.at(series.length - 1).startTime;
  assert.equal(model.timeAtIndex(series.length), last + 60_000, "whitespace still projects by the interval");
  assert.equal(crosshairTimeLabel(series, 0), tzDateTimeHud(series.at(0).startTime, 60_000));
});

test("CE#533 the bar-duration panel draws each bar's duration; the header total equals the range's real duration", () => {
  const series = tickSeries();
  const bars = series.listReadonly();
  const asOfTime = bars.at(-1).tradeBar.closeTime + 5000;

  // A range of closed bars: the total runs from the first bar's open to the next bar's open.
  const from = 1;
  const to = 4;
  const prepared = prepare(series, [from, to], asOfTime);
  assert.equal(prepared.status, "ok");
  const points = prepared.meta.series[0].points;
  assert.deepEqual(points.map((point) => point.index), [1, 2, 3]);
  for (const point of points) {
    assert.equal(point.value, bars[point.index + 1].tradeBar.openTime - bars[point.index].tradeBar.openTime);
  }
  const summary = readBarDurationSummary(prepared);
  assert.equal(summary.count, 3);
  assert.equal(summary.totalMs, bars[to].tradeBar.openTime - bars[from].tradeBar.openTime);
  assert.equal(summary.totalMs, summary.endTime - summary.startTime);

  // The whole series: the open newest bar lasts until the chart's clock.
  const all = readBarDurationSummary(prepare(series, [0, bars.length], asOfTime));
  assert.equal(bars.at(-1).tradeBar.close, "open");
  assert.equal(all.totalMs, asOfTime - bars[0].tradeBar.openTime);
  const sum = prepare(series, [0, bars.length], asOfTime).meta.series[0].points.reduce((total, point) => total + point.value, 0);
  assert.equal(sum, all.totalMs, "the bars add up to the header total");

  const header = barDurationIndicatorDefinition.getHeaderLabel({ settings: barDurationIndicatorDefinition.defaultSettings(), prepared: prepare(series, [from, to], asOfTime) });
  assert.ok(header.includes(formatBarDuration(summary.totalMs)), header);
  assert.ok(header.includes("3 bars"), header);
});

test("CE#533 the bar-duration panel loads like a built-in but stays out of the time-bar catalog", async () => {
  assert.equal(listIndicatorDefinitions().some((entry) => entry.type === "bar-duration"), false);
  assert.deepEqual(listTradeBarIndicatorDefinitions(), [{ type: "bar-duration", name: "Bar Duration", category: "flow", defaultPane: "separate" }]);
  const loaded = await preloadIndicatorDefinition("bar-duration");
  assert.equal(loaded, barDurationIndicatorDefinition);
});
