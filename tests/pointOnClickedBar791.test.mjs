import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { settings } from "../dist/core/settings.js";
import { ChartInputController } from "../dist/features/chart/ChartInputController.js";
import { ChartMagnetController } from "../dist/features/chart/ChartMagnetController.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";

globalThis.$state = (value) => value;
const { barStatsIndicatorDefinition } = await import("../dist/features/indicators/builtins/barStats.js");

// CE#791: a point goes to the candle under the pointer, the one the HUD and the time axis name.
const MARKET = "BINANCE_FUTURES:btcusdt";
const T = 1_800_000_000_000;
const BAR = 60_000;
const BARS = 20;
const ACROSS = [0.02, 0.1, 0.4, 0.5, 0.6, 0.9, 0.98];
const MAGNETS = [
  { name: "off", magnet: false, magnetMode: "weak" },
  { name: "weak", magnet: true, magnetMode: "weak" },
  { name: "strong", magnet: true, magnetMode: "strong" },
];

/** Bar 11 towers over its neighbours, so its wicks are the nearest levels to most pointers next to it. */
const bars = Array.from({ length: BARS }, (_, index) => {
  const tall = index === 11;
  return {
    startTime: T + index * BAR, open: 200 + index, high: tall ? 300 : 210 + index, low: tall ? 100 : 190 + index, close: 204 + index,
    volume: 10, delta: 1, count: 2, cells: new Map(), hasRef: true,
  };
});

/** A real input controller, magnet and drawing store on a real view; only the canvas and the chart shell are fakes. */
function chart(t, { colWidth = 20, offsetX = 0, magnet = MAGNETS[0], drawings = [] } = {}) {
  const previous = { magnet: settings.magnet, magnetMode: settings.magnetMode };
  Object.assign(settings, { magnet: magnet.magnet, magnetMode: magnet.magnetMode });
  const view = new View();
  view.area = { left: 0, top: 0, width: 1000, height: 400 };
  Object.assign(view, { colWidth, offsetX, priceTop: 400, pricePerPx: 1 });
  const series = new FootprintSeries({ intervalMs: BAR, priceStep: 1 });
  series.loadBars(bars.map((bar) => ({ ...bar })));
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace(drawings);
  const listeners = new Map();
  const canvas = {
    ownerDocument: { defaultView: null }, parentElement: null, style: {},
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    removeEventListener() {}, setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false, focus() {}, dispatchEvent: () => true,
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 1050, bottom: 450, width: 1050, height: 450 }),
  };
  const replay = { selecting: false, preview: null, start: null };
  const host = {
    svc: { getAnalysisContext: () => ({ drawings: manager }) },
    analysisContextForChart: () => ({ drawings: manager }),
    view, pipeline: { series }, state: { market: MARKET, timeframe: "1m" }, panelId: "ce791",
    session: { invalidate() {}, invalidateSurface() {} },
    overlay: {
      getIndicatorAxisPaneAt: () => null, getIndicatorPaneAt: () => null, getIndicatorScaleControlAt: () => null, getPriceScaleControlAt: () => null,
      getMenuButtonAt: () => null, getMenuButtonRect: () => null, getTpoProfileAt: () => null,
    },
    timeViewport: { beginPlotPan() {}, dragPlotPanTo() {}, endPlotPan() {} },
    replayAsOfTime: () => undefined,
    getReplaySnapshot: () => null,
    isReplaySelecting: () => replay.selecting,
    previewReplayStart: (time) => { replay.preview = time; },
    selectReplayStart: (time) => { replay.start = time; },
    resolveScreenCrosshair: () => ({ time: null, price: null }),
    notifyCrosshair() {}, emitVisibleRange() {}, autoFit() {},
  };
  const magnetController = new ChartMagnetController(host);
  host.clearMagnetSnap = () => magnetController.clearMagnetSnap();
  host.indexToTime = (index) => magnetController.indexToTime(index);
  host.screenToDrawingPoint = (...args) => magnetController.screenToDrawingPoint(...args);
  const crosshair = { x: 0, y: 0, visible: false, touch: false };
  const controller = new ChartInputController(canvas, crosshair, host);
  t.after(() => { controller.dispose(); Object.assign(settings, previous); });
  const emit = (type, x, y, init = {}) => {
    const event = { pointerId: 1, button: 0, pointerType: "mouse", clientX: x, clientY: y, target: canvas, preventDefault() {}, ...init };
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const click = (x, y, init) => { emit("pointerdown", x, y, init); emit("pointerup", x, y, init); };
  return {
    view, series, manager, magnetController, replay, emit, click,
    drag(from, dx, dy) {
      emit("pointerdown", from.x, from.y);
      emit("pointermove", from.x + dx, from.y + dy);
      emit("pointerup", from.x + dx, from.y + dy);
    },
    /** Pixel at a share of a bar's column. */
    xIn: (bar, share) => view.xOfIndex(bar) + share * view.colWidth,
    points: (id) => manager.list().find((item) => item.id === id).points,
  };
}
const barOf = (time) => (time - T) / BAR;
const drawing = (id, type, points) => ({ schemaVersion: 2, id, type, points, color: "#fff", lineWidth: 1.5, locked: false, visible: true, market: MARKET });

for (const magnet of MAGNETS) {
  for (const pointerType of ["mouse", "touch"]) {
    test(`magnet ${magnet.name}, ${pointerType}: a press anywhere on a candle writes to that candle`, async (t) => {
      for (const colWidth of [6, 20, 61.3]) {
        await t.test(`${colWidth}px columns`, (t) => {
          const c = chart(t, { colWidth, offsetX: -3.25, magnet });
          // Next to the tall candle's wick tips, on them, near the pressed candle's own levels, and far from every level.
          for (const bar of [9, 10, 11, 12]) for (const y of [100, 104, 190, 200, 300, 350]) for (const share of ACROSS) {
            c.manager.replace([]);
            c.manager.setTool("horizontal");
            const x = c.xIn(bar, share);
            c.click(x, y, { pointerType });
            const [placed] = c.manager.list();
            assert.equal(barOf(placed.points[0].time), bar, `bar ${bar} at ${share * 100}%, y ${y}`);
            assert.equal(bar, Math.floor(c.view.indexOfX(x)), "the bar the HUD names");
          }
        });
      }
    });
  }

  test(`magnet ${magnet.name}: empty columns after the last candle and before the first keep their own bar times`, (t) => {
    const c = chart(t, { magnet, offsetX: 60 });
    for (const bar of [-2, -1, 0, BARS - 1, BARS, BARS + 1, BARS + 5]) for (const share of ACROSS) {
      assert.equal(barOf(c.magnetController.screenToDrawingPoint(c.xIn(bar, share), 380).time), bar, `bar ${bar} at ${share * 100}%`);
    }
  });

  test(`magnet ${magnet.name}: choosing the replay start takes the candle under the pointer, not a magnet target or a brush position`, (t) => {
    const c = chart(t, { magnet, drawings: [drawing("line", "trend", [{ time: T + 11 * BAR, price: 300 }, { time: T + 15 * BAR, price: 300 }])] });
    c.replay.selecting = true;
    for (const tool of [null, "trend", "brush"]) for (const share of ACROSS) {
      c.manager.setTool(tool);
      c.emit("pointermove", c.xIn(10, share), 100);
      assert.equal(barOf(c.replay.preview), 10, `preview, ${tool} at ${share * 100}%`);
      c.click(c.xIn(10, share), 100);
      assert.equal(barOf(c.replay.start), 10, `start, ${tool} at ${share * 100}%`);
    }
  });
}

test("the magnet measures to where candles and anchors are painted, and rings that spot", (t) => {
  const anchor = drawing("line", "trend", [{ time: T + 5 * BAR, price: 350 }, { time: T + 6 * BAR, price: 390 }]);
  const c = chart(t, { colWidth: 40, magnet: MAGNETS[1], drawings: [anchor] });
  const painted = c.xIn(5, 0.5);
  for (const dx of [-13, 0, 13]) assert.deepEqual(c.magnetController.screenToDrawingPoint(painted + dx, 50), { time: T + 5 * BAR, price: 350 });
  assert.equal(c.magnetController.activeMagnetSnap.x, painted);
  assert.equal(c.magnetController.screenToDrawingPoint(c.xIn(5, 0), 52).price, 348, "20px away is out of reach");

  c.magnetController.screenToDrawingPoint(c.xIn(8, 0.9), 400 - 218 - 3);
  assert.deepEqual([c.magnetController.activeMagnetSnap.label, c.magnetController.activeMagnetSnap.x], ["H", c.xIn(8, 0.5)]);
});

test("a brush with the magnet snaps to the prices of the candle under the pointer", (t) => {
  const c = chart(t, { magnet: MAGNETS[2] });
  c.manager.setTool("brush");
  for (const share of ACROSS) assert.deepEqual(c.magnetController.screenToDrawingPoint(c.xIn(10, share), 100), { time: T + 10 * BAR, price: 220 });
});

test("a drag keeps the press offset and changes bar after half a column of travel either way", async (t) => {
  const line = () => drawing("line", "trend", [{ time: T + 5 * BAR, price: 350 }, { time: T + 13 * BAR, price: 350 }]);
  for (const magnet of [MAGNETS[0], MAGNETS[1]]) for (const [name, share, at] of [["handle", 0.5, 5], ["body", 0.1, 9], ["body", 0.9, 9]]) {
    await t.test(`${name} pressed at ${share * 100}%, magnet ${magnet.name}`, (t) => {
      const c = chart(t, { magnet, drawings: [line()] });
      for (const press of name === "handle" ? [-7, 0, 7] : [0]) {
        for (const [dx, moved] of [[1, 0], [-1, 0], [9, 0], [-9, 0], [11, 1], [-11, -1], [40, 2]]) {
          c.manager.replace([line()]);
          c.manager.select("line");
          c.drag({ x: c.xIn(at, share) + press, y: 50 }, dx, 20);
          assert.deepEqual(c.points("line").map((point) => barOf(point.time)), [5 + moved, name === "body" ? 13 + moved : 13], `press ${press}, ${dx}px`);
          assert.equal(c.points("line")[0].price, 330);
        }
      }
    });
  }
});

test("dragging a price line snaps to the candle under the pointer", (t) => {
  const c = chart(t, { magnet: MAGNETS[2] });
  for (const share of ACROSS) {
    c.manager.replace([drawing("level", "horizontal", [{ time: T + 2 * BAR, price: 350 }, { time: T + 2 * BAR, price: 350 }])]);
    c.manager.select("level");
    c.drag({ x: c.xIn(9, 0.5), y: 50 }, c.xIn(10, share) - c.xIn(9, 0.5), 40);
    assert.equal(c.points("level")[0].price, 220, `${share * 100}%`);
  }
});

test("bar statistics in crosshair mode show the candle under the pointer", () => {
  const view = new View();
  view.area = { left: 0, top: 0, width: 700, height: 400 };
  Object.assign(view, { colWidth: 20, offsetX: 0 });
  const label = (x) => barStatsIndicatorDefinition.prepareData({
    range: [0, BARS], view, crosshair: { visible: true, x, y: 10 },
    series: { length: BARS, revision: 1, list: () => [...bars], listReadonly: () => bars },
    instance: { id: "stats", visible: true },
    settings: { ...barStatsIndicatorDefinition.defaultSettings(), mode: "crosshair" },
  });
  const expected = label(view.xOfIndex(10));
  for (const share of ACROSS) assert.deepEqual(label(view.xOfIndex(10) + share * 20), expected, `${share * 100}%`);
  assert.notDeepEqual(label(view.xOfIndex(11)), expected);
});
