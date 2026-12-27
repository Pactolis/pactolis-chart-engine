import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { PriceRange } from "../dist/core/model/priceRange.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

// CE#814: single-point drawings added by code, copies at every price level, the ladder of a dragged
// position and replay on an empty series.
const MARKET = "BINANCE_FUTURES:btcusdt";
const BAR = 60_000;
const time = { indexForTime: (t) => t / BAR, timeForIndex: (i) => i * BAR };

function viewOf(low, high, mode = "linear") {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 8;
  view.offsetX = 0;
  if (mode === "log") view.setScaleMode("log");
  view.setPriceRange(new PriceRange(low, high));
  return view;
}

const drawing = (type, points, extra = {}) => ({
  id: extra.id ?? type, type, points, color: "#ffffff", lineWidth: 1, locked: false, visible: true, market: MARKET, ...extra,
});

function recordingContext() {
  const calls = [];
  const target = { canvas: { width: 800, height: 600 }, measureText: (text) => ({ width: String(text).length * 6 }) };
  const ctx = new Proxy(target, {
    get: (self, prop) => (prop in self ? self[prop] : (...args) => { calls.push([prop, ...args]); }),
    set: (self, prop, value) => { self[prop] = value; return true; },
  });
  return { ctx, calls };
}

function managerWith(view, drawings = []) {
  const manager = new DrawingManager(() => {});
  manager.replace(drawings);
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, time);
  return manager;
}
const find = (manager, id) => manager.list().find((item) => item.id === id);

const LOADS = {
  addDrawingsBatch: (manager, item) => assert.deepEqual(manager.addDrawingsBatch([item]), [item.id]),
  replace: (manager, item) => manager.replace([item]),
};
for (const type of ["horizontal", "anchored-vwap", "text"]) {
  for (const [name, load] of Object.entries(LOADS)) {
    test(`CE#814 a ${type} drawing given one point through ${name} is drawn and selected by a click`, () => {
      const view = viewOf(59_000, 61_000);
      const manager = managerWith(view);
      const point = { time: 40 * BAR, price: 60_000 };
      load(manager, drawing(type, [point], { text: "note" }));
      assert.deepEqual(find(manager, type).points, [point, point]);

      const { ctx, calls } = recordingContext();
      const painted = () => calls.filter(([op]) => op === "lineTo" || op === "arc" || op === "fillText").length;
      manager.render(ctx, view, time);
      assert.ok(painted() > 0, "the drawing is painted");

      const at = { x: 40 * 8 + 4, y: view.yOfPrice(60_000) };
      // A note is grabbed on its text, right of the anchor.
      const press = type === "text" ? { x: at.x + 10, y: at.y - 4 } : at;
      assert.equal(manager.pointerDown({ time: 40 * BAR, price: view.priceOfY(press.y) }, press), true);
      manager.pointerUp();
      assert.equal(manager.selected?.id, type);
    });
  }
}

test("CE#814 an edit that leaves a one-anchor drawing with one point keeps it drawable", () => {
  const manager = managerWith(viewOf(59_000, 61_000), [drawing("horizontal", [{ time: 0, price: 60_000 }])]);
  manager.update("horizontal", { points: [{ time: 0, price: 60_100 }] });
  assert.deepEqual(find(manager, "horizontal").points.map((point) => point.price), [60_100, 60_100]);
});

test("CE#814 a two-anchor drawing with one point is not completed", () => {
  const manager = managerWith(viewOf(59_000, 61_000), [drawing("trend", [{ time: 0, price: 60_000 }])]);
  assert.equal(find(manager, "trend").points.length, 1);
});

for (const price of [0.00001, 0.095, 60_000]) {
  test(`CE#814 a copy of a line at ${price} stays in the visible range`, () => {
    // From a view of 40% of the price down to one tighter than the copy's usual distance.
    for (const half of [0.2, 0.01, 0.001]) {
      const view = viewOf(price * (1 - half), price * (1 + half));
      const minValue = view.priceRange().minValue();
      const maxValue = view.priceRange().maxValue();
      for (const at of [price, price * (1 + half * 0.999), price * (1 - half * 0.999)]) {
        for (const copyIt of [
          (manager) => manager.duplicateSelected(),
          (manager) => { manager.copySelected(); manager.pasteClipboard(); },
          (manager) => manager.duplicateToMarket("horizontal", MARKET),
        ]) {
          const manager = managerWith(view, [drawing("horizontal", [{ time: 0, price: at }])]);
          manager.select("horizontal");
          copyIt(manager);
          const copy = manager.list()[1];
          assert.ok(copy, "a copy was added");
          for (const point of copy.points) {
            assert.ok(point.price >= minValue && point.price <= maxValue, `${point.price} left ${minValue}..${maxValue}`);
            assert.notEqual(point.price, at);
          }
        }
      }
    }
  });
}

test("CE#814 a copy made before the chart painted is moved in proportion to the price", () => {
  const manager = managerWith(null, [drawing("horizontal", [{ time: 0, price: 0.095 }])]);
  manager.select("horizontal");
  manager.duplicateSelected();
  assert.ok(Math.abs(manager.list()[1].points[0].price - 0.095 * 1.002) < 1e-12);
});

const LADDER = { count: 3, rangeEnd: 45_000, sizeMode: "fixed", firstOrderUsd: 100, stepUsd: 0, multiplier: 1, sizeBasis: "amount" };
const position = (extra = {}) => drawing("long-position", [
  { time: 20 * BAR, price: 50_000 }, { time: 60 * BAR, price: 40_000 }, { time: 60 * BAR, price: 70_000 },
], { ladder: LADDER, ...extra });

for (const mode of ["linear", "log"]) {
  test(`CE#814 dragging a position moves its ladder along (${mode} scale), in one undo step`, () => {
    const view = viewOf(30_000, 80_000, mode);
    const manager = managerWith(view, [position()]);
    manager.select("long-position");
    // Pressed on the target area, clear of the entry, stop and target levels.
    const from = { x: 40 * 8, y: view.yOfPrice(60_000) };
    assert.equal(manager.pointerDown({ time: 40 * BAR, price: 60_000 }, from), true);
    assert.equal(manager.isMovingSelection(), true);
    manager.pointerMove({ time: 40 * BAR, price: 61_000 });
    manager.pointerMove({ time: 40 * BAR, price: 62_000 });
    manager.pointerUp();

    const moved = find(manager, "long-position");
    if (mode === "linear") {
      assert.ok(Math.abs(moved.points[0].price - 52_000) < 1e-6);
      assert.ok(Math.abs(moved.ladder.rangeEnd - 47_000) < 1e-6);
    } else {
      // On a log scale the whole drawing moves by one ratio.
      const ratio = moved.points[0].price / 50_000;
      assert.ok(ratio > 1);
      assert.ok(Math.abs(moved.ladder.rangeEnd / 45_000 - ratio) < 1e-9);
    }
    assert.equal(manager.undoCount, 1);
    manager.undo();
    assert.equal(find(manager, "long-position").ladder.rangeEnd, 45_000);
    assert.equal(find(manager, "long-position").points[0].price, 50_000);
    manager.redo();
    assert.equal(find(manager, "long-position").ladder.rangeEnd, moved.ladder.rangeEnd);
  });
}

async function mountEmpty(t) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
  configureOrderbookHeatmapSettingsSource({ settingsFor: () => ({ mode: "off" }), onChange: () => () => {} });
  return mountRuntimeForTest(t, {
    market: MARKET, priceStep: 1, bars: [], panelId: "ce814",
    panelState: { market: MARKET, timeframe: "1m", scaleMode: "linear", candles: true },
  });
}
const trade = (id) => ({ id: String(id), time: Date.now(), price: 100 + id, qty: 1, isBuy: true, market: MARKET, source: "live", receivedAt: Date.now() });

test("CE#814 a replay attempt on an empty chart leaves the live feed running", async (t) => {
  const mounted = await mountEmpty(t);
  assert.equal(mounted.runtime.pipeline.series.length, 0);
  mounted.runtime.startReplay();
  assert.equal(mounted.runtime.getReplaySnapshot(), null);
  mounted.emitTrade(trade(1));
  await mounted.settle();
  assert.equal(mounted.runtime.pipeline.series.length, 1, "the new candle arrives");
});

test("CE#814 following a linked chart's replay with no bars leaves the live feed running", async (t) => {
  const mounted = await mountEmpty(t);
  const at = Date.now();
  mounted.runtime.applyExternalReplay({ state: "paused", speed: 1, virtualTime: at, rangeStart: at - BAR, rangeEnd: at });
  mounted.emitTrade(trade(1));
  await mounted.settle();
  assert.equal(mounted.runtime.pipeline.series.length, 1);
});
