// #786: the five Elliott wave tools: labels by degree, wave ratios, the three impulse rules, placement and storage.
// View mapping used throughout: screen x = 8*t + 4, y = 600 - p (indexForTime is the identity).
import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager, ELLIOTT_WAVE_DEGREES, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { normalizeDrawing, vertexLimits } from "../dist/features/drawings/drawingPrimitives.js";
import { toolsForGroup } from "../dist/features/drawings/toolRegistry.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import { uiColor } from "../dist/core/ui/seriesPalette.js";

const pattern = await loadExtendedDrawingTools();
const MARKET = "BINANCE_FUTURES:btcusdt";
const COLOR = "#ffffff";
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex(index) { return index * 8; },
  indexOfX(x) { return x / 8; },
  yOfPrice(price) { return 600 - price; },
};
const timeCtx = { indexForTime: (t) => t, timeForIndex: (i) => i };
const screenOf = (p) => ({ x: 8 * p.time + 4, y: 600 - p.price });
const at = (prices) => prices.map((price, index) => ({ time: 10 + index * 10, price }));
const mirrored = (prices) => prices.map((price) => 600 - price);

/** Rising sample prices and the labels of every point, the start included. */
const TOOLS = {
  "elliott-impulse": { prices: [100, 200, 150, 350, 250, 400], labels: [null, "1", "2", "3", "4", "5"] },
  "elliott-correction": { prices: [300, 200, 250, 150], labels: [null, "A", "B", "C"] },
  "elliott-triangle": { prices: [100, 300, 160, 260, 190, 230], labels: [null, "A", "B", "C", "D", "E"] },
  "elliott-double": { prices: [300, 200, 250, 150], labels: [null, "W", "X", "Y"] },
  "elliott-triple": { prices: [300, 200, 250, 150, 220, 120], labels: [null, "W", "X", "Y", "X", "Z"] },
};

function drawing(type, points, extra = {}) {
  return { schemaVersion: 2, id: extra.id ?? type, type, points, color: COLOR, lineWidth: 1, locked: false, visible: true, market: MARKET, ...extra };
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
  const texts = [];
  const lines = [];
  const circles = [];
  let from = null;
  const ctx = new Proxy({}, {
    get(target, key) {
      if (key === "fillText") return (text, x, y) => { texts.push({ text, x, y, color: target.fillStyle }); };
      if (key === "moveTo") return (x, y) => { from = [x, y]; };
      if (key === "lineTo") return (x, y) => { lines.push([...from, x, y]); from = [x, y]; };
      if (key === "arc") return (x, y) => { circles.push([x, y]); };
      if (key in target) return target[key];
      return () => undefined;
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  manager.render(ctx, view, timeCtx, undefined, undefined, MARKET);
  return { texts, lines, circles, words: texts.map((item) => item.text) };
}

test("registry: five tools join the patterns group, one label per point", () => {
  assert.deepEqual(toolsForGroup("patterns").map((tool) => tool.type).slice(2, 7), Object.keys(TOOLS));
  for (const [type, { labels }] of Object.entries(TOOLS)) {
    assert.deepEqual(vertexLimits(type), { min: 2, max: labels.length });
    assert.deepEqual(labels.map((_, index) => pattern.patternPointLabel({ type }, index)), labels);
    assert.equal(pattern.patternPointLabel({ type }, labels.length), null);
  }
});

test("placement: each tool is drawn rising and falling, names the next label and finishes on its last point", () => {
  for (const [type, { prices, labels }] of Object.entries(TOOLS)) {
    for (const points of [at(prices), at(mirrored(prices))]) {
      const manager = makeManager();
      manager.setTool(type);
      points.slice(0, -1).forEach((point, index) => {
        click(manager, point);
        const { nextLabel, requiredAnchors, placedAnchors } = manager.getPlacementStatus();
        assert.deepEqual([nextLabel, requiredAnchors, placedAnchors], [labels[index + 1], 2, index + 1]);
      });
      click(manager, points.at(-1));
      assert.equal(manager.hasDraft(), false, type);
      assert.deepEqual(manager.list()[0].points, points);
      const { texts } = rendered(manager);
      labels.forEach((label, index) => {
        if (label === null) return;
        const { x, y } = screenOf(points[index]);
        const outward = points[index].price > points[index - 1].price ? y - 18 : y + 18;
        assert.ok(texts.some((item) => item.text === label && item.x === x && item.y === outward), `${type} ${label}`);
      });
      manager.undo();
      assert.equal(manager.list().length, 0);
    }
  }
});

test("an unfinished count is kept from two points on and resumes as one undo step", () => {
  const points = at(TOOLS["elliott-impulse"].prices);
  const manager = makeManager();
  manager.setTool("elliott-impulse");
  click(manager, points[0]);
  assert.equal(manager.finishDraft(), false, "a start alone is no wave");
  assert.equal(manager.list().length, 0);
  manager.setTool("elliott-impulse");
  for (const point of points.slice(0, 3)) click(manager, point);
  assert.equal(manager.finishDraft(), true);
  const [saved] = manager.list();
  assert.equal(manager.resumeDraft(saved.id), true);
  assert.equal(manager.getPlacementStatus().nextLabel, "3");
  for (const point of points.slice(3)) click(manager, point);
  assert.deepEqual(manager.list()[0].points, points);
  manager.undo();
  assert.deepEqual(manager.list(), [saved]);
});

test("degrees write the labels, never move a point, and draw circles instead of relying on a font", () => {
  const expected = {
    supercycle: [["(I)", "(II)", "(III)", "(IV)", "(V)"], ["(a)", "(b)", "(c)"], false],
    cycle: [["I", "II", "III", "IV", "V"], ["a", "b", "c"], false],
    primary: [["1", "2", "3", "4", "5"], ["A", "B", "C"], true],
    intermediate: [["(1)", "(2)", "(3)", "(4)", "(5)"], ["(A)", "(B)", "(C)"], false],
    minor: [["1", "2", "3", "4", "5"], ["A", "B", "C"], false],
    minute: [["i", "ii", "iii", "iv", "v"], ["a", "b", "c"], true],
    minuette: [["(i)", "(ii)", "(iii)", "(iv)", "(v)"], ["(a)", "(b)", "(c)"], false],
    subminuette: [["i", "ii", "iii", "iv", "v"], ["a", "b", "c"], false],
  };
  assert.deepEqual(Object.keys(expected), [...ELLIOTT_WAVE_DEGREES]);
  const impulse = at(TOOLS["elliott-impulse"].prices);
  const manager = makeManager([
    drawing("elliott-impulse", impulse, { showRatios: false, showLabel: false }),
    drawing("elliott-correction", at(TOOLS["elliott-correction"].prices), { showRatios: false, showLabel: false }),
  ]);
  assert.deepEqual(rendered(manager).words, [...expected.minor[0], ...expected.minor[1]], "minor by default");
  for (const [waveDegree, [motive, corrective, circled]] of Object.entries(expected)) {
    manager.updateWithHistory("elliott-impulse", { waveDegree });
    manager.updateWithHistory("elliott-correction", { waveDegree });
    const { words, circles } = rendered(manager);
    assert.deepEqual(words, [...motive, ...corrective], waveDegree);
    assert.equal(circles.length, circled ? 8 : 0, waveDegree);
    assert.deepEqual(manager.list()[0].points, impulse);
  }
  const label = (type, index, waveDegree) => pattern.patternPointLabel({ type, waveDegree }, index);
  assert.equal(label("elliott-triple", 5, "minuette"), "(z)", "W, X, Y and Z follow the corrective column");
  assert.equal(label("elliott-double", 1, "intermediate"), "(W)");
});

test("ratios: impulse waves 2/1, 3/1, 4/3 and 5/1; corrections against the wave before", () => {
  const texts = (type) => pattern.patternRatioLabels(drawing(type, at(TOOLS[type].prices))).map((item) => item.text);
  assert.deepEqual(texts("elliott-impulse"), ["2/1 0.500", "3/1 2.000", "4/3 0.500", "5/1 1.500"]);
  assert.deepEqual(texts("elliott-correction"), ["B/A 0.500", "C/B 2.000"]);
  assert.deepEqual(texts("elliott-triangle"), ["B/A 0.700", "C/B 0.714", "D/C 0.700", "E/D 0.571"]);
  assert.deepEqual(texts("elliott-double"), ["X/W 0.500", "Y/X 2.000"]);
  assert.deepEqual(texts("elliott-triple"), ["X/W 0.500", "Y/X 2.000", "X/Y 0.700", "Z/X 1.429"]);
  assert.deepEqual(pattern.patternRatioLabels(drawing("elliott-impulse", at([100, 100, 90]))), [], "a flat first wave gives no ratio");
});

test("impulse rules: broken, kept and exactly on the limit, rising and falling", () => {
  const cases = [
    ["a clean count", [100, 200, 150, 350, 250, 400], []],
    ["wave 2 past the start", [100, 200, 99, 350, 250, 400], [2]],
    ["wave 2 on the start", [100, 200, 100, 350, 250, 400], []],
    ["wave 3 shortest", [100, 200, 160, 250, 210, 320], [3]],
    ["wave 3 as long as wave 1", [100, 200, 160, 260, 210, 330], []],
    ["wave 3 as long as wave 5", [100, 200, 160, 250, 210, 300], []],
    ["wave 3 shorter than wave 1 only", [100, 200, 160, 250, 210, 290], []],
    ["wave 4 inside wave 1", [100, 200, 150, 350, 199, 400], [4]],
    ["wave 4 on the end of wave 1", [100, 200, 150, 350, 200, 400], []],
    ["all three", [100, 200, 90, 180, 150, 260], [2, 3, 4]],
  ];
  for (const [name, prices, broken] of cases) {
    assert.deepEqual(pattern.elliottRuleBreaks(drawing("elliott-impulse", at(prices))), broken, name);
    assert.deepEqual(pattern.elliottRuleBreaks(drawing("elliott-impulse", at(mirrored(prices)))), broken, `${name}, falling`);
  }
  for (const type of ["elliott-triangle", "elliott-triple"]) {
    assert.deepEqual(pattern.elliottRuleBreaks(drawing(type, at([100, 200, 90, 180, 150, 260]))), [], `${type} has no rules`);
  }
});

test("waveDiagonal lifts only the wave 4 rule", () => {
  const all = drawing("elliott-impulse", at([100, 200, 90, 180, 150, 260]), { waveDiagonal: true });
  assert.deepEqual(pattern.elliottRuleBreaks(all), [2, 3]);
  assert.deepEqual(pattern.elliottRuleBreaks({ ...all, waveDiagonal: false }), [2, 3, 4]);
});

test("rules wait for their waves, also while a point still follows the pointer", () => {
  const broken = at([100, 200, 90, 180, 150, 260]);
  const breaks = (count, extra) => pattern.elliottRuleBreaks(drawing("elliott-impulse", broken.slice(0, count), extra));
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((count) => breaks(count)), [[], [], [2], [2], [2, 4], [2, 3, 4]]);
  assert.deepEqual(breaks(3, { dataState: "placing" }), [], "wave 2 is not placed yet");
  assert.deepEqual(breaks(6, { dataState: "placing" }), [2, 4], "wave 5 is not placed yet");
});

test("a broken rule colors its own label and leaves the drawing usable", () => {
  const manager = makeManager([drawing("elliott-impulse", at([100, 200, 150, 350, 199, 400]))]);
  const colorOf = (label) => rendered(manager).texts.find((item) => item.text === label).color;
  assert.deepEqual(["1", "2", "3", "4", "5"].map(colorOf), [COLOR, COLOR, COLOR, uiColor.warn, COLOR]);
  manager.updateWithHistory("elliott-impulse", { waveDiagonal: true });
  assert.equal(colorOf("4"), COLOR);
  manager.undo();
  manager.select("elliott-impulse");
  const point = { time: 50, price: 199 };
  manager.pointerDown(point, screenOf(point));
  manager.pointerMove({ time: 50, price: 220 });
  manager.pointerUp();
  assert.equal(colorOf("4"), COLOR, "dragging wave 4 out of wave 1 clears it");
});

test("triangle: the A-C and B-D sides run to E's time and can be picked there", () => {
  const points = at(TOOLS["elliott-triangle"].prices);
  const manager = makeManager([drawing("elliott-triangle", points)]);
  // A (20, 300) through C (40, 260) reaches 220 at t=60; B (30, 160) through D (50, 190) reaches 205.
  const { lines } = rendered(manager);
  for (const [from, to] of [[{ time: 20, price: 300 }, { time: 60, price: 220 }], [{ time: 30, price: 160 }, { time: 60, price: 205 }]]) {
    const [a, b] = [screenOf(from), screenOf(to)];
    assert.ok(lines.some((line) => line[0] === a.x && line[1] === a.y && line[2] === b.x && Math.abs(line[3] - b.y) < 1e-9), JSON.stringify(to));
  }
  const upper = { time: 57, price: 226 };
  assert.equal(manager.hitTestAt(upper, screenOf(upper))?.id, "elliott-triangle");
  const four = makeManager([drawing("elliott-triangle", points.slice(0, 4))]);
  assert.equal(rendered(four).lines.length, 3 + 1, "without D and E only the A-C side shows, up to C");
});

test("names, storage and templates", () => {
  const previous = chartLocale();
  try {
    configureChartLocale({ ...previous, locale: () => "tr-TR", translate: (key) => key });
    assert.ok(rendered(makeManager([drawing("elliott-impulse", at([1, 2, 1.5]))])).words.includes("Elliott İtki Dalgası 1"));
    configureChartLocale({ ...previous, locale: () => "en-US", translate: (key) => key });
    assert.ok(rendered(makeManager([drawing("elliott-triple", at([1, 2, 1.5]))])).words.includes("Elliott Triple Combination 1"));
  } finally {
    configureChartLocale(previous);
  }
  const saved = Object.entries(TOOLS).map(([type, { prices }]) => drawing(type, at(prices), { waveDegree: "minute" }));
  saved[0].waveDiagonal = true;
  saved.push(drawing("elliott-impulse", at([1, 2]), { id: "bare" }));
  const json = JSON.stringify(makeManager(saved).list());
  assert.equal(JSON.stringify(makeManager(JSON.parse(json)).list()), json);
  assert.deepEqual(JSON.parse(json).map((item) => item.points), saved.map((item) => item.points));
  const bare = JSON.parse(json).at(-1);
  assert.deepEqual(["waveDegree" in bare, "waveDiagonal" in bare], [false, false]);
  const repaired = normalizeDrawing(drawing("elliott-impulse", at([1, 2]), { waveDegree: "huge", waveDiagonal: "yes" }));
  assert.deepEqual([repaired.waveDegree, repaired.waveDiagonal], ["minor", false]);

  const manager = makeManager(saved);
  manager.select("elliott-impulse");
  manager.copySelectedStyle();
  manager.updateWithHistory("elliott-correction", { waveDegree: "cycle" });
  manager.select("elliott-correction");
  manager.pasteStyleToSelected();
  const correction = manager.list()[1];
  assert.deepEqual([correction.waveDegree, "waveDiagonal" in correction], ["minute", false]);
});
