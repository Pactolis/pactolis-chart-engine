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

function makeView({ colWidth = 3.6, offsetX = -(900 * 3.6 - 900), priceTop = 59_000, pricePerPx = 2.5 } = {}) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 900, height: 600 };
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
      opacity: 0.85,
      scaleMode: "fixed",
      fixedCeiling: { usd: 100_000_000, btc: 500 },
      single: { usd: 1, btc: 100 },
      aggregated: { usd: 1, btc: 10 },
      ...settingsOverride,
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  let replay = false;
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => ({
      schemaVersion: 1,
      generatedAt: BASE_TIME + 900 * INTERVAL_MS,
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
    isReplayActive: () => replay,
    now: () => BASE_TIME + 900 * INTERVAL_MS,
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
      setReplay: (v) => {
        replay = v;
      },
    });
  } finally {
    coord.dispose();
    overlay.dispose();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}

test("CE#603: visible live bar updates reuse static historical geometry and match fresh full prepare", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup({ scaleMode: "auto" }, async ({ overlay, coord }) => {
    const series = makeSeries(900);
    const view = makeView(); // live bar 899 visible
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    coord.beginFrameAttempt();
    const firstFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(firstFrame);
    coord.renderHeatmapGpuCells(firstFrame, view, series);

    const statsAfterInit = overlay.getGpuPrepareStats();
    assert.equal(statsAfterInit.fullPrepares, 1);
    assert.equal(statsAfterInit.liveTailReuses, 0);

    const liveTime = BASE_TIME + 899 * INTERVAL_MS;
    let latestLiveBar = initialBars[899];

    for (let step = 1; step <= 20; step++) {
      // Vary live cells: below threshold, growing count, and new Auto peak
      if (step % 4 === 0) {
        latestLiveBar = { t: liveTime, cells: [[57_500, 1, 1]] }; // below 100 BTC threshold -> 0 live cells
      } else {
        const count = 1 + (step % 5);
        const cells = [];
        for (let k = 0; k < count; k++) {
          const price = 57_500 + k * 25;
          const btc = step === 15 ? 950 : 120 + step * 5 + k;
          const usd = btc * (price + 12.5);
          cells.push([price, usd * 0.5, usd * 0.5]);
        }
        latestLiveBar = { t: liveTime, cells };
      }

      const countedBefore = overlay.getGpuPrepareStats().countedCells;
      overlay.ingestWorkerHeatmapChunk({
        resolution: "15m",
        bucketStep: 25,
        bars: [latestLiveBar],
      });
      coord.beginFrameAttempt();
      const frame = coord.prepareHeatmapGpuCells(view, series);
      assert.ok(frame);
      coord.renderHeatmapGpuCells(frame, view, series);

      const countedDelta = overlay.getGpuPrepareStats().countedCells - countedBefore;
      assert.ok(countedDelta <= 60, `expected <=60 live cells counted, got ${countedDelta}`);

      // Verify exact equality with a fresh full prepare at key steps (empty, growing, auto peak)
      if (step === 4 || step === 15 || step === 20) {
        await withSetup({ scaleMode: "auto" }, async ({ overlay: refOverlay, coord: refCoord }) => {
          const refBars = makeHeatmapBars(900);
          refBars[899] = latestLiveBar;
          refOverlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: refBars });
          refCoord.beginFrameAttempt();
          const refFrame = refCoord.prepareHeatmapGpuCells(view, series);
          assert.equal(frame.floor, refFrame.floor);
          assert.equal(frame.ceiling, refFrame.ceiling);
          assert.deepEqual(frame.main, refFrame.main);
        });
      }
    }

    const finalStats = overlay.getGpuPrepareStats();
    assert.equal(finalStats.fullPrepares, 1);
    assert.equal(finalStats.liveTailReuses, 20);
  });
});

test("CE#603: falls back to full prepare on subpixel colWidth, log axis, rollover, history repair, and replay", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup({}, async ({ overlay, coord, setReplay }) => {
    const series = makeSeries(900);
    const view = makeView();
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    const baseFull = overlay.getGpuPrepareStats().fullPrepares;

    // 1. Subpixel colWidth (< 1) -> full prepare
    const subpixelView = makeView({ colWidth: 0.5, offsetX: 450 });
    coord.beginFrameAttempt();
    const subFrame = coord.prepareHeatmapGpuCells(subpixelView, series);
    assert.ok(subFrame);
    coord.renderHeatmapGpuCells(subFrame, subpixelView, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, baseFull + 1);

    // 2. Log scale -> full prepare
    const logView = makeView();
    logView.setScaleMode("log");
    coord.beginFrameAttempt();
    const logFrame = coord.prepareHeatmapGpuCells(logView, series);
    assert.ok(logFrame);
    coord.renderHeatmapGpuCells(logFrame, logView, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, baseFull + 2);

    // 3. Replay -> full prepare
    setReplay(true);
    coord.beginFrameAttempt();
    const replayFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(replayFrame);
    coord.renderHeatmapGpuCells(replayFrame, view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, baseFull + 3);
    setReplay(false);

    // 4. History repair -> full prepare
    const repairTime = BASE_TIME + 700 * INTERVAL_MS;
    const repairUsd = 450 * (57_500 + 12.5);
    overlay.ingestWorkerHeatmapChunk({
      resolution: "15m",
      bucketStep: 25,
      bars: [{ t: repairTime, cells: [[57_500, repairUsd * 0.5, repairUsd * 0.5]] }],
    });
    coord.beginFrameAttempt();
    const repairFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(repairFrame);
    coord.renderHeatmapGpuCells(repairFrame, view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, baseFull + 4);

    // 5. New bar rollover -> full prepare
    series.appendBar({
      startTime: BASE_TIME + 900 * INTERVAL_MS,
      open: 58_200,
      high: 58_300,
      low: 58_100,
      close: 58_250,
      volume: 5,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    });
    coord.beginFrameAttempt();
    const rollFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(rollFrame);
    coord.renderHeatmapGpuCells(rollFrame, view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, baseFull + 5);
  });
});
