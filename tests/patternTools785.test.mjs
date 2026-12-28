// #785: chart-pattern tools: shared placement, resume, storage, and the harmonic XABCD and ABCD tools.
// View mapping used throughout: screen x = 8*t + 4, y = 600 - p (indexForTime is the identity).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PriceRange } from "../dist/core/model/priceRange.js";
import { DrawingManager, HARMONIC_PATTERN_IDS, extendedDrawingTools, isResumableDrawing, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { drawingStylePresetFromDrawing, normalizeDrawing, vertexLimits } from "../dist/features/drawings/drawingPrimitives.js";
import { DRAWING_TOOL_GROUPS, getDrawingTool } from "../dist/features/drawings/toolRegistry.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import { uiColor } from "../dist/core/ui/seriesPalette.js";
import { checkDefaultImportGraph } from "../scripts/check-default-import-graph.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const COLOR = "#ffffff";
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex(index) { return index * 8; },
  indexOfX(x) { return x / 8; },
  yOfPrice(price) { return 600 - price; },
  priceRange() { return new PriceRange(0, 600); },
};
const timeCtx = { indexForTime: (t) => t, timeForIndex: (i) => i };
const screenOf = (p) => ({ x: 8 * p.time + 4, y: 600 - p.price });

// Before anything loads the module: the placement status has to live with that.
const moduleAtStart = extendedDrawingTools();
const notifications = [];
const early = new DrawingManager(() => {}, () => { notifications.push(early.getPlacementStatus()?.nextLabel); });
early.setMarket(MARKET);
early.setTool("harmonic-xabcd");
early.pointerDown({ time: 1, price: 1 });
const labelBeforeLoad = early.getPlacementStatus().nextLabel;
const pattern = await loadExtendedDrawingTools();
await Promise.resolve();

const FULL = {
  gartley: [100, 200, 138.2, 177.4, 121.4],
  bat: [100, 200, 155.9, 183.9, 111.4],
  "alt-bat": [100, 200, 161.8, 186.0, 87.0],
  butterfly: [100, 200, 121.4, 171.2, 73.0],
  crab: [100, 200, 150.0, 181.7, 38.2],
  "deep-crab": [100, 200, 111.4, 167.6, 38.2],
  shark: [100, 200, 150.0, 218.7, 99.1],
  cypher: [100, 200, 150.0, 234.3, 128.7],
};
const NO_NAME = [100, 200, 130.0, 170.0, 145.0];
const mirrored = (prices) => prices.map((price) => 300 - price);
const at = (prices) => prices.map((price, index) => ({ time: 10 + index * 10, price }));

function drawing(type, points, extra = {}) {
  return { schemaVersion: 2, id: extra.id ?? type, type, points, color: COLOR, lineWidth: 1, locked: false, visible: true, market: MARKET, ...extra };
}

function makeManager(drawings = []) {
  const saves = [];
  const tools = [];
  const manager = new DrawingManager((list, transient) => { if (!transient) saves.push(list); }, (tool) => tools.push(tool));
  manager.replace(drawings);
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  return Object.assign(manager, { saves, tools });
}

function click(manager, point) {
  manager.pointerDown(point, screenOf(point));
  manager.pointerUp();
}

/** Draws on a context that keeps every text with its color, and every stroked path. */
function rendered(manager, asOfTime) {
  const texts = [];
  const lines = [];
  let from = null;
  const state = { calls: [] };
  const ctx = new Proxy(state, {
    get(target, key) {
      if (key === "fillText") return (text, x, y) => { texts.push({ text, x, y, color: target.fillStyle }); };
      if (key === "moveTo") return (x, y) => { from = [x, y]; };
      if (key === "lineTo") return (x, y) => { lines.push([...from, x, y]); from = [x, y]; };
      if (key in target) return target[key];
      return () => undefined;
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  manager.render(ctx, view, asOfTime === undefined ? timeCtx : { ...timeCtx, asOfTime }, undefined, undefined, MARKET);
  return { texts, lines, words: texts.map((item) => item.text) };
}

function withLocale(locale, run) {
  const previous = chartLocale();
  configureChartLocale({ ...previous, locale: () => locale, translate: (key) => key });
  try { return run(); } finally { configureChartLocale(previous); }
}

test("registry: the patterns group holds both tools, and the vertex limits match the labels", () => {
  assert.deepEqual(DRAWING_TOOL_GROUPS.find((group) => group.id === "patterns").tools.slice(0, 2), ["harmonic-xabcd", "harmonic-abcd"]);
  for (const type of ["harmonic-xabcd", "harmonic-abcd"]) {
    assert.equal(getDrawingTool(type).pointsRequired, 2, type);
    const { max } = vertexLimits(type);
    assert.equal(pattern.patternPointLabel({ type }, max) ?? null, null);
    assert.notEqual(pattern.patternPointLabel({ type }, max - 1), null);
  }
  assert.deepEqual(vertexLimits("harmonic-xabcd"), { min: 4, max: 5 });
  assert.deepEqual(vertexLimits("harmonic-abcd"), { min: 3, max: 4 });
  assert.equal(vertexLimits("trend"), null);
  assert.deepEqual(pattern.HARMONIC_PATTERNS.map((item) => item.id), HARMONIC_PATTERN_IDS);
});

test("names: rising and falling samples of all eight patterns, and none for a sample outside every tolerance", () => {
  for (const [id, prices] of Object.entries(FULL)) {
    assert.equal(pattern.matchHarmonicPattern(at(prices)), id, `${id} rising`);
    assert.equal(pattern.matchHarmonicPattern(at(mirrored(prices))), id, `${id} falling`);
  }
  assert.equal(pattern.matchHarmonicPattern(at(NO_NAME)), null);
  assert.equal(pattern.matchHarmonicPattern(at(mirrored(NO_NAME))), null);
});

test("names: points that do not zigzag, run back in time, pass X with B or are flat get none", () => {
  const shark = FULL.shark;
  assert.equal(pattern.matchHarmonicPattern(at([100, 200, 210, 177.4, 121.4])), null, "B beyond A");
  assert.equal(pattern.matchHarmonicPattern(at([100, 200, 138.2, 130, 121.4])), null, "C below B");
  assert.equal(pattern.matchHarmonicPattern(at([100, 200, 138.2, 177.4, 190])), null, "D above C");
  assert.equal(pattern.matchHarmonicPattern(at([100, 100, 100, 100, 100])), null);
  assert.equal(pattern.matchHarmonicPattern(at(FULL.gartley).slice(0, 4)), null, "D missing");
  // Shark does not check B, so only the X rule keeps this one out: BC/AB is 1.2 and CD/XC is 1.
  assert.equal(pattern.matchHarmonicPattern(at([100, 200, 100, 220, 100])), "shark", "B on X is not past it");
  assert.equal(pattern.matchHarmonicPattern(at([100, 200, 99, 220, 100])), null, "B past X");
  const backwards = at(shark);
  backwards[4].time = backwards[3].time - 1;
  assert.equal(pattern.matchHarmonicPattern(backwards), null);
  backwards[4].time = backwards[3].time;
  assert.equal(pattern.matchHarmonicPattern(backwards), "shark", "two pivots may share a bar");
});

test("tolerance is relative, inclusive, clamped to 1-10%, and the closest of two fitting patterns wins", () => {
  // Bat D is 0.886: with 5% it runs from 0.8417 to 0.9303.
  const bat = (d) => at([100, 200, 155.9, 183.9, 200 - d * 100]);
  assert.equal(pattern.matchHarmonicPattern(bat(0.886 * 1.05), 0.05), "bat");
  assert.equal(pattern.matchHarmonicPattern(bat(0.886 * 0.95), 0.05), "bat");
  assert.equal(pattern.matchHarmonicPattern(bat(0.886 * 1.051), 0.05), null);
  assert.equal(pattern.matchHarmonicPattern(bat(0.886 * 1.051)), null, "5% by default");
  assert.equal(pattern.matchHarmonicPattern(bat(0.886 * 1.051), 0.06), "bat");
  assert.equal(pattern.matchHarmonicPattern(bat(0.886 * 1.12), 5), null, "never above 10%");
  // At 10% this one fits Shark (BC/AB 1.618+9%, CD/XC -9%) and Cypher (all inside); Cypher is closer.
  const both = at([100, 200, 145, 145 + 55 * 1.76, 0]);
  both[4].price = both[3].price - (both[3].price - 100) * 0.81;
  const fits = (id) => {
    const { b, c, d } = pattern.HARMONIC_PATTERNS.find((item) => item.id === id);
    const inside = (ratio, [low, high]) => {
      const value = pattern.patternRatio(ratio, both, 1);
      return value >= low * 0.9 && value <= high * 1.1;
    };
    return (!b || inside("AB/XA", b)) && inside(c.ratio, c.range) && inside(d.ratio, d.range);
  };
  assert.deepEqual([fits("shark"), fits("cypher")], [true, true]);
  assert.equal(pattern.matchHarmonicPattern(both, 0.1), "cypher");
});

test("D zones: every pattern B and C fit, only the chosen one, and CD = AB for the ABCD tool", () => {
  // B at 0.45 of XA and C at 0.6 of AB fit Bat and Crab.
  const abc = at([100, 200, 155, 182]);
  const zones = pattern.harmonicTargets(abc);
  assert.deepEqual(zones.map((zone) => zone.pattern), ["bat", "crab"]);
  assert.ok(Math.abs(zones[0].low - (200 - 88.6 * 1.05)) < 1e-9);
  assert.ok(Math.abs(zones[0].high - (200 - 88.6 * 0.95)) < 1e-9);
  assert.deepEqual(pattern.harmonicTargets(abc, undefined, "crab").map((zone) => zone.pattern), ["crab"]);
  assert.deepEqual(pattern.harmonicTargets(abc, undefined, "gartley").map((zone) => zone.pattern), ["gartley"], "a chosen pattern shows its zone even when B or C miss");
  // Shark's D is a range of its own, so the tolerance does not widen it.
  const [shark] = pattern.harmonicTargets(at(FULL.shark).slice(0, 4), 0.1, "shark");
  assert.ok(Math.abs(shark.high - (218.7 - 118.7 * 0.886)) < 1e-9);
  assert.ok(Math.abs(shark.low - (218.7 - 118.7 * 1.13)) < 1e-9);
  // Every sample's D falls in its own zone, both ways round.
  for (const [id, prices] of Object.entries(FULL)) {
    for (const side of [prices, mirrored(prices)]) {
      const zone = pattern.harmonicTargets(at(side).slice(0, 4)).find((item) => item.pattern === id);
      assert.ok(zone && side[4] >= zone.low && side[4] <= zone.high, id);
    }
  }
  assert.deepEqual(pattern.patternTargets(drawing("harmonic-abcd", at([200, 150, 180]))), [{ pattern: null, low: 130, high: 130 }]);
  assert.deepEqual(pattern.patternTargets(drawing("harmonic-abcd", at([200, 150, 180, 130]))), []);
});

test("placement: every click takes the next letter, the next point follows the pointer, and the last one finishes", () => {
  for (const [type, prices, letters] of [["harmonic-xabcd", FULL.gartley, "XABCD"], ["harmonic-abcd", [200, 150, 180, 130], "ABCD"]]) {
    const manager = makeManager();
    manager.setTool(type);
    const { min } = vertexLimits(type);
    if (type === "harmonic-xabcd") {
      assert.deepEqual(manager.getPlacementStatus(), {
        state: "placing",
        remainingAnchors: min,
        requiredAnchors: min,
        placedAnchors: 0,
        nextLabel: "X",
        resumed: false,
      });
    } else {
      assert.equal(manager.getPlacementStatus(), null);
    }
    const points = at(prices);
    points.slice(0, -1).forEach((point, index) => {
      click(manager, point);
      assert.deepEqual(manager.getPlacementStatus(), {
        state: "placing",
        remainingAnchors: Math.max(1, min - index - 1),
        requiredAnchors: min,
        placedAnchors: index + 1,
        nextLabel: letters[index + 1],
        resumed: false,
      });
      manager.pointerMove(points[index + 1]);
      const { words, lines } = rendered(manager);
      for (const letter of letters.slice(0, index + 2)) assert.ok(words.includes(letter), `${type} previews ${letter}`);
      const next = screenOf(points[index + 1]);
      assert.ok(lines.some(([, , x, y]) => x === next.x && y === next.y));
    });
    click(manager, points.at(-1));
    assert.equal(manager.hasDraft(), false);
    assert.equal(manager.activeTool, null);
    assert.equal(manager.consumeFinishedPlacement(), true);
    assert.deepEqual(manager.list().map((item) => item.points), [points]);
    assert.equal(manager.list()[0].dataState, "ready");
    manager.undo();
    assert.equal(manager.list().length, 0);
    manager.redo();
    assert.deepEqual(manager.list()[0].points, points);
  }
});

test("placement: finishing below the minimum cancels, at or above it keeps the placed points; a double-click adds no point", () => {
  for (const type of ["harmonic-xabcd", "harmonic-abcd"]) {
    const { min } = vertexLimits(type);
    const points = at(FULL.gartley);
    const placed = (count) => {
      const manager = makeManager();
      manager.setTool(type);
      for (const point of points.slice(0, count)) click(manager, point);
      manager.pointerMove(points[count]);
      return manager;
    };
    const short = placed(min - 1);
    assert.equal(short.finishDraft(), false);
    assert.equal(short.list().length, 0);
    assert.equal(short.canUndo, false);
    const enough = placed(min);
    assert.equal(enough.finishDraft(), true);
    assert.deepEqual(enough.list()[0].points, points.slice(0, min));
    const doubled = placed(min);
    click(doubled, points[min - 1]);
    assert.equal(doubled.hasDraft(), false);
    assert.deepEqual(doubled.list()[0].points, points.slice(0, min));
    assert.equal(doubled.consumeFinishedPlacement(), true);
  }
});

test("a double-click finishes where wide columns or the magnet put the point away from the pointer", () => {
  for (const type of ["polyline", "harmonic-abcd"]) {
    const manager = makeManager();
    manager.setHitTestContext({ ...view, colWidth: 40, xOfIndex: (index) => index * 40 }, timeCtx);
    manager.setTool(type);
    const press = (point) => {
      // 30 px left of the column's centre and 12 px above the snapped price.
      manager.pointerDown(point, { x: point.time * 40 - 10, y: 600 - point.price - 12 });
      manager.pointerUp();
    };
    const points = [200, 150, 180].map((price, index) => ({ time: 2 + index * 2, price }));
    points.forEach(press);
    assert.equal(manager.hasDraft(), true, type);
    press(points[2]);
    assert.equal(manager.hasDraft(), false, type);
    assert.deepEqual(manager.list()[0].points, points, type);
  }
});

test("the next letter arrives with the module, and the host is told", () => {
  assert.equal(moduleAtStart, null);
  assert.equal(labelBeforeLoad, null);
  assert.equal(notifications.at(-1), "A");
});

test("chart text: letters, name, ratios and zones follow the points", () => {
  withLocale("tr-TR", () => {
    const bat = makeManager([drawing("harmonic-xabcd", at(FULL.bat), { id: "bat" })]);
    let { words } = rendered(bat);
    for (const word of ["X", "A", "B", "C", "D", "Yarasa", "0.441", "0.635", "2.589", "0.886"]) assert.ok(words.includes(word), word);
    // Dragging D up to the 0.786 level loses the name and rewrites its ratio.
    bat.select("bat");
    const d = at(FULL.bat)[4];
    bat.pointerDown(d, screenOf(d));
    bat.pointerMove({ ...d, price: 121.4 });
    bat.pointerUp();
    ({ words } = rendered(bat));
    assert.ok(words.includes("0.786") && !words.includes("Yarasa") && !words.includes("0.886"));
    assert.ok(words.includes("Harmonik XABCD 1"), "without a match the tool's own name shows");
    bat.updateWithHistory("bat", { text: "Benim" });
    assert.ok(rendered(bat).words.includes("Benim"));
    bat.updateWithHistory("bat", { text: "", showRatios: false, showLabel: false });
    assert.deepEqual(rendered(bat).words, ["X", "A", "B", "C", "D"]);
  });
  withLocale("en-US", () => assert.ok(rendered(makeManager([drawing("harmonic-xabcd", at(FULL.bat))])).words.includes("Bat")));
});

test("chart text: a pattern measured another way names its ratio", () => {
  const labels = (id) => pattern.patternRatioLabels(drawing("harmonic-xabcd", at(FULL[id]))).map((item) => item.text);
  assert.deepEqual(labels("cypher"), ["0.500", "XC/XA 1.343", "1.253", "CD/XC 0.786"]);
  assert.deepEqual(labels("gartley"), ["0.618", "0.634", "1.429", "0.786"]);
  assert.deepEqual(pattern.patternRatioLabels(drawing("harmonic-abcd", at([200, 150, 180, 130]))).map((item) => item.text), ["0.600", "1.667"]);
});

test("a chosen pattern keeps its name and marks only the ratios outside its tolerance", () => {
  const chosen = drawing("harmonic-xabcd", at(FULL.bat), { harmonicPattern: "gartley" });
  assert.deepEqual(pattern.patternRatioLabels(chosen).map((item) => item.warning), [true, false, false, true]);
  withLocale("en-US", () => {
    const { texts } = rendered(makeManager([chosen]));
    assert.ok(texts.some((item) => item.text === "Gartley"));
    assert.equal(texts.find((item) => item.text === "0.441").color, uiColor.warn);
    assert.equal(texts.find((item) => item.text === "0.635").color, COLOR);
  });
  assert.ok(pattern.patternRatioLabels({ ...chosen, harmonicPattern: "bat" }).every((item) => !item.warning));
  assert.ok(pattern.patternRatioLabels({ ...chosen, harmonicPattern: undefined }).every((item) => !item.warning));
  // Shark leaves B unchecked.
  assert.equal(pattern.patternRatioLabels({ ...chosen, harmonicPattern: "shark" })[0].warning, false);
});

test("D zones show once C is placed, while D follows the pointer, and go when D is placed", () => {
  withLocale("en-US", () => {
    const points = at([100, 200, 155, 182, 111.4]);
    const manager = makeManager();
    manager.setTool("harmonic-xabcd");
    const zones = () => rendered(manager).words.filter((word) => word === "Bat" || word === "Crab").sort();
    for (const point of points.slice(0, 3)) click(manager, point);
    manager.pointerMove(points[3]);
    assert.deepEqual(zones(), [], "C still follows the pointer");
    click(manager, points[3]);
    manager.pointerMove({ time: 50, price: 160 });
    assert.deepEqual(zones(), ["Bat", "Crab"]);
    manager.finishDraft();
    assert.deepEqual(zones(), ["Bat", "Crab"], "a pattern finished at C keeps its zones");
    manager.resumeDraft(manager.list()[0].id);
    click(manager, points[4]);
    assert.deepEqual(zones(), ["Bat"], "only the name is left");
  });
});

test("ratios read price differences, so a chart with a logarithmic scale draws the same numbers", () => {
  const manager = makeManager([drawing("harmonic-xabcd", at(FULL.gartley))]);
  const linear = rendered(manager).words;
  const { yOfPrice } = view;
  view.yOfPrice = (price) => 600 - 100 * Math.log(price);
  try { assert.deepEqual(rendered(manager).words, linear); } finally { view.yOfPrice = yOfPrice; }
});

test("resume: the missing point is one undo step that keeps id, style and place in the list", () => {
  const points = at(FULL.gartley);
  const saved = [
    drawing("trend", at([1, 2]), { id: "below" }),
    drawing("harmonic-xabcd", points.slice(0, 4), { id: "abc", color: "#123456", text: "Plan", ratioTolerance: 0.07 }),
    drawing("trend", at([3, 4]), { id: "above" }),
  ];
  const manager = makeManager(saved);
  const before = manager.list();
  assert.equal(manager.resumeDraft("abc"), true);
  assert.equal(manager.activeTool, "harmonic-xabcd");
  assert.deepEqual(manager.getPlacementStatus(), { state: "placing", remainingAnchors: 1, requiredAnchors: 4, placedAnchors: 4, nextLabel: "D", resumed: true });
  manager.pointerMove({ time: 49, price: 130 });
  assert.ok(rendered(manager).lines.some(([, , x, y]) => x === 396 && y === 470), "the next point follows the pointer");
  click(manager, points[4]);
  assert.equal(manager.hasDraft(), false);
  const after = manager.list();
  assert.deepEqual(after.map((item) => item.id), ["below", "abc", "above"]);
  assert.deepEqual(after[1], { ...before[1], points, dataState: "ready" });
  assert.deepEqual(manager.saves.at(-1), after);
  assert.equal(manager.undoCount, 1);
  manager.undo();
  assert.deepEqual(manager.list(), before);
  manager.redo();
  assert.deepEqual(manager.list(), after);
});

test("resume: cancelling in any way brings the old drawing back, and saves never lose it", () => {
  const abc = () => [drawing("harmonic-abcd", at([200, 150, 180]), { id: "abc" }), drawing("trend", at([1, 2]), { id: "line" })];
  const endings = {
    cancelDraft: (manager) => manager.cancelDraft(),
    "Escape (setTool null)": (manager) => manager.setTool(null),
    "another tool": (manager) => manager.setTool("trend"),
    "finish without a new point": (manager) => assert.equal(manager.finishDraft(), false),
    "click on the last point": (manager) => click(manager, at([200, 150, 180])[2]),
    undo: (manager) => manager.undo(),
    redo: (manager) => manager.redo(),
    "another market": (manager) => manager.setMarket("OTHER"),
    "selecting a drawing": (manager) => manager.select("line"),
    "resuming it again after cancelling": (manager) => { manager.cancelDraft(); manager.resumeDraft("abc"); manager.cancelDraft(); },
  };
  for (const [name, end] of Object.entries(endings)) {
    const manager = makeManager(abc());
    const before = manager.list();
    manager.resumeDraft("abc");
    manager.pointerMove({ time: 40, price: 400 });
    // A save, list or summary taken meanwhile sees the finished drawing.
    manager.setPositionRiskSettings({ riskPercent: 2 });
    assert.deepEqual(manager.saves.at(-1), before, name);
    assert.deepEqual(manager.list(), before, name);
    assert.deepEqual(manager.listCurrent(), before, name);
    assert.deepEqual(manager.listCurrentReadonly(), before, name);
    assert.deepEqual(manager.marketSummary(MARKET).types, ["harmonic-abcd", "trend"], name);
    end(manager);
    assert.equal(manager.hasDraft(), false, name);
    assert.deepEqual(manager.list(), before, name);
    assert.equal(manager.undoCount, 0, name);
    assert.equal(manager.activeTool, name === "another tool" ? "trend" : null, name);
  }
});

test("resume: changing or deleting the drawing meanwhile acts on the saved one", () => {
  const start = () => {
    const manager = makeManager([drawing("harmonic-abcd", at([200, 150, 180]), { id: "abc" })]);
    manager.resumeDraft("abc");
    manager.pointerMove({ time: 40, price: 400 });
    return manager;
  };
  const colored = start();
  colored.updateWithHistory("abc", { color: "#ff0000" });
  assert.deepEqual([colored.hasDraft(), colored.list()[0].color, colored.list()[0].points.length], [false, "#ff0000", 3]);
  colored.undo();
  assert.deepEqual([colored.list()[0].color, colored.list()[0].points.length], [COLOR, 3]);
  const deleted = start();
  deleted.delete("abc");
  assert.equal(deleted.list().length, 0);
  deleted.undo();
  assert.deepEqual(deleted.list()[0].points, at([200, 150, 180]));
  const hidden = start();
  hidden.setAllVisible(false);
  assert.deepEqual([hidden.list()[0].visible, hidden.list()[0].points.length], [false, 3]);
  const replaced = start();
  replaced.replace([drawing("trend", at([1, 2]), { id: "line" })]);
  assert.deepEqual([replaced.hasDraft(), replaced.list().map((item) => item.id)], [false, ["line"]]);
  const copied = start();
  copied.duplicateToMarket("abc", "OTHER");
  assert.deepEqual(copied.list().map((item) => item.points.length), [3, 3]);
});

test("resume: refuses locked, hidden, complete and other drawings, and other markets", () => {
  const manager = makeManager([
    drawing("harmonic-abcd", at([200, 150, 180]), { id: "locked", locked: true }),
    drawing("harmonic-abcd", at([200, 150, 180]), { id: "hidden", visible: false }),
    drawing("harmonic-abcd", at([200, 150, 180, 130]), { id: "complete" }),
    drawing("polyline", at([200, 150, 180]), { id: "polyline" }),
    drawing("harmonic-abcd", at([200, 150, 180]), { id: "elsewhere", market: "OTHER" }),
  ]);
  const before = manager.list();
  for (const id of ["locked", "hidden", "complete", "polyline", "elsewhere", "missing"]) assert.equal(manager.resumeDraft(id), false, id);
  assert.equal(manager.hasDraft(), false);
  assert.deepEqual(manager.list(), before);
  assert.deepEqual(before.map(isResumableDrawing), [false, false, false, false, true]);
});

test("selection: legs and dashed lines pick, the inside does not; a drag moves one pivot or the whole pattern", () => {
  const points = at([100, 200, 100, 200, 100]);
  const manager = makeManager([drawing("harmonic-xabcd", points, { id: "p" })]);
  assert.equal(manager.hitTestAt(points[0], { x: 124, y: 450 })?.id, "p", "XA leg");
  manager.clearSelection();
  assert.equal(manager.hitTestAt(points[0], { x: 164 + 40, y: 400 })?.id, "p", "dashed AC line");
  manager.clearSelection();
  assert.equal(manager.hitTestAt(points[0], { x: 164, y: 450 }), null, "inside the XAB triangle");
  // Body drag: every point moves and the ratios stay.
  manager.pointerDown({ time: 15, price: 150 }, { x: 124, y: 450 });
  manager.pointerMove({ time: 17, price: 170 });
  manager.pointerUp();
  assert.deepEqual(manager.list()[0].points, points.map((point) => ({ time: point.time + 2, price: point.price + 20 })));
  assert.equal(manager.undoCount, 1);
});

test("replay hides a pattern with a point after the replay time, as it hides any drawing", () => {
  const manager = makeManager([drawing("harmonic-abcd", at([200, 150, 180, 130]))]);
  assert.deepEqual(rendered(manager, 39).words, []);
  assert.ok(rendered(manager, 40).words.includes("D"));
});

test("storage: a round trip keeps the pattern, bad fields are repaired, and absent ones stay absent", () => {
  const saved = [
    drawing("harmonic-xabcd", at(FULL.crab), { id: "full", harmonicPattern: "crab", ratioTolerance: 0.08, showRatios: false }),
    drawing("harmonic-xabcd", at(FULL.crab).slice(0, 4), { id: "bare" }),
    drawing("trend", at([1, 2]), { id: "old" }),
  ];
  const json = JSON.stringify(makeManager(saved).list());
  assert.equal(JSON.stringify(makeManager(JSON.parse(json)).list()), json);
  const [full, bare, old] = JSON.parse(json);
  assert.deepEqual([full.harmonicPattern, full.ratioTolerance, full.showRatios, full.points], ["crab", 0.08, false, at(FULL.crab)]);
  for (const item of [bare, old]) {
    for (const key of ["harmonicPattern", "ratioTolerance", "showRatios"]) assert.equal(key in item, false, `${item.id} ${key}`);
  }
  const repaired = (extra) => normalizeDrawing(drawing("harmonic-xabcd", at([...FULL.crab, 60, 70]), extra));
  assert.equal(repaired({ harmonicPattern: "unicorn" }).harmonicPattern, "auto");
  assert.deepEqual([0, 1, Number.NaN, "0.07"].map((ratioTolerance) => repaired({ ratioTolerance }).ratioTolerance), [0.01, 0.1, 0.05, 0.05]);
  assert.equal(repaired({ showRatios: "yes" }).showRatios, true);
  assert.equal(repaired({}).points.length, 5, "points past the last letter are dropped");
  // The same repair for a change made from a settings panel.
  const manager = makeManager(saved);
  manager.updateWithHistory("bare", { ratioTolerance: 0.5, harmonicPattern: "nope" });
  assert.deepEqual([manager.list()[1].ratioTolerance, manager.list()[1].harmonicPattern], [0.1, "auto"]);
});

test("styles: the pattern settings travel with a template, only to tools that have them", () => {
  const full = drawing("harmonic-xabcd", at(FULL.crab), { id: "full", harmonicPattern: "crab", ratioTolerance: 0.08, showRatios: false });
  assert.deepEqual(
    (({ harmonicPattern, ratioTolerance, showRatios }) => ({ harmonicPattern, ratioTolerance, showRatios }))(drawingStylePresetFromDrawing(full)),
    { harmonicPattern: "crab", ratioTolerance: 0.08, showRatios: false },
  );
  const manager = makeManager([full, drawing("harmonic-abcd", at([200, 150, 180]), { id: "abcd" }), drawing("trend", at([1, 2]), { id: "trend" })]);
  manager.select("full");
  manager.copySelectedStyle();
  manager.saveSelectedAsDefault();
  manager.selectMany(["abcd", "trend"]);
  manager.pasteStyleToSelected();
  const [, abcd, trend] = manager.list();
  assert.deepEqual([abcd.showRatios, "harmonicPattern" in abcd, "showRatios" in trend], [false, false, false]);
  manager.setTool("harmonic-xabcd");
  for (const point of at(FULL.bat)) click(manager, point);
  assert.equal(manager.list().at(-1).harmonicPattern, "crab", "the saved default applies to a new drawing");
});

test("a copy keeps being named after its ratios", () => {
  const manager = makeManager([drawing("harmonic-xabcd", at(FULL.bat), { id: "bat" }), drawing("trend", at([1, 2]), { id: "trend" })]);
  manager.selectMany(["bat", "trend"]);
  manager.duplicateSelected();
  const [bat, trend] = manager.list().slice(2);
  assert.equal(bat.text, undefined);
  assert.ok(trend.text, "other tools still get a numbered name");
  withLocale("en-US", () => assert.equal(rendered(manager).words.filter((word) => word === "Bat").length, 2));
});

test("the import graph gate keeps the pattern module out of a default chart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ce785-graph-"));
  const files = {
    "features/chart/ChartRuntime.js": 'import "../drawings/patternTools.js";\n',
    "features/chart/worker/chartWorkerRuntime.js": "export {};\n",
    "features/indicators/registry.js": "export {};\n",
    "features/drawings/patternTools.js": "export {};\n",
  };
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const result = await checkDefaultImportGraph({ distDir: dir, quiet: true });
    assert.deepEqual(result.forbiddenViolations, [{ entry: "features/chart/ChartRuntime.js", module: "features/drawings/patternTools.js" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(getDrawingTool("harmonic-xabcd").group, "patterns");
});
