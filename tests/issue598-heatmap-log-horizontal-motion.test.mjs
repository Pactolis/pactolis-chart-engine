import assert from "node:assert/strict";
import test from "node:test";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL_MS = 15 * 60_000;
const BASE_TIME = 1_700_000_000_000 - (1_700_000_000_000 % INTERVAL_MS);

function makeFakeGl() {
  return new Proxy(
    {
      canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
      drawingBufferWidth: 900,
      drawingBufferHeight: 600,
      getParameter: () => 4096,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getShaderInfoLog: () => "",
      getProgramInfoLog: () => "",
      getAttribLocation: (_p, name) => ["a_rect", "a_run"].indexOf(name),
      getUniformLocation: (_p, name) => ({ name }),
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key !== "string") return undefined;
        return /^[A-Z0-9_]+$/.test(key) ? 0 : () => ({});
      },
    },
  );
}

function makeSeries(length = 900) {
  const series = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 1 });
  series.loadBars(
    Array.from({ length }, (_, i) => ({
      startTime: BASE_TIME + i * INTERVAL_MS,
      open: 58_000,
      high: 59_000,
      low: 57_500,
      close: 58_200,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makeHeatmapBars(length = 900) {
  const bars = new Array(length);
  for (let i = 0; i < length; i++) {
    const cells = new Array(60);
    for (let j = 0; j < 60; j++) {
      const price = 57_500 + j * 25;
      const btc = 110 + ((7 * j + 13 * i) % 380);
      const usd = btc * (price + 12.5);
      cells[j] = [price, usd * 0.5, usd * 0.5];
    }
    bars[i] = { t: BASE_TIME + i * INTERVAL_MS, cells };
  }
  return bars;
}

function makeLogView({ colWidth = 3.6, offsetX = -360, priceTop = 59_000, pricePerPx = 2.5 } = {}) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 900, height: 600 };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  view.pixelRatio = 1;
  view.setScaleMode("log");
  return view;
}

function cloneLogView(v) {
  const copy = new View();
  copy.area = { ...v.area };
  copy.colWidth = v.colWidth;
  copy.offsetX = v.offsetX;
  copy.pixelRatio = v.pixelRatio;
  copy.priceTop = v.priceTop;
  copy.pricePerPx = v.pricePerPx;
  // Copy internal log scale state directly
  copy.priceScale.setScaleMode(v.priceScaleMode);
  copy.priceTop = v.priceTop;
  copy.pricePerPx = v.pricePerPx;
  return copy;
}

function visibleRange(view, len) {
  const first = Math.max(0, Math.floor(-view.offsetX / view.colWidth));
  const last = Math.min(len - 1, Math.ceil((view.area.width - view.offsetX) / view.colWidth));
  return [first, last];
}

async function withSetup(work) {
  let prev = null;
  try {
    prev = orderbookHeatmapSettingsSource();
  } catch {
    /* ignore */
  }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single",
      unit: "btc",
      bucketStep: 25,
      opacity: 0.85,
      scaleMode: "fixed",
      fixedCeiling: { usd: 100_000_000, btc: 500 },
      single: { usd: 1, btc: 100 },
      aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  let nowMs = BASE_TIME + 900 * INTERVAL_MS;
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => ({
      schemaVersion: 1,
      generatedAt: nowMs,
      base: "BTC",
      source: req.source,
      resolution: req.resolution,
      bucketStep: req.bucketStep,
      from: req.from,
      to: req.to,
      bars: [],
    }),
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => nowMs,
  });
  const coord = new ChartHeatmapGpuCoordinator({
    backendKind: "webgl2",
    orderbookHeatmap: overlay,
    renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
    renderer: { visibleRange },
    invalidateSession: () => {},
  });
  coord.setHeatmapStorage("runs");
  coord.setResidentHeatmapEnabled(true, true);
  coord.setGl(makeFakeGl());
  await coord.whenHeatmapGpuRendererReady();
  try {
    await work({
      overlay,
      coord,
      advanceClock: (ms) => {
        nowMs += ms;
      },
    });
  } finally {
    coord.dispose();
    overlay.dispose();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}

function projectVisibleRects(frame, view) {
  const pxScaleX = frame.panScaleX ?? 1;
  const pxOffsetX = frame.panOffsetX ?? 0;
  const pxScaleY = frame.panScaleY ?? 1;
  const pxOffsetY = frame.panOffsetY ?? 0;
  const minX = view.area.left;
  const maxX = view.area.left + view.area.width;
  const out = [];
  for (const r of frame.main) {
    const x = r.x * pxScaleX + pxOffsetX;
    const w = r.width * pxScaleX;
    if (x + w <= minX + 1e-6 || x >= maxX - 1e-6) continue;
    out.push({
      x,
      yTop: r.yTop * pxScaleY + pxOffsetY,
      width: w,
      height: r.height * pxScaleY,
      value: r.value,
    });
  }
  out.sort((a, b) => a.x - b.x || a.yTop - b.yTop);
  return out;
}

test("CE#598: log axis horizontal pan reuses prepared geometry with live ticks, matches exact within 1e-6, and refreshes on Y/DPR/mode changes", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup(async ({ overlay, coord, advanceClock }) => {
    const series = makeSeries(900);
    const view = makeLogView({ offsetX: -360 });
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    coord.beginFrameAttempt();
    const warmFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(warmFrame);
    coord.renderHeatmapGpuCells(warmFrame, view, series);

    const beforePan = overlay.getGpuPrepareStats().fullPrepares;
    const liveTime = BASE_TIME + 899 * INTERVAL_MS;
    let lastPanFrame = null;

    // 24 steps left (-2px) + 24 steps right (+1px) with offscreen live ticks (non-zero panOffsetX)
    for (let step = 1; step <= 48; step++) {
      advanceClock(16);
      view.offsetX += step <= 24 ? -2 : 1;
      const btc = 150 + step;
      const usd = btc * (57_500 + 12.5);
      overlay.ingestWorkerHeatmapChunk({
        resolution: "15m",
        bucketStep: 25,
        bars: [{ t: liveTime, cells: [[57_500, usd * 0.5, usd * 0.5]] }],
      });
      coord.beginFrameAttempt();
      lastPanFrame = coord.prepareHeatmapGpuCells(view, series);
      assert.ok(lastPanFrame);
      assert.equal(lastPanFrame.panScaleY ?? 1, 1);
      assert.equal(lastPanFrame.panOffsetY ?? 0, 0);
      assert.equal(lastPanFrame.panScaleX ?? 1, 1);
      coord.renderHeatmapGpuCells(lastPanFrame, view, series);
    }

    assert.ok(overlay.getGpuPrepareStats().fullPrepares - beforePan <= 1);

    // Visual geometry parity against fresh full prepare
    const panProjected = projectVisibleRects(lastPanFrame, view);
    await withSetup(async ({ overlay: refOverlay, coord: refCoord }) => {
      const refBars = makeHeatmapBars(900);
      const btc = 150 + 48;
      const usd = btc * (57_500 + 12.5);
      refBars[899] = { t: liveTime, cells: [[57_500, usd * 0.5, usd * 0.5]] };
      refOverlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: refBars });
      const refView = cloneLogView(view);
      refCoord.beginFrameAttempt();
      const refFrame = refCoord.prepareHeatmapGpuCells(refView, series);
      const refProjected = projectVisibleRects(refFrame, refView);
      assert.equal(panProjected.length, refProjected.length);
      for (let i = 0; i < panProjected.length; i++) {
        assert.ok(Math.abs(panProjected[i].x - refProjected[i].x) <= 1e-6);
        assert.ok(Math.abs(panProjected[i].yTop - refProjected[i].yTop) <= 1e-6);
        assert.ok(Math.abs(panProjected[i].width - refProjected[i].width) <= 1e-6);
        assert.ok(Math.abs(panProjected[i].height - refProjected[i].height) <= 1e-6);
        assert.equal(panProjected[i].value, refProjected[i].value);
      }
    });

    // Y position change -> must re-prepare
    const beforeYTop = overlay.getGpuPrepareStats().fullPrepares;
    advanceClock(16);
    view.priceTop += 0.01;
    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeYTop + 1);

    // Y scale change -> must re-prepare
    const beforeYScale = overlay.getGpuPrepareStats().fullPrepares;
    advanceClock(16);
    view.pricePerPx *= 1.1;
    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeYScale + 1);

    // DPR change -> must re-prepare
    const beforeDpr = overlay.getGpuPrepareStats().fullPrepares;
    advanceClock(16);
    view.pixelRatio = 2;
    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeDpr + 1);

    // Mode change back to linear -> must re-prepare
    const beforeMode = overlay.getGpuPrepareStats().fullPrepares;
    advanceClock(16);
    view.setScaleMode("linear");
    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeMode + 1);
  });
});

test("CE#598: falls back cleanly to narrow log viewport when motion window exceeds budget", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup(async ({ overlay, advanceClock }) => {
    const series = makeSeries(900);
    const view = makeLogView({ offsetX: -360 });
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    // Prime viewport key, then trigger motion
    overlay.getPrepareCacheKey(view, series, visibleRange(view, series.length), false, true);
    advanceClock(16);
    view.offsetX -= 2;
    const key = overlay.getPrepareCacheKey(view, series, visibleRange(view, series.length), false, true);
    assert.ok(key && key.startsWith("motion|"));

    // Budget permits exact ~15,000 cells (~15,000 * 284 B = 4.26 MB), rejects ~30,000-cell motion window
    const narrowMaxBytes = 20_000 * 284;
    let reserveCalls = 0;
    const frame = overlay.prepareGpuCells(
      view,
      series,
      visibleRange(view, series.length),
      (bytes) => {
        reserveCalls++;
        return bytes <= narrowMaxBytes ? { release() {} } : null;
      },
      true,
      1,
    );
    assert.ok(frame && frame.main.length > 0);
    assert.equal(reserveCalls, 2);
  });
});

test("CE#598 rework: 48-step vertical drag on log axis never creates a 2x motion window", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup(async ({ overlay, coord, advanceClock }) => {
    const series = makeSeries(900);
    const view = makeLogView({ offsetX: -360 });
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    // Stationary settle baseline
    const range0 = visibleRange(view, series.length);
    const k0 = overlay.getPrepareCacheKey(view, series, range0, false, true);
    assert.ok(k0 && !k0.startsWith("motion|"));
    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);

    const beforeDragPrepares = overlay.getGpuPrepareStats().fullPrepares;
    for (let step = 0; step < 48; step++) {
      advanceClock(16);
      view.priceTop += 0.002;
      const key = overlay.getPrepareCacheKey(view, series, visibleRange(view, series.length), false, true);
      assert.ok(key && !key.startsWith("motion|"), `step ${step}: vertical drag on log axis must not create motion window`);
      coord.beginFrameAttempt();
      coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    }
    // Exactly 1 exact prepare per step (48), never 2 from motion-window + fallback
    assert.equal(overlay.getGpuPrepareStats().fullPrepares - beforeDragPrepares, 48);
  });
});
