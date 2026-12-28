import test from "node:test";
import assert from "node:assert/strict";
import { PriceRange } from "../dist/core/model/priceRange.js";
import { DrawingManager, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { normalizeDrawing } from "../dist/features/drawings/drawingPrimitives.js";
import { getDrawingTool } from "../dist/features/drawings/toolRegistry.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const BAR = 3_600_000; // 1h
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex: (index) => index * 8,
  indexOfX: (x) => x / 8,
  yOfPrice: (price) => 600 - price,
  priceRange() { return new PriceRange(0, 600); },
};
const timeCtx = {
  indexForTime: (t) => (t - T0) / BAR,
  timeForIndex: (i) => T0 + i * BAR,
};

function makeCtx() {
  const calls = [];
  const ctx = new Proxy({}, {
    get: (target, prop) => (prop in target ? target[prop] : (...args) => { calls.push([prop, ...args]); }),
    set: (target, prop, value) => { target[prop] = value; return true; },
  });
  return { ctx, calls };
}

test("CE#820: trend-fib-time projects accurately into empty future space and validates t(B) > t(A)", async () => {
  const tools = await loadExtendedDrawingTools();
  assert.equal(getDrawingTool("trend-fib-time").pointsRequired, 3);
  const d = normalizeDrawing({
    schemaVersion: 2,
    id: "tft-1",
    type: "trend-fib-time",
    points: [
      { time: T0, price: 100 },
      { time: T0 + 10 * BAR, price: 120 },
      { time: T0 + 20 * BAR, price: 110 },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  });

  assert.equal(tools.validateTrendFibTime(d).valid, true);
  const proj = tools.trendFibTimeProjections(d);
  assert.deepEqual(proj.map((p) => p.ratio), [...tools.DEFAULT_TREND_FIB_TIME_RATIOS]);
  assert.equal(proj.find((p) => p.ratio === 1.0).time, T0 + 30 * BAR);
  assert.equal(proj.find((p) => p.ratio === 1.618).time, Math.round(T0 + 36.18 * BAR));
  assert.ok(proj.every((p) => p.utcLabel.endsWith("UTC")));

  // Invalid order t(B) <= t(A)
  const bad = { ...d, points: [{ time: T0 + 10 * BAR, price: 100 }, { time: T0, price: 120 }, { time: T0 + 20 * BAR, price: 110 }] };
  assert.equal(tools.validateTrendFibTime(bad).valid, false);
  assert.deepEqual(tools.trendFibTimeProjections(bad), []);

  // Custom ratios via fibLevels
  const custom = { ...d, fibLevels: [{ value: 0.5 }, { value: 2.0 }] };
  assert.deepEqual(tools.trendFibTimeProjections(custom).map((p) => p.ratio), [0.5, 2.0]);

  // Manager hit-testing, duplicate, undo/redo, serialize
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  manager.replace([d]);
  const xAt1 = view.xOfIndex(30) + 4;
  assert.equal(manager.hitTestAt({ time: T0 + 30 * BAR, price: 110 }, { x: xAt1, y: 300 })?.id, "tft-1");
  manager.select("tft-1");
  manager.duplicateSelected();
  assert.equal(manager.list().length, 2);
  manager.undo();
  assert.equal(manager.list().length, 1);
});

test("CE#820: cycle-lines caps rendered lines to viewport bound and guards deltaT <= 0", async () => {
  const tools = await loadExtendedDrawingTools();
  assert.equal(tools.cycleLineTimes(T0, T0, T0, T0 + 100 * BAR).length, 0);
  assert.equal(tools.cycleLineTimes(T0 + BAR, T0, T0, T0 + 100 * BAR).length, 0);
  const capped = tools.cycleLineTimes(T0, T0 + BAR, T0, T0 + 10_000 * BAR);
  assert.equal(capped.length, tools.CYCLE_LINES_MAX_VISIBLE);
});

test("CE#820: fibonacci-time-zones optional ratio labels default OFF", async () => {
  await loadExtendedDrawingTools();
  const fz = {
    schemaVersion: 2,
    id: "fz",
    type: "fibonacci-time-zones",
    points: [{ time: T0, price: 100 }, { time: T0 + 2 * BAR, price: 100 }],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace([fz]);
  const off = makeCtx();
  manager.render(off.ctx, view, timeCtx, undefined, undefined, MARKET);
  assert.equal(off.calls.some(([op, text]) => op === "fillText" && text === "5"), false);

  manager.update("fz", { showRatios: true });
  const on = makeCtx();
  manager.render(on.ctx, view, timeCtx, undefined, undefined, MARKET);
  assert.equal(on.calls.some(([op, text]) => op === "fillText" && text === "5"), true);
});

test("CE#820: detectTimeClusters requires >= 2 distinct drawings within < 1 bar and excludes cycle-lines < 10 bars", async () => {
  const tools = await loadExtendedDrawingTools();
  const d1 = {
    schemaVersion: 2,
    id: "d1",
    type: "trend-fib-time",
    points: [
      { time: T0, price: 100 },
      { time: T0 + 10 * BAR, price: 110 },
      { time: T0 + 20 * BAR, price: 105 }, // 1.0 -> T0 + 30h
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const d2 = {
    schemaVersion: 2,
    id: "d2",
    type: "trend-fib-time",
    points: [
      { time: T0 + 5 * BAR, price: 100 },
      { time: T0 + 15 * BAR, price: 110 },
      { time: T0 + 20.4 * BAR, price: 105 }, // 1.0 -> T0 + 30.4h (within < 1 bar of d1!)
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  // Single drawing's own lines never cluster
  assert.equal(tools.detectTimeClusters([d1], { intervalMs: BAR }).length, 0);

  // Two distinct drawings clustering within < 1 bar
  const clusters = tools.detectTimeClusters([d1, d2], { intervalMs: BAR });
  assert.ok(clusters.length >= 1);
  assert.deepEqual([...clusters[0].drawingIds].sort(), ["d1", "d2"]);

  // Cycle lines with interval < 10 bars are excluded
  const shortCycle = {
    schemaVersion: 2,
    id: "c-short",
    type: "cycle-lines",
    points: [{ time: T0, price: 100 }, { time: T0 + 5 * BAR, price: 100 }],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  assert.equal(
    tools.detectTimeClusters([d1, shortCycle], { intervalMs: BAR, visibleFrom: T0, visibleTo: T0 + 60 * BAR }).length,
    0,
  );
  // Cycle lines with interval >= 10 bars participate
  const longCycle = {
    ...shortCycle,
    id: "c-long",
    points: [{ time: T0, price: 100 }, { time: T0 + 10 * BAR, price: 100 }], // hits T0 + 30h exactly
  };
  const withCycle = tools.detectTimeClusters([d1, longCycle], { intervalMs: BAR, visibleFrom: T0, visibleTo: T0 + 60 * BAR });
  assert.ok(withCycle.some((c) => c.drawingIds.includes("d1") && c.drawingIds.includes("c-long")));
});

test("CE#820: detectTimeClusters does not skip intermediate same-drawing lines when forming cross-drawing clusters", async () => {
  const tools = await loadExtendedDrawingTools();
  const fibDrawing = {
    schemaVersion: 2,
    id: "fib-a",
    type: "trend-fib-time",
    points: [
      { time: T0, price: 100 },
      { time: T0 + 5.5 * BAR, price: 110 },
      { time: T0 + 10 * BAR, price: 105 },
    ],
    // Produces 13.399h, 14.323h, 15.500h (14.323h is within < 1 bar of 13.399h,
    // while 14.450h is >= 1 bar past 13.399h yet only 0.127 bars past 14.323h).
    fibLevels: [{ value: 0.618 }, { value: 0.786 }, { value: 1.0 }],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const cycleDrawing = {
    schemaVersion: 2,
    id: "cycle-b",
    type: "cycle-lines",
    points: [
      { time: T0, price: 100 },
      { time: T0 + 14.45 * BAR, price: 100 },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };

  const clusters = tools.detectTimeClusters([fibDrawing, cycleDrawing], {
    intervalMs: BAR,
    visibleFrom: T0 + 10 * BAR,
    visibleTo: T0 + 20 * BAR,
  });

  const fibTime = T0 + 51_562_800; // 14.323h
  const cycleTime = T0 + 52_020_000; // 14.450h
  assert.equal(clusters.length, 1);
  assert.deepEqual([...clusters[0].drawingIds].sort(), ["cycle-b", "fib-a"]);
  assert.deepEqual(clusters[0].lines.map((l) => l.time), [fibTime, cycleTime]);
  assert.equal(clusters[0].time, Math.round((fibTime + cycleTime) / 2));
});

test("CE#820: detectTimeClusters ignores fibonacci-time-zones with non-finite anchor timestamps", async () => {
  const tools = await loadExtendedDrawingTools();
  const invalidFz = {
    schemaVersion: 2,
    id: "fz-nan",
    type: "fibonacci-time-zones",
    points: [
      { time: Number.NaN, price: 100 },
      { time: T0 + 2 * BAR, price: 100 },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const validA = {
    schemaVersion: 2,
    id: "valid-a",
    type: "trend-fib-time",
    points: [
      { time: T0, price: 100 },
      { time: T0 + 10 * BAR, price: 110 },
      { time: T0 + 20 * BAR, price: 105 },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const validB = {
    schemaVersion: 2,
    id: "valid-b",
    type: "trend-fib-time",
    points: [
      { time: T0 + 5 * BAR, price: 100 },
      { time: T0 + 15 * BAR, price: 110 },
      { time: T0 + 20.4 * BAR, price: 105 },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };

  assert.equal(tools.detectTimeClusters([invalidFz, validA], { intervalMs: BAR }).length, 0);
  const clusters = tools.detectTimeClusters([invalidFz, validA, validB], { intervalMs: BAR });
  assert.ok(clusters.length >= 1);
  assert.ok(clusters.every((c) => Number.isFinite(c.time) && !c.drawingIds.includes("fz-nan")));
});
