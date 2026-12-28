// #787: the Wyckoff accumulation and distribution tools: event labels, trading range, phases and storage.
// View mapping used throughout: screen x = 8*t + 4, y = 600 - p (indexForTime is the identity).
import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager, WYCKOFF_EVENTS, loadExtendedDrawingTools, wyckoffLabelChoices } from "../dist/features/drawings/drawingManager.js";
import { drawingStylePresetFromDrawing, normalizeDrawing, vertexLimits } from "../dist/features/drawings/drawingPrimitives.js";
import { toolsForGroup } from "../dist/features/drawings/toolRegistry.js";

const pattern = await loadExtendedDrawingTools();
const MARKET = "BINANCE_FUTURES:btcusdt";
const ACC = "wyckoff-accumulation";
const DIST = "wyckoff-distribution";
const PRICES = [300, 200, 300, 210, 180, 200, 330, 300];
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex(index) { return index * 8; },
  indexOfX(x) { return x / 8; },
  yOfPrice(price) { return 600 - price; },
};
const timeCtx = { indexForTime: (t) => t, timeForIndex: (i) => i };
const screenOf = (p) => ({ x: 8 * p.time + 4, y: 600 - p.price });
const at = (prices) => prices.map((price, index) => ({ time: 10 + index * 5, price }));
const mirrored = (prices) => prices.map((price) => 500 - price);

function drawing(type, pointLabels, extra = {}) {
  const points = at(pointLabels.map((_, index) => PRICES[index % PRICES.length]));
  return { schemaVersion: 2, id: extra.id ?? type, type, points, pointLabels, color: "#ffffff", lineWidth: 1, locked: false, visible: true, market: MARKET, ...extra };
}

function makeManager(drawings = []) {
  const manager = new DrawingManager(() => {});
  manager.replace(drawings);
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  return manager;
}

function click(manager, point) {
  manager.pointerDown(point, screenOf(point));
  manager.pointerUp();
}

function rendered(manager) {
  const words = [];
  const lines = [];
  let from = null;
  const ctx = new Proxy({}, {
    get(target, key) {
      if (key === "fillText") return (text) => { words.push(text); };
      if (key === "moveTo") return (x, y) => { from = [x, y]; };
      if (key === "lineTo") return (x, y) => { lines.push([...from, x, y]); from = [x, y]; };
      if (key in target) return target[key];
      return () => undefined;
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  manager.render(ctx, view, timeCtx, undefined, undefined, MARKET);
  return { words, lines };
}

const phases = (type, labels) => pattern.wyckoffPhases(drawing(type, labels)).map(({ name, from, to }) => `${name} ${from}-${to}`);

test("both schematics take their events in order without any extra call", () => {
  assert.deepEqual(toolsForGroup("patterns").map((tool) => tool.type).slice(7, 9), [ACC, DIST]);
  for (const [type, prices] of [[ACC, PRICES], [DIST, mirrored(PRICES)]]) {
    assert.deepEqual(vertexLimits(type), { min: 3, max: 40 });
    const manager = makeManager();
    manager.setTool(type);
    const events = [...WYCKOFF_EVENTS[type]];
    const points = at(prices);
    points.forEach((point, index) => {
      const { nextLabel, placedAnchors } = manager.getPlacementStatus();
      assert.deepEqual([nextLabel, placedAnchors], [events[index], index]);
      click(manager, point);
    });
    assert.equal(manager.getPlacementStatus().nextLabel, null, "after the last event the points have none");
    manager.pointerMove({ time: 90, price: 400 });
    assert.equal(manager.finishDraft(), true);
    const [saved] = manager.list();
    assert.deepEqual([saved.points, saved.pointLabels], [points, events]);
    for (const event of events) assert.ok(rendered(manager).words.includes(event), event);
  }
});

test("setDraftLabel skips, repeats and leaves out events, from the first point on", () => {
  const manager = makeManager();
  assert.equal(manager.setDraftLabel("SC"), false, "no tool");
  manager.setTool(ACC);
  assert.equal(manager.setDraftLabel("SC"), true, "PS skipped before the first click");
  assert.equal(manager.getPlacementStatus().nextLabel, "SC");
  const steps = [
    // [label to set or undefined to take the suggestion, suggestion after the click]
    [undefined, "AR"],
    [undefined, "ST"],
    [null, "ST"],
    [undefined, "Spring"],
    ["ST", "Spring"],
    [undefined, "Test"],
    ["LPS", null],
    ["SOS", "LPS"],
  ];
  steps.forEach(([label, next], index) => {
    if (label !== undefined) assert.equal(manager.setDraftLabel(label), true);
    click(manager, { time: 10 + index * 5, price: PRICES[index] });
    assert.equal(manager.getPlacementStatus().nextLabel, next, `after point ${index}`);
  });
  assert.equal(manager.setDraftLabel("UTAD"), false, "not an accumulation event");
  assert.equal(manager.getPlacementStatus().nextLabel, "LPS");
  manager.finishDraft();
  const expected = ["SC", "AR", null, "ST", "ST", "Spring", "LPS", "SOS"];
  assert.deepEqual(manager.list()[0].pointLabels, expected);
  assert.equal(manager.setDraftLabel("SC"), false, "no draft and no tool any more");
  manager.setTool(ACC);
  assert.equal(manager.getPlacementStatus().nextLabel, "PS", "a new schematic starts over");
  manager.setTool("harmonic-abcd");
  click(manager, { time: 1, price: 1 });
  assert.equal(manager.setDraftLabel("SC"), false, "other patterns keep their letters");
  assert.equal("pointLabels" in manager.list().at(-1), false);
});

test("a distribution takes a Test only after its UTAD, and SOW follows it", () => {
  assert.deepEqual(wyckoffLabelChoices(DIST, ["BC", "UT"]), [...WYCKOFF_EVENTS[DIST]]);
  assert.deepEqual(wyckoffLabelChoices(DIST, ["UTAD"]), ["PSY", "BC", "AR", "ST", "UT", "UTAD", "Test", "SOW", "LPSY"]);
  const manager = makeManager();
  manager.setTool(DIST);
  manager.setDraftLabel("UTAD");
  assert.equal(manager.setDraftLabel("Test"), false);
  click(manager, { time: 10, price: 300 });
  assert.deepEqual(manager.getPlacementStatus().labelChoices.includes("Test"), true);
  assert.equal(manager.setDraftLabel("Test"), true);
  click(manager, { time: 20, price: 200 });
  assert.equal(manager.getPlacementStatus().nextLabel, "SOW");
});

test("placement: fewer than three points cancel, the fortieth finishes, and labels stay in step with points", () => {
  const short = makeManager();
  short.setTool(ACC);
  for (const point of at([300, 200])) click(short, point);
  assert.equal(short.finishDraft(), false);
  assert.equal(short.list().length, 0);
  const full = makeManager();
  full.setTool(DIST);
  for (let index = 0; index < 40; index++) click(full, { time: index * 2, price: index % 2 ? 100 : 300 });
  assert.equal(full.hasDraft(), false);
  const [saved] = full.list();
  assert.deepEqual([saved.points.length, saved.pointLabels.length], [40, 40]);
  assert.deepEqual(saved.pointLabels.slice(7, 10), ["LPSY", null, null]);
});

test("a resumed schematic suggests the next event, and cancelling brings the old labels back", () => {
  const manager = makeManager([drawing(ACC, ["PS", "SC", null, "AR"])]);
  const before = manager.list();
  assert.equal(manager.resumeDraft(ACC), true);
  assert.equal(manager.getPlacementStatus().nextLabel, "ST");
  manager.setDraftLabel("Spring");
  click(manager, { time: 30, price: 180 });
  manager.cancelDraft();
  assert.deepEqual(manager.list(), before);
  manager.resumeDraft(ACC);
  click(manager, { time: 30, price: 210 });
  manager.finishDraft();
  assert.deepEqual(manager.list()[0].pointLabels, ["PS", "SC", null, "AR", "ST"]);
  manager.undo();
  assert.deepEqual(manager.list(), before);
});

test("a finished drawing's label changes as one undo step", () => {
  const manager = makeManager([drawing(ACC, ["PS", "SC", "AR", "ST"])]);
  manager.updateWithHistory(ACC, { pointLabels: ["PS", "SC", "AR", "Spring"] });
  assert.deepEqual([manager.list()[0].pointLabels.at(-1), manager.undoCount], ["Spring", 1]);
  assert.ok(rendered(manager).words.includes("Spring"));
  manager.undo();
  assert.equal(manager.list()[0].pointLabels.at(-1), "ST");
});

test("the range follows SC and AR, or BC and AR, and needs both", () => {
  const range = (type, labels) => pattern.wyckoffRange(drawing(type, labels));
  assert.deepEqual(range(ACC, ["PS", "SC", "AR", "ST"]), { from: 1, low: 200, high: 300 });
  assert.deepEqual(range(DIST, ["PSY", "AR", "BC", "ST"]), { from: 1, low: 200, high: 300 }, "support is AR, resistance BC");
  assert.deepEqual(range(ACC, ["SC", "AR", "SC", "AR"]), { from: 0, low: 200, high: 300 }, "the first of each counts");
  for (const [type, labels] of [[ACC, ["PS", "SC", "ST"]], [ACC, ["PS", "AR", "ST"]], [DIST, ["PSY", "SC", "AR"]]]) assert.equal(range(type, labels), null);
  assert.equal(pattern.wyckoffRange({ ...drawing(ACC, ["SC", "AR", "ST"]), pointLabels: undefined }), null);

  const manager = makeManager([drawing(ACC, ["PS", "SC", "AR", "ST"])]);
  // SC sits at t=15, the last point at t=25; both lines run between them.
  const border = (price) => rendered(manager).lines.some(([x1, y1, x2, y2]) => x1 === 124 && x2 === 204 && y1 === 600 - price && y2 === y1);
  assert.deepEqual([border(200), border(300)], [true, true]);
  manager.select(ACC);
  const climax = { time: 15, price: 200 };
  manager.pointerDown(climax, screenOf(climax));
  manager.pointerMove({ time: 15, price: 150 });
  manager.pointerUp();
  assert.deepEqual([border(200), border(150), border(300)], [false, true, true], "dragging SC moves the support");
  manager.updateWithHistory(ACC, { showRange: false });
  assert.deepEqual([border(150), border(300)], [false, false]);
});

test("phases: the full schematic, and the ones without a Spring, without an ST and with several", () => {
  assert.deepEqual(phases(ACC, ["PS", "SC", "AR", "ST", null, "Spring", "Test", "SOS", "LPS", null]), ["A 0-3", "B 3-4", "C 4-6", "D 6-8", "E 8-9"]);
  assert.deepEqual(phases(DIST, ["PSY", "BC", "AR", "ST", "UT", "UTAD", "SOW", "LPSY", null]), ["A 0-3", "B 3-4", "C 4-5", "D 5-7", "E 7-8"]);
  assert.deepEqual(phases(DIST, ["BC", "AR", "ST", "UT", "UTAD", "Test", "SOW", "LPSY", null]), ["A 0-2", "B 2-3", "C 3-5", "D 5-7", "E 7-8"]);
  assert.deepEqual(phases(ACC, ["PS", "SC", "AR", "ST", "SOS", "LPS", null]), ["A 0-3", "B-D 3-5", "E 5-6"], "no Spring");
  assert.deepEqual(phases(ACC, ["PS", "SC", "AR", null, "Spring", "SOS", "LPS", null]), ["A-B 0-3", "C 3-4", "D 4-6", "E 6-7"], "no ST");
  assert.deepEqual(phases(ACC, ["SC", "AR", "SOS", "LPS", null]), ["A-D 0-3", "E 3-4"], "neither");
  assert.deepEqual(phases(ACC, ["SC", "AR", "ST", "ST", "ST", "Spring", "SOS", "LPS", null]), ["A 0-2", "B 2-4", "C 4-5", "D 5-7", "E 7-8"], "the first ST ends A");
  assert.deepEqual(phases(ACC, ["SC", "AR", "ST", "Spring", "SOS", "LPS", null, "LPS", null]), ["A 0-2", "C 2-3", "D 3-7", "E 7-8"], "B has no width; the last LPS starts E");
});

test("phases: E waits for a point after the last LPS, and an unfinished schematic has no errors", () => {
  assert.deepEqual(phases(ACC, ["SC", "AR", "ST", "SOS", "LPS"]), ["A 0-2", "B-D 2-4"]);
  assert.deepEqual(phases(ACC, ["SC", "AR", "ST"]), ["A 0-2"]);
  assert.deepEqual(phases(ACC, ["Spring", "Test", "SOS"]), ["C 0-1", "D 1-2"]);
  assert.deepEqual(phases(ACC, ["LPS", "SC", "Spring", "SOS"]), ["A-B 0-1", "C 1-2", "D 2-3"], "an LPS before the Spring starts nothing");
  assert.deepEqual(phases(ACC, [null, null, null]), ["A-D 0-2"]);
  assert.deepEqual(pattern.wyckoffPhases({ ...drawing(ACC, ["SC", "AR"]), type: "trend" }), []);
  const manager = makeManager([drawing(ACC, ["PS", "SC", "AR", "ST", "SOS", "LPS"])]);
  assert.ok(rendered(manager).words.includes("B-D"));
  // The ST at t=25 (x 204, y 390) ends phase A: its border runs above and below the point but not over its label.
  const border = rendered(manager).lines.filter(([x1, , x2]) => x1 === 204 && x2 === 204).map(([, y1, , y2]) => [y1, y2]);
  assert.equal(border.length, 2);
  for (const [from, to] of border) assert.ok(to < 390 - 20 || from > 390 + 20, `${from}-${to}`);
  manager.updateWithHistory(ACC, { showPhases: false });
  assert.ok(!rendered(manager).words.includes("B-D"));
});

test("storage: labels round trip, and short, long, unknown or odd ones are repaired", () => {
  const saved = [drawing(ACC, ["SC", null, "AR", "ST"], { showRange: false, showPhases: true }), { ...drawing(DIST, ["BC", "AR", "ST"]), pointLabels: undefined }];
  delete saved[1].pointLabels;
  const json = JSON.stringify(makeManager(saved).list());
  assert.equal(JSON.stringify(makeManager(JSON.parse(json)).list()), json);
  const [labelled, bare] = JSON.parse(json);
  assert.deepEqual([labelled.pointLabels, labelled.showRange, labelled.showPhases], [["SC", null, "AR", "ST"], false, true]);
  assert.equal("pointLabels" in bare, false);
  const repaired = (pointLabels, type = ACC) => normalizeDrawing({ ...drawing(type, [null, null, null]), pointLabels }).pointLabels;
  assert.deepEqual(repaired(["SC"]), ["SC", null, null]);
  assert.deepEqual(repaired(["SC", "AR", "ST", "SOS", "LPS"]), ["SC", "AR", "ST"]);
  assert.deepEqual(repaired(["SC", "UTAD", 7]), ["SC", null, null]);
  assert.deepEqual(repaired(["UTAD", "Test", "toString"], DIST), ["UTAD", "Test", null]);
  for (const odd of ["SC", 5, null, {}]) assert.deepEqual(repaired(odd), [null, null, null]);
  assert.equal("pointLabels" in normalizeDrawing({ ...drawing(ACC, ["SC", "AR"]), type: "trend" }), false);
  for (const type of [ACC, DIST]) assert.doesNotThrow(() => rendered(makeManager([{ ...drawing(type, [null, null, null]), pointLabels: ["x"] }])));
});

test("templates carry the two switches but never the events", () => {
  const style = drawingStylePresetFromDrawing(drawing(ACC, ["SC", "AR", "ST"], { showRange: false, showPhases: false }));
  assert.deepEqual([style.showRange, style.showPhases, "pointLabels" in style], [false, false, false]);
  const manager = makeManager([drawing(ACC, ["SC", "AR", "ST"], { showRange: false }), drawing("harmonic-abcd", [null, null, null])]);
  manager.select(ACC);
  manager.copySelectedStyle();
  manager.select("harmonic-abcd");
  manager.pasteStyleToSelected();
  assert.deepEqual(["showRange", "pointLabels"].map((key) => key in manager.list()[1]), [false, false]);
});
