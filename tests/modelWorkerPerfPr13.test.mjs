import test from "node:test";
import assert from "node:assert/strict";

import {
  CellArena,
  LiveCellTablePool,
  buildOhlcMinMaxPyramid,
  queryOhlcMinMaxRange,
  readOhlcPyramidBucket,
} from "../dist/core/model/cellArena.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import {
  MonotonicWindowDeque,
  TwoStackWelfordQueue,
} from "../dist/core/analysis/calc/tailState.js";
import {
  bollingerBands,
  cci,
  ichimoku,
  rollingMax,
  rollingMin,
  seriesOhlcv,
} from "../dist/core/analysis/calc/ta.js";
import { calculateOrderFlowRangeProfile } from "../dist/core/analysis/rangeProfile.js";
import { View } from "../dist/core/engine/view.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { drawAnalysisDrawings } from "../dist/core/render/analysisDrawings.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { bollingerIndicatorDefinition } from "../dist/features/indicators/builtins/bollinger.js";
import { cciIndicatorDefinition } from "../dist/features/indicators/builtins/cci.js";
import { ichimokuIndicatorDefinition } from "../dist/features/indicators/builtins/ichimoku.js";
import {
  ChartWorkerFrameScheduler,
  ChartWorkerHostPool,
} from "../dist/features/chart/worker/chartWorkerRuntime.js";

const INTERVAL_MS = 60_000;
const BASE_TIME = 1_699_999_980_000;

function makeBar(index, withCells = true, extraVol = 0) {
  const basePrice = 100 + (index % 7);
  const cells = new Map();
  if (withCells) {
    cells.set(basePrice, { priceBin: basePrice, buyVol: 10 + index, sellVol: 5 });
    cells.set(basePrice + 1, { priceBin: basePrice + 1, buyVol: 4, sellVol: 8 + extraVol });
  }
  const volume = withCells ? 27 + index + extraVol : 20 + index + extraVol;
  return {
    startTime: BASE_TIME + index * INTERVAL_MS,
    open: basePrice,
    high: basePrice + 2,
    low: basePrice - 1,
    close: basePrice + 1,
    volume,
    delta: withCells ? 1 + index - extraVol : 0,
    count: withCells ? 2 : 1,
    cells,
    hasRef: true,
    cellRevision: 1,
  };
}

function makeCanvasMock() {
  return {
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fillRect() {},
    fillText() {},
    setLineDash() {},
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    font: "",
    textAlign: "left",
  };
}

function makeView(series, height = 300) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height };
  view.colWidth = 8;
  view.offsetX = 0;
  view.fitPriceRange(90, 120, 0);
  void series;
  return view;
}

function makeTimeContext(series) {
  return {
    indexForTime: (t) => Math.round((t - BASE_TIME) / INTERVAL_MS),
    timeForIndex: (i) => BASE_TIME + i * INTERVAL_MS,
    intervalMs: series.config.intervalMs,
  };
}

function makeIndicatorCtx(def, series, settings, id) {
  const merged = { ...def.defaultSettings(), ...settings };
  return {
    ctx: {},
    view: makeView(series, 120),
    series,
    rect: { top: 0, height: 120 },
    range: [0, series.length],
    instance: { id, type: def.type, title: def.name, visible: true, paneId: "p", order: 0, settings: merged },
    settings: merged,
  };
}

function approxEq(actual, expected, eps = 1e-9, label = "") {
  if (expected === null) {
    assert.equal(actual, null, label);
    return;
  }
  assert.ok(typeof actual === "number" && Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

test("PR-13 CE#830: CellArena allocates lazily, reuses freed slices, and pools LiveInt32CellTable", () => {
  const arena = new CellArena();
  assert.equal(arena.getAllocatedBytes(), 0, "no arena memory allocated without cell demand");

  const sliceA = arena.writeCells([
    { priceBin: 100, buyVol: 3, sellVol: 2, count: 5, buyCount: 3, sellCount: 2 },
    { priceBin: 101, buyVol: 4, sellVol: 1, count: 2, buyCount: 1, sellCount: 1 },
  ]);
  const bytesAfterFirst = arena.getAllocatedBytes();
  assert.ok(bytesAfterFirst > 0);
  assert.equal(arena.getLiveCellCount(), 2);
  assert.deepEqual(arena.readSlice(sliceA), [
    { priceBin: 100, buyVol: 3, sellVol: 2, count: 5, buyCount: 3, sellCount: 2 },
    { priceBin: 101, buyVol: 4, sellVol: 1, count: 2, buyCount: 1, sellCount: 1 },
  ]);

  arena.freeSlice(sliceA);
  assert.equal(arena.getLiveCellCount(), 0);
  const sliceB = arena.writeCells([
    { priceBin: 200, buyVol: 9, sellVol: 8, count: 3, buyCount: 2, sellCount: 1 },
    { priceBin: 201, buyVol: 1, sellVol: 7, count: 4, buyCount: 1, sellCount: 3 },
  ]);
  assert.equal(sliceB.offset, sliceA.offset, "freed slice must be reused");
  assert.equal(arena.getAllocatedBytes(), bytesAfterFirst);

  const pool = new LiveCellTablePool();
  const table = pool.acquire(8);
  table.add(5, 10, 0, 2, true);
  table.add(2, 0, 7, 1, false);
  table.add(5, 4, 1, 3, true);
  // Trigger grow beyond initial capacity.
  for (let k = 10; k < 40; k++) {
    table.add(k, 1, 1, 1, true);
  }
  const flushed = table.flushToArena(arena, 1000, 0.5);
  assert.equal(table.size, 0);
  const readBack = arena.readSlice(flushed);
  assert.equal(readBack[0].priceBin, 1001); // bin 2 * 0.5
  assert.equal(readBack[0].sellVol, 7);
  assert.equal(readBack[1].priceBin, 1002.5); // bin 5 * 0.5
  assert.equal(readBack[1].buyVol, 14);
  assert.equal(readBack[1].sellVol, 1);
  assert.equal(readBack[1].count, 5);
  for (let i = 1; i < readBack.length; i++) {
    assert.ok(readBack[i].priceBin > readBack[i - 1].priceBin, "flushed slice must be sorted");
  }

  pool.release(table);
  assert.equal(pool.getIdleCount(), 1);
  assert.equal(pool.acquire(), table);

  arena.dispose();
  assert.equal(arena.getAllocatedBytes(), 0);
});

test("PR-13 CE#830: OhlcMinMaxPyramid 4x and 16x preserve M4/Min-Max bounds with high-price origin", () => {
  const origin = 100_000;
  const bars = Array.from({ length: 37 }, (_, i) => ({
    open: origin + i * 0.5,
    high: origin + i * 0.5 + (i === 5 ? 25.25 : 2.5),
    low: origin + i * 0.5 - (i === 19 ? 18.75 : 1.5),
    close: origin + i * 0.5 + 0.25,
  }));

  const pyramid = buildOhlcMinMaxPyramid(bars);
  assert.equal(pyramid.priceOrigin, origin);
  assert.equal(pyramid.count4x, 10);
  assert.equal(pyramid.count16x, 3);

  const b4 = readOhlcPyramidBucket(pyramid, 4, 1); // bars 4..7
  approxEq(b4.open, bars[4].open, 1e-3, "4x open");
  approxEq(b4.high, bars[5].high, 1e-3, "4x high");
  approxEq(b4.low, bars[4].low, 1e-3, "4x low");
  approxEq(b4.close, bars[7].close, 1e-3, "4x close");

  const b16 = readOhlcPyramidBucket(pyramid, 16, 1); // bars 16..31
  approxEq(b16.open, bars[16].open, 1e-3, "16x open");
  approxEq(b16.low, bars[19].low, 1e-3, "16x low");
  approxEq(b16.close, bars[31].close, 1e-3, "16x close");

  const span = queryOhlcMinMaxRange(pyramid, 16, 0, 3);
  approxEq(span.open, bars[0].open, 1e-3, "span open");
  approxEq(span.high, Math.max(...bars.map((b) => b.high)), 1e-3, "span high");
  approxEq(span.low, Math.min(...bars.map((b) => b.low)), 1e-3, "span low");
  approxEq(span.close, bars[36].close, 1e-3, "span close");
});

test("PR-13 CE#830: TwoStackWelfordQueue and MonotonicWindowDeque match naive rolling stats", () => {
  const values = Array.from({ length: 40 }, (_, i) => 100_000 + Math.sin(i * 0.7) * 50 + (i % 5));
  const period = 10;
  const welford = new TwoStackWelfordQueue(period);
  const maxDq = new MonotonicWindowDeque(period, "max");
  const minDq = new MonotonicWindowDeque(period, "min");
  const expectedMax = rollingMax(values, period);
  const expectedMin = rollingMin(values, period);

  for (let i = 0; i < values.length; i++) {
    const stats = welford.previewTail(values[i]);
    if (i + 1 < period) {
      assert.equal(stats, null);
      assert.equal(maxDq.previewTail(i, values[i]), null);
      assert.equal(minDq.previewTail(i, values[i]), null);
    } else {
      const win = values.slice(i + 1 - period, i + 1);
      const mean = win.reduce((s, v) => s + v, 0) / period;
      const variance = win.reduce((s, v) => s + (v - mean) ** 2, 0) / period;
      approxEq(stats.mean, mean, 1e-9, `welford mean@${i}`);
      approxEq(stats.stdDev, Math.sqrt(variance), 1e-9, `welford sd@${i}`);
      assert.equal(maxDq.previewTail(i, values[i]), expectedMax[i], `max@${i}`);
      assert.equal(minDq.previewTail(i, values[i]), expectedMin[i], `min@${i}`);
    }
    welford.pushClosed(values[i]);
    maxDq.pushClosed(i, values[i]);
    minDq.pushClosed(i, values[i]);
  }
});

test("PR-13 CE#830: FRVP prefix cache hits on in-range live tail updates with exact parity", () => {
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();

  const series = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 1 });
  series.loadBars(Array.from({ length: 12 }, (_, i) => makeBar(i, true)));

  const drawing = {
    id: "frvp-pr13",
    type: "fixed-range-volume-profile",
    market: "BTCUSDT",
    visible: true,
    points: [
      { time: BASE_TIME, price: 100 },
      { time: BASE_TIME + 11 * INTERVAL_MS, price: 105 },
    ],
    color: "#ffffff",
    lineWidth: 1,
    showPoc: true,
    showValueArea: true,
  };
  const recordedRects = [];
  const makeRecordingCanvas = () => ({
    ...makeCanvasMock(),
    fillRect(x, y, w, h) {
      recordedRects.push([x, y, w, h]);
    },
  });
  const canvas = makeRecordingCanvas();
  const view = makeView(series);
  const timeCtx = makeTimeContext(series);

  // Initial miss builds the closed prefix accumulator.
  drawAnalysisDrawings(canvas, view, series, timeCtx, [drawing], "BTCUSDT");
  assert.equal(snapshotPerformanceTelemetry().counters["analysis.drawings.frvp.cache.miss"], 1);

  // Live trade inside the last bar hits the prefix accumulator cache.
  series.addTrade({
    id: 9001,
    time: BASE_TIME + 11 * INTERVAL_MS + 500,
    price: 102,
    qty: 12,
    isBuy: true,
  });
  recordedRects.length = 0;
  drawAnalysisDrawings(canvas, view, series, timeCtx, [drawing], "BTCUSDT");
  const prefixRects = recordedRects.slice();
  assert.equal(snapshotPerformanceTelemetry().counters["analysis.drawings.frvp.cache.prefixHit"], 1);

  // Verify exact rendered geometry parity against a fresh uncached computation.
  const expected = calculateOrderFlowRangeProfile(
    series.listReadonly(),
    BASE_TIME,
    BASE_TIME + 11 * INTERVAL_MS,
    { priceStep: 1, allowOhlcvEstimate: true, profileMetric: "volume", profileSide: "total" },
  );
  const freshDrawing = { ...drawing, id: "frvp-pr13-fresh" };
  recordedRects.length = 0;
  drawAnalysisDrawings(canvas, view, series, timeCtx, [freshDrawing], "BTCUSDT");
  assert.deepEqual(prefixRects, recordedRects, "prefix-cached FRVP must match fresh calculation exactly");
  assert.ok(expected.totalBars === 12 && expected.coveredBars === 12);
  resetPerformanceTelemetry();
});

test("PR-13 CE#830: drawingSelection 1D time pre-filter preserves hit-test parity", () => {
  const manager = new DrawingManager(() => {});
  manager.setMarket("BTCUSDT");
  const view = makeView(null);
  view.offsetX = 0;
  view.colWidth = 10;
  const time = {
    indexForTime: (t) => (t - BASE_TIME) / INTERVAL_MS,
    timeForIndex: (i) => BASE_TIME + i * INTERVAL_MS,
  };
  manager.setHitTestContext(view, time);

  // Add bounded trend far in the past, one under pointer, one horizontal, one extended rectangle.
  const pastTrend = {
    id: "past-trend",
    type: "trend",
    market: "BTCUSDT",
    visible: true,
    color: "#ffffff",
    lineWidth: 1,
    points: [
      { time: BASE_TIME, price: 105 },
      { time: BASE_TIME + 3 * INTERVAL_MS, price: 105 },
    ],
  };
  const activeTrend = {
    id: "active-trend",
    type: "trend",
    market: "BTCUSDT",
    visible: true,
    color: "#ffffff",
    lineWidth: 1,
    points: [
      { time: BASE_TIME + 20 * INTERVAL_MS, price: 105 },
      { time: BASE_TIME + 25 * INTERVAL_MS, price: 105 },
    ],
  };
  const hLine = {
    id: "h-line",
    type: "horizontal",
    market: "BTCUSDT",
    visible: true,
    color: "#ffffff",
    lineWidth: 1,
    points: [
      { time: BASE_TIME, price: 112 },
      { time: BASE_TIME + INTERVAL_MS, price: 112 },
    ],
  };
  const extRect = {
    id: "ext-rect",
    type: "extended-rectangle",
    market: "BTCUSDT",
    visible: true,
    color: "#ffffff",
    lineWidth: 1,
    extendRight: true,
    points: [
      { time: BASE_TIME, price: 98 },
      { time: BASE_TIME + 2 * INTERVAL_MS, price: 101 },
    ],
  };
  manager.replace([pastTrend, activeTrend, hLine, extRect]);

  const screenAt = (barIndex, price) => ({
    x: view.xOfIndex(barIndex),
    y: view.yOfPrice(price),
  });

  assert.equal(manager.peekAt(undefined, screenAt(22, 105))?.id, activeTrend.id);
  assert.equal(manager.peekAt(undefined, screenAt(1, 105))?.id, pastTrend.id);
  assert.equal(manager.peekAt(undefined, screenAt(30, 112))?.id, hLine.id);
  assert.equal(manager.peekAt(undefined, screenAt(30, 99.5))?.id, extRect.id);
  assert.equal(manager.peekAt(undefined, screenAt(12, 105)), null);

  // Narrow same-bar long-position extends at least 120 px right; wide ellipse extends by 1.0724*(rx+tol).
  const narrowLong = {
    id: "narrow-long",
    type: "long-position",
    market: "BTCUSDT",
    visible: true,
    color: "#ffffff",
    lineWidth: 1,
    points: [
      { time: BASE_TIME + 40 * INTERVAL_MS, price: 105 },
      { time: BASE_TIME + 40 * INTERVAL_MS, price: 100 },
      { time: BASE_TIME + 40 * INTERVAL_MS, price: 110 },
    ],
  };
  const wideEllipse = {
    id: "wide-ellipse",
    type: "ellipse",
    market: "BTCUSDT",
    visible: true,
    color: "#ffffff",
    lineWidth: 1,
    points: [
      { time: BASE_TIME + 10 * INTERVAL_MS, price: 102 },
      { time: BASE_TIME + 30 * INTERVAL_MS, price: 108 },
    ],
  };
  manager.replace([narrowLong, wideEllipse]);
  const longAnchorX = view.xOfIndex(40);
  const longMidY = view.yOfPrice(105);
  assert.equal(manager.peekAt(undefined, { x: longAnchorX + 80, y: longMidY })?.id, narrowLong.id);

  // rx = 100 px (20 bars * 10 px / 2), tolerance = 7 px -> normalized <= 1.15 reaches rx_hit = 107 * sqrt(1.15) ~= 114.7 px.
  const ellipseCx = (view.xOfIndex(10) + view.xOfIndex(30)) / 2;
  const ellipseCy = (view.yOfPrice(102) + view.yOfPrice(108)) / 2;
  assert.equal(manager.peekAt(undefined, { x: ellipseCx + 112, y: ellipseCy })?.id, wideEllipse.id);
});

test("PR-13 CE#830: resolveIncremental append fast path keeps exact parity for Bollinger, CCI, and Ichimoku", () => {
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();

  const series = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 0.5 });
  const initialBars = Array.from({ length: 65 }, (_, i) => {
    const close = 200 + Math.sin(i * 0.25) * 12 + i * 0.1;
    return {
      startTime: BASE_TIME + i * INTERVAL_MS,
      open: close - 0.5,
      high: close + 2 + (i % 3),
      low: close - 2 - (i % 2),
      close,
      volume: 100,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
      cellRevision: 0,
    };
  });
  series.loadBars(initialBars);

  const bbSettings = { period: 10, multiplier: 2 };
  const cciSettings = { period: 10 };
  const ichSettings = { tenkanPeriod: 9, kijunPeriod: 26, senkouBPeriod: 52, displacement: 26 };

  // Initial full builds.
  bollingerIndicatorDefinition.prepareData(makeIndicatorCtx(bollingerIndicatorDefinition, series, bbSettings, "bb-pr13"));
  cciIndicatorDefinition.prepareData(makeIndicatorCtx(cciIndicatorDefinition, series, cciSettings, "cci-pr13"));
  ichimokuIndicatorDefinition.prepareData(makeIndicatorCtx(ichimokuIndicatorDefinition, series, ichSettings, "ich-pr13"));

  // Live ticks on tail + 3 new appended bars.
  for (let extra = 0; extra < 3; extra++) {
    const barTime = BASE_TIME + (65 + extra) * INTERVAL_MS;
    series.addTrade({ id: 100 + extra * 10, time: barTime + 100, price: 210 + extra * 3, qty: 2, isBuy: true });
    series.addTrade({ id: 101 + extra * 10, time: barTime + 200, price: 205 - extra * 2, qty: 2, isBuy: false });
    series.addTrade({ id: 102 + extra * 10, time: barTime + 300, price: 208 + extra, qty: 2, isBuy: true });

    const bb = bollingerIndicatorDefinition.prepareData(makeIndicatorCtx(bollingerIndicatorDefinition, series, bbSettings, "bb-pr13"));
    const cciRes = cciIndicatorDefinition.prepareData(makeIndicatorCtx(cciIndicatorDefinition, series, cciSettings, "cci-pr13"));
    const ich = ichimokuIndicatorDefinition.prepareData(makeIndicatorCtx(ichimokuIndicatorDefinition, series, ichSettings, "ich-pr13"));

    const rows = seriesOhlcv(series);
    const fullBb = bollingerBands(rows, bbSettings.period, bbSettings.multiplier);
    const fullCci = cci(rows, cciSettings.period);
    const fullIch = ichimoku(rows, ichSettings.tenkanPeriod, ichSettings.kijunPeriod, ichSettings.senkouBPeriod, ichSettings.displacement);
    const last = rows.length - 1;

    const bbSeries = (key) => bb.meta.series.find((s) => s.key === key).points.at(-1).value;
    approxEq(bbSeries("middle"), fullBb[last].middle, 1e-9, `bb middle@${last}`);
    approxEq(bbSeries("upper"), fullBb[last].upper, 1e-9, `bb upper@${last}`);
    approxEq(bbSeries("lower"), fullBb[last].lower, 1e-9, `bb lower@${last}`);

    const cciVal = cciRes.meta.series[0].points.at(-1).value;
    approxEq(cciVal, fullCci[last].value, 1e-9, `cci@${last}`);

    const ichVal = (key) => ich.meta.series.find((s) => s.key === key).points.at(-1).value;
    approxEq(ichVal("tenkan"), fullIch[last].tenkan, 1e-9, `ich tenkan@${last}`);
    approxEq(ichVal("kijun"), fullIch[last].kijun, 1e-9, `ich kijun@${last}`);
    approxEq(ichVal("senkouA"), fullIch[last].senkouA, 1e-9, `ich senkouA@${last}`);
    approxEq(ichVal("senkouB"), fullIch[last].senkouB, 1e-9, `ich senkouB@${last}`);
  }

  const counters = snapshotPerformanceTelemetry().counters;
  assert.ok((counters["indicator.incremental.append.bollinger"] ?? 0) >= 1, "bollinger should use append fast path");
  assert.ok((counters["indicator.incremental.append.cci"] ?? 0) >= 1, "cci should use append fast path");
  assert.ok((counters["indicator.incremental.append.ichimoku"] ?? 0) >= 1, "ichimoku should use append fast path");
  resetPerformanceTelemetry();
});

test("PR-13 CE#830: ChartWorkerFrameScheduler orders interactive > visible > passive, skips paused, and throttles passive on 120Hz overload", () => {
  let now = 0;
  let rafId = 0;
  const rafs = new Map();
  let cancels = 0;
  const clock = {
    requestAnimationFrame(cb) {
      const id = ++rafId;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (rafs.delete(id)) cancels++;
    },
    now: () => now,
  };
  const flushNext = (ts) => {
    const entry = rafs.entries().next().value;
    assert.ok(entry, "expected a queued rAF");
    const [id, cb] = entry;
    rafs.delete(id);
    cb(ts);
  };

  const scheduler = new ChartWorkerFrameScheduler(clock);
  const order = [];
  const pPassive = {};
  const pVisible = {};
  const pInteractive = {};
  const pPaused = {};

  scheduler.schedule(pPassive, () => order.push("passive"), "passive", () => false);
  scheduler.schedule(pVisible, () => order.push("visible"), "visible", () => false);
  assert.equal(scheduler.schedule(pPaused, () => order.push("paused"), "interactive", () => true), null);
  scheduler.schedule(pInteractive, () => order.push("interactive"), "interactive", () => false);

  assert.equal(rafs.size, 1, "all panels share a single central rAF");
  flushNext(8.33);
  assert.deepEqual(order, ["interactive", "visible", "passive"]);

  // Train EMA to 120 Hz (8.33 ms) with heavy frame cost (> 0.85 * vsyncMs).
  let ts = 8.33;
  for (let i = 0; i < 8; i++) {
    ts += 8.33;
    const dummy = {};
    scheduler.schedule(dummy, () => { now += 8.0; }, "interactive", () => false);
    flushNext(ts);
  }
  assert.ok(scheduler.isPassiveThrottled(), "passive throttling should engage when frameMs > 0.85 * vsyncMs");

  // Schedule passive + interactive on odd/even ticks to verify half-rate passive deferral.
  const runCounts = { interactive: 0, passive: 0 };
  const firePair = (nextTs) => {
    scheduler.schedule(pPassive, () => { runCounts.passive++; }, "passive", () => false);
    scheduler.schedule(pInteractive, () => { runCounts.interactive++; now += 8.0; }, "interactive", () => false);
    flushNext(nextTs);
  };
  firePair(ts + 8.33);
  firePair(ts + 16.66);
  firePair(ts + 24.99);
  firePair(ts + 33.32);
  assert.equal(runCounts.interactive, 4);
  assert.equal(runCounts.passive, 2, "passive panels must run at half rate while throttled");

  const pool = new ChartWorkerHostPool(clock);
  pool.getFrameScheduler().schedule({}, () => {}, "visible", () => false);
  assert.equal(pool.getFrameScheduler().isScheduled(), true);
  pool.disposeAll();
  assert.equal(pool.getFrameScheduler().isScheduled(), false);
  assert.ok(cancels >= 1);
});
