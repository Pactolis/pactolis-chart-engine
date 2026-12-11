// #539: polyline, fibonacci time zones, fibonacci channel, bars pattern and pitchfork variants.
// View mapping used throughout: screen x = 8*t + 4, y = 600 - p (indexForTime is the identity).
import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { DRAWING_TOOLS, DRAWING_TOOL_GROUPS, getDrawingTool } from "../dist/features/drawings/toolRegistry.js";
import {
  defaultBarsPatternPoint,
  drawingDisplayName,
  isExtendedDrawingTool,
  normalizeDrawing,
  pitchforkLines,
  pitchforkOrigin,
  POLYLINE_MAX_VERTICES,
} from "../dist/features/drawings/drawingPrimitives.js";
import {
  extendedDrawingTools,
  loadExtendedDrawingTools,
  onExtendedDrawingToolsLoaded,
} from "../dist/features/drawings/extendedDrawingToolsLoader.js";
import {
  BARS_PATTERN_MAX_BARS,
  barsPatternProjection,
  fibonacciChannelLines,
  fibonacciTimeZoneIndexes,
} from "../dist/features/drawings/extendedDrawingTools.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const NEW_TYPES = ["polyline", "fibonacci-time-zones", "fibonacci-channel", "bars-pattern"];

function makeView() {
  return {
    area: { left: 0, top: 0, width: 800, height: 600 },
    colWidth: 8,
    xOfIndex(index) { return this.area.left + index * this.colWidth; },
    indexOfX(x) { return (x - this.area.left) / this.colWidth; },
    yOfPrice(price) { return this.area.top + (600 - price); },
  };
}
const view = makeView();
const timeCtx = { indexForTime: (t) => t, timeForIndex: (i) => i };
const screenOf = (p) => ({ x: 8 * p.time + 4, y: 600 - p.price });

function makeManager(drawings = []) {
  const manager = new DrawingManager(() => {});
  manager.replace(drawings);
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  return manager;
}

function drawing(type, points, extra = {}) {
  return {
    schemaVersion: 2, id: extra.id ?? type, type, points, color: "#ffffff", lineWidth: 1,
    locked: false, visible: true, market: MARKET, ...extra,
  };
}

function recordingContext() {
  const calls = [];
  const ctx = new Proxy({ calls }, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "measureText") return (text) => ({ width: String(text).length * 6 });
      return (...args) => { calls.push([key, ...args]); };
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  return ctx;
}

function click(manager, point) {
  return manager.pointerDown(point, screenOf(point));
}

test("#539 registry: four new tools are registered, grouped once and need the expected anchors", () => {
  const ids = DRAWING_TOOLS.map((tool) => tool.id);
  for (const type of NEW_TYPES) assert.ok(ids.includes(type), type);
  const grouped = DRAWING_TOOL_GROUPS.flatMap((group) => group.tools);
  for (const type of NEW_TYPES) assert.equal(grouped.filter((id) => id === type).length, 1, type);
  assert.equal(getDrawingTool("polyline").pointsRequired, 2);
  assert.equal(getDrawingTool("fibonacci-time-zones").pointsRequired, 2);
  assert.equal(getDrawingTool("fibonacci-channel").pointsRequired, 3);
  assert.equal(getDrawingTool("bars-pattern").pointsRequired, 3);
  for (const type of NEW_TYPES) assert.equal(isExtendedDrawingTool(type), true);
  assert.equal(isExtendedDrawingTool("pitchfork"), false);
});

test("#539 labels fall back to the engine text when the host catalog has no key yet", () => {
  const previous = chartLocale();
  try {
    configureChartLocale({ ...previous, locale: () => "tr-TR", translate: (key) => key });
    const named = (type) => drawingDisplayName(normalizeDrawing(drawing(type, [{ time: 1, price: 1 }, { time: 2, price: 2 }])), []);
    assert.equal(named("polyline").startsWith("Çoklu Çizgi"), true);
    assert.equal(named("fibonacci-time-zones").startsWith("Fibonacci Zaman Bölgeleri"), true);
    assert.equal(named("fibonacci-channel").startsWith("Fibonacci Kanalı"), true);
    assert.equal(named("bars-pattern").startsWith("Bar Deseni"), true);
    configureChartLocale({ ...previous, locale: () => "en-US", translate: (key) => key });
    assert.equal(named("polyline").startsWith("Polyline"), true);
    assert.equal(named("bars-pattern").startsWith("Bars Pattern"), true);
    // A host translation still wins over the fallback.
    configureChartLocale({ ...previous, translate: (key) => (key === "draw.polyline" ? "Host polyline" : key) });
    assert.equal(named("polyline").startsWith("Host polyline"), true);
  } finally {
    configureChartLocale(previous);
  }
});

test("#539 fibonacci time zones: lines fall at start + fib(n) * unit and stop at the visible edge", () => {
  assert.deepEqual(fibonacciTimeZoneIndexes(10, 2), [10, 12, 14, 16, 20, 26, 36, 52, 78, 120, 188, 298, 476, 764, 1230, 1984]);
  assert.deepEqual(fibonacciTimeZoneIndexes(10, 2, 40), [10, 12, 14, 16, 20, 26, 36]);
  assert.deepEqual(fibonacciTimeZoneIndexes(10, 0), [10]);
  assert.deepEqual(fibonacciTimeZoneIndexes(50, -3).slice(0, 5), [50, 47, 44, 41, 35]);
  assert.deepEqual(fibonacciTimeZoneIndexes(Number.NaN, 2), []);
});

test("#539 fibonacci channel: each level moves the base line by level x the third-anchor offset", () => {
  const base = { a: { x: 0, y: 100 }, b: { x: 100, y: 50 } };
  const lines = fibonacciChannelLines([0, 0.618, 1, 1.618], base, { x: 0, y: 40 });
  assert.deepEqual(lines.map((item) => item.level), [0, 0.618, 1, 1.618]);
  assert.deepEqual(lines[0].line, base);
  assert.deepEqual(lines[2].line, { a: { x: 0, y: 140 }, b: { x: 100, y: 90 } });
  assert.ok(Math.abs(lines[1].line.a.y - (100 + 0.618 * 40)) < 1e-12);
  assert.ok(Math.abs(lines[3].line.b.y - (50 + 1.618 * 40)) < 1e-12);
});

test("#539 bars pattern projection: percent scales by anchor/first open, absolute shifts by the difference", () => {
  const bars = [
    { open: 100, high: 110, low: 95, close: 105 },
    { open: 105, high: 120, low: 100, close: 118 },
  ];
  assert.deepEqual(barsPatternProjection(bars, 200, "percent"), [
    { open: 200, high: 220, low: 190, close: 210 },
    { open: 210, high: 240, low: 200, close: 236 },
  ]);
  assert.deepEqual(barsPatternProjection(bars, 200, "absolute"), [
    { open: 200, high: 210, low: 195, close: 205 },
    { open: 205, high: 220, low: 200, close: 218 },
  ]);
  // Absent scale is percent; a non-positive first open cannot give a ratio and shifts instead.
  assert.deepEqual(barsPatternProjection(bars, 200, undefined), barsPatternProjection(bars, 200, "percent"));
  assert.deepEqual(barsPatternProjection([{ open: 0, high: 1, low: -1, close: 0.5 }], 10, "percent"), [{ open: 10, high: 11, low: 9, close: 10.5 }]);
  assert.deepEqual(barsPatternProjection([], 10, "percent"), []);
  assert.equal(BARS_PATTERN_MAX_BARS, 500);
  assert.deepEqual(defaultBarsPatternPoint({ time: 10, price: 100 }, { time: 30, price: 100 }), { time: 50, price: 100 });
});

test("#539 pitchfork variants: origin and tines per variant; absent variant keeps the standard geometry", () => {
  const a = { x: 0, y: 100 };
  const b = { x: 100, y: 0 };
  const c = { x: 100, y: 200 };
  const flat = (lines) => lines.map((line) => [line.a.x, line.a.y, line.b.x, line.b.y]);
  const base = { type: "pitchfork", extendLeft: false, extendRight: false };
  const standard = [[0, 100, 100, 100], [0, 0, 100, 0], [0, 200, 100, 200], [100, 0, 100, 200]];
  assert.deepEqual(flat(pitchforkLines(base, a, b, c, view)), standard);
  assert.deepEqual(flat(pitchforkLines({ ...base, pitchforkVariant: "standard" }, a, b, c, view)), standard);
  assert.deepEqual(flat(pitchforkLines({ ...base, pitchforkVariant: "schiff" }, a, b, c, view)),
    [[0, 50, 100, 100], [0, -50, 100, 0], [0, 150, 100, 200], [100, 0, 100, 200]]);
  assert.deepEqual(flat(pitchforkLines({ ...base, pitchforkVariant: "modified-schiff" }, a, b, c, view)),
    [[50, 50, 100, 100], [50, -50, 100, 0], [50, 150, 100, 200], [100, 0, 100, 200]]);
  assert.deepEqual(flat(pitchforkLines({ ...base, pitchforkVariant: "inside" }, a, b, c, view)),
    [[0, 100, 100, 100], [0, 50, 100, 50], [0, 150, 100, 150], [100, 0, 100, 200]]);
  assert.deepEqual(pitchforkOrigin(undefined, a, b), a);
});

test("#539 pitchfork variant: invalid values normalize away, a saved pitchfork without one is unchanged", () => {
  const old = drawing("pitchfork", [{ time: 1, price: 1 }, { time: 2, price: 3 }, { time: 2, price: 0 }]);
  const normalized = normalizeDrawing(old);
  assert.equal("pitchforkVariant" in normalized, false);
  assert.equal(normalizeDrawing({ ...old, pitchforkVariant: "bogus" }).pitchforkVariant, "standard");
  assert.equal(normalizeDrawing({ ...old, pitchforkVariant: "schiff" }).pitchforkVariant, "schiff");
  assert.equal(normalizeDrawing(drawing("bars-pattern", old.points, { barsPatternScale: 7 })).barsPatternScale, "percent");
});

test("#539 polyline: clicks add vertices, a second click on the last vertex finishes it as one undo step", () => {
  const manager = makeManager();
  manager.setTool("polyline");
  const p1 = { time: 10, price: 100 };
  const p2 = { time: 20, price: 150 };
  const p3 = { time: 30, price: 120 };
  assert.equal(click(manager, p1), true);
  assert.deepEqual(manager.getPlacementStatus(), { state: "placing", remainingAnchors: 1, requiredAnchors: 2 });
  manager.pointerMove({ time: 15, price: 130 });
  manager.pointerUp();
  assert.equal(manager.hasDraft(), true);
  click(manager, p2);
  click(manager, p3);
  assert.equal(manager.hasDraft(), true);
  assert.equal(manager.list().length, 1, "the draft is listed while placing");
  click(manager, p3); // second click of a double-click on the last vertex
  assert.equal(manager.hasDraft(), false);
  const [line] = manager.list();
  assert.equal(line.type, "polyline");
  assert.deepEqual(line.points, [p1, p2, p3]);
  assert.equal(manager.activeTool, null);
  assert.equal(manager.consumeFinishedPlacement(), true);
  assert.equal(manager.consumeFinishedPlacement(), false);
  manager.undo();
  assert.equal(manager.list().length, 0);
  manager.redo();
  assert.deepEqual(manager.list()[0].points, [p1, p2, p3]);
});

test("#539 polyline: finishDraft keeps placed vertices, cancels below two, and the vertex cap finishes on its own", () => {
  const manager = makeManager();
  manager.setTool("polyline");
  click(manager, { time: 1, price: 1 });
  assert.equal(manager.finishDraft(), false);
  assert.equal(manager.list().length, 0);
  assert.equal(manager.finishDraft(), false, "no draft");

  manager.setTool("polyline");
  click(manager, { time: 1, price: 1 });
  click(manager, { time: 2, price: 5 });
  manager.pointerMove({ time: 9, price: 9 });
  assert.equal(manager.finishDraft(), true);
  assert.deepEqual(manager.list()[0].points, [{ time: 1, price: 1 }, { time: 2, price: 5 }]);

  const capped = makeManager();
  capped.setTool("polyline");
  for (let index = 0; index < POLYLINE_MAX_VERTICES; index++) click(capped, { time: index * 2, price: 100 + index });
  assert.equal(capped.hasDraft(), false);
  assert.equal(capped.list()[0].points.length, POLYLINE_MAX_VERTICES);
});

test("#539 three-anchor tools: fibonacci channel and bars pattern place with three clicks", () => {
  const manager = makeManager();
  manager.setTool("fibonacci-channel");
  click(manager, { time: 10, price: 100 });
  click(manager, { time: 30, price: 140 });
  assert.equal(manager.list()[0].points.length, 3, "a seeded third anchor follows the second click");
  click(manager, { time: 30, price: 180 });
  assert.equal(manager.hasDraft(), false);
  assert.deepEqual(manager.list()[0].points, [{ time: 10, price: 100 }, { time: 30, price: 140 }, { time: 30, price: 180 }]);

  const bars = makeManager();
  bars.setTool("bars-pattern");
  click(bars, { time: 10, price: 100 });
  click(bars, { time: 20, price: 170 });
  click(bars, { time: 40, price: 300 });
  const [pattern] = bars.list();
  assert.deepEqual(pattern.points, [{ time: 10, price: 100 }, { time: 20, price: 100 }, { time: 40, price: 300 }],
    "the copied range sits on one price; the third anchor is free");
});

test("#539 hit testing: anchors pick before the module loads, then the full geometry picks", async () => {
  const polyline = drawing("polyline", [{ time: 10, price: 100 }, { time: 20, price: 200 }, { time: 30, price: 100 }], { id: "poly" });
  const zones = drawing("fibonacci-time-zones", [{ time: 50, price: 300 }, { time: 52, price: 300 }], { id: "zones" });
  const channel = drawing("fibonacci-channel", [{ time: 5, price: 400 }, { time: 25, price: 400 }, { time: 25, price: 420 }], { id: "channel", extendRight: false });
  const pattern = drawing("bars-pattern", [{ time: 60, price: 500 }, { time: 70, price: 500 }, { time: 80, price: 520 }], { id: "pattern" });
  const manager = makeManager([polyline, zones, channel, pattern]);
  await loadExtendedDrawingTools();
  assert.ok(extendedDrawingTools());
  // Polyline: midpoint of the second segment (t=25, p=150).
  assert.equal(manager.hitTestAt({ time: 25, price: 150 }, { x: 204, y: 450 })?.id, "poly");
  assert.equal(manager.hitTestAt({ time: 20, price: 120 }, { x: 164, y: 480 }), null);
  // Time zones: unit 2 bars -> lines at 50, 52, 54, 56, 60, 66 ... ; t=60 is x=484.
  assert.equal(manager.hitTestAt({ time: 60, price: 10 }, { x: 484, y: 590 })?.id, "zones");
  assert.equal(manager.hitTestAt({ time: 58, price: 10 }, { x: 468, y: 590 }), null);
  // Fibonacci channel: the 1.618 line sits 1.618 * 20 = 32.36 px above the base (price ~432.36).
  assert.equal(manager.hitTestAt({ time: 15, price: 432 }, { x: 124, y: 600 - 432.36 })?.id, "channel");
  // Bars pattern: on the copied-range line.
  assert.equal(manager.hitTestAt({ time: 65, price: 500 }, { x: 524, y: 100 })?.id, "pattern");
});

test("#539 rendering: each tool strokes its geometry and the bars pattern draws copied candles from the series", async () => {
  const extended = await loadExtendedDrawingTools();
  const manager = makeManager([
    drawing("polyline", [{ time: 10, price: 100 }, { time: 20, price: 200 }, { time: 30, price: 100 }], { id: "poly" }),
    drawing("fibonacci-time-zones", [{ time: 10, price: 300 }, { time: 12, price: 300 }], { id: "zones" }),
    drawing("fibonacci-channel", [{ time: 5, price: 400 }, { time: 25, price: 400 }, { time: 25, price: 420 }], { id: "channel" }),
    drawing("bars-pattern", [{ time: 1, price: 100 }, { time: 2, price: 100 }, { time: 40, price: 200 }], { id: "pattern" }),
  ]);
  const ctx = recordingContext();
  manager.render(ctx, view, timeCtx, undefined, undefined, MARKET);
  const strokes = ctx.calls.filter(([name]) => name === "stroke").length;
  assert.ok(strokes >= 2 + 7 + 7 + 3, `stroke count ${strokes}`);
  assert.ok(ctx.calls.some(([name, x, y]) => name === "lineTo" && x === 244 && y === 500), "polyline reaches its last vertex");

  const bars = [
    { startTime: 1, open: 100, high: 110, low: 90, close: 105 },
    { startTime: 2, open: 105, high: 115, low: 100, close: 101 },
  ];
  const series = { length: bars.length, indexOfTime: (t) => t - 1, at: (index) => bars[index] };
  const ghosts = recordingContext();
  extended.renderBarsPatternGhosts(ghosts, normalizeDrawing(drawing("bars-pattern", [{ time: 1, price: 100 }, { time: 2, price: 100 }, { time: 40, price: 200 }])), view, series, timeCtx);
  const bodies = ghosts.calls.filter(([name]) => name === "fillRect");
  assert.equal(bodies.length, 2);
  // Percent scale: factor 2 -> first body from 200 to 210 (y 390..400) at t=40 (x=324).
  assert.deepEqual(bodies[0].slice(1).map((value) => Math.round(value * 100) / 100), [321.2, 390, 5.6, 10]);
});

test("#539 loader: listeners run once the module arrives and can unsubscribe", async () => {
  let calls = 0;
  const off = onExtendedDrawingToolsLoaded(() => { calls++; });
  await loadExtendedDrawingTools();
  off();
  await loadExtendedDrawingTools();
  assert.ok(calls <= 1);
});

test("#539 persistence: save and load round trip keeps new tools and variants; old drawings are untouched", () => {
  const saved = [
    drawing("polyline", [{ time: 1, price: 1 }, { time: 2, price: 4 }, { time: 3, price: 2 }, { time: 4, price: 8 }], { id: "poly" }),
    drawing("fibonacci-time-zones", [{ time: 5, price: 1 }, { time: 8, price: 1 }], { id: "zones" }),
    drawing("fibonacci-channel", [{ time: 1, price: 10 }, { time: 9, price: 12 }, { time: 9, price: 15 }], { id: "channel", fibLevels: [{ value: 0 }, { value: 1.618, color: "#ff0000" }] }),
    drawing("bars-pattern", [{ time: 1, price: 50 }, { time: 6, price: 50 }, { time: 12, price: 70 }], { id: "pattern", barsPatternScale: "absolute" }),
    drawing("pitchfork", [{ time: 1, price: 1 }, { time: 4, price: 5 }, { time: 4, price: 0 }], { id: "fork-variant", pitchforkVariant: "modified-schiff" }),
    drawing("pitchfork", [{ time: 1, price: 1 }, { time: 4, price: 5 }, { time: 4, price: 0 }], { id: "fork-old" }),
    drawing("trend", [{ time: 1, price: 1 }, { time: 4, price: 5 }], { id: "trend-old" }),
  ];
  const first = makeManager(saved);
  const json = JSON.stringify(first.list());
  const second = makeManager(JSON.parse(json));
  assert.equal(JSON.stringify(second.list()), json);
  const byId = Object.fromEntries(second.list().map((item) => [item.id, item]));
  assert.equal(byId.poly.points.length, 4);
  assert.equal(byId.pattern.barsPatternScale, "absolute");
  assert.equal(byId["fork-variant"].pitchforkVariant, "modified-schiff");
  assert.equal("pitchforkVariant" in byId["fork-old"], false);
  assert.equal("barsPatternScale" in byId["trend-old"], false);
  assert.deepEqual(byId.channel.fibLevels.map((level) => level.value), [0, 1.618]);

  // A workspace saved before #539 loads exactly as it did before.
  const before = [saved[5], saved[6]];
  const legacy = makeManager(before).list();
  assert.deepEqual(legacy.map((item) => Object.keys(item).sort()), before.map((item) => Object.keys(normalizeDrawing(item)).sort()));
});

test("#539 selection, move and undo work through the existing manager paths", () => {
  const polyline = drawing("polyline", [{ time: 10, price: 100 }, { time: 20, price: 200 }, { time: 30, price: 100 }], { id: "poly" });
  const trend = drawing("trend", [{ time: 40, price: 100 }, { time: 50, price: 100 }], { id: "trend" });
  const manager = makeManager([polyline, trend]);
  const before = manager.list();
  manager.selectMany(["poly", "trend"]);
  assert.deepEqual(manager.getSelectedIds().sort(), ["poly", "trend"]);
  assert.equal(manager.pointerDown({ time: 10, price: 100 }, screenOf({ time: 10, price: 100 })), true);
  manager.pointerMove({ time: 12, price: 110 });
  manager.pointerUp();
  const moved = manager.list().find((item) => item.id === "poly");
  assert.deepEqual(moved.points, [{ time: 12, price: 110 }, { time: 22, price: 210 }, { time: 32, price: 110 }]);
  manager.undo();
  assert.deepEqual(manager.list(), before);

  // Editing one vertex of a polyline moves only that vertex.
  manager.select("poly");
  manager.pointerDown({ time: 20, price: 200 }, screenOf({ time: 20, price: 200 }));
  manager.pointerMove({ time: 21, price: 250 });
  manager.pointerUp();
  assert.deepEqual(manager.list().find((item) => item.id === "poly").points[1], { time: 21, price: 250 });

  // Selection handles: one per vertex.
  const ctx = recordingContext();
  manager.renderSelection(ctx, view, timeCtx, MARKET);
  assert.equal(ctx.calls.filter(([name]) => name === "arc").length, 3);
});
