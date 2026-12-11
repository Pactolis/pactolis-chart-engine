import assert from "node:assert/strict";
import { test } from "node:test";
import { tpoRecentProfilesStartIndex } from "../dist/core/analysis/tpoProfile.js";
import { normalizeSessionWindows } from "../dist/core/analysis/sessionWindows.js";
import * as settingsMod from "../dist/core/settings.js";
import { View } from "../dist/core/engine/view.js";
import {
  HorizontalViewMemory,
  TPO_FIRST_ENTRY_PROFILE_COUNTS,
  applyBarSpacingAt,
  chooseHorizontalAnchor,
  horizontalViewModeOf,
  resolveChartHorizontalViews,
  tpoFirstEntryProfileCount,
} from "../dist/core/engine/horizontalViewModes.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { Overlay } from "../dist/core/render/overlay.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import {
  TPO_LETTER_MIN_BRACKET_PX,
  TPO_LETTER_MIN_CELL_PX,
  layoutTpoSession,
  tpoLettersReadable,
} from "../dist/core/render/overlay/tpoPaintHelpers.js";
import { screenPoint } from "../dist/features/drawings/drawingPrimitives.js";
import { TimeScaleViewportController } from "../dist/features/controllers/timeScaleViewportController.js";
import { configureOrderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MARKET = "BINANCE_FUTURES:btcusdt";
const D0 = Date.UTC(2026, 9, 1); // Thursday

function bar(startTime, i, step = 10) {
  const p = 60_000 + (i % 8) * step + Math.floor(i / 48) * step;
  return {
    startTime,
    open: p,
    high: p + 3 * step,
    low: p - 2 * step,
    close: p + step,
    volume: 10,
    delta: 1,
    count: 3,
    cells: new Map([[p, { priceBin: p, buyVol: 6, sellVol: 4, count: 3, buyCount: 2, sellCount: 1 }]]),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    cellRevision: 1,
  };
}

function makeBars(count, intervalMs, start = D0) {
  return Array.from({ length: count }, (_, i) => bar(start + i * intervalMs, i));
}

function useHeatmapOff() {
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "off", unit: "usd", bucketStep: 0,
      single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 },
    }),
    onChange: () => () => {},
  });
}

async function mount(t, { count = 48 * 12, timeframe = "30m", intervalMs = 30 * MIN, panelState = {}, start = D0, panelId } = {}) {
  useHeatmapOff();
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: 10,
    bars: makeBars(count, intervalMs, start),
    panelState: { market: MARKET, timeframe, chartType: "candlestick", ...panelState },
    panelId: panelId ?? `tpo-531-${Math.random().toString(36).slice(2)}`,
  });
  return mounted;
}

const plotRight = (view) => view.area.left + view.area.width;
const plotCenter = (view) => view.area.left + view.area.width / 2;
const visibleIndexRange = (view) => [view.indexOfX(view.area.left), view.indexOfX(plotRight(view))];

function utcDayStart(t) { return Math.floor(t / DAY) * DAY; }
function utcMondayStart(t) {
  const day = utcDayStart(t);
  return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
}
function firstIndexAtOrAfter(bars, time) { return bars.findIndex((b) => b.startTime >= time); }

test("CE#531 tpoRecentProfilesStartIndex: daily 5, weekly 4, monthly 3, developing profile included", () => {
  assert.deepEqual({ ...TPO_FIRST_ENTRY_PROFILE_COUNTS }, { daily: 5, weekly: 4, monthly: 3, session: 5, visible: null });
  assert.equal(tpoFirstEntryProfileCount("daily"), 5);
  assert.equal(tpoFirstEntryProfileCount("weekly"), 4);
  assert.equal(tpoFirstEntryProfileCount("monthly"), 3);
  assert.equal(tpoFirstEntryProfileCount("visible"), null);

  // 12.5 days of 30m bars: the last day is still developing and counts as one of the five.
  const daily = makeBars(48 * 12 + 24, 30 * MIN);
  const lastDaily = daily.at(-1).startTime;
  assert.equal(
    tpoRecentProfilesStartIndex(daily, "daily", 5),
    firstIndexAtOrAfter(daily, utcDayStart(lastDaily) - 4 * DAY),
  );
  // Fewer profiles than asked: start at the first bar.
  assert.equal(tpoRecentProfilesStartIndex(daily.slice(-60), "daily", 5), 0);

  const weekly = makeBars(24 * 7 * 6 + 30, HOUR);
  assert.equal(
    tpoRecentProfilesStartIndex(weekly, "weekly", 4),
    firstIndexAtOrAfter(weekly, utcMondayStart(weekly.at(-1).startTime) - 3 * WEEK),
  );

  const monthly = makeBars(6 * 160, 4 * HOUR, Date.UTC(2026, 4, 1));
  const last = new Date(monthly.at(-1).startTime);
  assert.equal(
    tpoRecentProfilesStartIndex(monthly, "monthly", 3),
    firstIndexAtOrAfter(monthly, Date.UTC(last.getUTCFullYear(), last.getUTCMonth() - 2, 1)),
  );

  // A day merged into its left neighbour is the same profile, so the fit reaches one day further back.
  const mergedDay = utcDayStart(lastDaily) - 2 * DAY;
  assert.equal(
    tpoRecentProfilesStartIndex(daily, "daily", 5, new Set([mergedDay])),
    firstIndexAtOrAfter(daily, utcDayStart(lastDaily) - 5 * DAY),
  );

  // Session windows: bars outside windows belong to no profile.
  const windows = normalizeSessionWindows(Array.from({ length: 13 }, (_, d) => ({
    id: `rth-${d}`,
    start: D0 + d * DAY + 8 * HOUR,
    end: D0 + d * DAY + 16 * HOUR,
  })));
  const sessionStart = tpoRecentProfilesStartIndex(daily, "session", 5, new Set(), windows);
  assert.equal(daily[sessionStart].startTime, D0 + 8 * DAY + 8 * HOUR);
  assert.equal(tpoRecentProfilesStartIndex(daily, "session", 5, new Set(), []), null);
  assert.equal(tpoRecentProfilesStartIndex(daily, "visible", 5), null);
  assert.equal(tpoRecentProfilesStartIndex([], "daily", 5), null);
});

for (const [period, timeframe, intervalMs, count, start, expectedFirst] of [
  ["daily", "30m", 30 * MIN, 48 * 12 + 24, D0, (bars) => firstIndexAtOrAfter(bars, utcDayStart(bars.at(-1).startTime) - 4 * DAY)],
  ["weekly", "1h", HOUR, 24 * 7 * 6 + 30, D0, (bars) => firstIndexAtOrAfter(bars, utcMondayStart(bars.at(-1).startTime) - 3 * WEEK)],
  ["monthly", "4h", 4 * HOUR, 6 * 160, Date.UTC(2026, 4, 1), (bars) => {
    const last = new Date(bars.at(-1).startTime);
    return firstIndexAtOrAfter(bars, Date.UTC(last.getUTCFullYear(), last.getUTCMonth() - 2, 1));
  }],
]) {
  test(`CE#531 first TPO entry fits the latest ${TPO_FIRST_ENTRY_PROFILE_COUNTS[period]} ${period} profiles and keeps the live edge`, async (t) => {
    const mounted = await mount(t, { count, timeframe, intervalMs, start, panelState: { tpoProfilePeriod: period } });
    const rt = mounted.runtime;
    const view = rt.view;
    const bars = makeBars(count, intervalMs, start);
    const total = rt.pipeline.series.length;
    assert.equal(total, count);
    assert.equal(rt.timeViewport.followsLatest(), true);
    const rightEdgeIndexBefore = view.indexOfX(plotRight(view));
    const candleSpacing = view.colWidth;

    rt.setChartType("tpo");
    await mounted.settle();

    const first = expectedFirst(bars);
    assert.ok(Math.abs(view.xOfIndex(first) - view.area.left) <= 1, `profile ${first} starts on the plot's left edge`);
    assert.ok(view.xOfIndex(first - 1) < view.area.left, "the profile before it is off screen");
    // The live right edge is the anchor: the time at the plot's right edge stays on that edge.
    assert.ok(Math.abs(view.xOfIndex(rightEdgeIndexBefore) - plotRight(view)) <= 1, "the live right edge keeps its time");
    assert.ok(view.xOfIndex(total - 1) <= plotRight(view), "the latest bar stays on screen");
    assert.equal(rt.timeViewport.followsLatest(), true);
    assert.deepEqual(rt.getState().horizontalViews, { candle: { barSpacing: candleSpacing, intervalMs } });
  });
}

test("CE#531 candle -> TPO -> candle: anchor within 1 px, each view's bar range returns, later entries use the last TPO zoom", async (t) => {
  const mounted = await mount(t);
  const rt = mounted.runtime;
  const view = rt.view;
  const total = rt.pipeline.series.length;

  // User-owned candle view: zoom, then pan away from the live edge.
  rt.timeViewport.applyWheelZoom(1.6, plotCenter(view), total);
  rt.timeViewport.applyWheelPan(180, total);
  assert.equal(rt.timeViewport.followsLatest(), false);
  const candle = { spacing: view.colWidth, range: visibleIndexRange(view) };
  const centerIndex = view.indexOfX(plotCenter(view));

  rt.setChartType("tpo");
  await mounted.settle();
  assert.ok(Math.abs(view.xOfIndex(centerIndex) - plotCenter(view)) <= 1, "center time keeps its screen X");
  assert.notEqual(view.colWidth, candle.spacing, "TPO has its own zoom");

  rt.timeViewport.applyWheelZoom(1.25, plotCenter(view), total);
  const tpoSpacing = view.colWidth;

  rt.setChartType("candlestick");
  await mounted.settle();
  assert.equal(view.colWidth, candle.spacing);
  const [from, to] = visibleIndexRange(view);
  assert.ok(Math.abs((from - candle.range[0]) * view.colWidth) <= 1, "candle bar range returns (left)");
  assert.ok(Math.abs((to - candle.range[1]) * view.colWidth) <= 1, "candle bar range returns (right)");

  rt.setChartType("tpo");
  await mounted.settle();
  assert.equal(view.colWidth, tpoSpacing, "the second TPO entry uses the last TPO zoom");

  // Footprint is a candle-family view: it shares the candle zoom.
  rt.setChartType("footprint");
  await mounted.settle();
  assert.equal(view.colWidth, candle.spacing);
  assert.equal(horizontalViewModeOf("footprintProfile"), "candle");
});

test("CE#531 the cursor time is the anchor when the cursor is on the plot", async (t) => {
  const mounted = await mount(t);
  const rt = mounted.runtime;
  const view = rt.view;
  const cursorX = view.area.left + 300;
  const cursorIndex = view.indexOfX(cursorX);
  Object.assign(rt.crosshair, { x: cursorX, y: 100, visible: true });
  rt.setChartType("tpo");
  await mounted.settle();
  assert.ok(Math.abs(view.xOfIndex(cursorIndex) - cursorX) <= 1);
  const tpoIndex = view.indexOfX(cursorX);
  rt.setChartType("candlestick");
  await mounted.settle();
  assert.ok(Math.abs(view.xOfIndex(tpoIndex) - cursorX) <= 1);

  // A cursor outside the plot (e.g. on the price axis) is not an anchor.
  const off = chooseHorizontalAnchor(view, { cursorX: plotRight(view) + 20, followLatest: false });
  assert.equal(off.source, "center");
  assert.equal(chooseHorizontalAnchor(view, { cursorX: null, followLatest: true }).source, "latest");
});

test("CE#531 price range and autoscale state carry over the switch", async (t) => {
  const mounted = await mount(t);
  const rt = mounted.runtime;
  const view = rt.view;
  assert.equal(rt.isPriceAutoScale(), true);
  rt.setChartType("tpo");
  await mounted.settle();
  assert.equal(rt.isPriceAutoScale(), true, "autoscale stays on");

  rt.togglePriceAutoScale();
  assert.equal(rt.isPriceAutoScale(), false);
  view.panY(40);
  const price = { top: view.priceTop, perPx: view.pricePerPx };
  rt.setChartType("candlestick");
  await mounted.settle();
  assert.equal(rt.isPriceAutoScale(), false, "manual price scale stays manual");
  assert.equal(view.priceTop, price.top);
  assert.equal(view.pricePerPx, price.perPx);
  rt.setChartType("tpo");
  await mounted.settle();
  assert.equal(view.priceTop, price.top);
  assert.equal(view.pricePerPx, price.perPx);
});

test("CE#531 TPO mode: pan/zoom, go latest and reset keep the candle zoom apart", async (t) => {
  const mounted = await mount(t);
  const rt = mounted.runtime;
  const view = rt.view;
  const total = rt.pipeline.series.length;
  const candleSpacing = view.colWidth;
  rt.setChartType("tpo");
  await mounted.settle();

  // Pan and zoom in TPO mode.
  rt.timeViewport.applyWheelPan(120, total);
  assert.equal(rt.timeViewport.followsLatest(), false);
  rt.timeViewport.applyWheelZoom(0.8, plotCenter(view), total);
  const zoomed = view.colWidth;

  // Go latest keeps the TPO spacing and follows again.
  rt.goLatest();
  await mounted.settle();
  assert.equal(rt.timeViewport.followsLatest(), true);
  assert.equal(view.colWidth, zoomed);
  assert.ok(view.xOfIndex(total - 1) <= plotRight(view) && view.xOfIndex(total - 1) > view.area.left);

  rt.setChartType("candlestick");
  await mounted.settle();
  assert.equal(view.colWidth, candleSpacing);
  rt.setChartType("tpo");
  await mounted.settle();
  assert.equal(view.colWidth, zoomed);

  // Reset in TPO mode is the usual time-scale reset; the candle zoom is untouched.
  rt.resetTimeScale();
  await mounted.settle();
  const resetSpacing = view.colWidth;
  rt.setChartType("candlestick");
  await mounted.settle();
  assert.equal(view.colWidth, candleSpacing);
  rt.setChartType("tpo");
  await mounted.settle();
  assert.equal(view.colWidth, resetSpacing);
  assert.deepEqual(Object.keys(rt.getHorizontalViews()).sort(), ["candle", "tpo"]);
  assert.equal(rt.getHorizontalViews().tpo.barSpacing, resetSpacing, "the current view is included");
});

function controllerFixture(total = 600) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 738, height: 400 };
  const controller = new TimeScaleViewportController(view);
  controller.resetToDefault(total);
  return { view, controller };
}

test("CE#531 TPO mode: resize, timeframe change, history prepend and replay keep each view's zoom", () => {
  const total = 600;
  const { view, controller } = controllerFixture(total);
  const memory = new HorizontalViewMemory();
  const candleSpacing = view.colWidth;

  // Enter TPO with its own zoom.
  memory.switchMode(view, "candle", "tpo", plotRight(view), 30 * MIN);
  applyBarSpacingAt(view, 6, plotRight(view));
  controller.syncAfterViewModeSwitch(total);
  assert.equal(view.colWidth, 6);

  // Resize: the TPO spacing stays (it is above the dynamic floor) and the live edge is placed again.
  view.area = { ...view.area, width: 520 };
  controller.applyResize(total, "test");
  assert.equal(view.colWidth, 6);
  assert.ok(view.xOfIndex(total - 1) <= plotRight(view));

  // History prepend: 50 older bars arrive; the runtime keeps the anchor time at its screen X.
  const anchorX = plotCenter(view);
  const anchorIndex = view.indexOfX(anchorX);
  controller.restoreTimeAnchor(anchorX, anchorIndex + 50);
  assert.ok(Math.abs(view.indexOfX(anchorX) - (anchorIndex + 50)) < 1e-9);
  const prependedTotal = total + 50;

  // Replay prefix in TPO mode keeps the TPO zoom.
  controller.placeReplayPrefixEnd(prependedTotal - 100);
  assert.equal(view.colWidth, 6);

  // Back to candle: the candle spacing returns around the anchor, unaffected by the prepend.
  const centerIndex = view.indexOfX(plotCenter(view));
  memory.switchMode(view, "tpo", "candle", plotCenter(view), 30 * MIN);
  assert.equal(view.colWidth, candleSpacing);
  assert.ok(Math.abs(view.xOfIndex(centerIndex) - plotCenter(view)) <= 1);

  // Timeframe change while in candle mode (30m -> 1h): a saved TPO zoom keeps its time window.
  memory.switchMode(view, "candle", "tpo", plotCenter(view), HOUR);
  assert.equal(view.colWidth, 12, "6 px per 30m bar is 12 px per 1h bar");
});

test("CE#531 panel save/load: an old layout opens unchanged", async (t) => {
  const old = await mount(t);
  assert.equal("horizontalViews" in old.runtime.getState(), false, "old layout: no new field");
  const spacingBefore = old.runtime.view.colWidth;
  await old.settle();
  assert.equal(old.runtime.view.colWidth, spacingBefore);
  assert.equal(old.stateChanges.some((s) => "horizontalViews" in s), false, "nothing new is written without a view switch");
});

let savedHorizontalViews = null;

test("CE#531 panel save/load: each view's zoom is saved with the panel state", async (t) => {
  const first = await mount(t);
  const rt = first.runtime;
  const total = rt.pipeline.series.length;
  rt.setChartType("tpo");
  await first.settle();
  rt.timeViewport.applyWheelZoom(1.5, plotRight(rt.view), total);
  const tpoSpacing = rt.view.colWidth;
  rt.setChartType("candlestick");
  await first.settle();
  const candleSpacing = rt.view.colWidth;
  const saved = rt.getState();
  assert.deepEqual(saved.horizontalViews, {
    candle: { barSpacing: candleSpacing, intervalMs: 30 * MIN },
    tpo: { barSpacing: tpoSpacing, intervalMs: 30 * MIN },
  });
  assert.deepEqual(first.stateChanges.at(-1).horizontalViews, saved.horizontalViews, "the host gets it with the state change");
  savedHorizontalViews = JSON.parse(JSON.stringify(saved.horizontalViews));
});

test("CE#531 panel save/load: a loaded candle panel restores the saved TPO zoom, not the first-entry fit", async (t) => {
  assert.ok(savedHorizontalViews);
  const loaded = await mount(t, { panelState: { horizontalViews: savedHorizontalViews } });
  loaded.runtime.setChartType("tpo");
  await loaded.settle();
  assert.equal(loaded.runtime.view.colWidth, savedHorizontalViews.tpo.barSpacing);
});

test("CE#531 panel save/load: a loaded TPO panel restores the saved candle zoom", async (t) => {
  const tpoPanel = await mount(t, { panelState: { chartType: "tpo", horizontalViews: { candle: { barSpacing: 9.5, intervalMs: 30 * MIN } } } });
  tpoPanel.runtime.setChartType("candlestick");
  await tpoPanel.settle();
  assert.equal(tpoPanel.runtime.view.colWidth, 9.5);
});

test("CE#531 panel save/load: a broken saved value is dropped and the first-entry rule applies", async (t) => {
  assert.equal(resolveChartHorizontalViews({ tpo: { barSpacing: -1 }, candle: "x" }), undefined);
  assert.deepEqual(resolveChartHorizontalViews({ tpo: { barSpacing: 4, intervalMs: "1h" } }), { tpo: { barSpacing: 4 } });
  const broken = await mount(t, { panelState: { horizontalViews: { tpo: { barSpacing: Number.NaN } } } });
  broken.runtime.setChartType("tpo");
  await broken.settle();
  const total = broken.runtime.pipeline.series.length;
  assert.ok(Math.abs(broken.runtime.view.xOfIndex(total - 240) - broken.runtime.view.area.left) <= 1, "5 daily profiles of 30m bars");
});

test("CE#531 tpoLayout: optional, merges, saved per panel", async (t) => {
  assert.deepEqual(settingsMod.resolveTpoLayoutSettings(undefined), { profileGapPx: 4, orderFlowProfileWidthRatio: 0.34 });
  assert.deepEqual(settingsMod.resolveTpoLayoutSettings({ profileGapPx: 99, orderFlowProfileWidthRatio: 0.9 }), { profileGapPx: 16, orderFlowProfileWidthRatio: 0.5 });
  assert.deepEqual(settingsMod.resolveTpoLayoutSettings({ profileGapPx: -3, orderFlowProfileWidthRatio: 0.01 }), { profileGapPx: 0, orderFlowProfileWidthRatio: 0.2 });
  const mounted = await mount(t, { panelState: { chartType: "tpo" } });
  const rt = mounted.runtime;
  assert.equal("tpoLayout" in rt.getState(), false);
  assert.deepEqual(rt.getTpoLayout(), settingsMod.DEFAULT_TPO_LAYOUT_SETTINGS);
  rt.setTpoLayout({ profileGapPx: 8 });
  rt.setTpoLayout({ orderFlowProfileWidthRatio: 0.45 });
  assert.deepEqual(rt.getState().tpoLayout, { profileGapPx: 8, orderFlowProfileWidthRatio: 0.45 });
  assert.deepEqual(mounted.stateChanges.at(-1).tpoLayout, { profileGapPx: 8, orderFlowProfileWidthRatio: 0.45 });
  const before = mounted.stateChanges.length;
  rt.setTpoLayout({ profileGapPx: 8 });
  assert.equal(mounted.stateChanges.length, before, "no-op update emits nothing");
});

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(msg) { for (const fn of listenersB) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
  };
  const portB = {
    postMessage(msg) { for (const fn of listenersA) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
  };
  return { portA, portB };
}

function makeRecordedCanvas(width = 960, height = 360) {
  const rects = [];
  const texts = [];
  let currentFill = "";
  const ctx = {
    canvas: null,
    font: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    get fillStyle() { return currentFill; },
    set fillStyle(v) { currentFill = String(v); },
    strokeStyle: "",
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save() {}, restore() {}, setTransform() {}, clearRect() {}, rect() {}, clip() {},
    beginPath() {}, moveTo() {}, lineTo() {}, setLineDash() {}, stroke() {}, fill() {}, closePath() {},
    translate() {}, scale() {}, arc() {}, quadraticCurveTo() {}, bezierCurveTo() {}, strokeText() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, color: currentFill }); },
    strokeRect() {},
    fillText(text, x, y) { texts.push({ text: String(text), x, y }); },
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = {
    width,
    height,
    getContext: () => ctx,
  };
  canvas.ownerDocument = { createElement: () => makeRecordedCanvas(width, height).canvas };
  ctx.canvas = canvas;
  return { ctx, canvas, rects, texts };
}

test("CE#531 worker runtime switches views like the main thread and takes tpoLayout/horizontalViews", async () => {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const panelId = "wp-tpo-531";
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: MARKET,
    timeframe: "30m",
    intervalMs: 30 * MIN,
    priceStep: 10,
    pricePrecision: 1,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas(640, 360).canvas,
  });
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
  bridge.attachPorts({ mainPort: mainPorts.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  const tick = () => new Promise((r) => setTimeout(r, 0));
  try {
    await runtime.waitUntilReady();
    const bars = makeBars(48 * 12, 30 * MIN);
    historyPorts.portA.postMessage({
      channel: "history",
      kind: "history:chunk",
      panelId,
      marketId: MARKET,
      generation: 0,
      seq: 1,
      revision: 1,
      payload: {
        timeframe: "30m",
        hasMore: false,
        chunkIndex: 0,
        bars: bars.map((b) => ({ time: b.startTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, cells: [[b.low, 6, 4]] })),
      },
    });
    await tick();
    runtime.renderNow();
    const before = runtime.getDiagnostics();
    assert.equal(before.barCount, 48 * 12);
    assert.deepEqual(before.tpoLayout, settingsMod.DEFAULT_TPO_LAYOUT_SETTINGS);
    const candleSpacing = before.barSpacing;
    assert.deepEqual(before.horizontalViews, { candle: { barSpacing: candleSpacing, intervalMs: 30 * MIN } });

    bridge.sendStateUpdate({ chartType: "tpo", tpoProfilePeriod: "daily" });
    await tick();
    runtime.renderNow();
    const tpo = runtime.getDiagnostics();
    assert.notEqual(tpo.barSpacing, candleSpacing);
    assert.deepEqual(tpo.horizontalViews.candle, { barSpacing: candleSpacing, intervalMs: 30 * MIN });
    assert.ok(Math.abs(tpo.visibleRange[0] - (48 * 12 - 240)) <= 1, `5 daily profiles visible (from ${tpo.visibleRange[0]})`);

    bridge.sendStateUpdate({ chartType: "candlestick" });
    await tick();
    assert.equal(runtime.getDiagnostics().barSpacing, candleSpacing, "candle zoom returns");
    bridge.sendStateUpdate({ chartType: "tpo" });
    await tick();
    assert.equal(runtime.getDiagnostics().barSpacing, tpo.barSpacing, "later TPO entries use the last TPO zoom");

    bridge.sendStateUpdate({ tpoLayout: { profileGapPx: 6 } });
    await tick();
    bridge.sendStateUpdate({ tpoLayout: { orderFlowProfileWidthRatio: 0.3 } });
    await tick();
    assert.deepEqual(runtime.getDiagnostics().tpoLayout, { profileGapPx: 6, orderFlowProfileWidthRatio: 0.3 });

    bridge.sendStateUpdate({ horizontalViews: { candle: { barSpacing: 7, intervalMs: 30 * MIN } } });
    await tick();
    bridge.sendStateUpdate({ chartType: "footprint" });
    await tick();
    assert.equal(runtime.getDiagnostics().barSpacing, 7, "saved zoom from the host is used");
  } finally {
    runtime.dispose();
    bridge.dispose();
  }
});

function overlayFixture(days = 3) {
  const series = new FootprintSeries({ intervalMs: 30 * MIN, priceStep: 10, pricePrecision: 0 });
  series.loadBars(makeBars(48 * days, 30 * MIN));
  return series;
}

function renderTpo(series, config, colWidth, { width = 960, offsetX } = {}) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height: 360 };
  view.colWidth = colWidth;
  view.offsetX = offsetX ?? width - series.length * colWidth;
  view.priceTop = 60_200;
  view.pricePerPx = 0.6;
  const canvas = makeRecordedCanvas(width, 360);
  const overlay = new Overlay(canvas.ctx);
  overlay.setChartConfig({ ...settingsMod.settings, chartType: "tpo", tpoProfilePeriod: "daily", tpoBracketSize: "auto", ...config });
  const started = process.hrtime.bigint();
  overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.DataTail);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const meta = overlay.getTpoRenderMeta();
  const groups = [...(overlay.tpoCache?.groups ?? [])];
  overlay.dispose();
  return { view, rects: canvas.rects, texts: canvas.texts, meta, ms, groups };
}

const LETTER = /^[A-Za-z]$/;

test("CE#531 letter LOD: blocks below the readable threshold, letters above, tpoMode and values unchanged", () => {
  assert.equal(TPO_LETTER_MIN_CELL_PX, 9);
  assert.equal(TPO_LETTER_MIN_BRACKET_PX, 8);
  assert.equal(tpoLettersReadable(9, 8), true);
  assert.equal(tpoLettersReadable(8.9, 40), false);
  assert.equal(tpoLettersReadable(20, 7.9), false);

  const series = overlayFixture(2);
  const config = { tpoMode: "letters" };
  const near = renderTpo(series, config, 12);
  const far = renderTpo(series, config, 3);
  assert.equal(config.tpoMode, "letters", "the saved mode is not touched");
  assert.ok(near.texts.filter((t) => LETTER.test(t.text)).length > 20, "letters drawn when readable");
  assert.equal(far.texts.filter((t) => LETTER.test(t.text)).length, 0, "no letters when too small");
  assert.ok(far.rects.length > 0, "blocks drawn instead");

  // Zoom does not change what is computed.
  const profiles = (groups) => groups.map((g) => ({ sessionStarts: g.sessionStarts, poc: g.result.poc, vah: g.result.vah, val: g.result.val, total: g.result.totalCount }));
  assert.ok(near.groups.length >= 2);
  assert.deepEqual(profiles(far.groups), profiles(near.groups));
  assert.deepEqual(near.meta.sessions.map((s) => s.sessionId), far.meta.sessions.map((s) => s.sessionId));
});

function legacyLayout(left, right, colWidth, ofp) {
  const sessionPx = Math.max(colWidth, right - left);
  if (!ofp) return { profile: null, tpoLeft: left, tpoMaxWidth: Math.max(8, sessionPx) };
  const rawRight = Math.max(right, left + sessionPx);
  const profileW = sessionPx >= 12 ? Math.max(4, Math.floor(sessionPx * 0.34)) : Math.max(2, sessionPx * 0.35);
  const profileRight = left + profileW;
  const gap = Math.min(4, Math.max(0, rawRight - profileRight));
  const tpoLeft = profileRight + gap;
  return { profile: { left, right: profileRight }, tpoLeft, tpoMaxWidth: Math.max(4, rawRight - tpoLeft) };
}

test("CE#531 default gap/ratio reproduce today's layout; other values lay OFP and TPO out without overlap", () => {
  const defaults = settingsMod.DEFAULT_TPO_LAYOUT_SETTINGS;
  for (let px = 0.5; px <= 600; px += 0.5) {
    for (const ofp of [false, true]) {
      assert.deepEqual(layoutTpoSession(100, 100 + px, 1, ofp, defaults), legacyLayout(100, 100 + px, 1, ofp), `session ${px}px ofp=${ofp}`);
    }
  }

  const series = overlayFixture(3);
  const ofp = { enabled: true, metric: "volume", side: "both", allowOhlcvEstimate: false };
  const absent = renderTpo(series, { tpoOrderFlowProfile: ofp }, 6);
  const explicit = renderTpo(series, { tpoOrderFlowProfile: ofp, tpoLayout: { ...defaults } }, 6);
  assert.deepEqual(explicit.rects, absent.rects, "default layout draws the same pixels as no layout");
  for (const session of absent.meta.sessions) {
    const legacy = legacyLayout(session.left, session.right, 6, true);
    assert.deepEqual(session.profileRect, legacy.profile);
    assert.equal(session.tpoRect.left, legacy.tpoLeft);
  }

  for (const layout of [
    { profileGapPx: 12, orderFlowProfileWidthRatio: 0.5 },
    { profileGapPx: 0, orderFlowProfileWidthRatio: 0.2 },
    { profileGapPx: 16, orderFlowProfileWidthRatio: 0.34 },
  ]) {
    const { meta } = renderTpo(series, { tpoOrderFlowProfile: ofp, tpoLayout: layout }, 6);
    assert.ok(meta.sessions.length >= 2);
    for (const s of meta.sessions) {
      const sessionPx = s.right - s.left;
      assert.equal(s.profileRect.left, s.left);
      assert.equal(s.profileRect.right - s.left, Math.max(4, Math.floor(sessionPx * layout.orderFlowProfileWidthRatio)));
      assert.ok(s.tpoRect.left >= s.profileRect.right, "TPO starts after the order flow profile");
      assert.equal(s.tpoRect.left - s.profileRect.right, Math.min(layout.profileGapPx, s.right - s.profileRect.right));
      assert.ok(s.tpoRect.right <= s.right + 1e-9, "TPO stays inside its session");
    }
  }
});

test("CE#531 TPO mode keeps drawings, the heatmap transform and chart candles on real time alignment", async (t) => {
  const mounted = await mount(t, { panelState: { tpoPriceView: "chart-candles" } });
  const rt = mounted.runtime;
  const view = rt.view;
  const series = rt.pipeline.series;
  const candleXs = [10, 300, series.length - 1].map((i) => view.xOfIndex(i));
  rt.setChartType("tpo");
  await mounted.settle();
  assert.notDeepEqual([10, 300, series.length - 1].map((i) => view.xOfIndex(i)), candleXs, "the TPO zoom differs");

  const time = { indexForTime: (ts) => series.indexOfTime(ts) };
  for (const i of [10, 300, series.length - 1]) {
    const at = series.at(i);
    // A drawing anchored at a bar's time sits on that bar's centre, the same X a chart candle uses.
    const point = screenPoint({ time: at.startTime, price: at.close }, view, time);
    assert.ok(Math.abs(point.x - (view.xOfIndex(i) + view.colWidth / 2)) < 1e-9);
  }
  // The heatmap cell raster only runs on a linear time transform: TPO mode keeps it linear and shared.
  assert.equal(Object.hasOwn(view, "xOfIndex"), false);
  assert.ok(Math.abs(view.xOfIndex(0) - (view.area.left + view.offsetX)) < 1e-9);
  assert.ok(Math.abs(view.xOfIndex(100) - (view.area.left + view.offsetX + 100 * view.colWidth)) < 1e-9);
  // TPO sessions sit on the same time X as their bars.
  const visible = rt.getVisibleTimeRange();
  assert.ok(visible);
  assert.ok(Math.abs(series.indexOfTime(visible.from) - view.indexOfX(view.area.left)) <= 1);
  assert.equal(rt.getState().tpoPriceView, "chart-candles");
});
