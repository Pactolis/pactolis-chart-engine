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

function makeSeries(length = 900, intervalMs = INTERVAL_MS) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  series.loadBars(
    Array.from({ length }, (_, i) => ({
      startTime: BASE_TIME + i * intervalMs,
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

function makeHeatmapBars(length = 900, intervalMs = INTERVAL_MS) {
  const bars = new Array(length);
  for (let i = 0; i < length; i++) {
    const cells = new Array(60);
    for (let j = 0; j < 60; j++) {
      const price = 57_500 + j * 25;
      const btc = 110 + ((7 * j + 13 * i) % 380);
      const usd = btc * (price + 12.5);
      cells[j] = [price, usd * 0.5, usd * 0.5];
    }
    bars[i] = { t: BASE_TIME + i * intervalMs, cells };
  }
  return bars;
}

function makeView({ colWidth = 3.6, offsetX = 0, priceTop = 59_000, pricePerPx = 2.5 } = {}) {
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
  let nowMs = BASE_TIME + 900 * INTERVAL_MS;
  let replay = false;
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
    isReplayActive: () => replay,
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

test("CE#597: still history + live ticks does 0 prepares, panning + live ticks does <=1 prepare, and live edge never skips", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup({}, async ({ overlay, coord, advanceClock }) => {
    const series = makeSeries(900);
    const view = makeView({ offsetX: 0 }); // bars 0..250 visible; live bar 899 offscreen
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    // Warmup frame in history
    coord.beginFrameAttempt();
    const warmFrame = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(warmFrame && warmFrame.main.length > 0);
    coord.renderHeatmapGpuCells(warmFrame, view, series);

    const afterWarm = overlay.getGpuPrepareStats().fullPrepares;
    const liveTime = BASE_TIME + 899 * INTERVAL_MS;

    // 1. Still in history while live bar updates 48 times -> 0 new prepares, data still ingested
    for (let step = 1; step <= 48; step++) {
      advanceClock(16);
      const btc = 120 + step;
      const usd = btc * (57_500 + 12.5);
      overlay.ingestWorkerHeatmapChunk({
        resolution: "15m",
        bucketStep: 25,
        bars: [{ t: liveTime, cells: [[57_500, usd * 0.5, usd * 0.5]] }],
      });
      coord.beginFrameAttempt();
      const f = coord.prepareHeatmapGpuCells(view, series);
      assert.ok(f);
      coord.renderHeatmapGpuCells(f, view, series);
    }
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, afterWarm);
    assert.ok(overlay.bars.get(liveTime).cells[0][1] > 0);

    // 2. Horizontal pan across history while live bar updates every step -> at most 1 prepare
    const beforePan = overlay.getGpuPrepareStats().fullPrepares;
    let lastPanFrame = null;
    for (let step = 1; step <= 48; step++) {
      advanceClock(16);
      view.offsetX -= 2;
      const btc = 200 + step;
      const usd = btc * (57_500 + 12.5);
      overlay.ingestWorkerHeatmapChunk({
        resolution: "15m",
        bucketStep: 25,
        bars: [{ t: liveTime, cells: [[57_500, usd * 0.5, usd * 0.5]] }],
      });
      coord.beginFrameAttempt();
      lastPanFrame = coord.prepareHeatmapGpuCells(view, series);
      assert.ok(lastPanFrame);
      coord.renderHeatmapGpuCells(lastPanFrame, view, series);
    }
    assert.ok(overlay.getGpuPrepareStats().fullPrepares - beforePan <= 1);

    // 3. Live edge visible -> live bar updates trigger prepares (never skipped)
    view.offsetX = -(900 * 3.6 - 900);
    advanceClock(500);
    coord.beginFrameAttempt();
    const liveEdgeWarm = coord.prepareHeatmapGpuCells(view, series);
    assert.ok(liveEdgeWarm);
    coord.renderHeatmapGpuCells(liveEdgeWarm, view, series);

    const beforeLiveTicks = overlay.getGpuPrepareStats().fullPrepares + overlay.getGpuPrepareStats().liveTailReuses;
    for (let step = 1; step <= 5; step++) {
      advanceClock(16);
      const btc = 300 + step * 10;
      const usd = btc * (57_500 + 12.5);
      overlay.ingestWorkerHeatmapChunk({
        resolution: "15m",
        bucketStep: 25,
        bars: [{ t: liveTime, cells: [[57_500, usd * 0.5, usd * 0.5]] }],
      });
      coord.beginFrameAttempt();
      const f = coord.prepareHeatmapGpuCells(view, series);
      assert.ok(f);
      coord.renderHeatmapGpuCells(f, view, series);
    }
    const afterLiveTicks = overlay.getGpuPrepareStats().fullPrepares + overlay.getGpuPrepareStats().liveTailReuses;
    assert.equal(afterLiveTicks - beforeLiveTicks, 5);
  });
});

test("CE#597: historical correction, new bar rollover, replay, series switch, and Auto scale match fresh full prepare", async () => {
  const initialBars = makeHeatmapBars(900);
  await withSetup({ scaleMode: "auto" }, async ({ overlay, coord, advanceClock, setReplay }) => {
    const series = makeSeries(900);
    const view = makeView({ offsetX: 0 });
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: initialBars });

    coord.beginFrameAttempt();
    const f0 = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(f0, view, series);

    // Historical bar correction inside viewed range -> must re-prepare
    const beforeHist = overlay.getGpuPrepareStats().fullPrepares;
    const correctedTime = BASE_TIME + 10 * INTERVAL_MS;
    const correctedUsd = 490 * (57_500 + 12.5);
    overlay.ingestWorkerHeatmapChunk({
      resolution: "15m",
      bucketStep: 25,
      bars: [{ t: correctedTime, cells: [[57_500, correctedUsd * 0.5, correctedUsd * 0.5]] }],
    });
    coord.beginFrameAttempt();
    const fHist = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(fHist, view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeHist + 1);

    // New bar rollover on series -> invalidates when series.length changes
    const beforeRollover = overlay.getGpuPrepareStats().fullPrepares;
    series.upsertBar({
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
    const fRoll = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(fRoll, view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeRollover + 1);

    // Replay toggle -> re-prepares cleanly
    const beforeReplay = overlay.getGpuPrepareStats().fullPrepares;
    setReplay(true);
    coord.beginFrameAttempt();
    const fReplay = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(fReplay, view, series);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeReplay + 1);
    setReplay(false);

    // Series switch -> re-prepares cleanly
    const beforeSwitch = overlay.getGpuPrepareStats().fullPrepares;
    const series2 = makeSeries(900);
    coord.beginFrameAttempt();
    const fSwitch = coord.prepareHeatmapGpuCells(view, series2);
    coord.renderHeatmapGpuCells(fSwitch, view, series2);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeSwitch + 1);

    // Compare settled frame on live edge with Auto scale against fresh overlay
    view.offsetX = -(900 * 3.6 - 900);
    coord.beginFrameAttempt();
    coord.renderHeatmapGpuCells(coord.prepareHeatmapGpuCells(view, series), view, series);
    advanceClock(500);
    coord.beginFrameAttempt();
    const settledFrame = coord.prepareHeatmapGpuCells(view, series);
    coord.renderHeatmapGpuCells(settledFrame, view, series);

    await withSetup({ scaleMode: "auto" }, async ({ overlay: refOverlay, coord: refCoord }) => {
      const refBars = makeHeatmapBars(900);
      refBars[10] = { t: correctedTime, cells: [[57_500, correctedUsd * 0.5, correctedUsd * 0.5]] };
      refOverlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: refBars });
      refCoord.beginFrameAttempt();
      const refFrame = refCoord.prepareHeatmapGpuCells(view, series);
      assert.equal(settledFrame.floor, refFrame.floor);
      assert.equal(settledFrame.ceiling, refFrame.ceiling);
      assert.deepEqual(settledFrame.main, refFrame.main);
    });
  });
});

test("CE#597 rework: replay updates arriving on the replay frontier bar invalidate key and re-prepare with latest data", async () => {
  const ONE_MIN = 60_000;
  const initialBars = makeHeatmapBars(900, ONE_MIN);
  await withSetup({}, async ({ overlay, coord, setReplay, advanceClock }) => {
    const fullSeries = makeSeries(900, ONE_MIN);
    // Replay frontier is at bar index 499 (L = initialBars[499])
    const replaySeries = makeSeries(500, ONE_MIN);
    const replayTime = initialBars[499].t;
    const view = makeView({ offsetX: -(500 * 3.6 - 900) });
    overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bucketStep: 25, bars: initialBars });
    assert.ok(fullSeries.length === 900);

    setReplay(true);
    coord.beginFrameAttempt();
    const f0 = coord.prepareHeatmapGpuCells(view, replaySeries);
    coord.renderHeatmapGpuCells(f0, view, replaySeries);

    const beforeChunk = overlay.getGpuPrepareStats().fullPrepares;
    const chunkUsd = 777 * (57_500 + 12.5);
    overlay.ingestWorkerHeatmapChunk({
      resolution: "1m",
      bucketStep: 25,
      bars: [{ t: replayTime, cells: [[57_500, chunkUsd * 0.5, chunkUsd * 0.5]] }],
    });
    coord.beginFrameAttempt();
    const fChunk = coord.prepareHeatmapGpuCells(view, replaySeries);
    coord.renderHeatmapGpuCells(fChunk, view, replaySeries);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeChunk + 1);
    assert.ok(fChunk.main.some((r) => Math.abs(r.value - 777) < 1e-3));

    const beforeTail = overlay.getGpuPrepareStats().fullPrepares;
    const tailUsd = 999 * (57_500 + 12.5);
    advanceClock(16);
    overlay.ingestWorkerHeatmapTail({
      market: MARKET,
      bars: [{ t: replayTime, cells: [[57_500, tailUsd * 0.5, tailUsd * 0.5]] }],
    });
    coord.beginFrameAttempt();
    const fTail = coord.prepareHeatmapGpuCells(view, replaySeries);
    coord.renderHeatmapGpuCells(fTail, view, replaySeries);
    assert.equal(overlay.getGpuPrepareStats().fullPrepares, beforeTail + 1);
    assert.ok(fTail.main.some((r) => Math.abs(r.value - 999) < 1e-3));
  });
});
