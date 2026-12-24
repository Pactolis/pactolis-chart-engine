import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { DRAWING_HANDLE_HIT_RADIUS_PX, TOUCH_DRAWING_HANDLE_HIT_RADIUS_PX, drawingHandles } from "../dist/features/drawings/drawingHandles.js";

// CE#768: handles have their own hit test, the body moves the drawing, and nothing jumps to the pointer.
// Real units on purpose: 15m bars in milliseconds against prices, where time used to outweigh price.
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
const screenOf = (point) => ({ x: (point.time / BAR) * 8 + 4, y: 60_600 - point.price });
/** What ChartRuntime.screenToDrawingPoint returns without the magnet. */
const map = ({ x, y }) => ({ time: Math.round(x / 8) * BAR, price: 60_600 - y });

const drawing = (type, points, extra = {}) => ({
  schemaVersion: 2, id: extra.id ?? type, type, points, color: "#fff", lineWidth: 1.5, locked: false, visible: true, market: MARKET, ...extra,
});

function makeManager(drawings, selected = [drawings[0].id]) {
  const manager = new DrawingManager(() => {});
  manager.replace(drawings);
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, time);
  manager.selectMany(selected);
  return manager;
}

/** Press, move by (dx, dy) and release the way ChartInputController does. */
function drag(manager, from, dx, dy, options = {}) {
  const taken = manager.pointerDown(map(from), from, options);
  if (!taken) return false;
  const grab = manager.dragGrabOffset() ?? { x: 0, y: 0 };
  if (manager.isPointerDragActive()) manager.pointerMove(map({ x: from.x + dx - grab.x, y: from.y + dy - grab.y }));
  manager.pointerUp();
  return true;
}
const pointsOf = (manager, id) => manager.list().find((item) => item.id === id).points;
const shifted = (points, bars, dy) => points.map((point) => ({ time: point.time + bars * BAR, price: point.price - dy }));

/** Whole-pixel offsets inside a circle of the given radius. */
function* disc(radius) {
  for (let dx = -radius; dx <= radius; dx++) for (let dy = -radius; dy <= radius; dy++) if (Math.hypot(dx, dy) <= radius) yield [dx, dy];
}

const CASES = {
  trend: drawing("trend", [at(20, 400), at(60, 300)]),
  "steep trend, ends one bar apart": drawing("trend", [at(40, 500), at(41, 200)]),
  text: drawing("text", [at(40, 300), at(40, 300)], { text: "note" }),
  fibonacci: drawing("fibonacci-retracement", [at(20, 200), at(60, 400)]),
  "parallel channel": drawing("parallel-channel", [at(20, 400), at(60, 300), at(60, 380)]),
  rectangle: drawing("rectangle", [at(20, 200), at(60, 400)]),
};

for (const [name, item] of Object.entries(CASES)) {
  for (const touch of [false, true]) {
    test(`${name}: every ${touch ? "touch" : "mouse"} press inside the hit radius grabs that handle, even under another drawing`, () => {
      const cover = drawing("rectangle", [at(0, 1), at(99, 599)], { id: "cover" });
      const manager = makeManager([item, cover]);
      const handles = drawingHandles(manager.list()[0], view, time, touch);
      assert.ok(handles.length > 0);
      for (const handle of handles) {
        for (const [dx, dy] of disc(touch ? TOUCH_DRAWING_HANDLE_HIT_RADIUS_PX : DRAWING_HANDLE_HIT_RADIUS_PX)) {
          const press = { x: handle.x + dx, y: handle.y + dy };
          assert.equal(manager.pointerDown(map(press), press, { touch }), true);
          assert.deepEqual(manager.getSelectedIds(), [item.id]);
          assert.deepEqual(manager.editingPoint, { time: handle.time, price: handle.price }, `press ${dx},${dy} from handle ${handle.time}/${handle.price}`);
          manager.pointerUp();
        }
      }
      assert.equal(manager.undoCount, 0);
    });
  }
}

test("handles close together shrink to a third of their gap, so a small drawing can still be moved", () => {
  // 24px apart: 8px each, which leaves the middle for the body.
  const manager = makeManager([drawing("trend", [at(40, 300), at(43, 300)])]);
  const a = screenOf(at(40, 300));
  const press = (dx) => {
    manager.pointerDown(map({ x: a.x + dx, y: a.y }), { x: a.x + dx, y: a.y });
    const result = manager.isMovingSelection() ? "move" : manager.editingPoint.time;
    manager.pointerUp();
    return result;
  };
  assert.deepEqual([0, 8, 9, 12, 15, 16, 24].map(press), [0, 0, "move", "move", "move", 1, 1]);
});

test("dragging the body moves every anchor by the same amount as one undo step", () => {
  for (const [name, item, press] of [
    ["trend", CASES.trend, { x: 324, y: 350 }],
    ["rectangle", CASES.rectangle, { x: 300, y: 270 }],
    ["fibonacci", CASES.fibonacci, { x: 300, y: 300 }],
    ["brush", drawing("brush", [at(20, 300), at(30, 320), at(40, 300)]), { x: 204, y: 310 }],
  ]) {
    for (const selected of [[item.id], []]) {
      const manager = makeManager([item], selected);
      const before = pointsOf(manager, item.id);
      assert.equal(drag(manager, press, 40, 20), true, name);
      assert.deepEqual(pointsOf(manager, item.id), shifted(before, 5, 20), name);
      assert.equal(manager.undoCount, 1);
      manager.undo();
      assert.deepEqual(pointsOf(manager, item.id), before);
    }
  }
});

test("a grabbed handle keeps its distance to the pointer instead of jumping under it", () => {
  for (const [dx, dy] of [[0, 0], [7, 6], [-7, -6], [3, -9]]) {
    const manager = makeManager([CASES.trend]);
    const [a, b] = pointsOf(manager, "trend");
    const press = { x: screenOf(a).x + dx, y: screenOf(a).y + dy };
    drag(manager, press, 1, 1);
    assert.deepEqual(pointsOf(manager, "trend"), [{ time: a.time, price: a.price - 1 }, b], `1px from ${dx},${dy}`);
    drag(manager, { x: press.x, y: press.y + 1 }, 24, -10);
    assert.deepEqual(pointsOf(manager, "trend")[0], { time: a.time + 3 * BAR, price: a.price + 9 });
  }
});

test("rectangle corners edit two sides, side handles edit one, and small boxes hide the side handles", () => {
  const from = pointsOf(makeManager([CASES.rectangle]), "rectangle");
  const [a, b] = from; // a: left/top (164,200), b: right/bottom (484,400)
  const result = (press, dx, dy) => {
    const manager = makeManager([CASES.rectangle]);
    drag(manager, press, dx, dy);
    return pointsOf(manager, "rectangle");
  };
  // The corner no anchor sits on: right side from b, top side from a.
  assert.deepEqual(result({ x: 484, y: 200 }, 16, 10), [{ time: a.time, price: a.price - 10 }, { time: b.time + 2 * BAR, price: b.price }]);
  assert.deepEqual(result({ x: 324, y: 400 }, 40, 15), [a, { time: b.time, price: b.price - 15 }]);
  assert.deepEqual(result({ x: 164, y: 300 }, -16, 30), [{ time: a.time - 2 * BAR, price: a.price }, b]);

  const count = (item, touch = false) => drawingHandles(item, view, time, touch).length;
  assert.equal(count(CASES.rectangle), 8);
  assert.equal(count(drawing("rectangle", [at(20, 200), at(25, 240)])), 4);
  assert.equal(count(drawing("rectangle", [at(20, 200), at(28, 260)]), true), 4);
  assert.equal(count(drawing("session-box", [at(20, 200), at(60, 200)])), 2);
});

test("position levels, locked drawings, multi-selection and additive presses keep their behavior", () => {
  const position = drawing("long-position", [at(20, 300), at(60, 400), at(60, 200)], { id: "pos" });
  const level = makeManager([position]);
  drag(level, { x: 300, y: 204 }, 40, -20); // target level, away from every handle
  assert.deepEqual(pointsOf(level, "pos"), [position.points[0], position.points[1], { ...position.points[2], price: position.points[2].price + 20 }]);
  drag(level, { x: 300, y: 250 }, 40, 10); // between the levels
  assert.equal(pointsOf(level, "pos")[0].time, position.points[0].time + 5 * BAR);

  const locked = makeManager([drawing("trend", CASES.trend.points, { locked: true })]);
  drag(locked, screenOf(CASES.trend.points[0]), 40, 20);
  assert.deepEqual(pointsOf(locked, "trend"), CASES.trend.points);

  const other = drawing("trend", [at(70, 100), at(90, 100)], { id: "other" });
  const group = makeManager([CASES.trend, other], ["trend", "other"]);
  drag(group, screenOf(CASES.trend.points[0]), 8, 5);
  assert.deepEqual(pointsOf(group, "trend"), shifted(CASES.trend.points, 1, 5));
  assert.deepEqual(pointsOf(group, "other"), shifted(other.points, 1, 5));
  drag(group, screenOf(pointsOf(group, "other")[0]), 0, 0, { additive: true });
  assert.deepEqual(group.getSelectedIds(), ["trend"]);
});

test("hovering names the cursor and shows handles on that chart only, without selecting or cloning", () => {
  const position = drawing("long-position", [at(5, 480), at(15, 530), at(15, 430)], { id: "pos" });
  const manager = makeManager([CASES.rectangle, drawing("trend", [at(70, 100), at(90, 200)]), position, drawing("horizontal", [at(95, 550), at(95, 550)], { locked: true })], []);
  const hover = (x, y) => manager.hoverAt({ x, y }, view, time, MARKET);
  const arcs = (target) => {
    let count = 0;
    const ctx = new Proxy({}, { get: (_, key) => key === "arc" ? () => { count++; } : () => undefined, set: () => true });
    manager.renderSelection(ctx, target, time, MARKET);
    return count;
  };
  const realClone = globalThis.structuredClone;
  globalThis.structuredClone = () => { throw new Error("hover must not clone"); };
  try {
    assert.equal(hover(700, 500), null);
    assert.equal(arcs(view), 0);
    assert.equal(hover(300, 300), "move");
    assert.equal(arcs(view), 8);
    assert.equal(arcs({ ...view }), 0, "another chart on the same store shows nothing");
    assert.equal(hover(164, 200), "nwse-resize");
    assert.equal(hover(484, 200), "nesw-resize");
    assert.equal(hover(324, 200), "ns-resize");
    assert.equal(hover(484, 300), "ew-resize");
    assert.equal(hover(564, 100), "grab");
    assert.equal(hover(80, 483), "ns-resize");
    assert.equal(hover(80, 460), "move");
    assert.equal(hover(300, 550), "pointer");
    assert.equal(manager.hoverAt({ x: 300, y: 300 }, view, time, "OTHER:pair"), null);
    assert.equal(arcs(view), 0);
    hover(300, 300);
    manager.clearHover();
    assert.equal(arcs(view), 0);
    hover(300, 300);
    manager.releaseHitTestContext(view);
    assert.equal(arcs(view), 0, "a disposed chart's view is not kept");
    assert.deepEqual(manager.getSelectedIds(), []);
  } finally {
    globalThis.structuredClone = realClone;
  }
});
