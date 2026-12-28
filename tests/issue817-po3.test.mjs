import test from "node:test";
import assert from "node:assert/strict";
import { PriceRange } from "../dist/core/model/priceRange.js";
import { DrawingManager, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { normalizeDrawing, vertexLimits } from "../dist/features/drawings/drawingPrimitives.js";
import { getDrawingTool } from "../dist/features/drawings/toolRegistry.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex: (index) => index * 8,
  indexOfX: (x) => x / 8,
  yOfPrice: (price) => 600 - price,
  priceRange() { return new PriceRange(0, 600); },
};
const timeCtx = { indexForTime: (t) => t, timeForIndex: (i) => i };
const screenOf = (p) => ({ x: 8 * p.time + 4, y: 600 - p.price });

function makeCtx() {
  const calls = [];
  const ctx = new Proxy({}, {
    get: (target, prop) => (prop in target ? target[prop] : (...args) => { calls.push([prop, ...args]); }),
    set: (target, prop, value) => { target[prop] = value; return true; },
  });
  return { ctx, calls };
}

test("CE#817: power-of-three supports placement, handles, selection, duplicate, undo/redo, serialize and snapshot", async () => {
  const pattern = await loadExtendedDrawingTools();
  assert.equal(getDrawingTool("power-of-three").group, "patterns");
  assert.deepEqual(vertexLimits("power-of-three"), { min: 3, max: 4 });

  const points = [
    { time: 10, price: 200 },
    { time: 20, price: 220 },
    { time: 30, price: 185 }, // Manipulation sweeps below box low (200)
    { time: 50, price: 265 }, // Distribution expands upward
  ];
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  manager.setTool("power-of-three");

  for (const point of points) {
    manager.pointerDown(point, screenOf(point));
    manager.pointerUp();
  }
  assert.equal(manager.hasDraft(), false);
  const [saved] = manager.list();
  assert.equal(saved.type, "power-of-three");
  assert.deepEqual(saved.points, points);

  // Optional UTC daily open reference line persists cleanly
  manager.updateWithHistory(saved.id, { openPrice: 210 });
  const withOpen = manager.list()[0];
  assert.equal(withOpen.openPrice, 210);

  // Render includes box fill, manipulation marker and labels
  const rec = makeCtx();
  manager.render(rec.ctx, view, timeCtx, undefined, undefined, MARKET);
  assert.ok(rec.calls.some(([op]) => op === "fillRect"));
  assert.ok(rec.calls.some(([op, text]) => op === "fillText" && text === "M"));
  assert.ok(rec.calls.some(([op, text]) => op === "fillText" && text === "D"));

  // Hit testing on accumulation edge, distribution leg and daily open line
  assert.equal(manager.hitTestAt({ time: 15, price: 220 }, screenOf({ time: 15, price: 220 }))?.id, saved.id);
  assert.equal(manager.hitTestAt({ time: 40, price: 225 }, screenOf({ time: 40, price: 225 }))?.id, saved.id);
  assert.equal(manager.hitTestAt({ time: 15, price: 210 }, screenOf({ time: 15, price: 210 }))?.id, saved.id);

  // Snapshot & validation
  const snap = pattern.patternSnapshot(withOpen);
  assert.deepEqual(snap.points.map((p) => p.label), ["A0", "A1", "M", "D"]);
  assert.deepEqual(snap.validation.warnings, []);
  assert.equal(snap.validation.invalidationPrice, 185);

  // PO3 range multiple levels (-1, -2, -2.5, -4 from box height = 20)
  const levels = pattern.po3Levels(withOpen);
  assert.equal(levels.direction, "up");
  assert.deepEqual(
    levels.levels.map((l) => [l.multiplier, l.price]),
    [[-1, 240], [-2, 260], [-2.5, 270], [-4, 300]],
  );

  // Duplicate, undo/redo, serialize/restore
  manager.select(saved.id);
  manager.duplicateSelected();
  assert.equal(manager.list().length, 2);
  manager.undo();
  assert.equal(manager.list().length, 1);
  manager.redo();
  assert.equal(manager.list().length, 2);
  const original = manager.list();
  const json = JSON.stringify(original);
  const restored = new DrawingManager(() => {});
  restored.replace(JSON.parse(json).map(normalizeDrawing));
  const restoredList = restored.list();
  assert.deepEqual(
    JSON.parse(JSON.stringify(restoredList)),
    JSON.parse(JSON.stringify(original.map(normalizeDrawing))),
  );
  assert.deepEqual(
    restoredList.map(({ id, type, points, openPrice }) => ({ id, type, points, openPrice })),
    original.map(({ id, type, points, openPrice }) => ({ id, type, points, openPrice })),
  );
  const restoredJson = JSON.stringify(restoredList);
  const restoredAgain = new DrawingManager(() => {});
  restoredAgain.replace(JSON.parse(restoredJson).map(normalizeDrawing));
  assert.equal(JSON.stringify(restoredAgain.list()), restoredJson);
});

test("CE#817: power-of-three warns when Manipulation stays inside Accumulation box or Distribution goes wrong way", async () => {
  const pattern = await loadExtendedDrawingTools();
  const inside = {
    schemaVersion: 2,
    id: "po3-inside",
    type: "power-of-three",
    points: [
      { time: 10, price: 200 },
      { time: 20, price: 220 },
      { time: 30, price: 210 }, // inside [200, 220]
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  assert.ok(pattern.patternValidation(inside).warnings.some((w) => w.code === "po3-manipulation-inside-range"));
  assert.equal(pattern.po3Levels(inside).direction, null);

  const wrongDir = {
    ...inside,
    id: "po3-wrong",
    points: [
      { time: 10, price: 200 },
      { time: 20, price: 220 },
      { time: 30, price: 235 }, // upside sweep
      { time: 40, price: 250 }, // expanded further up instead of down
    ],
  };
  assert.ok(pattern.patternValidation(wrongDir).warnings.some((w) => w.code === "po3-distribution-wrong-direction"));
});
