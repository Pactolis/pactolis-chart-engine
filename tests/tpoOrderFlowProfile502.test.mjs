import assert from "node:assert/strict";
import { test } from "node:test";
import * as tpoProfileMod from "../dist/core/analysis/tpoProfile.js";
import * as chartPanelStateMod from "../dist/core/chartPanelState.js";
import * as settingsMod from "../dist/core/settings.js";
import { calculateOrderFlowProfile } from "../dist/core/analysis/orderFlowProfile.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { configurePerformanceTelemetry, resetPerformanceTelemetry, snapshotPerformanceTelemetry } from "../dist/core/performanceTelemetry.js";
import { FootprintRenderer } from "../dist/core/render/footprintRenderer.js";
import { Overlay } from "../dist/core/render/overlay.js";
import { drawTpo } from "../dist/core/render/overlay/tpoPaintHelpers.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const INTERVAL_30M = 30 * 60_000;
const INTERVAL_1H = 60 * 60_000;
const DAY_MS = 86_400_000;

function makeBar(startTime, open, high, low, close, cellsList = [], opts = {}) {
  const cells = new Map();
  let volume = 0;
  let delta = 0;
  let count = 0;
  for (const entry of cellsList) {
    const [priceBin, buyVol, sellVol, buyCount, sellCount] = entry;
    const cellCount = buyCount !== undefined && sellCount !== undefined ? buyCount + sellCount : undefined;
    cells.set(priceBin, {
      priceBin,
      buyVol,
      sellVol,
      ...(cellCount !== undefined ? { count: cellCount, buyCount, sellCount } : {}),
    });
    volume += buyVol + sellVol;
    delta += buyVol - sellVol;
    if (cellCount !== undefined) count += cellCount;
  }
  return {
    startTime,
    open,
    high,
    low,
    close,
    volume: opts.volume ?? volume,
    delta: opts.delta ?? delta,
    count: opts.count ?? (count || 1),
    cells,
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    cellRevision: opts.cellRevision ?? 1,
  };
}

function makeRecordedCanvas(width = 960, height = 360) {
  const rects = [];
  const texts = [];
  const strokes = [];
  const lines = [];
  let currentFill = "";
  let currentStroke = "";
  let drawImageCount = 0;
  const makeChildCanvas = () => makeRecordedCanvas(width, height).canvas;
  const ctx = {
    canvas: null,
    font: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    get fillStyle() { return currentFill; },
    set fillStyle(v) { currentFill = String(v); },
    get strokeStyle() { return currentStroke; },
    set strokeStyle(v) { currentStroke = String(v); },
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    rect() {},
    clip() {},
    beginPath() {},
    moveTo(x, y) { lines.push({ type: "move", x, y }); },
    lineTo(x, y) { lines.push({ type: "line", x, y }); },
    setLineDash() {},
    stroke() { strokes.push({ color: currentStroke }); },
    fill() {},
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, color: currentFill }); },
    strokeRect(x, y, w, h) { strokes.push({ x, y, w, h, color: currentStroke }); },
    fillText(text, x, y) { texts.push({ text: String(text), x, y, color: currentFill }); },
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() { drawImageCount++; },
  };
  const canvas = {
    width,
    height,
    ownerDocument: { createElement: () => makeChildCanvas() },
    getContext: () => ctx,
  };
  ctx.canvas = canvas;
  return {
    ctx,
    canvas,
    rects,
    texts,
    strokes,
    lines,
    get drawImageCount() { return drawImageCount; },
    reset() {
      rects.length = 0;
      texts.length = 0;
      strokes.length = 0;
      lines.length = 0;
      drawImageCount = 0;
    },
  };
}

function makeView(colWidth = 8, width = 960, height = 360, priceTop = 120, pricePerPx = 0.2) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = colWidth;
  view.offsetX = 0;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  return view;
}

function makeMockGpuSurface(width = 960, height = 360) {
  const quads = [];
  const canvas = { width, height, ownerDocument: null };
  const frame = {
    quads: {
      rect(x, y, w, h, color) {
        quads.push({ x, y, w, h, color: { ...color } });
      },
    },
    flushQuads() {},
    end() {},
  };
  return {
    kind: "webgl2",
    canvas,
    getGlContext: () => ({ drawingBufferWidth: width, drawingBufferHeight: height }),
    beginFrame: () => frame,
    dispose() {},
    quads,
  };
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(msg) {
      for (const fn of listenersB) fn({ data: msg });
    },
    addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
  };
  const portB = {
    postMessage(msg) {
      for (const fn of listenersA) fn({ data: msg });
    },
    addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
  };
  return { portA, portB };
}

test("CE#502 contracts export metrics (without oi-delta), price views, and migration defaults", () => {
  assert.deepEqual(
    tpoProfileMod.TPO_ORDER_FLOW_PROFILE_METRICS,
    ["volume", "delta", "trade-count", "average-trade-size"],
  );
  assert.ok(!tpoProfileMod.TPO_ORDER_FLOW_PROFILE_METRICS.includes("oi-delta"));
  assert.deepEqual(tpoProfileMod.TPO_PRICE_VIEWS, ["open-close", "session-candle", "chart-candles"]);
  assert.equal(tpoProfileMod.DEFAULT_NEW_TPO_PRICE_VIEW, "open-close");
  assert.equal(tpoProfileMod.LEGACY_TPO_PRICE_VIEW, "chart-candles");
  assert.deepEqual(tpoProfileMod.DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS, {
    enabled: false,
    metric: "volume",
    side: "total",
    allowOhlcvEstimate: false,
  });

  const deltaForced = tpoProfileMod.resolveTpoOrderFlowProfileSettings({
    enabled: true,
    metric: "delta",
    side: "buy",
  });
  assert.equal(deltaForced.side, "total");

  const savedLegacy = chartPanelStateMod.resolveTpoPanelState({
    type: "chart",
    market: "BINANCE_FUTURES:btcusdt",
    timeframe: "30m",
    scaleMode: "linear",
    chartType: "tpo",
  });
  assert.equal(savedLegacy.tpoPriceView, "chart-candles");
  assert.equal(savedLegacy.tpoOrderFlowProfile.enabled, false);

  // A new TPO panel stores the new default view, and reading it back keeps that view.
  const savedNew = chartPanelStateMod.resolveTpoPanelState({
    type: "chart",
    market: "BINANCE_FUTURES:btcusdt",
    timeframe: "30m",
    scaleMode: "linear",
    chartType: "tpo",
    tpoPriceView: chartPanelStateMod.DEFAULT_NEW_TPO_PRICE_VIEW,
  });
  assert.equal(savedNew.chartType, "tpo");
  assert.equal(savedNew.tpoPriceView, "open-close");
  assert.equal(savedNew.tpoOrderFlowProfile.enabled, false);
});

test("CE#502 2-row sample: volume selects row 1 (190 VPOC), delta selects row 2 (-50 |Delta| max), TPO POC unchanged", () => {
  const day0 = Date.UTC(2026, 0, 10);
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars([
    makeBar(day0, 100, 110, 100, 110, [
      [100, 60, 50, 6, 5],
      [110, 2, 30, 1, 3],
    ]),
    makeBar(day0 + INTERVAL_30M, 100, 100, 100, 100, [
      [100, 40, 40, 4, 4],
    ]),
    makeBar(day0 + 2 * INTERVAL_30M, 110, 110, 110, 110, [
      [110, 3, 25, 1, 2],
    ]),
  ]);

  const recorded = makeRecordedCanvas();
  const view = makeView(24, 960, 360, 130, 0.25);
  const overlay = new Overlay(recorded.ctx);
  try {
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.All);

    const volProfiles = overlay.getTpoOrderFlowProfiles();
    assert.equal(volProfiles.length, 1);
    assert.equal(volProfiles[0].result.poc, 100);
    assert.equal(volProfiles[0].peakValue, 190);
    const tpoWithVol = overlay.tpoCache.groups[0].result;

    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "delta", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.Style);

    const deltaProfiles = overlay.getTpoOrderFlowProfiles();
    assert.equal(deltaProfiles.length, 1);
    assert.equal(deltaProfiles[0].peakPriceBin, 110);
    assert.equal(deltaProfiles[0].peakValue, -50);
    assert.ok(deltaProfiles[0].label.includes("-50"), `Expected label with -50, got ${deltaProfiles[0].label}`);
    assert.ok(recorded.texts.some((t) => t.text.includes("-50")), "Expected rendered canvas label to show -50");

    const tpoWithDelta = overlay.tpoCache.groups[0].result;
    assert.deepEqual(tpoWithDelta, tpoWithVol, "Metric switch must leave TPO levels, POC, and VA unchanged");
  } finally {
    overlay.dispose();
  }
});

test("CE#502 48-bracket BTC day with 47/48 footprint marks missing bracket hatched without OHLCV fallback and matches standalone once filled", () => {
  const day0 = Date.UTC(2026, 1, 1);
  const bars = Array.from({ length: 48 }, (_, i) => {
    const startTime = day0 + i * INTERVAL_30M;
    if (i === 17) {
      return makeBar(startTime, 60_000, 60_030, 59_980, 60_010, [], { volume: 999, delta: 0, count: 10 });
    }
    return makeBar(startTime, 60_000, 60_030, 59_980, 60_010, [
      [59_980, 10 + (i % 3), 5, 2, 1],
      [60_000, 12, 18 + (i % 4), 3, 4],
      [60_020, 4, 8, 1, 2],
    ]);
  });

  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars(bars);

  const recorded = makeRecordedCanvas();
  const view = makeView(12, 960, 360, 60_100, 0.5);
  const overlay = new Overlay(recorded.ctx);
  try {
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "delta", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.All);

    const partialProfiles = overlay.getTpoOrderFlowProfiles();
    assert.equal(partialProfiles.length, 1);
    assert.equal(partialProfiles[0].hasMissingFootprint, true);
    assert.deepEqual(partialProfiles[0].missingBracketIndices, [17]);
    assert.equal(partialProfiles[0].result.estimatedBarCount, 0, "NEVER auto-fallback to OHLCV");
    const meta = overlay.getTpoRenderMeta();
    assert.ok(meta && meta.sessions[0].hatchedSliceCount >= 1, "Missing bracket must draw a hatched indicator");

    // Fill 48th bracket with footprint data via replaceRange/upsertBars.
    const repairedBar = makeBar(day0 + 17 * INTERVAL_30M, 60_000, 60_030, 59_980, 60_010, [
      [59_980, 14, 6, 3, 2],
      [60_000, 20, 11, 4, 3],
      [60_020, 9, 5, 2, 1],
    ]);
    series.upsertBars([repairedBar]);

    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.Data);
    const fullProfiles = overlay.getTpoOrderFlowProfiles();
    assert.equal(fullProfiles[0].hasMissingFootprint, false);
    assert.deepEqual(fullProfiles[0].missingBracketIndices, []);
    const standalone = calculateOrderFlowProfile(series.listReadonly(), {
      profileMetric: "delta",
      profileSide: "total",
      priceStep: 10,
      valueAreaPercent: 0.7,
      allowOhlcvEstimate: false,
    });
    assert.deepEqual(fullProfiles[0].result, standalone);
  } finally {
    overlay.dispose();
  }
});

test("CE#502 OHLCV-only market reports unavailable for delta/count/avg without drawing 0, supports explicit OHLCV estimate for volume/total, 0 requests", () => {
  const day0 = Date.UTC(2026, 2, 1);
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars(Array.from({ length: 12 }, (_, i) =>
    makeBar(day0 + i * INTERVAL_30M, 50_000, 50_040, 49_990, 50_020, [], { volume: 120, delta: 0, count: 0 })
  ));

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls++;
    throw new Error("unexpected network fetch");
  };

  const recorded = makeRecordedCanvas();
  const view = makeView(16, 960, 360, 50_100, 0.5);
  const overlay = new Overlay(recorded.ctx);
  try {
    for (const metric of ["delta", "trade-count", "average-trade-size"]) {
      for (const allowOhlcvEstimate of [false, true]) {
        recorded.reset();
        overlay.setChartConfig({
          ...settingsMod.settings,
          chartType: "tpo",
          tpoProfilePeriod: "daily",
          tpoBracketSize: "30m",
          tpoPriceView: "open-close",
          tpoOrderFlowProfile: { enabled: true, metric, side: "total", allowOhlcvEstimate },
        });
        overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.Style);
        const prof = overlay.getTpoOrderFlowProfiles()[0];
        assert.equal(prof.unavailable, true, `${metric} estimate=${allowOhlcvEstimate} must be unavailable`);
        const meta = overlay.getTpoRenderMeta();
        assert.ok(meta && meta.sessions[0].profileRect !== null);
        // Never draw 0-value bars inside the side profile lane (only hatched lines/border/labels allowed).
        const profileLane = meta.sessions[0].profileRect;
        const barRects = recorded.rects.filter((r) => r.x >= profileLane.left && r.x + r.w <= profileLane.right && r.w > 0 && r.color !== "rgba(230,200,79,0.14)");
        assert.equal(barRects.length, 0, `${metric} unavailable must never draw 0 bars`);
      }
    }

    // Explicit allowOhlcvEstimate: true with volume + total computes estimated profile.
    recorded.reset();
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: true },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.Style);
    const estProf = overlay.getTpoOrderFlowProfiles()[0];
    assert.equal(estProf.unavailable, false);
    assert.equal(estProf.result.isEstimated, true);
    assert.equal(estProf.result.provenance, "estimated");
    assert.ok(recorded.texts.some((t) => /Estimated|Tahmini/i.test(t.text)), "Estimated label must be rendered");
    const oracleEst = calculateOrderFlowProfile(series.listReadonly(), {
      profileMetric: "volume",
      profileSide: "total",
      priceStep: 10,
      valueAreaPercent: 0.7,
      allowOhlcvEstimate: true,
    });
    assert.deepEqual(estProf.result, oracleEst);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    overlay.dispose();
  }
});

test("CE#502 merge/split sessions aggregate cleanly (avg = totalVol/totalCount, signed delta) and split restores standalone parity", () => {
  const day0 = Date.UTC(2026, 3, 1);
  const day1 = day0 + DAY_MS;
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars([
    makeBar(day0, 100, 110, 100, 110, [[100, 30, 10, 2, 2], [110, 10, 5, 1, 1]]),
    makeBar(day1, 100, 110, 100, 100, [[100, 5, 45, 1, 3], [110, 20, 5, 2, 2]]),
  ]);

  const recorded = makeRecordedCanvas();
  const view = makeView(24, 960, 360, 130, 0.25);
  const overlay = new Overlay(recorded.ctx);
  try {
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "average-trade-size", side: "total", allowOhlcvEstimate: false },
    });

    // Merge day1 left into day0.
    overlay.setTpoMergeLeftSessionStarts(new Set([day1]));
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.All);
    const mergedAvg = overlay.getTpoOrderFlowProfiles();
    assert.equal(mergedAvg.length, 1);
    assert.equal(mergedAvg[0].result.summaryValue, mergedAvg[0].result.totalVolume / mergedAvg[0].result.totalTradeCount);

    // Check signed net delta on merged session (row 100: +20 + (-40) = -20, row 110: +5 + 15 = +20).
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "delta", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.Style);
    const mergedDelta = overlay.getTpoOrderFlowProfiles()[0];
    assert.equal(mergedDelta.result.levels.find((l) => l.priceBin === 100)?.value, -20);
    assert.equal(mergedDelta.result.levels.find((l) => l.priceBin === 110)?.value, 20);
    assert.equal(mergedDelta.result.summaryValue, 0);

    // Split back.
    overlay.setTpoMergeLeftSessionStarts(new Set());
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.All);
    const split = overlay.getTpoOrderFlowProfiles();
    assert.equal(split.length, 2);
    assert.deepEqual(
      split[0].result,
      calculateOrderFlowProfile([series.at(0)], { profileMetric: "delta", profileSide: "total", priceStep: 10, valueAreaPercent: 0.7 }),
    );
    assert.deepEqual(
      split[1].result,
      calculateOrderFlowProfile([series.at(1)], { profileMetric: "delta", profileSide: "total", priceStep: 10, valueAreaPercent: 0.7 }),
    );
  } finally {
    overlay.dispose();
  }
});

test("CE#502 pan/zoom keeps completed sessions cached, visible mode recomputes cleanly, live tail uses incremental prefix", () => {
  const { enabled } = snapshotPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  const day0 = Date.UTC(2026, 4, 1);
  const bars = [
    ...Array.from({ length: 10 }, (_, i) => makeBar(day0 + i * INTERVAL_30M, 100, 110, 90, 105, [[100, 10 + i, 5, 2, 1]])),
    ...Array.from({ length: 10 }, (_, i) => makeBar(day0 + DAY_MS + i * INTERVAL_30M, 105, 115, 95, 110, [[100, 8, 4 + i, 1, 2]])),
  ];
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars(bars);

  const recorded = makeRecordedCanvas();
  const view = makeView(12, 960, 360, 130, 0.25);
  const overlay = new Overlay(recorded.ctx);
  try {
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, 20], ["tpo"], ChartChange.All);
    const firstCompleted = overlay.getTpoOrderFlowProfiles()[0];

    // Pan/zoom viewport across completed day0: must reuse cached profile without recomputing bars.
    const beforePanBars = snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.accumulate.bars"] ?? 0;
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [2, 8], ["tpo"], ChartChange.Viewport);
    const pannedCompleted = overlay.getTpoOrderFlowProfiles()[0];
    assert.strictEqual(pannedCompleted, firstCompleted);
    const afterPanBars = snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.accumulate.bars"] ?? 0;
    assert.equal(afterPanBars - beforePanBars, 0, "Pan/zoom on completed session must accumulate 0 bars");

    // Live tail trade on active session: only 1 bar accumulated incrementally!
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, 20], ["tpo"], ChartChange.Viewport);
    const beforeTailBars = snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.accumulate.bars"] ?? 0;
    const beforeTailInc = snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.cache.tailIncremental"] ?? 0;
    series.addTrades([{ time: day0 + DAY_MS + 9 * INTERVAL_30M + 5000, price: 110, qty: 25, isBuy: true, id: "t-tail-1" }]);
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, 20], ["tpo"], ChartChange.DataTail);
    const afterTailBars = snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.accumulate.bars"] ?? 0;
    const afterTailInc = snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.cache.tailIncremental"] ?? 0;
    assert.equal(afterTailBars - beforeTailBars, 1, "Live tail tick must accumulate only the tail bar");
    assert.equal(afterTailInc - beforeTailInc, 1);

    const liveExpected = calculateOrderFlowProfile(series.listReadonly().slice(10, 20), {
      profileMetric: "volume",
      profileSide: "total",
      priceStep: 10,
      valueAreaPercent: 0.7,
    });
    assert.deepEqual(overlay.getTpoOrderFlowProfiles()[1].result, liveExpected);

    // Visible period mode updates with [from, to).
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "visible",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, 5], ["tpo"], ChartChange.Viewport);
    const visA = overlay.getTpoOrderFlowProfiles()[0].result.totalVolume;
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, 8], ["tpo"], ChartChange.Viewport);
    const visB = overlay.getTpoOrderFlowProfiles()[0].result.totalVolume;
    assert.ok(visB > visA, "Visible period mode must recompute for [from, to) window");
  } finally {
    configurePerformanceTelemetry({ enabled });
    overlay.dispose();
  }
});

test("CE#502 1h chart with 30m bracket displays effective bracket label with 0 requests; disabled profile runs 0 prepare/accumulate calls", () => {
  const { enabled } = snapshotPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  const previousLocale = chartLocale();
  configureChartLocale({ locale: () => "en-US", timeZone: () => "UTC", translate: (k) => k, onLocaleChange: () => () => {} });

  const day0 = Date.UTC(2026, 5, 1);
  const series = new FootprintSeries({ intervalMs: INTERVAL_1H, priceStep: 10, pricePrecision: 0 });
  series.loadBars(Array.from({ length: 6 }, (_, i) =>
    makeBar(day0 + i * INTERVAL_1H, 100, 120, 90, 110, [[100, 10, 5, 2, 1]])
  ));

  const recorded = makeRecordedCanvas();
  const view = makeView(12, 960, 360, 130, 0.25);
  const overlay = new Overlay(recorded.ctx);
  try {
    // Disabled profile: 0 prepare/accumulate calls.
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "chart-candles",
      tpoOrderFlowProfile: { enabled: false, metric: "volume", side: "total", allowOhlcvEstimate: false },
    });
    overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.All);
    assert.equal(snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.prepare.calls"] ?? 0, 0);
    assert.equal(snapshotPerformanceTelemetry().counters["chart.tpo.orderflow.accumulate.bars"] ?? 0, 0);
    assert.ok(recorded.texts.some((t) => t.text.includes("30m -> 1h")), "Effective bracket label must show 30m -> 1h");
  } finally {
    configureChartLocale(previousLocale);
    configurePerformanceTelemetry({ enabled });
    overlay.dispose();
  }
});

test("CE#502 FootprintRenderer suppresses per-bar GPU candles in BOTH pixel-bucket and normal LOD when tpoPriceView !== chart-candles", () => {
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  const day0 = Date.UTC(2026, 6, 1);
  series.loadBars(Array.from({ length: 40 }, (_, i) =>
    makeBar(day0 + i * INTERVAL_30M, 100, 120, 90, 110, [[100, 10, 5, 1, 1]])
  ));

  const surface = makeMockGpuSurface();
  const renderer = new FootprintRenderer(surface);
  const candleOnlyLayers = new Set(["candles"]);
  try {
    for (const colWidth of [0.5, 4, 12]) {
      for (const tpoPriceView of ["open-close", "session-candle"]) {
        surface.quads.length = 0;
        renderer.setChartConfig({
          ...settingsMod.settings,
          chartType: "tpo",
          tpoPriceView,
        });
        renderer.renderLayers(makeView(colWidth, 960, 360, 130, 0.25), series, candleOnlyLayers);
        assert.equal(surface.quads.length, 0, `Per-bar candles must be suppressed for colWidth=${colWidth}, view=${tpoPriceView}`);
      }

      surface.quads.length = 0;
      renderer.setChartConfig({
        ...settingsMod.settings,
        chartType: "tpo",
        tpoPriceView: "chart-candles",
      });
      renderer.renderLayers(makeView(colWidth, 960, 360, 130, 0.25), series, candleOnlyLayers);
      assert.ok(surface.quads.length > 0, `chart-candles must render per-bar candles for colWidth=${colWidth}`);
    }
  } finally {
    renderer.dispose();
  }
});

test("CE#502 layout puts TPO right & side profile left, invalidates retained closed-tpo cache, and preserves worker/multi-panel parity", async () => {
  const { enabled } = snapshotPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();

  const day0 = Date.UTC(2026, 7, 1);
  const bars = [
    ...Array.from({ length: 6 }, (_, i) => makeBar(day0 + i * INTERVAL_30M, 100, 120, 90, 110, [[100, 10, 5, 2, 1]])),
    ...Array.from({ length: 6 }, (_, i) => makeBar(day0 + DAY_MS + i * INTERVAL_30M, 105, 125, 95, 115, [[110, 12, 6, 2, 1]])),
  ];
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars(bars);

  const canvasA = makeRecordedCanvas();
  const canvasB = makeRecordedCanvas();
  const view = makeView(24, 960, 360, 130, 0.25);
  const overlayA = new Overlay(canvasA.ctx);
  const overlayB = new Overlay(canvasB.ctx);

  try {
    overlayA.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
    });
    overlayB.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "chart-candles",
      tpoOrderFlowProfile: { enabled: false, metric: "volume", side: "total", allowOhlcvEstimate: false },
    });

    overlayA.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.DataTail);
    overlayA.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.DataTail);
    overlayB.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.DataTail);

    const metaA = overlayA.getTpoRenderMeta();
    const metaB = overlayB.getTpoRenderMeta();
    assert.ok(metaA && metaA.sessions[0].profileRect);
    assert.ok(metaA.sessions[0].profileRect.right <= metaA.sessions[0].tpoRect.left, "Side profile must sit left of TPO");
    assert.equal(metaB?.orderFlowEnabled, false);
    assert.equal(metaB?.priceView, "chart-candles");

    // Switching metric and tpoPriceView on overlayA must invalidate retained closed-tpo cache (no stale reuse)
    // while keeping TPO POC/VA untouched.
    const tpoBeforeSwitch = overlayA.tpoCache.groups[0].result;
    const reuseBefore = snapshotPerformanceTelemetry().counters["chart.annotation.pass.closed-tpo.reuse"] ?? 0;
    overlayA.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "session-candle",
      tpoOrderFlowProfile: { enabled: true, metric: "delta", side: "total", allowOhlcvEstimate: false },
    });
    overlayA.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.DataTail);
    const reuseAfter = snapshotPerformanceTelemetry().counters["chart.annotation.pass.closed-tpo.reuse"] ?? 0;
    assert.equal(reuseAfter, reuseBefore, "Changing tpoPriceView/metric must immediately invalidate closed-tpo bitmap");
    assert.deepEqual(overlayA.tpoCache.groups[0].result, tpoBeforeSwitch, "Price view switch must preserve TPO POC/VA/levels");
  } finally {
    overlayA.dispose();
    overlayB.dispose();
    configurePerformanceTelemetry({ enabled });
  }

  // Worker runtime parity for tpoProfilePeriod, tpoBracketSize, tpoPriceView, tpoOrderFlowProfile.
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const workerRuntime = new ChartWorkerPanelRuntime({
    panelId: "wp-tpo-502",
    marketId: "BINANCE_FUTURES:btcusdt",
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas(640, 360).canvas,
  });
  workerRuntime.attachPorts({
    mainPort: mainPorts.portB,
    historyPort: historyPorts.portB,
    ingressPort: ingressPorts.portB,
  });
  const bridge = new WorkerChartHostBridge({
    panelId: "wp-tpo-502",
    marketId: "BINANCE_FUTURES:btcusdt",
  });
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
  await workerRuntime.waitUntilReady();

  bridge.sendStateUpdate({
    chartType: "tpo",
    tpoProfilePeriod: "weekly",
    tpoBracketSize: "1h",
    tpoPriceView: "open-close",
    tpoOrderFlowProfile: { enabled: true, metric: "delta", side: "buy", allowOhlcvEstimate: false },
  });
  await new Promise((r) => setTimeout(r, 0));

  const diag = workerRuntime.getDiagnostics();
  assert.equal(diag.chartType, "tpo");
  assert.equal(diag.tpoProfilePeriod, "weekly");
  assert.equal(diag.tpoBracketSize, "1h");
  assert.equal(diag.tpoPriceView, "open-close");
  assert.deepEqual(diag.tpoOrderFlowProfile, {
    enabled: true,
    metric: "delta",
    side: "total",
    allowOhlcvEstimate: false,
  });
  workerRuntime.dispose();
  bridge.dispose();
});
