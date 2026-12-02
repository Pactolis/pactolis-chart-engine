import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import v8 from "node:v8";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

function makeView(height = 400) {
  return {
    area: { left: 0, top: 0, width: 800, height },
    colWidth: 10,
    xOfIndex: (i) => 50 + i * 10,
    yOfPrice: (p) => height - p,
    priceOfY: (y) => height - y,
  };
}

function makeRecordingCtx() {
  const rects = [];
  const ctx = {
    rects,
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect(x, y, w, h) {
      rects.push({ x, y, w, h });
    },
    strokeRect() {},
    fillText() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    roundRect() {},
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "",
    textBaseline: "",
  };
  return ctx;
}

async function withSettings(settingsFor, work) {
  let prev = null;
  try {
    prev = orderbookHeatmapSettingsSource();
  } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor,
    onChange: () => () => {},
  });
  try {
    return await work();
  } finally {
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
}

test("#451: non-BTC 1x -> 4x -> 1x bucket step switch restores original discrete cells losslessly", async () => {
  let bucketStep = 1;
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 0.1 });
  series.loadBars([{
    startTime: 60_000,
    open: 100,
    high: 105,
    low: 99,
    close: 102,
    volume: 50,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
  }]);

  await withSettings(() => ({
    mode: "single",
    unit: "usd",
    bucketStep,
    single: { usd: 100, btc: 1 },
    aggregated: { usd: 100, btc: 1 },
  }), async () => {
    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:ethusdt",
    });
    try {
      const view = makeView(400);
      const ctx = makeRecordingCtx();

      // 1x: 4 separate $1 levels (100, 101, 102, 103)
      overlay.draw(ctx, view, series, [0, 0]);
      overlay.applyLiveTailBars([{
        t: 60_000,
        cells: [
          [100, 1_000, 0],
          [101, 0, 500],
          [102, 400, 0],
          [103, 0, 300],
        ],
      }]);
      ctx.rects.length = 0;
      overlay.draw(ctx, view, series, [0, 0]);
      assert.equal(ctx.rects.length, 4, "1x initial draw must paint 4 distinct levels");

      // 4x: levels 100..103 coalesce into 1 coarse bucket at 100
      bucketStep = 4;
      ctx.rects.length = 0;
      overlay.draw(ctx, view, series, [0, 0]);
      assert.equal(ctx.rects.length, 1, "4x draw must merge 100..103 into 1 coarse level");

      // Back to 1x: all 4 original discrete levels must return without loss
      bucketStep = 1;
      ctx.rects.length = 0;
      overlay.draw(ctx, view, series, [0, 0]);
      assert.equal(
        ctx.rects.length,
        4,
        "returning 4x -> 1x must restore all 4 original discrete levels losslessly",
      );
    } finally {
      overlay.dispose();
    }
  });
});

test("#451: custom mode with relative bucketStep=0 projects canonical tail using resolved step instead of raw 0", async () => {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 0.1 });
  series.loadBars([{
    startTime: 60_000,
    open: 3000,
    high: 3010,
    low: 2990,
    close: 3000,
    volume: 10,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
  }]);

  await withSettings(() => ({
    mode: "custom",
    customSources: ["binance:usd_perp"],
    unit: "usd",
    bucketStep: 0,
    bucketStepMultiplier: 1,
    single: { usd: 100, btc: 1 },
    aggregated: { usd: 100, btc: 1 },
    custom: { usd: 100, btc: 1 },
  }), async () => {
    let listener = null;
    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:ethusdt",
      subscribeLiveTail: (fn) => {
        listener = fn;
        return () => {};
      },
    });
    try {
      const view = makeView(4000);
      const ctx = makeRecordingCtx();
      overlay.draw(ctx, view, series, [0, 0]);
      assert.ok(listener, "custom mode must subscribe to live tail");
      listener({
        type: "canonical",
        canonicalBars: [{
          t: 60_000,
          sources: ["binance:usd_perp"],
          cells: [
            [2999.4, [[0, 1_000, 0]]],
            [3000.0, [[0, 0, 2_000]]],
          ],
        }],
      });
      ctx.rects.length = 0;
      overlay.draw(ctx, view, series, [0, 0]);
      assert.ok(ctx.rects.length >= 2, "custom relative bucketStep=0 must project canonical levels instead of floor/0 NaN");
    } finally {
      overlay.dispose();
    }
  });
});

test("#452: evictStaleChunks evicts inclusive chunkEnd bars without full map scan", async () => {
  const MINUTE = 60_000;
  const CHUNK_SPAN = 1000 * MINUTE;
  const simulatedTime = 15 * CHUNK_SPAN;

  await withSettings(() => ({
    mode: "single",
    unit: "usd",
    bucketStep: 25,
    single: { usd: 100, btc: 1 },
    aggregated: { usd: 100, btc: 1 },
  }), async () => {
    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => ({
        bars: [
          { t: req.from, cells: [[100, 500, 0]] },
          // Boundary bar sitting at exact inclusive chunkEnd (chunkStart + 999 * MINUTE)
          { t: req.from + 999 * MINUTE, cells: [[100, 0, 500]] },
        ],
        complete: true,
      }),
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => simulatedTime,
    });

    try {
      const series = {
        length: 15_000,
        config: { intervalMs: MINUTE },
        timeOfIndex: (i) => i * MINUTE,
      };
      const view = makeView(400);
      const ctx = makeRecordingCtx();

      for (let c = 0; c < 15; c++) {
        const fromIdx = c * 1000;
        overlay.draw(ctx, view, series, [fromIdx, fromIdx + 100]);
      }

      await new Promise((r) => setTimeout(r, 60));

      assert.ok(overlay.cachedChunksCount() <= 12, "chunks must stay bounded at <= 12");
      // 12 retained chunks * 2 bars/chunk = 24 bars. Prior `< chunkEnd` check leaked 3 boundary bars (27).
      assert.equal(
        overlay.cachedBarsCount(),
        overlay.cachedChunksCount() * 2,
        "evicted chunks must drop inclusive chunkEnd bars with zero boundary leaks",
      );
    } finally {
      overlay.dispose();
    }
  });
});

test("#452: indexed chunk eviction drops all bars in evicted chunks across 15,000+ bars cleanly", async () => {
  const MINUTE = 60_000;
  const CHUNK_SPAN = 1000 * MINUTE;
  const simulatedTime = 18 * CHUNK_SPAN;

  await withSettings(() => ({
    mode: "single",
    unit: "usd",
    bucketStep: 25,
    single: { usd: 100, btc: 1 },
    aggregated: { usd: 100, btc: 1 },
  }), async () => {
    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => {
        const bars = [];
        for (let t = req.from; t <= req.to; t += MINUTE) {
          bars.push({ t, cells: [[100, 200, 0]] });
        }
        return { bars, complete: true };
      },
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => simulatedTime,
    });

    try {
      const series = {
        length: 16_000,
        config: { intervalMs: MINUTE },
        timeOfIndex: (i) => i * MINUTE,
      };
      const view = makeView(400);
      const ctx = makeRecordingCtx();

      for (let c = 0; c < 16; c++) {
        const fromIdx = c * 1000;
        overlay.draw(ctx, view, series, [fromIdx, fromIdx + 999]);
      }

      await new Promise((r) => setTimeout(r, 80));

      assert.ok(overlay.cachedChunksCount() <= 12);
      assert.equal(overlay.cachedBarsCount(), overlay.cachedChunksCount() * 1000);
    } finally {
      overlay.dispose();
    }
  });
});

test("#451: mixed worker chunk bars + live tail bars retain worker bars across 1x -> 4x -> 1x and expose stored-resolution provenance", async () => {
  let bucketStep = 1;
  const MINUTE = 60_000;
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 0.1 });
  series.loadBars([
    { startTime: 60_000, open: 100, high: 105, low: 99, close: 102, volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true },
    { startTime: 120_000, open: 100, high: 105, low: 99, close: 102, volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true },
    { startTime: 180_000, open: 100, high: 105, low: 99, close: 102, volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true },
  ]);

  await withSettings(() => ({
    mode: "single",
    unit: "usd",
    bucketStep,
    single: { usd: 100, btc: 1 },
    aggregated: { usd: 100, btc: 1 },
  }), async () => {
    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:ethusdt",
    });
    try {
      const view = makeView(400);
      const ctx = makeRecordingCtx();
      overlay.draw(ctx, view, series, [0, 2]);

      // Worker chunk bars (no rawLiveBars copy) + live tail bar (has rawLiveBars copy)
      overlay.ingestWorkerHeatmapChunk({
        resolution: "1m",
        bucketStep: 1,
        bars: [
          { t: 60_000, cells: [[100, 700, 0], [101, 0, 300]] },
          { t: 120_000, cells: [[102, 500, 250]] },
        ],
      });
      overlay.applyLiveTailBars([{
        t: 180_000,
        cells: [
          [100, 1_000, 0],
          [101, 0, 500],
          [102, 400, 0],
          [103, 0, 300],
        ],
      }]);

      assert.equal(overlay.cachedBarsCount(), 3, "initial mixed state must hold 2 worker bars + 1 live tail bar");
      const status1x = overlay.getStatus();
      assert.ok(
        status1x.storedResolution,
        "status must expose storedResolution provenance when non-raw worker bars are present",
      );
      assert.equal(status1x.storedResolution.kind, "mixed");
      assert.equal(status1x.storedResolution.losslessRebucket, false);
      assert.equal(status1x.storedResolution.workerChunkBars, 2);
      assert.equal(status1x.storedResolution.rawLiveBars, 1);
      assert.equal(status1x.storedResolution.storedBucketStep, 1);

      const frame1x = overlay.prepareGpuCells(view, series, [0, 2]);
      assert.equal(frame1x.main.length, 7, "1x must render 2 + 1 + 4 = 7 cells");

      // Switch 1x -> 4x: worker bars must NOT disappear
      bucketStep = 4;
      const frame4x = overlay.prepareGpuCells(view, series, [0, 2]);
      assert.equal(overlay.cachedBarsCount(), 3, "4x rebucket must preserve both worker chunk bars and live tail bar");
      const distinctX4x = new Set(frame4x.main.map((c) => c.x));
      assert.equal(distinctX4x.size, 3, "all 3 bar columns must remain rendered at 4x");
      assert.equal(overlay.getStatus().storedResolution?.storedBucketStep, 4, "coarsened worker bars must report updated 4x storedBucketStep");

      // Switch back 4x -> 1x: worker bars stay intact and live tail bar restores all 4 discrete levels
      bucketStep = 1;
      const frameBack1x = overlay.prepareGpuCells(view, series, [0, 2]);
      assert.equal(overlay.cachedBarsCount(), 3, "returning 4x -> 1x must not drop worker chunk bars");
      const liveX = view.xOfIndex(2);
      const liveCellsBack1x = frameBack1x.main.filter((c) => c.x === liveX);
      assert.equal(liveCellsBack1x.length, 4, "live tail bar must restore all 4 discrete levels at 1x");
      const workerBar1Cells = frameBack1x.main.filter((c) => c.x === view.xOfIndex(0));
      assert.equal(workerBar1Cells.length, 1, "worker bar without raw copy remains at its coarsened 4x bucket");
      assert.equal(workerBar1Cells[0].value, 1_000, "worker bar notional (700 + 300) remains conserved");
    } finally {
      overlay.dispose();
    }
  });
});

test("#451: notional conservation, threshold filtering preservation, custom bucketStep, and live vs history parity", async () => {
  const MINUTE = 60_000;

  // 1. Notional conservation & threshold filtering preservation across 1x -> 4x -> 1x
  {
    let bucketStep = 1;
    let minUsd = 0;
    const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 0.1 });
    series.loadBars([
      { startTime: 60_000, open: 100, high: 110, low: 98, close: 105, volume: 20, delta: 0, count: 1, cells: new Map(), hasRef: true },
    ]);

    await withSettings(() => ({
      mode: "single",
      unit: "usd",
      bucketStep,
      single: { usd: minUsd, btc: 0 },
      aggregated: { usd: minUsd, btc: 0 },
    }), async () => {
      const overlay = new OrderbookHeatmapOverlay({
        invalidate: () => {},
        getMarket: () => "BINANCE_FUTURES:ethusdt",
      });
      try {
        const view = makeView(400);
        overlay.prepareGpuCells(view, series, [0, 0]);
        // Raw cells: [100..103] sum=2800, [104..105] sum=1100 (each <1000 alone: 600 & 500)
        overlay.applyLiveTailBars([{
          t: 60_000,
          cells: [
            [100, 600, 0],
            [101, 0, 500],
            [102, 1_500, 0],
            [103, 200, 0],
            [104, 600, 0],
            [105, 0, 500],
          ],
        }]);

        const sumNotional = (frame) => frame.main.reduce((acc, c) => acc + c.value, 0);

        const f1xAll = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.equal(f1xAll.main.length, 6);
        assert.equal(sumNotional(f1xAll), 3_900, "1x unthresholded total notional");

        bucketStep = 4;
        const f4xAll = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.equal(f4xAll.main.length, 2, "4x coalesces 100..103 and 104..105");
        assert.equal(sumNotional(f4xAll), 3_900, "4x rebucket must conserve exact notional");

        bucketStep = 1;
        const fBack1xAll = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.equal(fBack1xAll.main.length, 6);
        assert.equal(sumNotional(fBack1xAll), 3_900, "4x -> 1x must conserve exact notional");

        // Threshold filtering preservation: threshold=1000
        minUsd = 1_000;
        const f1xThresh = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.deepEqual(f1xThresh.main.map((c) => c.value), [1_500], "at 1x only [102]=1500 passes >=1000");

        bucketStep = 4;
        const f4xThresh = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.deepEqual(f4xThresh.main.map((c) => c.value), [2_800, 1_100], "at 4x sub-threshold raw levels sum >=1000 and appear");

        bucketStep = 1;
        const fBack1xThresh = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.deepEqual(fBack1xThresh.main.map((c) => c.value), [1_500], "back at 1x threshold filter restores only [102]=1500");
      } finally {
        overlay.dispose();
      }
    });
  }

  // 2. Custom source (customBucketStep) across 25 -> 100 -> 25
  {
    let customBucketStep = 25;
    const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
    series.loadBars([
      { startTime: 60_000, open: 3000, high: 3200, low: 2950, close: 3050, volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true },
    ]);

    await withSettings(() => ({
      mode: "custom",
      customSources: ["binance:usd_perp"],
      unit: "usd",
      bucketStep: customBucketStep,
      single: { usd: 100, btc: 0 },
      aggregated: { usd: 100, btc: 0 },
      custom: { usd: 100, btc: 0 },
    }), async () => {
      let listener = null;
      const overlay = new OrderbookHeatmapOverlay({
        invalidate: () => {},
        getMarket: () => "BINANCE_FUTURES:ethusdt",
        subscribeLiveTail: (fn) => {
          listener = fn;
          return () => {};
        },
      });
      try {
        const view = makeView(4000);
        overlay.prepareGpuCells(view, series, [0, 0]);
        assert.ok(listener);
        listener({
          canonicalBars: [{
            t: 60_000,
            sources: ["binance:usd_perp", "bybit:usd_perp"],
            cells: [
              [3000, [[0, 1_000, 0], [1, 9_000, 0]]],
              [3025, [[0, 0, 2_000], [1, 5_000, 0]]],
              [3100, [[0, 500, 500]]],
            ],
          }],
        });

        const f25 = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.deepEqual(f25.main.map((c) => c.value), [1_000, 2_000, 1_000], "custom source filters to binance:usd_perp only at step=25");
        const prov25 = overlay.getResolutionProvenance?.();
        assert.ok(prov25, "custom canonical path must expose stored-resolution provenance");
        assert.equal(prov25.kind, "canonical-25");
        assert.equal(prov25.storedBucketStep, 25);

        customBucketStep = 100;
        const f100 = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.deepEqual(f100.main.map((c) => c.value), [3_000, 1_000], "custom bucketStep=100 merges 3000+3025 and preserves 3100");

        customBucketStep = 25;
        const fBack25 = overlay.prepareGpuCells(view, series, [0, 0]);
        assert.deepEqual(fBack25.main.map((c) => c.value), [1_000, 2_000, 1_000], "custom bucketStep 100 -> 25 restores canonical $25 levels");
      } finally {
        overlay.dispose();
      }
    });
  }

  // 3. Live vs history parity across bucket steps 25 -> 100 -> 25
  {
    const rawCells = [
      [3000, 1_200, 300],
      [3025, 400, 600],
      [3050, 900, 100],
      [3100, 0, 2_500],
    ];
    const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
    series.loadBars([
      { startTime: 60_000, open: 3000, high: 3200, low: 2950, close: 3050, volume: 10, delta: 0, count: 1, cells: new Map(), hasRef: true },
    ]);
    const view = makeView(4000);
    let step = 25;

    const { rebucketHeatmapBar } = await import("../dist/features/orderbook/heatmapModel.js");

    await withSettings(() => ({
      mode: "single",
      unit: "usd",
      bucketStep: step,
      single: { usd: 100, btc: 0 },
      aggregated: { usd: 100, btc: 0 },
    }), async () => {
      const historyOverlay = new OrderbookHeatmapOverlay({
        fetch: async (req) => ({
          schemaVersion: 1,
          generatedAt: 60_000,
          base: "BTC",
          source: req.source,
          resolution: req.resolution,
          bucketStep: req.bucketStep,
          from: req.from,
          to: req.to,
          bars: [rebucketHeatmapBar({ t: 60_000, cells: rawCells }, req.bucketStep)],
        }),
        invalidate: () => {},
        getMarket: () => "BINANCE_FUTURES:btcusdt",
        now: () => 120_000,
      });
      const liveOverlay = new OrderbookHeatmapOverlay({
        invalidate: () => {},
        getMarket: () => "BINANCE_FUTURES:ethusdt",
        now: () => 120_000,
      });
      try {
        liveOverlay.prepareGpuCells(view, series, [0, 0]);
        liveOverlay.applyLiveTailBars([{ t: 60_000, cells: rawCells }]);

        for (const targetStep of [25, 100, 25]) {
          step = targetStep;
          historyOverlay.prepareGpuCells(view, series, [0, 0]);
          await new Promise((r) => setTimeout(r, 20));
          const histFrame = historyOverlay.prepareGpuCells(view, series, [0, 0]);
          const liveFrame = liveOverlay.prepareGpuCells(view, series, [0, 0]);
          assert.deepEqual(
            liveFrame.main.map((c) => ({ yTop: c.yTop, height: c.height, value: c.value })),
            histFrame.main.map((c) => ({ yTop: c.yTop, height: c.height, value: c.value })),
            `live vs history parity mismatch at bucketStep=${targetStep}`,
          );
        }
      } finally {
        historyOverlay.dispose();
        liveOverlay.dispose();
      }
    });
  }
});

test("#451: rawLiveBars cell count is strictly bounded within MAX_LIVE_TAIL_CELLS RAM budget", async () => {
  const MINUTE = 60_000;
  const barCount = 600;
  const rawCellsPerBar = 500; // 600 * 500 = 300,000 raw cells (> 250,000 budget) while rebucketed bars hold only 1 cell each (600 cells)
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: (i + 1) * MINUTE,
      open: 100,
      high: 600,
      low: 90,
      close: 200,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );

  await withSettings(() => ({
    mode: "single",
    unit: "usd",
    bucketStep: 500,
    single: { usd: 100, btc: 0 },
    aggregated: { usd: 100, btc: 0 },
  }), async () => {
    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:ethusdt",
    });
    try {
      const view = makeView(800);
      // Keep only the newest bar visible so older live bars are eviction candidates
      overlay.prepareGpuCells(view, series, [barCount - 1, barCount - 1]);
      const rawCells = Array.from({ length: rawCellsPerBar }, (_, p) => [100 + p, 100, 100]);
      const heapBefore = process.memoryUsage().heapUsed;
      for (let i = 0; i < barCount; i++) {
        overlay.applyLiveTailBars([{ t: (i + 1) * MINUTE, cells: rawCells }]);
      }
      const heapAfter = process.memoryUsage().heapUsed;

      // Without rawLiveBars accounting, bars.size=600 (600 cells <= 250k) would retain all 300k raw cells!
      assert.ok(
        overlay.cachedBarsCount() <= 500,
        `expected rawLiveBars + bars budget eviction to cap retained bars <= 500, got ${overlay.cachedBarsCount()}`,
      );
      const prov = overlay.getResolutionProvenance?.();
      assert.ok(prov, "overlay must expose getResolutionProvenance() for rawLiveBars RAM accounting");
      assert.ok(
        prov.totalLiveBudgetCells <= prov.maxLiveTailCells,
        `totalLiveBudgetCells (${prov.totalLiveBudgetCells}) must stay <= maxLiveTailCells (${prov.maxLiveTailCells})`,
      );
      console.log(
        `#451 raw-budget [node=${process.version}] retainedBars=${overlay.cachedBarsCount()} ` +
        `rawLiveCells=${prov.rawLiveCells} barsCells=${prov.barsCells} totalLiveBudgetCells=${prov.totalLiveBudgetCells}/${prov.maxLiveTailCells} ` +
        `rawEstimatedKB=${(prov.rawEstimatedBytes / 1024).toFixed(1)} heapDeltaKB=${((heapAfter - heapBefore) / 1024).toFixed(1)}`,
      );
    } finally {
      overlay.dispose();
    }
  });
});

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

test("#452: deterministic 15k+ bar pan/eviction before/after benchmark (legacy O(N) key scan vs indexed chunkBarTimes)", async () => {
  const MINUTE = 60_000;
  const BARS_PER_CHUNK = 1_000;
  const CHUNK_SPAN = BARS_PER_CHUNK * MINUTE;
  const INITIAL_CHUNKS = 16; // 16,000 bars (> 15k)
  const PAN_STEPS = 80;

  // 1. Measure chunkBarTimes index memory overhead on 16,000 bars
  const heapBaseStart = process.memoryUsage().heapUsed;
  const plainBars = new Map();
  for (let i = 0; i < INITIAL_CHUNKS * BARS_PER_CHUNK; i++) {
    const t = i * MINUTE;
    plainBars.set(t, { t, cells: [[100, 200, 0]] });
  }
  const plainHeapDelta = process.memoryUsage().heapUsed - heapBaseStart;

  const heapIndexedStart = process.memoryUsage().heapUsed;
  const indexedBarsMeasure = new Map();
  const indexedChunksMeasure = new Map();
  for (let i = 0; i < INITIAL_CHUNKS * BARS_PER_CHUNK; i++) {
    const t = i * MINUTE;
    indexedBarsMeasure.set(t, { t, cells: [[100, 200, 0]] });
    const chunkStart = Math.floor(t / CHUNK_SPAN) * CHUNK_SPAN;
    let set = indexedChunksMeasure.get(chunkStart);
    if (!set) {
      set = new Set();
      indexedChunksMeasure.set(chunkStart, set);
    }
    set.add(t);
  }
  const indexedHeapDelta = process.memoryUsage().heapUsed - heapIndexedStart;
  const indexOverheadKb = Math.max(0, indexedHeapDelta - plainHeapDelta) / 1024;
  assert.equal(indexedBarsMeasure.size, 16_000);
  assert.equal(indexedChunksMeasure.size, 16);

  // 2. Legacy O(N) [...bars.keys()] pan/eviction across 16,000+ bars
  const legacyBars = new Map();
  const legacyLive = new Set();
  for (let i = 0; i < INITIAL_CHUNKS * BARS_PER_CHUNK; i++) {
    const t = i * MINUTE;
    legacyBars.set(t, { t, cells: [[100, 200, 0]] });
  }
  const legacySamples = [];
  let legacyGcSweeps = 0;
  const legacyHeapStart = process.memoryUsage().heapUsed;
  let legacyPrevHeap = legacyHeapStart;
  for (let step = 0; step < PAN_STEPS; step++) {
    const incomingChunkStart = (INITIAL_CHUNKS + step) * CHUNK_SPAN;
    for (let k = 0; k < BARS_PER_CHUNK; k++) {
      const t = incomingChunkStart + k * MINUTE;
      legacyBars.set(t, { t, cells: [[100, 200, 0]] });
    }
    const evictChunkStart = step * CHUNK_SPAN;
    const evictChunkEnd = evictChunkStart + CHUNK_SPAN - MINUTE;
    const t0 = performance.now();
    for (const barTime of [...legacyBars.keys()]) {
      if (barTime >= evictChunkStart && barTime <= evictChunkEnd) {
        legacyBars.delete(barTime);
        legacyLive.delete(barTime);
      }
    }
    legacySamples.push(performance.now() - t0);
    const curHeap = process.memoryUsage().heapUsed;
    if (curHeap < legacyPrevHeap) legacyGcSweeps++;
    legacyPrevHeap = curHeap;
  }
  const legacyHeapEnd = process.memoryUsage().heapUsed;
  assert.equal(legacyBars.size, 16_000);

  // 3. Indexed chunkBarTimes + deleteBarTime pan/eviction across 16,000+ bars
  const optBars = new Map();
  const optRawLive = new Map();
  const optLive = new Set();
  const optChunkBarTimes = new Map();
  for (let i = 0; i < INITIAL_CHUNKS * BARS_PER_CHUNK; i++) {
    const t = i * MINUTE;
    optBars.set(t, { t, cells: [[100, 200, 0]] });
    const cs = Math.floor(t / CHUNK_SPAN) * CHUNK_SPAN;
    let set = optChunkBarTimes.get(cs);
    if (!set) {
      set = new Set();
      optChunkBarTimes.set(cs, set);
    }
    set.add(t);
  }
  const optSamples = [];
  let optGcSweeps = 0;
  const optHeapStart = process.memoryUsage().heapUsed;
  let optPrevHeap = optHeapStart;
  for (let step = 0; step < PAN_STEPS; step++) {
    const incomingChunkStart = (INITIAL_CHUNKS + step) * CHUNK_SPAN;
    let incomingSet = new Set();
    optChunkBarTimes.set(incomingChunkStart, incomingSet);
    for (let k = 0; k < BARS_PER_CHUNK; k++) {
      const t = incomingChunkStart + k * MINUTE;
      optBars.set(t, { t, cells: [[100, 200, 0]] });
      incomingSet.add(t);
    }
    const evictChunkStart = step * CHUNK_SPAN;
    const t0 = performance.now();
    const indexedTimes = optChunkBarTimes.get(evictChunkStart);
    if (indexedTimes) {
      for (const barTime of [...indexedTimes]) {
        optBars.delete(barTime);
        optRawLive.delete(barTime);
        optLive.delete(barTime);
      }
      optChunkBarTimes.delete(evictChunkStart);
    }
    optSamples.push(performance.now() - t0);
    const curHeap = process.memoryUsage().heapUsed;
    if (curHeap < optPrevHeap) optGcSweeps++;
    optPrevHeap = curHeap;
  }
  const optHeapEnd = process.memoryUsage().heapUsed;
  assert.equal(optBars.size, 16_000);
  assert.equal(optChunkBarTimes.size, 16);

  // Exclude first 3 warmup steps from percentiles
  const legacySteady = legacySamples.slice(3);
  const optSteady = optSamples.slice(3);
  const legacyP50 = percentile(legacySteady, 50);
  const legacyP95 = percentile(legacySteady, 95);
  const legacyP99 = percentile(legacySteady, 99);
  const legacyTotal = legacySteady.reduce((a, b) => a + b, 0);
  const optP50 = percentile(optSteady, 50);
  const optP95 = percentile(optSteady, 95);
  const optP99 = percentile(optSteady, 99);
  const optTotal = optSteady.reduce((a, b) => a + b, 0);

  console.log(
    `#452 bench [node=${process.version}] bars=16000 steps=${PAN_STEPS} ` +
    `legacy_p50=${legacyP50.toFixed(3)}ms legacy_p95=${legacyP95.toFixed(3)}ms legacy_p99=${legacyP99.toFixed(3)}ms legacy_total=${legacyTotal.toFixed(2)}ms ` +
    `indexed_p50=${optP50.toFixed(3)}ms indexed_p95=${optP95.toFixed(3)}ms indexed_p99=${optP99.toFixed(3)}ms indexed_total=${optTotal.toFixed(2)}ms ` +
    `speedup_p95=${(legacyP95 / Math.max(0.001, optP95)).toFixed(1)}x ` +
    `legacy_heap_delta_kb=${((legacyHeapEnd - legacyHeapStart) / 1024).toFixed(1)} legacy_gc_sweeps=${legacyGcSweeps} ` +
    `indexed_heap_delta_kb=${((optHeapEnd - optHeapStart) / 1024).toFixed(1)} indexed_gc_sweeps=${optGcSweeps} ` +
    `index_overhead_kb=${indexOverheadKb.toFixed(1)} heap_limit_mb=${(v8.getHeapStatistics().heap_size_limit / (1024 * 1024)).toFixed(0)}`,
  );

  // 4. End-to-end OrderbookHeatmapOverlay pan across 24 chunks (24,000 bars) keeping 12 chunks (12,000 bars)
  await withSettings(() => ({
    mode: "single",
    unit: "usd",
    bucketStep: 25,
    single: { usd: 100, btc: 1 },
    aggregated: { usd: 100, btc: 1 },
  }), async () => {
    const TOTAL_CHUNKS = 24;
    const simulatedTime = (TOTAL_CHUNKS + 2) * CHUNK_SPAN;
    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => {
        const bars = [];
        for (let t = req.from; t <= req.to; t += MINUTE) {
          bars.push({ t, cells: [[100, 200, 0]] });
        }
        return { bars, complete: true };
      },
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => simulatedTime,
    });
    try {
      const series = {
        length: TOTAL_CHUNKS * BARS_PER_CHUNK,
        config: { intervalMs: MINUTE },
        timeOfIndex: (i) => i * MINUTE,
      };
      const view = makeView(400);
      const ctx = makeRecordingCtx();
      const tStart = performance.now();
      const heapStart = process.memoryUsage().heapUsed;
      for (let c = 0; c < TOTAL_CHUNKS; c++) {
        const fromIdx = c * BARS_PER_CHUNK;
        overlay.draw(ctx, view, series, [fromIdx, fromIdx + BARS_PER_CHUNK - 1]);
        await new Promise((r) => setTimeout(r, 4));
      }
      await new Promise((r) => setTimeout(r, 40));
      const elapsedMs = performance.now() - tStart;
      const heapDeltaKb = (process.memoryUsage().heapUsed - heapStart) / 1024;
      assert.ok(overlay.cachedChunksCount() <= 12);
      assert.equal(overlay.cachedBarsCount(), overlay.cachedChunksCount() * BARS_PER_CHUNK);
      console.log(
        `#452 overlay-pan [node=${process.version}] totalChunks=${TOTAL_CHUNKS} retainedChunks=${overlay.cachedChunksCount()} ` +
        `retainedBars=${overlay.cachedBarsCount()} elapsed=${elapsedMs.toFixed(2)}ms heapDeltaKB=${heapDeltaKb.toFixed(1)}`,
      );
    } finally {
      overlay.dispose();
    }
  });
});
