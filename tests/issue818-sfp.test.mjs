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
const codes = (pattern, drawing) => pattern.patternValidation(drawing).warnings.map((w) => w.code);

test("CE#818: swing-failure-pattern supports placement, handles, selection, duplicate, undo/redo, serialize and snapshot", async () => {
  const pattern = await loadExtendedDrawingTools();
  assert.equal(getDrawingTool("swing-failure-pattern").group, "patterns");
  assert.deepEqual(vertexLimits("swing-failure-pattern"), { min: 3, max: 3 });

  // Bearish high-sweep SFP: prior high 200 -> sweep wick 220 -> close back inside at 190
  const points = [
    { time: 10, price: 200 },
    { time: 20, price: 220 },
    { time: 30, price: 190 },
  ];
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  manager.setTool("swing-failure-pattern");

  for (const point of points) {
    manager.pointerDown(point, screenOf(point));
    manager.pointerUp();
  }
  assert.equal(manager.hasDraft(), false);
  const [saved] = manager.list();
  assert.equal(saved.type, "swing-failure-pattern");
  assert.deepEqual(saved.points, points);

  // Hit-testing on horizontal reference line
  assert.equal(manager.hitTestAt({ time: 25, price: 200 }, screenOf({ time: 25, price: 200 }))?.id, saved.id);

  // Snapshot & validation
  const snap = pattern.patternSnapshot(saved);
  assert.deepEqual(snap.points.map((p) => p.label), ["Swing", "Sweep", "Close"]);
  assert.deepEqual(snap.validation.warnings, []);
  assert.equal(snap.validation.invalidationPrice, 220);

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
    restoredList.map(({ id, type, points }) => ({ id, type, points })),
    original.map(({ id, type, points }) => ({ id, type, points })),
  );
  const restoredJson = JSON.stringify(restoredList);
  const restoredAgain = new DrawingManager(() => {});
  restoredAgain.replace(JSON.parse(restoredJson).map(normalizeDrawing));
  assert.equal(JSON.stringify(restoredAgain.list()), restoredJson);
});

test("CE#818: SFP validation handles bullish valid, no-sweep, no-reclaim, invalidated and non-monotonic time", async () => {
  const pattern = await loadExtendedDrawingTools();
  const base = (points) => ({
    schemaVersion: 2,
    id: "sfp",
    type: "swing-failure-pattern",
    points,
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  });

  // Bullish low-sweep valid
  assert.deepEqual(codes(pattern, base([{ time: 10, price: 200 }, { time: 20, price: 180 }, { time: 30, price: 205 }])), []);
  // No sweep (equal to reference)
  assert.deepEqual(codes(pattern, base([{ time: 10, price: 200 }, { time: 20, price: 200 }, { time: 30, price: 190 }])), ["sfp-no-sweep"]);
  // High sweep, close failed to reclaim below swing
  assert.deepEqual(codes(pattern, base([{ time: 10, price: 200 }, { time: 20, price: 220 }, { time: 30, price: 210 }])), ["sfp-no-reclaim"]);
  // High sweep invalidated (close beyond sweep extreme)
  assert.deepEqual(codes(pattern, base([{ time: 10, price: 200 }, { time: 20, price: 220 }, { time: 30, price: 225 }])), ["sfp-invalidated"]);
  // Low sweep invalidated
  assert.deepEqual(codes(pattern, base([{ time: 10, price: 200 }, { time: 20, price: 180 }, { time: 30, price: 175 }])), ["sfp-invalidated"]);
  // Non-monotonic time
  assert.ok(codes(pattern, base([{ time: 20, price: 200 }, { time: 10, price: 220 }, { time: 30, price: 190 }])).includes("time-not-monotonic"));
});
