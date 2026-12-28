import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { drawingIsAvailableAsOf } from "../dist/core/drawingTypes.js";
import { DrawingManager, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { ChartMagnetController, STRONG_MAGNET_ANCHOR_MAX_PX } from "../dist/features/chart/ChartMagnetController.js";
import { settings } from "../dist/core/settings.js";

// Source: real 15m BTCUSDT candles from tests/fixtures/issue473-btc-real-bars.json
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"));
const INTERVAL = 900_000;
const MARKET = "BINANCE_FUTURES:btcusdt";
const REAL_BARS = FIXTURE.bars15m.slice(0, 12).map((bar) => ({
  startTime: bar.t,
  open: bar.o,
  high: bar.h,
  low: bar.l,
  close: bar.c,
  volume: bar.v,
  delta: bar.d,
  count: bar.n,
  hasRef: true,
  cells: new Map(
    (bar.cells ?? []).map((cell) => [cell.priceBin, { priceBin: cell.priceBin, buyVol: cell.buyVol, sellVol: cell.sellVol }]),
  ),
}));

const T0 = REAL_BARS[0].startTime;
const T3 = REAL_BARS[3].startTime;
const T6 = REAL_BARS[6].startTime;
const FUTURE_T = T6 + 5 * INTERVAL;

function makeView(low, high) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.priceTop = high;
  view.pricePerPx = (high - low) / 600;
  return view;
}

function makeRecordingCtx() {
  const calls = [];
  const ctx = new Proxy(
    { canvas: { width: 800, height: 600 }, measureText: (text) => ({ width: String(text).length * 6 }) },
    {
      get: (target, prop) => (prop in target ? target[prop] : (...args) => { calls.push([prop, ...args]); }),
      set: (target, prop, value) => { target[prop] = value; return true; },
    },
  );
  return { ctx, calls };
}

test("CE#822: drawingIsAvailableAsOf covers all 4 replay visibility rules", () => {
  const longPos = {
    id: "pos-1",
    type: "long-position",
    points: [
      { time: T3, price: 52000 },
      { time: FUTURE_T, price: 51500 },
      { time: FUTURE_T, price: 53000 },
    ],
  };
  const futurePos = {
    id: "pos-future",
    type: "short-position",
    points: [
      { time: FUTURE_T, price: 52000 },
      { time: FUTURE_T + INTERVAL, price: 52500 },
    ],
  };
  const preExistingTrend = {
    id: "trend-spans-future",
    type: "trend",
    points: [
      { time: T0, price: 52000 },
      { time: FUTURE_T, price: 52500 },
    ],
  };
  const replayCreatedTrend = {
    id: "trend-replay-created",
    type: "trend",
    points: [
      { time: T3, price: 52000 },
      { time: FUTURE_T, price: 52500 },
    ],
  };

  // 1. Position tool with entry <= asOfTime projecting into empty future stays visible
  assert.equal(drawingIsAvailableAsOf(longPos, T3), true);
  // 2. Drawing created during replay stays visible throughout that replay session
  const sessionIds = new Set([replayCreatedTrend.id]);
  assert.equal(drawingIsAvailableAsOf(replayCreatedTrend, T3, sessionIds), true);
  // 3. Pre-existing non-position drawing with any anchor > asOfTime stays hidden
  assert.equal(drawingIsAvailableAsOf(preExistingTrend, T3, sessionIds), false);
  // 4. Pre-existing position tool with entry > asOfTime stays hidden
  assert.equal(drawingIsAvailableAsOf(futurePos, T3, sessionIds), false);
  // Live chart (asOfTime === undefined): everything visible
  assert.equal(drawingIsAvailableAsOf(futurePos, undefined), true);
  assert.equal(drawingIsAvailableAsOf(preExistingTrend, undefined), true);
});

test("CE#822: replay-created drawings stay visible and selectable during replay, cleared on exit", () => {
  const manager = new DrawingManager(() => {});
  const view = makeView(50000, 54000);
  const timeCtx = {
    indexForTime: (t) => (t - T0) / INTERVAL,
    timeForIndex: (i) => T0 + i * INTERVAL,
    asOfTime: T3,
  };
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);

  // Place a trend drawing during replay that extends past asOfTime
  manager.setTool("trend");
  const p0 = { time: T3, price: 52000 };
  const p1 = { time: FUTURE_T, price: 52500 };
  manager.pointerDown(p0, { x: view.xOfIndex(3) + 10, y: view.yOfPrice(p0.price) });
  manager.pointerUp();
  manager.pointerDown(p1, { x: view.xOfIndex(11) + 10, y: view.yOfPrice(p1.price) });
  manager.pointerUp();

  const created = manager.list()[0];
  assert.ok(created);
  assert.equal(manager.getReplayCreatedIds().has(created.id), true);
  // Never persisted onto the drawing object
  assert.equal("replayCreated" in created, false);

  // Renders and remains selectable during replay
  const { ctx, calls } = makeRecordingCtx();
  manager.render(ctx, view, timeCtx, undefined, undefined, MARKET);
  assert.ok(calls.some(([op]) => op === "stroke"), "replay-created drawing renders");
  const midX = (view.xOfIndex(3) + view.xOfIndex(11)) / 2 + 10;
  const midY = view.yOfPrice(52250);
  assert.equal(manager.hitTestAt({ time: (T3 + FUTURE_T) / 2, price: 52250 }, { x: midX, y: midY })?.id, created.id);

  // After clearing replay session ids, future-spanning non-position drawing hides again
  manager.clearReplayCreatedIds();
  assert.equal(manager.getReplayCreatedIds().size, 0);
  const afterCalls = makeRecordingCtx();
  manager.render(afterCalls.ctx, view, timeCtx, undefined, undefined, MARKET);
  assert.equal(afterCalls.calls.some(([op]) => op === "stroke"), false);
});

test("CE#822: analysis drawings never compute from candles after asOfTime", async () => {
  const extended = await loadExtendedDrawingTools();
  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: FIXTURE.priceStep });
  series.loadBars(REAL_BARS);
  const view = makeView(50000, 54000);
  const timeCtx = {
    indexForTime: (t) => series.indexOfTime(t),
    timeForIndex: (i) => series.timeOfIndex(i),
    asOfTime: T3,
  };

  // Fixed-range volume profile covering T0..T10 created during replay at T3
  const frvp = {
    id: "frvp-replay",
    type: "fixed-range-volume-profile",
    points: [
      { time: T0, price: 52000 },
      { time: REAL_BARS[10].startTime, price: 52000 },
    ],
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace([frvp]);
  manager.markReplayCreated(frvp.id);

  // Compare render against a truncated series containing only bars <= T3
  const truncatedSeries = new FootprintSeries({ intervalMs: INTERVAL, priceStep: FIXTURE.priceStep });
  truncatedSeries.loadBars(REAL_BARS.slice(0, 4));

  const recReplay = makeRecordingCtx();
  manager.renderAnalysis(recReplay.ctx, view, series, timeCtx, undefined, MARKET);

  const recTrunc = makeRecordingCtx();
  manager.renderAnalysis(recTrunc.ctx, view, truncatedSeries, { ...timeCtx, asOfTime: undefined }, undefined, MARKET);

  const rectsOf = (calls) => calls.filter(([op]) => op === "fillRect");
  assert.deepEqual(rectsOf(recReplay.calls), rectsOf(recTrunc.calls), "FRVP must not read candles after asOfTime");

  // Anchored VWAP anchored after asOfTime emits no line
  const avwapFuture = {
    id: "avwap-future",
    type: "anchored-vwap",
    points: [
      { time: T6, price: 52000 },
      { time: T6, price: 52000 },
    ],
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const avwapMgr = new DrawingManager(() => {});
  avwapMgr.setMarket(MARKET);
  avwapMgr.replace([avwapFuture]);
  avwapMgr.markReplayCreated(avwapFuture.id);
  const recAvwap = makeRecordingCtx();
  avwapMgr.renderAnalysis(recAvwap.ctx, view, series, timeCtx, undefined, MARKET);
  assert.equal(recAvwap.calls.some(([op]) => op === "stroke"), false, "AVWAP anchored past asOfTime draws nothing");

  // Bars pattern created during replay must not copy candles after asOfTime
  const bp = {
    id: "bp-replay",
    type: "bars-pattern",
    points: [
      { time: T0, price: REAL_BARS[0].open },
      { time: REAL_BARS[10].startTime, price: REAL_BARS[0].open },
      { time: REAL_BARS[2].startTime, price: REAL_BARS[2].open },
    ],
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const recBp = makeRecordingCtx();
  extended.renderBarsPatternGhosts(recBp.ctx, bp, view, series, timeCtx);
  const bpBodies = recBp.calls.filter(([op]) => op === "fillRect");
  assert.equal(bpBodies.length, 4, "bars-pattern copies only bars 0..3 up to asOfTime");
});

test("CE#822: Strong Magnet caps anchor snapping radius in empty right whitespace and shares drawingIsAvailableAsOf", () => {
  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: FIXTURE.priceStep });
  series.loadBars(REAL_BARS.slice(0, 4));
  const view = makeView(50000, 54000);

  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace([
    {
      id: "pos-1",
      type: "long-position",
      points: [
        { time: T0, price: 52000 },
        { time: FUTURE_T, price: 51500 },
        { time: FUTURE_T, price: 53000 },
      ],
      market: MARKET,
      visible: true,
      locked: false,
      color: "#0f0",
      lineWidth: 1,
    },
  ]);

  const magnet = new ChartMagnetController({
    view,
    pipeline: { series },
    state: { market: MARKET },
    replayAsOfTime: () => T3,
    session: { invalidate: () => {} },
    setHookAttr: () => {},
    overlay: { getActiveVolumeProfileLevels: () => null },
    analysisContextForChart: () => ({ drawings: manager }),
  });

  const prevMagnet = settings.magnet;
  const prevMode = settings.magnetMode;
  settings.magnet = true;
  settings.magnetMode = "strong";

  try {
    // 1. Entry anchor of position tool (T0 <= T3) IS a valid snap target when pointer is within cap
    const ax = view.xOfIndex(series.indexOfTime(T0)) + view.colWidth / 2;
    const ay = view.yOfPrice(52000);
    const snapped = magnet.screenToDrawingPoint(ax + 10, ay + 5);
    assert.equal(snapped.price, 52000);

    // 2. Clicking far in empty right whitespace (> STRONG_MAGNET_ANCHOR_MAX_PX away) does NOT collapse to distant anchor
    const farX = view.xOfIndex(15) + view.colWidth / 2;
    const farY = view.yOfPrice(52800);
    assert.ok(Math.hypot(farX - ax, farY - ay) > STRONG_MAGNET_ANCHOR_MAX_PX);
    const rawClick = magnet.screenToDrawingPoint(farX, farY);
    assert.notEqual(rawClick.price, 52000);
    assert.ok(Math.abs(rawClick.price - 52800) < 1e-6);

    // 3. Second click for SL in empty whitespace stays distinct from Entry (no Risk=0 collapse)
    const slY = view.yOfPrice(51200);
    const slClick = magnet.screenToDrawingPoint(farX + 40, slY);
    assert.notEqual(slClick.price, rawClick.price);
    assert.ok(Math.abs(slClick.price - 51200) < 1e-6);
  } finally {
    settings.magnet = prevMagnet;
    settings.magnetMode = prevMode;
  }
});
