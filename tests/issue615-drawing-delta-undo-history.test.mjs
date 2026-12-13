import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";

const MARKET = "BINANCE_FUTURES:btcusdt";

function makeTrendLines(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${i}`,
    type: "trend",
    points: [
      { time: 100 + i * 10, price: 1_000 + i },
      { time: 120 + i * 10, price: 1_010 + i },
    ],
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  }));
}

function cloneList(items) {
  return structuredClone(items);
}

test("CE#615 stores per-drawing deltas for 50 color toggles on 1,000 drawings and preserves exact 50 undo/redo steps", () => {
  const manager = new DrawingManager(() => {});
  manager.replace(makeTrendLines(1_000));
  manager.setMarket(MARKET);

  const states = [cloneList(manager.list())];
  for (let i = 0; i < 50; i++) {
    manager.updateWithHistory("t-500", { color: i % 2 === 0 ? "#ff0000" : "#00ff00" });
    states.push(cloneList(manager.list()));
  }

  assert.equal(manager.undoCount, 50);
  assert.equal(manager.redoCount, 0);

  // Full-scene history held 1,000 + 50 * 1,000 = 51,000 drawings; delta history holds 1,000 + 50 * 2 = 1,100.
  const stats = manager.getMemoryStats();
  assert.equal(stats.drawings, 1_100);
  assert.equal(stats.points, 2_200);

  for (let i = 49; i >= 0; i--) {
    manager.undo();
    assert.deepEqual(manager.list(), states[i]);
  }
  assert.equal(manager.undoCount, 0);
  assert.equal(manager.redoCount, 50);

  for (let i = 1; i <= 50; i++) {
    manager.redo();
    assert.deepEqual(manager.list(), states[i]);
  }
  assert.equal(manager.undoCount, 50);
  assert.equal(manager.redoCount, 0);

  // Exceeding 50 steps still evicts the oldest entry cleanly.
  for (let i = 0; i < 5; i++) {
    manager.updateWithHistory("t-500", { color: i % 2 === 0 ? "#123456" : "#654321" });
  }
  assert.equal(manager.undoCount, 50);
});

test("CE#615 preserves order, market, locks, visibility, and coordinates across mixed batch, drag, duplicate, delete, and z-order ops", () => {
  const manager = new DrawingManager(() => {});
  manager.replace(makeTrendLines(8));
  manager.setMarket(MARKET);

  const snapshots = [cloneList(manager.list())];

  // 1. Multi-select batch style edit -> 1 undo step
  manager.selectMany(["t-1", "t-3", "t-5"]);
  manager.updateSelectedWithHistory({ color: "#abcdef", lineWidth: 3 });
  snapshots.push(cloneList(manager.list()));

  // 2. Toggle lock & visibility via batch / single
  manager.setSelectedLocked(true);
  snapshots.push(cloneList(manager.list()));
  manager.setSelectedLocked(false);
  snapshots.push(cloneList(manager.list()));
  manager.setVisibleMany(["t-2", "t-4"], false);
  snapshots.push(cloneList(manager.list()));

  // 3. Preview + commitPreview
  const beforePreview = manager.list();
  manager.preview("t-6", { color: "#fedcba" });
  manager.commitPreview(beforePreview);
  snapshots.push(cloneList(manager.list()));

  // 4. commitUpdateFromSnapshot
  const beforeSnap = cloneList(manager.list()[0]);
  manager.update("t-0", { color: "#112233" }, false);
  manager.commitUpdateFromSnapshot("t-0", beforeSnap);
  snapshots.push(cloneList(manager.list()));

  // 5. Duplicate selection (adds 3 drawings at indices 8..10)
  manager.selectMany(["t-1", "t-3", "t-5"]);
  manager.duplicateSelected();
  snapshots.push(cloneList(manager.list()));

  // 6. Move z-order
  manager.selectMany(["t-0"]);
  manager.bringSelectedForward();
  snapshots.push(cloneList(manager.list()));

  // 7. Pointer drag on t-7
  const pt = { time: 100 + 7 * 10, price: 1_007 };
  assert.equal(manager.pointerDown(pt), true);
  assert.equal(manager.pointerMove({ time: pt.time + 25, price: pt.price + 50 }), true);
  assert.equal(manager.pointerUp(), true);
  snapshots.push(cloneList(manager.list()));

  // 8. Delete non-contiguous drawings (t-1 and t-4)
  manager.selectMany(["t-1", "t-4"]);
  manager.deleteSelected();
  snapshots.push(cloneList(manager.list()));

  assert.equal(manager.undoCount, snapshots.length - 1);

  for (let i = snapshots.length - 2; i >= 0; i--) {
    manager.undo();
    assert.deepEqual(manager.list(), snapshots[i], `undo step ${i} mismatch`);
  }
  assert.equal(manager.undoCount, 0);

  for (let i = 1; i < snapshots.length; i++) {
    manager.redo();
    assert.deepEqual(manager.list(), snapshots[i], `redo step ${i} mismatch`);
  }
  assert.equal(manager.redoCount, 0);
});
