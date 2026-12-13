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
const GPU_MAX_PREPARED_CELLS = Math.floor((32 * 1024 * 1024) / 352); // 95,325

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

function makeSeries(length, low = 50_000, high = 60_000) {
  const series = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 1 });
  series.loadBars(
    Array.from({ length }, (_, i) => ({
      startTime: BASE_TIME + i * INTERVAL_MS,
      open: (low + high) * 0.5,
      high,
      low,
      close: (low + high) * 0.5 + 100,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makeCellsForBar(barIndex, count) {
  const cells = new Array(count);
  for (let j = 0; j < count; j++) {
    const price = 50_000 + j * 25;
    const btc = 150 + ((barIndex + j) % 250);
    const usd = btc * (price + 12.5);
    cells[j] = [price, usd * 0.5, usd * 0.5];
  }
  return cells;
}

function makeView({ colWidth = 1, offsetX = 0, priceTop = 58_500, pricePerPx = 15, width = 900, height = 600 } = {}) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  view.pixelRatio = 1;
  return view;
}

function visibleRange(view, len) {
  const first = Math.max(0, Math.floor(-view.offsetX / view.colWidth));
  const last = Math.min(len - 1, Math.ceil((view.area.width - view.offsetX) / view.colWidth));
  return [first, last];
}

async function withSetup(settingsOverride, work) {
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
      opacity: 0.77,
      scaleMode: "fixed",
      fixedCeiling: { usd: 100_000_000, btc: 500 },
      single: { usd: 1, btc: 100 },
      aggregated: { usd: 1, btc: 10 },
      ...settingsOverride,
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  let nowMs = BASE_TIME + 1_000 * INTERVAL_MS;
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

test("CE#599: cell counting stops immediately at 95,325 across below/exact/over cap, sparse/empty bars, and log axis while preserving visible state", async () => {
  // 1. Below limit (15,000 cells)
  await withSetup({}, async ({ overlay }) => {
    const series = makeSeries(150);
    const view = makeView({ colWidth: 6 });
    const bars = Array.from({ length: 150 }, (_, i) => ({
      t: BASE_TIME + i * INTERVAL_MS,
      cells: makeCellsForBar(i, 100),
    }));
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars });
    const frame = overlay.prepareGpuCells(view, series, visibleRange(view, 150), () => ({ release() {} }), false, 1);
    assert.ok(frame && frame.main.length === 15_000);
    assert.equal(overlay.getGpuPrepareStats().countedCells, 15_000);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 0);
  });

  // 2. Exact boundary: 95,324 passes; 95,325 triggers cell-cap immediately
  await withSetup({}, async ({ overlay }) => {
    const series = makeSeries(501);
    const view = makeView({ colWidth: 2, width: 1002 });
    const bars = Array.from({ length: 500 }, (_, i) => ({
      t: BASE_TIME + i * INTERVAL_MS,
      cells: makeCellsForBar(i, 190), // 500 * 190 = 95,000
    }));
    bars.push({ t: BASE_TIME + 500 * INTERVAL_MS, cells: makeCellsForBar(500, 324) }); // 95,324
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars });

    const okFrame = overlay.prepareGpuCells(view, series, [0, 500], () => ({ release() {} }), false, 1);
    assert.ok(okFrame && okFrame.main.length === GPU_MAX_PREPARED_CELLS - 1);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 0);

    // Add 1 more cell to live bar -> live-tail path checks 325 live cells against cached 95,000 -> cap hit
    overlay.ingestWorkerHeatmapChunk({
      resolution: "15m",
      bucketStep: 25,
      bars: [{ t: BASE_TIME + 500 * INTERVAL_MS, cells: makeCellsForBar(500, 325) }],
    });
    const countedBefore = overlay.getGpuPrepareStats().countedCells;
    const capFrame = overlay.prepareGpuCells(view, series, [0, 500], () => ({ release() {} }), false, 1);
    assert.equal(capFrame, null);
    assert.equal(overlay.getLastGpuPrepareRejectReason(), "cell-cap");
    assert.equal(overlay.getGpuPrepareStats().countedCells - countedBefore, 325);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 1);
  });

  // Cold full prepare hitting exact 95,325 boundary stops at exactly GPU_MAX_PREPARED_CELLS
  await withSetup({}, async ({ overlay }) => {
    const series = makeSeries(501);
    const view = makeView({ colWidth: 2, width: 1002 });
    const bars = Array.from({ length: 500 }, (_, i) => ({
      t: BASE_TIME + i * INTERVAL_MS,
      cells: makeCellsForBar(i, 190),
    }));
    bars.push({ t: BASE_TIME + 500 * INTERVAL_MS, cells: makeCellsForBar(500, 325) });
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars });

    const capFrame = overlay.prepareGpuCells(view, series, [0, 500], () => ({ release() {} }), false, 1);
    assert.equal(capFrame, null);
    assert.equal(overlay.getLastGpuPrepareRejectReason(), "cell-cap");
    assert.equal(overlay.getGpuPrepareStats().countedCells, GPU_MAX_PREPARED_CELLS);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 1);
  });

  // 3. Over limit (180,000 cells = 900 * 200) on linear and log axis + sparse/empty bars
  await withSetup({}, async ({ overlay }) => {
    const series = makeSeries(900);
    const view = makeView({ colWidth: 1, width: 900 });
    const bars = Array.from({ length: 900 }, (_, i) => ({
      t: BASE_TIME + i * INTERVAL_MS,
      // Interleave empty bars on i % 9 === 0, give 225 cells on remaining -> > 179k cells total
      cells: i % 9 === 0 ? [] : makeCellsForBar(i, 225),
    }));
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars });

    const beforeLin = overlay.getGpuPrepareStats().countedCells;
    const linFrame = overlay.prepareGpuCells(view, series, [0, 899], () => ({ release() {} }), false, 1);
    assert.equal(linFrame, null);
    assert.equal(overlay.getLastGpuPrepareRejectReason(), "cell-cap");
    assert.equal(overlay.getGpuPrepareStats().countedCells - beforeLin, GPU_MAX_PREPARED_CELLS);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 1);
    const scaleDiag = overlay.getAutoScaleDiagnostics();
    assert.equal(overlay.visibleThreshold, 100);
    assert.equal(scaleDiag.visibleCeiling, 500);
    assert.equal(overlay.visibleOpacity, 0.77);

    // Log axis over limit
    view.setScaleMode("log");
    const beforeLog = overlay.getGpuPrepareStats().countedCells;
    const logFrame = overlay.prepareGpuCells(view, series, [0, 899], () => ({ release() {} }), false, 1);
    assert.equal(logFrame, null);
    assert.equal(overlay.getLastGpuPrepareRejectReason(), "cell-cap");
    assert.equal(overlay.getGpuPrepareStats().countedCells - beforeLog, GPU_MAX_PREPARED_CELLS);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 2);
  });
});

test("CE#599: wide motion window hits cell-cap early and falls back to narrow viewport staying on GPU", async () => {
  await withSetup({}, async ({ overlay, coord, advanceClock }) => {
    const series = makeSeries(900);
    // 500 bars visible (colWidth=1.8, width=900) * 140 cells = 70,000 cells (fits narrow cap)
    // With 0.5 horizontal overscan, motion window spans ~900 bars * 140 = 126,000 cells (> 95,325 cap)
    const view = makeView({ colWidth: 1.8, offsetX: -360, width: 900 });
    const bars = Array.from({ length: 900 }, (_, i) => ({
      t: BASE_TIME + i * INTERVAL_MS,
      cells: makeCellsForBar(i, 140),
    }));
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars });

    coord.beginFrameAttempt();
    const warm = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(warm && warm.main.length > 0 && warm.main.length < GPU_MAX_PREPARED_CELLS);
    coord.renderHeatmapGpuCells(warm, view, series);

    // Pan -> motion window exceeds cell-cap -> early stop -> narrow fallback succeeds on GPU
    advanceClock(16);
    view.offsetX -= 2;
    coord.beginFrameAttempt();
    const panFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(panFrame && panFrame.main.length > 0 && panFrame.main.length < GPU_MAX_PREPARED_CELLS);
    coord.renderHeatmapGpuCells(panFrame, view, series);
    assert.equal(overlay.getGpuPrepareStats().earlyCapStops, 1);
    assert.equal(coord.getDiagnostics().effectiveBackend, "webgl2");
  });
});
