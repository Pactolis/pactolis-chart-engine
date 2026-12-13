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

function installCloneAndJsonSpies() {
  const origClone = globalThis.structuredClone;
  const origStringify = JSON.stringify;
  let cloneCalls = 0;
  let stringifyCalls = 0;
  globalThis.structuredClone = function (value, options) {
    cloneCalls++;
    return origClone.call(this, value, options);
  };
  JSON.stringify = function (...args) {
    stringifyCalls++;
    return origStringify.apply(this, args);
  };
  return {
    snapshot: () => ({ cloneCalls, stringifyCalls }),
    restore: () => {
      globalThis.structuredClone = origClone;
      JSON.stringify = origStringify;
    },
  };
}

test("CE#614 press/release without movement skips scene clone, JSON.stringify, and persistent onChange while preserving redo", () => {
  let persistentChanges = 0;
  const selectionEvents = [];
  const manager = new DrawingManager(
    (_drawings, transient) => {
      if (!transient) persistentChanges++;
    },
    undefined,
    undefined,
    undefined,
    (ids, primary) => selectionEvents.push({ ids, primary }),
  );

  const lines = makeTrendLines(1_000);
  lines[998].locked = true;
  manager.replace(lines);
  manager.setMarket(MARKET);

  // Create one undo/redo step so we can verify selection preserves redoStack.
  manager.updateWithHistory("t-0", { color: "#00ff00" });
  manager.undo();
  assert.equal(manager.canRedo, true);
  assert.equal(manager.redoCount, 1);

  // First click selects t-999
  assert.equal(manager.pointerDown({ time: 100 + 999 * 10, price: 1_000 + 999 }), true);
  assert.equal(manager.pointerUp(), true);
  assert.deepEqual(manager.getSelectedIds(), ["t-999"]);

  const spy = installCloneAndJsonSpies();
  try {
    persistentChanges = 0;
    selectionEvents.length = 0;

    // 50 re-clicks on already selected unlocked drawing -> 0 clone, 0 stringify, 0 onChange, 0 selection events
    for (let i = 0; i < 50; i++) {
      assert.equal(manager.pointerDown({ time: 100 + 999 * 10, price: 1_000 + 999 }), true);
      assert.equal(manager.pointerUp(), true);
    }
    assert.deepEqual(spy.snapshot(), { cloneCalls: 0, stringifyCalls: 0 });
    assert.equal(persistentChanges, 0);
    assert.equal(selectionEvents.length, 0);
    assert.equal(manager.redoCount, 1);

    // Click another drawing, additive multi-select, locked drawing, and empty space
    assert.equal(manager.pointerDown({ time: 100 + 500 * 10, price: 1_000 + 500 }), true);
    assert.equal(manager.pointerUp(), true);
    assert.equal(manager.pointerDown({ time: 100 + 501 * 10, price: 1_000 + 501 }, undefined, { additive: true }), true);
    assert.equal(manager.pointerUp(), false);
    assert.equal(manager.pointerDown({ time: 100 + 998 * 10, price: 1_000 + 998 }), true); // locked
    assert.equal(manager.pointerUp(), false);
    assert.equal(manager.pointerDown({ time: -9_999, price: -9_999 }), false); // empty space clears selection

    assert.deepEqual(spy.snapshot(), { cloneCalls: 0, stringifyCalls: 0 });
    assert.equal(persistentChanges, 0);
    assert.deepEqual(selectionEvents, [
      { ids: ["t-500"], primary: "t-500" },
      { ids: ["t-500", "t-501"], primary: "t-501" },
      { ids: ["t-998"], primary: "t-998" },
      { ids: [], primary: null },
    ]);
    assert.equal(manager.redoCount, 1);

    // Drag that returns back to its exact starting coordinate produces 0 undo steps and preserves redo
    const startPt = { time: 100 + 500 * 10, price: 1_000 + 500 };
    assert.equal(manager.pointerDown(startPt), true);
    assert.equal(manager.pointerMove({ time: startPt.time + 20, price: startPt.price + 15 }), true);
    assert.equal(manager.pointerMove(startPt), true);
    assert.equal(manager.pointerUp(), true);
    assert.equal(manager.undoCount, 0);
    assert.equal(manager.redoCount, 1);
    assert.equal(persistentChanges, 0);
  } finally {
    spy.restore();
  }
});

test("CE#614 real single and multi-selection drag record 1 undo step, respect locks, and keep selection order", () => {
  let persistentChanges = 0;
  const manager = new DrawingManager((_drawings, transient) => {
    if (!transient) persistentChanges++;
  });
  const lines = makeTrendLines(20);
  lines[2].locked = true;
  manager.replace(lines);
  manager.setMarket(MARKET);
  persistentChanges = 0;

  // Multi-select lines 1, 2 (locked), 3 preserving order [t-1, t-2, t-3]
  manager.selectMany(["t-1", "t-2", "t-3"]);
  // Press on unlocked selected line -> drags selection; locked t-2 must stay fixed while t-1 and t-3 move
  const pStart = { time: 100 + 1 * 10, price: 1_000 + 1 };
  assert.equal(manager.pointerDown(pStart), true);
  assert.deepEqual(manager.getSelectedIds(), ["t-1", "t-2", "t-3"]);
  assert.equal(manager.pointerMove({ time: pStart.time + 5, price: pStart.price + 20 }), true);
  assert.equal(manager.pointerUp(), true);

  assert.equal(manager.undoCount, 1);
  assert.equal(persistentChanges, 1);
  const after = manager.list();
  assert.equal(after[1].points[0].price, 1_001 + 20);
  assert.equal(after[2].points[0].price, 1_002);
  assert.equal(after[3].points[0].price, 1_003 + 20);

  manager.undo();
  assert.equal(manager.list()[1].points[0].price, 1_001);
});

test("CE#614 rework: left-clicking a drawing silently selected via hitTestAt notifies host once", () => {
  const selectionEvents = [];
  const manager = new DrawingManager(
    () => {},
    undefined,
    undefined,
    undefined,
    (ids, primary) => selectionEvents.push({ ids, primary }),
  );
  manager.setMarket(MARKET);
  manager.replace(makeTrendLines(5));
  selectionEvents.length = 0;

  // Context menu / double-click pre-hit selects silently without notifying host
  const pt = { time: 100 + 2 * 10, price: 1_000 + 2 };
  const hit = manager.hitTestAt(pt);
  assert.equal(hit?.id, "t-2");
  assert.equal(selectionEvents.length, 0);

  // Closing menu and left-clicking the same drawing notifies host since host wasn't notified yet
  assert.equal(manager.pointerDown(pt), true);
  assert.equal(manager.pointerUp(), true);
  assert.deepEqual(selectionEvents, [{ ids: ["t-2"], primary: "t-2" }]);

  // Subsequent click on already-notified drawing does not emit duplicate notification
  assert.equal(manager.pointerDown(pt), true);
  assert.equal(manager.pointerUp(), true);
  assert.equal(selectionEvents.length, 1);
});

test("CE#614/#615 rework: undo mid-drag cancels active gesture and keeps undo/redo chain consistent", () => {
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace(makeTrendLines(3));

  // Commit one color change so undo stack has 1 entry
  manager.updateWithHistory("t-1", { color: "#ff0000" });
  assert.equal(manager.undoCount, 1);
  assert.equal(manager.list()[1].color, "#ff0000");
  const initialPrice = manager.list()[1].points[0].price;

  // Start dragging t-1 (move mid-drag, do NOT release pointer yet), then press undo mid-drag
  const pStart = { time: 100 + 1 * 10, price: initialPrice };
  assert.equal(manager.pointerDown(pStart), true);
  assert.equal(manager.pointerMove({ time: pStart.time + 15, price: pStart.price + 50 }), true);
  assert.equal(manager.list()[1].points[0].price, initialPrice + 50);

  manager.undo();
  // Active gesture is cancelled; release pointerUp must NOT commit detached drag points
  assert.equal(manager.pointerUp(), false);
  assert.equal(manager.undoCount, 0);
  assert.equal(manager.redoCount, 1);
  assert.equal(manager.list()[1].points[0].price, initialPrice);
  assert.notEqual(manager.list()[1].color, "#ff0000");

  // Redo must restore the committed color change WITHOUT phantom mid-drag coordinates
  manager.redo();
  assert.equal(manager.list()[1].color, "#ff0000");
  assert.equal(manager.list()[1].points[0].price, initialPrice);
});

test("CE#614 regression: a click after host-driven select() reports the new selection (locked and unlocked)", () => {
  for (const locked of [true, false]) {
    const changes = [];
    const manager = new DrawingManager((drawings, transient) => changes.push({ drawings, transient }));
    manager.setMarket(MARKET);
    manager.replace(makeTrendLines(3));
    manager.select("t-1");
    manager.setSelectedLocked(locked);
    manager.select("t-0");
    changes.length = 0;

    const pt = { time: 100 + 1 * 10, price: 1_000 + 1 };
    assert.equal(manager.pointerDown(pt), true);
    manager.pointerUp();
    assert.equal(manager.selected?.id, "t-1");
    assert.equal(changes.length, 1, `click on ${locked ? "locked" : "unlocked"} t-1 must notify the host`);

    manager.pointerDown(pt);
    manager.pointerUp();
    assert.equal(changes.length, 1, "re-clicking the already reported selection changes nothing");
  }
});

test("CE#614 regression: selectMany() counts as known to the host", () => {
  const changes = [];
  const manager = new DrawingManager((drawings, transient) => changes.push({ drawings, transient }));
  manager.setMarket(MARKET);
  manager.replace(makeTrendLines(3));
  manager.selectMany(["t-1"]);
  changes.length = 0;
  manager.pointerDown({ time: 100 + 1 * 10, price: 1_000 + 1 });
  manager.pointerUp();
  assert.equal(changes.length, 0, "clicking the selection the host just set is not a change");
});
