import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { DEFAULT_ORDERBOOK_HEATMAP_SETTINGS } from "../dist/core/orderbookHeatmap/settings.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import {
  MAX_RENDERED_HEATMAP_MARKERS,
  drawHeatmapEventMarkers,
  normalizeHeatmapEventMarkers,
  sameHeatmapEventMarkers,
  selectVisibleHeatmapMarkers,
} from "../dist/features/orderbook/heatmapMarkers.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";

const MINUTE = 60_000;
const BASE_TIME = 1_700_000_000_000 - (1_700_000_000_000 % MINUTE);
const MARKET = "BINANCE_FUTURES:btcusdt";

function makeSeries(barCount = 20, intervalMs = MINUTE, startTime = BASE_TIME) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: startTime + i * intervalMs,
      open: 100,
      high: 120,
      low: 80,
      close: 105,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makeView(width = 400, height = 200, minPrice = 80, maxPrice = 120) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = 20;
  view.offsetX = 0;
  view.fitPriceRange(minPrice, maxPrice);
  return view;
}

function makeRecordingCtx() {
  const calls = [];
  let dash = [];
  const ctx = {
    canvas: { width: 400, height: 200 },
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    save() { calls.push({ op: "save" }); },
    restore() { calls.push({ op: "restore" }); },
    beginPath() { calls.push({ op: "beginPath" }); },
    closePath() { calls.push({ op: "closePath" }); },
    rect(x, y, w, h) { calls.push({ op: "rect", x, y, w, h }); },
    clip() { calls.push({ op: "clip" }); },
    setLineDash(pattern) {
      dash = [...pattern];
      calls.push({ op: "setLineDash", pattern: [...pattern] });
    },
    getLineDash() { return [...dash]; },
    fillRect(x, y, w, h) { calls.push({ op: "fillRect", x, y, w, h, fillStyle: ctx.fillStyle }); },
    strokeRect(x, y, w, h) { calls.push({ op: "strokeRect", x, y, w, h, strokeStyle: ctx.strokeStyle, dash: [...dash], lineWidth: ctx.lineWidth }); },
    moveTo(x, y) { calls.push({ op: "moveTo", x, y }); },
    lineTo(x, y) { calls.push({ op: "lineTo", x, y }); },
    fill() { calls.push({ op: "fill", fillStyle: ctx.fillStyle }); },
    stroke() { calls.push({ op: "stroke", strokeStyle: ctx.strokeStyle, lineWidth: ctx.lineWidth }); },
  };
  return { ctx, calls };
}

function withSettings(settingsFor, work) {
  let prev = null;
  try { prev = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor,
    onChange() { return () => {}; },
  });
  return Promise.resolve(work()).finally(() => {
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  });
}

test("normalizeHeatmapEventMarkers returns empty array on null/empty/invalid input", () => {
  assert.equal(normalizeHeatmapEventMarkers(null).length, 0);
  assert.equal(normalizeHeatmapEventMarkers([]).length, 0);
  const cleaned = normalizeHeatmapEventMarkers([
    { id: "", kind: "ghost", side: "bid", price: 100, fromMs: 1, toMs: 2 },
    { id: "bad-price", kind: "ghost", side: "bid", price: 0, fromMs: 1, toMs: 2 },
    { id: "bad-span", kind: "refill", side: "ask", price: 100, fromMs: 5, toMs: 4 },
    { id: "ok", kind: "refill", side: "ask", price: 100, fromMs: 10, toMs: 10 },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].id, "ok");
  assert.equal(sameHeatmapEventMarkers(cleaned, [...cleaned]), true);
});

test("selectVisibleHeatmapMarkers culls outside viewport and caps at most recent 64 markers", () => {
  const markers = [
    { id: "before", kind: "ghost", side: "bid", price: 100, fromMs: BASE_TIME - 10 * MINUTE, toMs: BASE_TIME - MINUTE },
    { id: "after", kind: "ghost", side: "ask", price: 100, fromMs: BASE_TIME + 30 * MINUTE, toMs: BASE_TIME + 35 * MINUTE },
    { id: "below", kind: "refill", side: "bid", price: 50, fromMs: BASE_TIME + 2 * MINUTE, toMs: BASE_TIME + 3 * MINUTE },
    { id: "above", kind: "refill", side: "ask", price: 150, fromMs: BASE_TIME + 2 * MINUTE, toMs: BASE_TIME + 3 * MINUTE },
  ];
  for (let i = 0; i < 80; i++) {
    markers.push({
      id: `m-${String(i).padStart(2, "0")}`,
      kind: i % 2 === 0 ? "ghost" : "refill",
      side: i % 2 === 0 ? "bid" : "ask",
      price: 100,
      fromMs: BASE_TIME + i * 1_000,
      toMs: BASE_TIME + i * 1_000 + 5_000,
    });
  }
  const visible = selectVisibleHeatmapMarkers(markers, {
    fromMs: BASE_TIME,
    toMs: BASE_TIME + 20 * MINUTE,
    minPrice: 80,
    maxPrice: 120,
    replayActive: false,
    replayTime: null,
  });
  assert.equal(visible.length, MAX_RENDERED_HEATMAP_MARKERS);
  assert.equal(visible[0].id, "m-79");
  assert.equal(visible[visible.length - 1].id, "m-16");
  assert.equal(visible.some((m) => m.id === "before" || m.id === "after" || m.id === "below" || m.id === "above"), false);
});

test("replay mode hides future markers and truncates ongoing markers at replayTime", () => {
  const replayTime = BASE_TIME + 5 * MINUTE;
  const visible = selectVisibleHeatmapMarkers(
    [
      { id: "past", kind: "ghost", side: "bid", price: 100, fromMs: BASE_TIME + MINUTE, toMs: BASE_TIME + 3 * MINUTE },
      { id: "ongoing", kind: "ghost", side: "ask", price: 100, fromMs: BASE_TIME + 3 * MINUTE, toMs: BASE_TIME + 12 * MINUTE },
      { id: "future", kind: "refill", side: "bid", price: 100, fromMs: BASE_TIME + 6 * MINUTE, toMs: BASE_TIME + 8 * MINUTE },
    ],
    {
      fromMs: BASE_TIME,
      toMs: BASE_TIME + 20 * MINUTE,
      minPrice: 80,
      maxPrice: 120,
      replayActive: true,
      replayTime,
    },
  );
  assert.deepEqual(visible.map((m) => m.id), ["past", "ongoing"]);
  assert.equal(visible[1].toMs, replayTime);
});

test("drawHeatmapEventMarkers does zero canvas work when empty and draws dashed ghost & refill glyph >= 3px", () => {
  const series = makeSeries(20);
  const view = makeView(400, 120, 0, 200);
  const empty = makeRecordingCtx();
  assert.equal(
    drawHeatmapEventMarkers(empty.ctx, view, series, [0, 19], [], {
      bucketStep: 0.5,
      replayActive: false,
      replayTime: null,
    }),
    0,
  );
  assert.equal(empty.calls.length, 0);

  const narrow = makeRecordingCtx();
  const drawn = drawHeatmapEventMarkers(
    narrow.ctx,
    view,
    series,
    [0, 19],
    [
      { id: "g1", kind: "ghost", side: "bid", price: 100, fromMs: BASE_TIME + 2 * MINUTE, toMs: BASE_TIME + 6 * MINUTE },
      { id: "r1", kind: "refill", side: "ask", price: 110, fromMs: BASE_TIME + 8 * MINUTE, toMs: BASE_TIME + 10 * MINUTE },
    ],
    { bucketStep: 0.5, replayActive: false, replayTime: null },
  );
  assert.equal(drawn, 2);
  const dashed = narrow.calls.find((c) => c.op === "setLineDash" && c.pattern.length === 2);
  assert.deepEqual(dashed?.pattern, [4, 3]);
  const ghostStroke = narrow.calls.find((c) => c.op === "strokeRect");
  assert.ok(ghostStroke && ghostStroke.h >= 2);
  const ghostFill = narrow.calls.find((c) => c.op === "fillRect");
  assert.ok(ghostFill && ghostFill.h >= 3);
  const refillFill = narrow.calls.find((c) => c.op === "fill");
  assert.ok(refillFill);
  assert.ok(narrow.calls.some((c) => c.op === "stroke" && c.strokeStyle.includes("248, 250, 252")));
  assert.deepEqual(narrow.ctx.getLineDash(), []);
});

test("OrderbookHeatmapOverlay.drawMarkers skips completely when heatmap is off or markers are empty", async () => {
  const series = makeSeries(10);
  const view = makeView();
  let mode = "off";
  await withSettings(
    () => ({ ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS, mode, bucketStep: 1 }),
    () => {
      const overlay = new OrderbookHeatmapOverlay({
        invalidate: () => {},
        getMarket: () => MARKET,
        now: () => BASE_TIME + 20 * MINUTE,
      });
      const rec = makeRecordingCtx();
      try {
        overlay.setEventMarkers([
          { id: "g1", kind: "ghost", side: "bid", price: 100, fromMs: BASE_TIME + MINUTE, toMs: BASE_TIME + 3 * MINUTE },
        ]);
        overlay.drawMarkers(rec.ctx, view, series, [0, 9]);
        assert.equal(rec.calls.length, 0);

        mode = "single";
        overlay.setEventMarkers(null);
        overlay.drawMarkers(rec.ctx, view, series, [0, 9]);
        assert.equal(rec.calls.length, 0);
      } finally {
        overlay.dispose();
      }
    },
  );
});

test("ChartWorkerPanelRuntime.setOrderbookHeatmapMarkers is a safe no-op", () => {
  const fn = ChartWorkerPanelRuntime.prototype.setOrderbookHeatmapMarkers;
  assert.equal(typeof fn, "function");
  assert.doesNotThrow(() => fn.call({}, null));
  assert.doesNotThrow(() =>
    fn.call({}, [
      { id: "w1", kind: "ghost", side: "bid", price: 100, fromMs: BASE_TIME, toMs: BASE_TIME + MINUTE },
    ]),
  );
});
