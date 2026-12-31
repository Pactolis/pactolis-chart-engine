import test from "node:test";
import assert from "node:assert/strict";

import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { PriceRange } from "../dist/core/model/priceRange.js";
import { sameChartDisplayOptions, resolveChartDisplayOptions } from "../dist/core/model/chartDisplayOptions.js";
import {
  dampRange, rangeSettled, RANGE_EXPAND_TAU_MS, RANGE_MAX_STEP_MS, RANGE_SETTLE_PX, RANGE_SHRINK_TAU_MS,
} from "../dist/core/model/rangeDamping.js";
import { settings } from "../dist/core/settings.js";
import { domRealm } from "../dist/core/surface/domSurface.js";
import { ChartAutoFit } from "../dist/features/chart/ChartAutoFit.js";
import { WorkerPageRealm } from "../dist/features/chart/engineWorker/workerPanelSurface.js";
import { ChartInputController } from "../dist/features/chart/ChartInputController.js";
import { TimeScaleViewportController } from "../dist/features/controllers/timeScaleViewportController.js";

const T = 1_800_000_000_000;
const HEIGHT = 400;
const FRAME = 1000 / 60;

const bar = (index, low, high) => ({
  startTime: T + index * 60_000, open: low, high, low, close: high,
  volume: 0, delta: 0, count: 0, cells: new Map(), hasRef: true,
});

/** 40 bars at 100-110; bar 20 has a wick from 60 to 200. */
function wickBars(scale = 1) {
  return Array.from({ length: 40 }, (_, i) => i === 20 ? bar(i, 60 * scale, 200 * scale) : bar(i, 100 * scale, 110 * scale));
}

function fixture({ bars = wickBars(), mode = "linear" } = {}) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 0.01 });
  series.loadBars(bars);
  const view = new View();
  view.area = { left: 0, top: 0, width: 100, height: HEIGHT };
  view.colWidth = 10;
  view.setScaleMode(mode);
  const f = { series, view, allowed: true };
  f.fitter = new ChartAutoFit({
    view, pipeline: { series }, canGlide: () => f.allowed,
    renderer: { autoscaleRange: (v) => {
      const from = Math.floor(v.indexOfX(0));
      return [Math.max(0, from), Math.min(series.length, from + 10)];
    } },
  });
  /** Puts bar `index` at the left edge, as a pan does. */
  f.panTo = (index, reason = "user-move", now = 0) => { view.offsetX = -index * view.colWidth; f.fitter.fit(reason, now); };
  f.axis = () => [view.priceTop - HEIGHT * view.pricePerPx, view.priceTop];
  /** The range the visible bars ask for, measured on a view of its own. */
  f.wanted = () => {
    const other = fixture({ bars: series.listReadonly().slice(), mode });
    other.view.offsetX = view.offsetX;
    other.fitter.fitToData();
    return [other.view.priceOfY(HEIGHT), other.view.priceOfY(0)];
  };
  f.run = (from = 0, limit = 1000) => {
    let frames = 0;
    let now = from;
    for (; frames < limit; frames++) {
      now += FRAME;
      const { more } = f.fitter.step(now);
      if (!more) break;
    }
    return { frames, now };
  };
  return f;
}
const near = (actual, expected, message) => assert.ok(
  Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${message ?? ""} expected ${expected}, got ${actual}`);
const nearBoth = (actual, expected, message) => { near(actual[0], expected[0], message); near(actual[1], expected[1], message); };

test("#851: each edge expands fast and shrinks slowly, on its own", () => {
  assert.ok(RANGE_EXPAND_TAU_MS < RANGE_SHRINK_TAU_MS);
  const out = dampRange(new PriceRange(100, 200), new PriceRange(0, 300), 20);
  near(out.minValue(), 100 * Math.exp(-20 / RANGE_EXPAND_TAU_MS));
  near(out.maxValue(), 300 - 100 * Math.exp(-20 / RANGE_EXPAND_TAU_MS));
  const back = dampRange(new PriceRange(0, 300), new PriceRange(100, 200), 20);
  near(back.minValue(), 100 - 100 * Math.exp(-20 / RANGE_SHRINK_TAU_MS));
  near(back.maxValue(), 200 + 100 * Math.exp(-20 / RANGE_SHRINK_TAU_MS));
  const mixed = dampRange(new PriceRange(100, 200), new PriceRange(150, 300), 20);
  near(mixed.minValue(), 150 - 50 * Math.exp(-20 / RANGE_SHRINK_TAU_MS), "the low edge shrinks");
  near(mixed.maxValue(), 300 - 100 * Math.exp(-20 / RANGE_EXPAND_TAU_MS), "the high edge expands");
});

test("#851: the path does not depend on the frame rate, and one step covers at most 50 ms", () => {
  const start = new PriceRange(0, 300);
  const target = new PriceRange(-50, 200);
  const walk = (dt) => {
    let range = start;
    for (let t = 0; t < 48; t += dt) range = dampRange(range, target, dt);
    return [range.minValue(), range.maxValue()];
  };
  nearBoth(walk(8), walk(16));
  nearBoth(walk(4), walk(48));
  const capped = dampRange(start, target, RANGE_MAX_STEP_MS);
  const stalled = dampRange(start, target, 60_000);
  nearBoth([stalled.minValue(), stalled.maxValue()], [capped.minValue(), capped.maxValue()]);
  const backwards = dampRange(start, target, -5);
  nearBoth([backwards.minValue(), backwards.maxValue()], [0, 300], "a clock that ran backwards moves nothing");
});

test("#851: arrival needs both edges within a quarter pixel", () => {
  const target = new PriceRange(0, 400); // one unit per px
  assert.equal(RANGE_SETTLE_PX, 0.25);
  assert.equal(rangeSettled(new PriceRange(0.24, 399.76), target, 400), true);
  assert.equal(rangeSettled(new PriceRange(0.26, 400), target, 400), false);
  assert.equal(rangeSettled(new PriceRange(0, 399.7), target, 400), false);
});

test("#851: a pan starts from the axis on screen and ends exactly on the immediate result", () => {
  const f = fixture();
  f.panTo(0, "user-move");
  const calm = f.axis();
  assert.equal(f.fitter.step(FRAME).moved, false, "the first fit has nothing to glide from");
  nearBoth(calm, f.wanted());

  f.panTo(15);
  nearBoth(f.axis(), calm, "the axis has not moved before the frame");
  assert.deepEqual(f.fitter.step(FRAME), { moved: true, more: true });
  const wick = f.wanted();
  const first = f.axis();
  assert.ok(first[0] < calm[0] && first[0] > wick[0] && first[1] > calm[1] && first[1] < wick[1], "one step goes part of the way");
  const expand = f.run(FRAME);
  nearBoth(f.axis(), wick);

  f.panTo(25, "user-move", 5000);
  const shrink = f.run(5000);
  nearBoth(f.axis(), f.wanted());
  assert.ok(shrink.frames > expand.frames * 2, `shrinking (${shrink.frames}) takes longer than expanding (${expand.frames})`);
  assert.deepEqual(f.fitter.step(shrink.now + FRAME), { moved: false, more: false }, "nothing is due once it has arrived");
});

test("#851: every other reason to fit moves the axis at once and ends a glide", () => {
  for (const reason of ["reset", "data"]) {
    const f = fixture();
    f.panTo(0, "reset");
    f.panTo(15, reason);
    nearBoth(f.axis(), f.wanted(), `${reason} from rest`);
    assert.equal(f.fitter.step(FRAME).moved, false);
  }
  const f = fixture();
  f.panTo(0, "reset");
  f.panTo(15);
  f.fitter.step(FRAME);
  f.view.offsetX -= 1; // the same bars: the cached target still holds, but the axis is not there yet
  f.fitter.fit("reset", 2 * FRAME);
  nearBoth(f.axis(), f.wanted(), "a cached reset during a glide");
  assert.equal(f.fitter.step(3 * FRAME).moved, false);
  f.panTo(25, "user-move", 4 * FRAME);
  f.fitter.fitToData();
  nearBoth(f.axis(), f.wanted(), "an explicit fit during a glide");
  assert.equal(f.fitter.step(5 * FRAME).moved, false);
});

test("#851: a pan inside the same bars keeps the glide and does not scan them again", () => {
  const f = fixture();
  f.panTo(0, "reset");
  f.panTo(15);
  f.fitter.step(FRAME);
  const axis = f.axis();
  let reads = 0;
  const at = f.series.at.bind(f.series);
  f.series.at = (i) => { reads++; return at(i); };
  f.view.offsetX -= 1;
  f.fitter.fit("user-move", FRAME);
  assert.equal(reads, 0);
  nearBoth(f.axis(), axis, "the cached target is not taken for the axis on screen");
  assert.equal(f.run(FRAME).frames > 0, true);
  nearBoth(f.axis(), f.wanted());
  // Arrived: the cache now describes the axis on screen again.
  reads = 0;
  f.view.offsetX -= 1;
  f.fitter.fit("user-move", 9000);
  assert.equal(reads, 0);
  assert.equal(f.fitter.step(9016).moved, false);
});

test("#851: live data during a glide renews the target without a jump", () => {
  const f = fixture();
  f.panTo(0, "reset");
  f.panTo(30);
  f.panTo(15, "user-move", 0);
  f.fitter.step(FRAME);
  const axis = f.axis();
  f.series.upsertBar({ ...bar(18, 20, 260) });
  f.fitter.fit("data", FRAME);
  nearBoth(f.axis(), axis, "the axis waits for the frame");
  f.run(FRAME);
  nearBoth(f.axis(), f.wanted());
  near(f.fitter.snapshot.max, 260);
});

test("#851: log scale glides in log space and survives a change of the log formula", () => {
  // The span falls from 1.4 to 0.1 here, which renumbers the log scale on the way.
  const f = fixture({ mode: "log", bars: wickBars(0.01) });
  f.panTo(15, "reset");
  const shown = [f.view.priceOfY(HEIGHT), f.view.priceOfY(0)];
  const formula = f.view.priceScale.getLogFormula().logicalOffset;
  f.panTo(25);
  assert.notEqual(f.view.priceScale.getLogFormula().logicalOffset, formula, "the fixture crosses a formula change");
  nearBoth([f.view.priceOfY(HEIGHT), f.view.priceOfY(0)], shown, "the same prices stay on screen");
  const before = f.axis();
  f.fitter.step(FRAME);
  const wanted = f.wanted().map((price) => f.view.toScale(price));
  const k = Math.exp(-FRAME / RANGE_SHRINK_TAU_MS);
  near(f.axis()[0], wanted[0] + (before[0] - wanted[0]) * k);
  near(f.axis()[1], wanted[1] + (before[1] - wanted[1]) * k);
  f.run(FRAME);
  nearBoth([f.view.priceOfY(HEIGHT), f.view.priceOfY(0)], f.wanted());
});

test("#851: no glide when it is switched off, and turning it off ends one in the next frame", () => {
  const f = fixture();
  f.allowed = false;
  f.panTo(0);
  f.panTo(15);
  nearBoth(f.axis(), f.wanted());
  assert.equal(f.fitter.step(FRAME).moved, false);
  f.allowed = true;
  f.panTo(25);
  f.fitter.step(FRAME);
  f.allowed = false;
  assert.deepEqual(f.fitter.step(2 * FRAME), { moved: true, more: false });
  nearBoth(f.axis(), f.wanted());
});

test("#851: a manual axis ends the glide and is left alone", () => {
  const f = fixture();
  f.panTo(0, "reset");
  f.panTo(15);
  f.fitter.step(FRAME);
  f.view.zoomY(0.8, 100);
  f.view.setPriceAutoScale(false);
  const manual = f.axis();
  assert.deepEqual(f.fitter.step(2 * FRAME), { moved: false, more: false });
  assert.equal(f.fitter.settle(), false);
  nearBoth(f.axis(), manual);
});

test("#851: settle finishes at once; hold keeps the axis until release", () => {
  const f = fixture();
  f.panTo(0, "reset");
  assert.equal(f.fitter.settle(), false, "nothing to settle at rest");
  f.fitter.hold();
  assert.equal(f.fitter.release(), false, "nothing to hold at rest");
  f.panTo(15);
  f.fitter.step(FRAME);
  assert.equal(f.fitter.settle(), true);
  nearBoth(f.axis(), f.wanted());

  f.panTo(25, "user-move", 1000);
  f.fitter.step(1000 + FRAME);
  const held = f.axis();
  f.fitter.hold();
  assert.equal(f.fitter.step(2000).moved, false);
  nearBoth(f.axis(), held);
  assert.equal(f.fitter.release(5000), true);
  nearBoth(f.axis(), held, "it goes on from where it stood");
  f.run(5000);
  nearBoth(f.axis(), f.wanted());
});

test("#851: a glide over an emptied series stops", () => {
  const f = fixture();
  f.panTo(0, "reset");
  f.panTo(15);
  f.series.loadBars([]);
  f.fitter.fit("data", 0);
  assert.deepEqual(f.fitter.step(FRAME), { moved: false, more: false });
});

test("#851: the option is on by default, only `false` turns it off, and a change is noticed", () => {
  const on = resolveChartDisplayOptions(undefined);
  assert.equal(on.smoothPriceAutoScale, true);
  assert.equal(resolveChartDisplayOptions({ smoothPriceAutoScale: null }).smoothPriceAutoScale, true);
  const off = resolveChartDisplayOptions({ smoothPriceAutoScale: false });
  assert.equal(off.smoothPriceAutoScale, false);
  assert.equal(sameChartDisplayOptions(on, off), false);
});

test("#851: the page realm reports reduced motion live, and says nothing when the window cannot", () => {
  const query = { matches: false };
  let queries = 0;
  const realm = domRealm({ defaultView: { matchMedia(text) {
    assert.equal(text, "(prefers-reduced-motion: reduce)");
    queries++;
    return query;
  } } });
  assert.equal(realm.prefersReducedMotion(), false);
  query.matches = true;
  assert.equal(realm.prefersReducedMotion(), true);
  assert.equal(queries, 1, "asked once, read many times");
  assert.equal(domRealm({ defaultView: {} }).prefersReducedMotion(), undefined);
  assert.equal(domRealm({ defaultView: null }).prefersReducedMotion(), undefined);
});

test("#851: a chart in an engine worker never glides", () => {
  assert.equal("prefersReducedMotion" in WorkerPageRealm.prototype, false);
});

// --- Which inputs glide, settle and hold ---------------------------------------------------------

function inputFixture(drawings = {}) {
  const listeners = new Map();
  const add = (t, fn) => { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); };
  const win = { devicePixelRatio: 1, performance: { now: () => 0 }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) };
  const doc = { defaultView: win, addEventListener() {}, removeEventListener() {} };
  win.document = doc;
  const canvas = {
    style: { cursor: "default" }, width: 1000, height: 600, ownerDocument: doc,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }),
    addEventListener: add, removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
    setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false, focus() {},
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 938, height: 578 };
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  series.loadBars(wickBars());
  const calls = [];
  const zoomY = view.zoomY.bind(view);
  view.zoomY = (...args) => { calls.push("zoomY"); zoomY(...args); };
  const startPriceAxisScale = view.startPriceAxisScale.bind(view);
  view.startPriceAxisScale = (y) => { calls.push("axis-drag"); startPriceAxisScale(y); };
  const store = {
    activeTool: null, hasDraft: () => false, setMarket() {}, isPointerDragActive: () => false,
    pointerDown: () => { calls.push("drawing-down"); return false; }, pointerUp() {}, clearHover() {}, ...drawings,
  };
  new ChartInputController(canvas, { x: 0, y: 0, visible: false }, {
    svc: { getAnalysisContext: () => ({ drawings: store }) }, view,
    session: { invalidate() {}, invalidateSurface() {} }, pipeline: { series },
    overlay: { getIndicatorAxisPaneAt: () => null, getPriceScaleControlAt: () => null, getIndicatorScaleControlAt: () => null, getMenuButtonAt: () => false },
    timeViewport: new TimeScaleViewportController(view),
    state: { market: "M", timeframe: "1m", chartType: "candlestick", scaleMode: "linear" }, panelId: "p", applyingExternal: false,
    getReplaySnapshot: () => null, indexToTime: () => 0, resolveScreenCrosshair: () => ({ time: null, price: null }),
    screenToDrawingPoint: () => { calls.push("to-price"); return { time: 0, price: 0 }; },
    setPriceAutoScaleFromControl() {}, togglePriceScaleModeFromControl: () => "linear", scaleIndicatorPane: () => false,
    autoFit: (reason) => calls.push(`fit:${reason}`),
    settlePriceAxis: () => calls.push("settle"), holdPriceAxis: (held) => calls.push(held ? "hold" : "release"),
    emitVisibleRange() {}, notifyCrosshair() {}, isReplaySelecting: () => false, previewReplayStart() {}, selectReplayStart() {},
    togglePaneMaximizeAt: () => false, isChartPaneMaximized: () => false, hasIndicatorPanes: () => false,
  });
  const fire = (type, init) => {
    const event = { button: 0, pointerId: 1, pointerType: "mouse", deltaX: 0, deltaY: 0, deltaMode: 0, clientX: 400, clientY: 300,
      altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, preventDefault() {}, ...init };
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  return { calls, fire, store };
}

test("#851: pans and time zooms glide; a manual price zoom settles first", () => {
  const { calls, fire } = inputFixture();
  fire("wheel", { deltaX: 40 });
  fire("wheel", { deltaY: -120 });
  assert.deepEqual(calls, ["fit:user-move", "fit:user-move"]);
  calls.length = 0;
  fire("pointerdown", {});
  fire("pointermove", { clientX: 440 });
  fire("pointerup", { clientX: 440 });
  assert.ok(calls.includes("fit:user-move"));
  assert.ok(!calls.includes("settle"), "panning again does not cut the glide short");
  calls.length = 0;
  fire("wheel", { deltaY: -120, altKey: true });
  assert.deepEqual(calls.slice(0, 2), ["settle", "zoomY"]);
  calls.length = 0;
  fire("pointerdown", { clientX: 960 });
  assert.deepEqual(calls, ["settle", "axis-drag"]);
});

test("#851: placing a drawing settles before the point is read; dragging one holds the axis", () => {
  const placing = inputFixture({ activeTool: "trend-line", pointerDown: () => true });
  placing.fire("pointerdown", {});
  assert.deepEqual(placing.calls.slice(0, 2), ["settle", "to-price"]);

  const dragging = inputFixture({ pointerDown: () => true, isPointerDragActive: () => true, pointerMove() {} });
  dragging.fire("pointerdown", {});
  assert.ok(!dragging.calls.includes("settle"));
  assert.equal(dragging.calls.at(-1), "hold");
  dragging.fire("pointerup", {});
  assert.equal(dragging.calls.filter((c) => c === "release").length, 1);
  dragging.fire("pointerdown", {});
  dragging.fire("pointercancel", {});
  assert.equal(dragging.calls.filter((c) => c === "release").length, 2);
});

test("#851: margins still come from the settings while gliding", () => {
  const previous = [settings.scaleMarginTop, settings.scaleMarginBottom];
  const f = fixture();
  f.panTo(0, "reset");
  try {
    settings.scaleMarginTop = 0;
    settings.scaleMarginBottom = 0;
    f.panTo(15);
    f.run();
    nearBoth(f.axis(), [60, 200]);
  } finally {
    [settings.scaleMarginTop, settings.scaleMarginBottom] = previous;
  }
});
