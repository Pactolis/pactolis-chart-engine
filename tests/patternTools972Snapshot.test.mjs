import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { buildChartAnalysisSnapshot } from "../dist/features/chart/analysisSnapshot.js";
import { DrawingManager, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";

// Chart patterns in the analysis snapshot say what the chart says: labels, ratios and rule breaks.
await loadExtendedDrawingTools();
const MARKET = "BINANCE_FUTURES:btcusdt";
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex: (index) => index * 8,
  yOfPrice: (price) => 600 - price,
};
const timeCtx = { indexForTime: (time) => time, timeForIndex: (index) => index };
const at = (prices) => prices.map((price, index) => ({ time: 10 + index * 10, price }));
const drawing = (type, points, extra = {}) => ({
  schemaVersion: 2, id: type, type, points, color: "#ffffff", lineWidth: 1, locked: false, visible: true, market: MARKET, ...extra,
});

function managerWith(drawings) {
  const manager = new DrawingManager(() => {});
  manager.replace(drawings);
  manager.setMarket(MARKET);
  return manager;
}

function contextWith(drawings) {
  return {
    market: MARKET, profileSettings: { enabled: false },
    previousWeekStrategySettings: { enabled: false }, previousWeekStrategyLevels: [],
    mondayRangeSettings: { enabled: false }, mondayRangeLevels: [], nakedPocs: [], referenceLevels: [], drawings,
  };
}

function read(...drawings) {
  return buildChartAnalysisSnapshot({
    panelId: "p", market: MARKET, timeframe: "15m", intervalMs: 900_000, selectionGeneration: 0,
    series: new FootprintSeries({ priceStep: 1, intervalMs: 900_000 }),
    analysis: contextWith(managerWith(drawings)),
    analysisRevision: { market: MARKET, revision: 1, canonical: { status: "complete" } },
    indicators: [],
  }).drawings;
}

/** Every text the chart writes for the drawing. */
function painted(item) {
  const texts = [];
  const ctx = new Proxy({}, {
    get: (target, key) => (key === "fillText" ? (text) => { texts.push(text); } : key in target ? target[key] : () => undefined),
    set: (target, key, value) => { target[key] = value; return true; },
  });
  managerWith([item]).render(ctx, view, timeCtx, undefined, undefined, MARKET);
  return texts;
}
const paintedRatios = (item) => painted(item).map((text) => text.match(/(?:^| )(-?\d+\.\d{3})$/)?.[1]).filter(Boolean).map(Number);

// 15m BTCUSDT candles from the live history endpoint (see the fixture's `source`).
const BARS = JSON.parse(readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8")).bars15m;
const low = (index) => ({ time: BARS[index].t, price: BARS[index].l });
const high = (index) => ({ time: BARS[index].t, price: BARS[index].h });
/** Six real swing points: wave 3 is the shortest and wave 4 falls below the end of wave 1. */
const REAL_COUNT = [low(6), high(7), low(8), high(9), low(13), high(14)];
const GARTLEY = [100, 200, 138.2, 180, 121.4];

test("a harmonic drawing is read with the name and ratios the chart draws", () => {
  const item = drawing("harmonic-xabcd", at(GARTLEY));
  const [{ pattern, numericallySupported, warnings }] = read(item);
  assert.equal(pattern.harmonicPattern, "gartley");
  assert.deepEqual(pattern.ratios.map((ratio) => ratio.name), ["AB/XA", "BC/AB", "CD/BC", "AD/XA"]);
  assert.deepEqual(pattern.ratios.map((ratio) => ratio.value), paintedRatios(item));
  assert.deepEqual(pattern.points, at(GARTLEY).map((point, index) => ({ label: "XABCD"[index], ...point })));
  assert.deepEqual(pattern.ruleBreaks, []);
  assert.equal("waveDegree" in pattern, false);
  assert.equal(numericallySupported, true);
  assert.equal(warnings, undefined);
});

test("a chosen harmonic pattern marks the ratios that do not fit it, points that match none have no name", () => {
  const [chosen] = read(drawing("harmonic-xabcd", at(GARTLEY), { harmonicPattern: "bat" }));
  assert.equal(chosen.pattern.harmonicPattern, "bat");
  assert.deepEqual(chosen.pattern.ratios.map((ratio) => ratio.outsideRange === true), [true, false, false, true]);
  const [none] = read(drawing("harmonic-xabcd", at([100, 200, 110, 190, 150])));
  assert.equal(none.pattern.harmonicPattern, null);
  const [abcd] = read(drawing("harmonic-abcd", at([200, 150, 180, 130])));
  assert.equal("harmonicPattern" in abcd.pattern, false);
  assert.deepEqual(abcd.pattern.ratios, [{ name: "BC/AB", value: 0.6 }, { name: "CD/BC", value: 1.667 }]);
});

test("an Elliott count on real candles reports its ratios, its degree and the rules it breaks by name", () => {
  const item = drawing("elliott-impulse", REAL_COUNT);
  const [{ pattern }] = read(item);
  assert.deepEqual(pattern.ruleBreaks, ["wave-3-shortest", "wave-4-past-wave-1-end"]);
  assert.equal(pattern.waveDegree, "minor");
  assert.deepEqual(pattern.ratios.map((ratio) => ratio.name), ["2/1", "3/1", "4/3", "5/1"]);
  assert.deepEqual(pattern.ratios.map((ratio) => ratio.value), paintedRatios(item));
  assert.deepEqual(pattern.points.map((point) => point.label), [null, "1", "2", "3", "4", "5"]);

  const [diagonal] = read({ ...item, waveDiagonal: true, waveDegree: "minute" });
  assert.deepEqual(diagonal.pattern.ruleBreaks, ["wave-3-shortest"]);
  assert.equal(diagonal.pattern.waveDegree, "minute");
  assert.deepEqual(diagonal.pattern.points.map((point) => point.label), [null, "i", "ii", "iii", "iv", "v"]);
  const [past] = read(drawing("elliott-impulse", at([100, 200, 90])));
  assert.deepEqual(past.pattern.ruleBreaks, ["wave-2-past-wave-1-start"]);
});

test("Wyckoff events come in point order, points without one included", () => {
  const labels = ["SC", "AR", "ST", null, "Spring", "Test", "SOS"];
  const prices = [200, 300, 210, 280, 180, 200, 330];
  const [{ pattern }] = read(drawing("wyckoff-accumulation", at(prices), { pointLabels: labels }));
  assert.deepEqual(pattern.points.map((point) => point.label), labels);
  assert.deepEqual(pattern.points.map((point) => point.price), prices);
  assert.deepEqual([pattern.ratios, pattern.ruleBreaks], [[], []]);
});

test("all nine pattern tools are read, other drawings keep their output", () => {
  const patterns = [
    "harmonic-xabcd", "harmonic-abcd", "elliott-impulse", "elliott-correction", "elliott-triangle", "elliott-double",
    "elliott-triple", "wyckoff-accumulation", "wyckoff-distribution",
  ];
  for (const item of read(...patterns.map((type) => drawing(type, at([100, 200, 150]))))) assert.equal(item.pattern.points.length, 3, item.type);

  const [horizontal, brush] = read(drawing("horizontal", at([150, 150])), drawing("brush", at([100, 200, 150])));
  assert.deepEqual(horizontal, { id: "horizontal", type: "horizontal", status: "ok", points: at([150, 150]), numericallySupported: true, price: 150 });
  assert.deepEqual(brush, { id: "brush", type: "brush", status: "ok", points: at([100, 200, 150]), numericallySupported: false });
});

test("before the pattern module has loaded the drawing is read without the object and with a warning", () => {
  // A process of its own, because other tests share the loaded module.
  const script = `
    const { buildChartAnalysisSnapshot } = await import("./dist/features/chart/analysisSnapshot.js");
    const { FootprintSeries } = await import("./dist/core/model/footprint.js");
    const { loadExtendedDrawingTools } = await import("./dist/features/drawings/extendedDrawingToolsLoader.js");
    const drawing = ${JSON.stringify(drawing("harmonic-xabcd", at(GARTLEY)))};
    const analysis = { ...${JSON.stringify(contextWith(null))}, drawings: { listForMarket: () => [drawing] } };
    const read = () => buildChartAnalysisSnapshot({
      panelId: "p", market: "${MARKET}", timeframe: "15m", intervalMs: 900000, selectionGeneration: 0,
      series: new FootprintSeries({ priceStep: 1, intervalMs: 900000 }), analysis,
      analysisRevision: { canonical: { status: "complete" } }, indicators: [],
    }).drawings[0];
    const before = read();
    await loadExtendedDrawingTools();
    console.log(JSON.stringify([before, read()]));
  `;
  const [before, after] = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), encoding: "utf8" }));
  assert.equal("pattern" in before, false);
  assert.deepEqual(before.warnings, ["Chart pattern ratios and labels are not loaded yet"]);
  assert.deepEqual(before.points, at(GARTLEY));
  assert.equal(after.pattern.harmonicPattern, "gartley");
});

test("the chart's cached snapshot follows a changed pattern setting", async (t) => {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
  configureOrderbookHeatmapSettingsSource({ settingsFor: () => ({ mode: "off" }), onChange: () => () => {} });
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET, priceStep: 1, bars: [], panelId: "pattern-snapshot",
    panelState: { market: MARKET, timeframe: "15m", scaleMode: "linear", candles: true },
  });
  mounted.drawings.addDrawingsBatch([drawing("elliott-impulse", REAL_COUNT)]);
  const pattern = () => mounted.runtime.getAnalysisSnapshot({ now: BARS.at(-1).t }).drawings[0].pattern;
  assert.equal(pattern().waveDegree, "minor");
  mounted.drawings.update("elliott-impulse", { waveDegree: "cycle", waveDiagonal: true });
  assert.equal(pattern().waveDegree, "cycle");
  assert.deepEqual(pattern().ruleBreaks, ["wave-3-shortest"]);
});
