import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { heatmapSubBarEndForReplay, HEATMAP_TIERS } from "../dist/features/orderbook/heatmapModel.js";
import { BookProfileController } from "../dist/features/orderbook/bookProfileController.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

// Source: Binance Vision futures/um/daily, BTCUSDT 2026-11-10 1m archive
// (tests/fixtures/binance-btcusdt-2026-11-10-1m.json).
const FIXTURE = JSON.parse(
  fs.readFileSync(new URL("./fixtures/binance-btcusdt-2026-11-10-1m.json", import.meta.url), "utf8"),
);
const ONE_MIN = 60_000;
const FIFTEEN_MIN = 15 * ONE_MIN;
const MARKET = "BINANCE_FUTURES:btcusdt";
const BASE_PRICE = 57_500;
const BUCKET_STEP = 25;

function rowVolume(index) {
  const row = FIXTURE.rows[index % FIXTURE.rows.length];
  return Math.max(10, Number(row[1]));
}

function rowTime(index) {
  return FIXTURE.rows[index][0];
}

function makeSeries(startIdx, count, intervalMs = ONE_MIN) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  const bars = [];
  for (let i = 0; i < count; i++) {
    const t = rowTime(startIdx + i);
    const v = rowVolume(startIdx + i);
    bars.push({
      startTime: t,
      open: BASE_PRICE + 500,
      high: BASE_PRICE + 900,
      low: BASE_PRICE + 100,
      close: BASE_PRICE + 600,
      volume: v,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    });
  }
  series.loadBars(bars);
  return series;
}

function makeHeatmapBar(t, btcSize) {
  const price = BASE_PRICE + 100;
  const usd = btcSize * (price + BUCKET_STEP / 2);
  return { t, cells: [[price, usd * 0.5, usd * 0.5]] };
}

function makeView(length, colWidth = 6) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 900, height: 600 };
  view.colWidth = colWidth;
  view.offsetX = -(length * colWidth - 900);
  view.priceTop = BASE_PRICE + 1_200;
  view.pricePerPx = 2;
  view.pixelRatio = 1;
  return view;
}

function visibleRange(view, len) {
  const first = Math.max(0, Math.floor(-view.offsetX / view.colWidth));
  const last = Math.min(len - 1, Math.ceil((view.area.width - view.offsetX) / view.colWidth));
  return [first, last];
}

function makeTrackingGl() {
  const deleted = { vaos: 0, buffers: 0, textures: 0, programs: 0 };
  const gl = new Proxy(
    {
      canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
      drawingBufferWidth: 900,
      drawingBufferHeight: 600,
      deleted,
      getParameter: () => 4096,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getShaderInfoLog: () => "",
      getProgramInfoLog: () => "",
      getAttribLocation: (_p, name) => ["a_rect", "a_run"].indexOf(name),
      getUniformLocation: (_p, name) => ({ name }),
      createVertexArray: () => ({ id: "vao" }),
      deleteVertexArray: () => { deleted.vaos++; },
      createBuffer: () => ({ id: "buf" }),
      deleteBuffer: () => { deleted.buffers++; },
      createTexture: () => ({ id: "tex" }),
      deleteTexture: () => { deleted.textures++; },
      createProgram: () => ({ id: "prog" }),
      deleteProgram: () => { deleted.programs++; },
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key !== "string") return undefined;
        return /^[A-Z0-9_]+$/.test(key) ? 0 : () => ({});
      },
    },
  );
  return gl;
}

async function withHeatmapSettings(settingsOverride, work) {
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
      bucketStep: BUCKET_STEP,
      opacity: 0.85,
      scaleMode: "auto",
      fixedCeiling: { usd: 100_000_000, btc: 500 },
      single: { usd: 1, btc: 10 },
      aggregated: { usd: 1, btc: 10 },
      ...settingsOverride,
    }),
    onChange: () => () => {},
  });
  try {
    await work();
  } finally {
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}

test("CE#834: heatmapSubBarEndForReplay caps partial higher-timeframe candles to completed sub-bars", () => {
  const tier1m = HEATMAP_TIERS.find((t) => t.name === "1m");
  const tier15m = HEATMAP_TIERS.find((t) => t.name === "15m");
  const barStart = rowTime(0);
  const barEnd = barStart + FIFTEEN_MIN;

  assert.equal(heatmapSubBarEndForReplay(barStart, barEnd, tier1m, null), barEnd);
  assert.equal(heatmapSubBarEndForReplay(barStart, barEnd, tier1m, barEnd), barEnd);
  // 5 minutes elapsed -> completed 1m sub-bars end at barStart + 5m
  assert.equal(heatmapSubBarEndForReplay(barStart, barEnd, tier1m, barStart + 5 * ONE_MIN), barStart + 5 * ONE_MIN);
  assert.equal(heatmapSubBarEndForReplay(barStart, barEnd, tier1m, barStart + 5 * ONE_MIN + 30_000), barStart + 5 * ONE_MIN);
  // Less than 1 full sub-bar elapsed -> returns barStart so column stays empty
  assert.equal(heatmapSubBarEndForReplay(barStart, barEnd, tier1m, barStart + 30_000), barStart);
  // At 15m tier resolution, a 5-minute partial replay must not expose the full 15m candle
  assert.equal(heatmapSubBarEndForReplay(barStart, barEnd, tier15m, barStart + 5 * ONE_MIN), barStart);
});

test("CE#834: replay freezes live tail bars beyond replayTime, keeps ceiling stable, and flushes seamlessly on exit", async () => {
  await withHeatmapSettings({}, async () => {
    let replay = false;
    let replayTime = null;
    let invalidations = 0;
    const fetchCalls = [];
    const nowMs = rowTime(120);

    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => {
        fetchCalls.push(req);
        return {
          schemaVersion: 1,
          generatedAt: nowMs,
          base: "BTC",
          source: req.source,
          resolution: req.resolution,
          bucketStep: req.bucketStep,
          from: req.from,
          to: req.to,
          bars: [],
        };
      },
      invalidate: () => { invalidations++; },
      getMarket: () => MARKET,
      getIntervalMs: () => ONE_MIN,
      isReplayActive: () => replay,
      getReplayTime: () => replayTime,
      now: () => nowMs,
    });

    try {
      const series = makeSeries(0, 60, ONE_MIN);
      const view = makeView(60);
      const initialBars = Array.from({ length: 60 }, (_, i) => makeHeatmapBar(rowTime(i), rowVolume(i)));
      overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bucketStep: BUCKET_STEP, bars: initialBars });

      const frameBefore = overlay.prepareResidentGpuScene(view, series, visibleRange(view, series.length));
      assert.ok(frameBefore);
      const ceilingBefore = frameBefore.ceiling;

      // Enter replay at completed bar index 59 (virtualTime = barStart + 1m).
      replay = true;
      replayTime = rowTime(59) + ONE_MIN;
      overlay.syncReplayState();
      const invAfterEnter = invalidations;
      const revBefore = overlay.barsRevision;

      // Incoming live bars beyond replayTime must NOT mutate active bars, ceiling, or trigger invalidate().
      const futureTime1 = rowTime(60);
      const futureTime2 = rowTime(61);
      overlay.applyLiveTailBars([
        makeHeatmapBar(futureTime1, 9_500),
        makeHeatmapBar(futureTime2, 12_000),
      ], MARKET);

      assert.equal(overlay.barsRevision, revBefore, "active barsRevision must stay unchanged");
      assert.equal(invalidations, invAfterEnter, "future live bars must not invalidate during replay");
      assert.equal(overlay.cachedBarsCount(), 60, "future live bars must be buffered outside active map");
      assert.equal(overlay.getAutoScaleDiagnostics().visibleCeiling, ceilingBefore);

      // Exit replay: deferred live bars must merge into active bars without leaving a gap.
      replay = false;
      replayTime = null;
      overlay.syncReplayState();

      assert.equal(overlay.cachedBarsCount(), 62, "deferred live bars must flush on replay exit");
      assert.ok(invalidations > invAfterEnter, "exit flush must invalidate to repaint live tail");
      assert.ok(overlay.barsRevision > revBefore);

      // Verify ensureChunks does not fetch beyond replayTime while active.
      fetchCalls.length = 0;
      replay = true;
      replayTime = rowTime(30) + ONE_MIN;
      overlay.syncReplayState();
      const replaySeries = makeSeries(0, 60, ONE_MIN);
      overlay.prepareResidentGpuScene(view, replaySeries, [0, 59]);
      for (const req of fetchCalls) {
        assert.ok(req.from < replayTime, "chunk request must not start at or after replayTime");
      }
    } finally {
      overlay.dispose();
    }
  });
});

test("CE#834: partial higher-timeframe candle only exposes completed sub-bars at replayTime", async () => {
  await withHeatmapSettings({ scaleMode: "fixed", fixedCeiling: { usd: 100_000_000, btc: 500 } }, async () => {
    const THREE_MIN = 3 * ONE_MIN;
    const start = rowTime(0) - (rowTime(0) % FIFTEEN_MIN);
    let replay = true;
    let replayTime = start + 2 * ONE_MIN; // 0m and 1m sub-bars completed; 2m still open

    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => MARKET,
      getIntervalMs: () => ONE_MIN,
      isReplayActive: () => replay,
      getReplayTime: () => replayTime,
      now: () => start + FIFTEEN_MIN,
    });

    try {
      // Feed 1m sub-bars inside a 3m candle (heatmapTierFor(3m) === "1m"):
      // minute 1 (completed at start + 2m) and minute 2 (future until start + 3m).
      overlay.ingestWorkerHeatmapChunk({
        resolution: "1m",
        bucketStep: BUCKET_STEP,
        bars: [
          makeHeatmapBar(start + 1 * ONE_MIN, 111),
          makeHeatmapBar(start + 2 * ONE_MIN, 444),
        ],
      });

      const htf3mSeries = new FootprintSeries({ intervalMs: THREE_MIN, priceStep: 1 });
      htf3mSeries.loadBars([{
        startTime: start,
        open: BASE_PRICE + 500,
        high: BASE_PRICE + 900,
        low: BASE_PRICE + 100,
        close: BASE_PRICE + 600,
        volume: rowVolume(0),
        delta: 0,
        count: 1,
        cells: new Map(),
        hasRef: true,
      }]);
      const view = makeView(1, 20);

      // At replayTime = start + 2m, only minute 1 (111 BTC) may appear — never minute 2 (444 BTC).
      const scenePartial = overlay.prepareResidentGpuScene(view, htf3mSeries, [0, 0]);
      assert.ok(scenePartial);
      const partialCells = scenePartial.readBarCells(0);
      assert.equal(partialCells.length, 1);
      assert.ok(Math.abs(partialCells[0].value - 111) < 1e-3);

      // At replayTime = start + 30s (no completed 1m sub-bar), the column stays empty.
      replayTime = start + 30_000;
      const sceneEmpty = overlay.prepareResidentGpuScene(view, htf3mSeries, [0, 0]);
      assert.ok(sceneEmpty);
      assert.equal(sceneEmpty.readBarCells(0).length, 0);

      // Once replayTime reaches the 3m candle close, minute 2 (444 BTC) is exposed.
      replayTime = start + THREE_MIN;
      const sceneFull = overlay.prepareResidentGpuScene(view, htf3mSeries, [0, 0]);
      assert.ok(sceneFull);
      const fullCells = sceneFull.readBarCells(0);
      assert.equal(fullCells.length, 1);
      assert.ok(Math.abs(fullCells[0].value - 444) < 1e-3);

      // On a 15m candle (tier 15m), replayTime = start + 2m must expose 0 cells (never the full candle).
      const htf15mSeries = new FootprintSeries({ intervalMs: FIFTEEN_MIN, priceStep: 1 });
      htf15mSeries.loadBars([{
        startTime: start,
        open: BASE_PRICE + 500,
        high: BASE_PRICE + 900,
        low: BASE_PRICE + 100,
        close: BASE_PRICE + 600,
        volume: rowVolume(0),
        delta: 0,
        count: 1,
        cells: new Map(),
        hasRef: true,
      }]);
      replayTime = start + 2 * ONE_MIN;
      const scene15mPartial = overlay.prepareResidentGpuScene(view, htf15mSeries, [0, 0]);
      assert.ok(scene15mPartial);
      assert.equal(scene15mPartial.readBarCells(0).length, 0);
    } finally {
      overlay.dispose();
    }
  });
});

test("CE#834: BookProfileController hides profile and suppresses invalidation during replay, restores latest snapshot on exit", async () => {
  let replay = false;
  let invalidations = 0;
  let drawCalls = 0;
  const seenSnapshots = [];

  const controller = new BookProfileController({
    invalidate: () => { invalidations++; },
    resolveStep: () => BUCKET_STEP,
    isReplayActive: () => replay,
    load: async () => ({
      BookProfileRenderer: class FakeBookProfileRenderer {
        active = false;
        snap = null;
        setSettings(s) { this.active = s.enabled === true; }
        setSnapshot(s) { this.snap = s; seenSnapshots.push(s); }
        isActive() { return this.active && this.snap !== null; }
        cacheKey() { return this.snap ? `ts:${this.snap.ts}` : ""; }
        draw() { drawCalls++; }
        dispose() {}
      },
    }),
  });

  try {
    controller.setSettings({ enabled: true });
    const snap1 = { ts: rowTime(10), unit: "base", bids: [[BASE_PRICE, 10]], asks: [[BASE_PRICE + 25, 12]] };
    controller.setSnapshot(snap1);
    await controller.whenReady();

    assert.equal(controller.isActive(), true);
    assert.ok(controller.cacheKey().includes(`ts:${snap1.ts}`));
    controller.draw({}, {}, makeSeries(0, 1));
    assert.equal(drawCalls, 1);

    // Enter replay: controller reports inactive, empty cacheKey, draw is a no-op, and invalidates once.
    const invBeforeEnter = invalidations;
    replay = true;
    controller.syncReplayState();
    assert.equal(invalidations, invBeforeEnter + 1);
    assert.equal(controller.isActive(), false);
    assert.equal(controller.cacheKey(), "");
    controller.draw({}, {}, makeSeries(0, 1));
    assert.equal(drawCalls, 1);

    // Live snapshots received during replay are retained without triggering invalidation.
    const invDuringReplay = invalidations;
    const snap2 = { ts: rowTime(20), unit: "base", bids: [[BASE_PRICE, 99]], asks: [[BASE_PRICE + 25, 88]] };
    controller.setSnapshot(snap2);
    assert.equal(invalidations, invDuringReplay);
    assert.equal(seenSnapshots.at(-1), snap2);

    // Exit replay: latest live snapshot immediately becomes active again and invalidates once.
    replay = false;
    controller.syncReplayState();
    assert.equal(invalidations, invDuringReplay + 1);
    assert.equal(controller.isActive(), true);
    assert.ok(controller.cacheKey().includes(`ts:${snap2.ts}`));
    controller.draw({}, {}, makeSeries(0, 1));
    assert.equal(drawCalls, 2);
  } finally {
    controller.dispose();
  }
});

test("CE#834: worker runtime forwards replayActive and replayTime to heatmap and bookProfile", async () => {
  // No withHeatmapSettings wrapper here: the worker installs its own global settings source
  // and retains whatever source was active as its fallback for the rest of the process.
  let prevSource = null;
  try {
    prevSource = orderbookHeatmapSettingsSource();
  } catch {
    /* ignore */
  }
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-replay",
    marketId: MARKET,
    timeframe: "1m",
    intervalMs: ONE_MIN,
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    fetchOrderbookHeatmap: async (req) => ({
      schemaVersion: 1,
      generatedAt: rowTime(0),
      base: "BTC",
      source: req.source,
      resolution: req.resolution,
      bucketStep: req.bucketStep,
      from: req.from,
      to: req.to,
      bars: [],
    }),
  });

  try {
    await runtime.handleStateUpdate({
      orderbookHeatmapMode: "single",
      orderbookHeatmapSettings: {
        mode: "single",
        unit: "btc",
        bucketStep: BUCKET_STEP,
        opacity: 0.85,
        scaleMode: "auto",
        fixedCeiling: { usd: 100_000_000, btc: 500 },
        single: { usd: 1, btc: 10 },
        aggregated: { usd: 1, btc: 10 },
      },
      bookProfileSettings: { enabled: true },
      bookProfile: { ts: rowTime(10), unit: "base", bids: [[BASE_PRICE, 10]], asks: [[BASE_PRICE + 25, 12]] },
      replayActive: true,
      replayTime: rowTime(10) + ONE_MIN,
    });
    await runtime.whenBookProfileReady();
    assert.equal(runtime.replayActive, true);
    assert.equal(runtime.replayTime, rowTime(10) + ONE_MIN);
    assert.equal(runtime.bookProfile.isActive(), false);
    assert.equal(runtime.orderbookHeatmap.activeReplayTime(), rowTime(10) + ONE_MIN);

    await runtime.handleStateUpdate({
      replayActive: false,
      replayTime: null,
    });
    assert.equal(runtime.replayActive, false);
    assert.equal(runtime.replayTime, null);
    assert.equal(runtime.orderbookHeatmap.activeReplayTime(), null);
    assert.equal(runtime.bookProfile.isActive(), true);
  } finally {
    runtime.dispose();
    if (prevSource) configureOrderbookHeatmapSettingsSource(prevSource);
  }
});

test("CE#834: ChartHeatmapGpuCoordinator.setGl disposes bound gl1 renderer and recreates synchronously for gl2", async () => {
  resetGpuDiagnosticsForTest();
  const host = {
    backendKind: "webgl2",
    orderbookHeatmap: null,
    renderer: { visibleRange: () => [0, 1] },
    invalidateSession: () => {},
  };
  const coordinator = new ChartHeatmapGpuCoordinator(host);
  const gl1 = makeTrackingGl();
  const gl2 = makeTrackingGl();
  const view = makeView(1);
  const series = makeSeries(0, 1);
  const frame = {
    dataKey: "k",
    threshold: 1,
    ceiling: 10,
    main: [{ x: 0, yTop: 0, width: 10, height: 10, value: 5 }],
    extension: [],
  };

  try {
    coordinator.setResidentHeatmapEnabled(true, true);
    coordinator.setGl(gl1);
    await coordinator.whenHeatmapGpuRendererReady();
    const renderer1 = coordinator.heatmapGpuRenderer;
    coordinator.renderHeatmapGpuCells(frame, view, series);
    assert.equal(renderer1.getGl(), gl1);

    // Switching to gl2 must dispose gl1 resources and synchronously create a fresh renderer without latching webgl2-permanent.
    coordinator.setGl(gl2);
    assert.equal(renderer1.isDisposed(), true);
    assert.ok(gl1.deleted.programs >= 1 && gl1.deleted.buffers >= 2 && gl1.deleted.textures >= 1);
    assert.notEqual(coordinator.heatmapGpuRenderer, renderer1);
    assert.ok(coordinator.heatmapGpuRenderer !== null);
    assert.equal(coordinator.getDiagnostics().failureLatched, false);

    // Rendering on gl2 succeeds cleanly.
    coordinator.renderHeatmapGpuCells({ ...frame, dataKey: "k2" }, view, series);
    assert.equal(coordinator.heatmapGpuRenderer.getGl(), gl2);
    assert.equal(coordinator.getDiagnostics().fallbackReason, null);
    assert.equal(coordinator.getDiagnostics().failureLatched, false);

    // Clearing gl to null disposes gl2 resources immediately.
    const renderer2 = coordinator.heatmapGpuRenderer;
    coordinator.setGl(null);
    assert.equal(renderer2.isDisposed(), true);
    assert.ok(gl2.deleted.programs >= 1);
  } finally {
    coordinator.dispose();
    resetGpuDiagnosticsForTest();
  }
});

test("CE#834 note: report HeatmapResidentScene replayTime step rebuild cost", async () => {
  await withHeatmapSettings({ scaleMode: "fixed", fixedCeiling: { usd: 100_000_000, btc: 500 } }, async () => {
    const start = rowTime(0) - (rowTime(0) % ONE_MIN);
    const barCount = 120;
    const series = makeSeries(0, barCount, ONE_MIN);
    let replayTime = start + ONE_MIN;
    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => MARKET,
      getIntervalMs: () => ONE_MIN,
      isReplayActive: () => true,
      getReplayTime: () => replayTime,
      now: () => start + barCount * ONE_MIN,
    });
    try {
      const hBars = Array.from({ length: barCount }, (_, i) => makeHeatmapBar(rowTime(i), rowVolume(i)));
      overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bucketStep: BUCKET_STEP, bars: hBars });
      const view = makeView(barCount);
      const t0 = performance.now();
      const steps = 60;
      for (let i = 0; i < steps; i++) {
        replayTime = rowTime(i) + ONE_MIN;
        overlay.prepareResidentGpuScene(view, series, visibleRange(view, series.length));
      }
      const elapsedMs = performance.now() - t0;
      console.log(`CE#834 replay resident rebuild benchmark (report only): steps=${steps} bars=${barCount} totalMs=${elapsedMs.toFixed(2)} msPerStep=${(elapsedMs / steps).toFixed(3)}`);
      assert.ok(elapsedMs >= 0);
    } finally {
      overlay.dispose();
    }
  });
});
