import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";

// CE#771: the anchors placed so far show at once, before the pointer moves and without a selection.
const MARKET = "BINANCE_FUTURES:btcusdt";
const BAR = 900_000;
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex: (index) => index * 8,
  yOfPrice: (price) => 60_600 - price,
};
const time = { indexForTime: (t) => Math.round(t / BAR), timeForIndex: (i) => i * BAR };
const at = (index, y) => ({ time: index * BAR, price: 60_600 - y });

function placing(tool) {
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, time);
  manager.setTool(tool);
  return manager;
}
function dots(manager, market = MARKET) {
  const seen = [];
  const ctx = new Proxy({}, { get: (_, key) => key === "arc" ? (x, y, radius) => { seen.push([x, y, radius]); } : () => undefined, set: () => true });
  manager.renderSelection(ctx, view, time, market);
  return seen;
}

test("the first press of a two-anchor tool shows its anchor until the drawing is finished or cancelled", () => {
  const manager = placing("trend");
  assert.deepEqual(dots(manager), []);
  manager.pointerDown(at(20, 400));
  assert.deepEqual(dots(manager), [[164, 400, 6]]);
  assert.deepEqual(dots(manager, "OTHER"), [], "another market does not show it");
  manager.pointerMove(at(40, 300));
  assert.deepEqual(dots(manager), [[164, 400, 6]], "the end under the pointer is not placed yet");
  manager.cancelDraft();
  assert.deepEqual(dots(manager), []);
});

test("a finger's first tap shows a touch-sized dot", () => {
  const manager = placing("rectangle");
  manager.pointerDown(at(20, 400), { x: 164, y: 400 }, { touch: true });
  assert.deepEqual(dots(manager), [[164, 400, 10]]);
});

test("three-anchor tools and polylines show every placed anchor, a brush none", () => {
  const channel = placing("parallel-channel");
  channel.pointerDown(at(20, 400));
  channel.pointerMove(at(40, 300));
  channel.pointerDown(at(40, 300));
  channel.pointerMove(at(50, 350));
  assert.deepEqual(dots(channel), [[164, 400, 6], [324, 300, 6]]);

  const polyline = placing("polyline");
  polyline.pointerDown(at(20, 400));
  polyline.pointerDown(at(40, 300));
  polyline.pointerMove(at(50, 350));
  assert.deepEqual(dots(polyline), [[164, 400, 6], [324, 300, 6]]);

  const brush = placing("brush");
  brush.pointerDown(at(20, 400));
  brush.pointerMove(at(21, 390));
  assert.deepEqual(dots(brush), []);
});
