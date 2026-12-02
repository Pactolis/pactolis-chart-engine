import test from "node:test";
import assert from "node:assert/strict";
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
