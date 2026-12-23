import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";

const MARKET = "BINANCE_FUTURES:btcusdt";

function trend(id, price = 1_000, market = MARKET) {
  return {
    id,
    type: "trend",
    points: [{ time: 100, price }, { time: 200, price: price + 10 }],
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market,
  };
}

function setup() {
  const changes = [];
  const manager = new DrawingManager((drawings, transient) => changes.push({ ids: drawings.map((item) => item.id), transient }));
  manager.replace([trend("old")]);
  manager.setMarket(MARKET);
  changes.length = 0;
  return { manager, changes };
}

test("CE#722 a batch is one change notification and one undo step", () => {
  const { manager, changes } = setup();
  const before = manager.list();

  assert.deepEqual(manager.addDrawingsBatch([trend("a"), trend("b", 2_000), trend("c", 3_000)]), ["a", "b", "c"]);
  const after = manager.list();
  assert.deepEqual(after.map((item) => item.id), ["old", "a", "b", "c"]);
  assert.deepEqual(changes, [{ ids: ["old", "a", "b", "c"], transient: false }]);
  assert.equal(manager.undoCount, 1);

  manager.undo();
  assert.deepEqual(manager.list(), before);
  assert.equal(manager.undoCount, 0);

  manager.redo();
  assert.deepEqual(manager.list(), after);
});

test("CE#722 undo removes only the batch when other drawings were added around it", () => {
  const { manager } = setup();
  manager.duplicateToMarket("old", MARKET);
  const before = manager.list();
  manager.addDrawingsBatch([trend("a"), trend("b")]);
  manager.updateWithHistory("a", { color: "#ff0000" });
  manager.undo();
  manager.undo();
  assert.deepEqual(manager.list(), before);
});

test("CE#722 selects the batch only when asked", () => {
  const { manager, changes } = setup();
  manager.select("old");
  changes.length = 0;

  manager.addDrawingsBatch([trend("a")]);
  assert.equal(manager.selected?.id, "old");

  manager.addDrawingsBatch([trend("b"), trend("c")], { select: true });
  assert.equal(manager.selected?.id, "c");
  assert.deepEqual(manager.getSelectedIds(), ["b", "c"]);
  assert.equal(changes.length, 2);

  manager.undo();
  assert.equal(manager.selected, null);
});

test("CE#722 an invalid batch adds nothing", () => {
  const { manager, changes } = setup();
  const before = manager.list();
  const otherMarket = "BINANCE_FUTURES:ethusdt";
  manager.addDrawingsBatch([trend("eth", 100, otherMarket)]);
  manager.undo();
  changes.length = 0;

  for (const batch of [
    [],
    [trend("a"), trend("a")],
    [trend("a"), trend("old")],
    [trend("a"), trend("old", 100, otherMarket)],
    [trend("a"), trend(" ")],
    [trend("a"), trend(undefined)],
  ]) {
    assert.deepEqual(manager.addDrawingsBatch(batch, { select: true }), []);
  }
  assert.deepEqual(manager.list(), before);
  assert.equal(manager.undoCount, 0);
  assert.equal(manager.redoCount, 1, "a rejected batch keeps the redo history");
  assert.equal(changes.length, 0);
});

test("CE#722 the batch does not share state with the host's drawings and gets normalized", () => {
  const { manager } = setup();
  const source = trend("a");
  delete source.visible;
  manager.addDrawingsBatch([source]);
  source.points[0].price = 5;
  const stored = manager.findDrawingById("a");
  assert.equal(stored.points[0].price, 1_000);
  assert.equal(stored.visible, true);
  assert.equal(stored.schemaVersion, 2);
});
