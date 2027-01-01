import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import {
  DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
  computeRelativeHeatmapBucketStep,
} from "../dist/core/orderbookHeatmap/settings.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import {
  hasOrderbookHeatmapHistoryForMarket,
  sanitizeHeatmapHistoryBars,
  takeDueDeferredBars,
  trimDeferredReplayBars,
} from "../dist/features/orderbook/heatmapHistoryPolicy.js";
import { lastHeatmapSubBar } from "../dist/features/orderbook/heatmapModel.js";

const MINUTE = 60_000;
// Aligned to 1m chunk (1000m), 5m, and 15m bar boundaries (lcm = 3000m).
const BASE_TIME = 1_700_000_000_000 - (1_700_000_000_000 % (3000 * MINUTE));
const BTC_MARKET = "BINANCE_FUTURES:btcusdt";
const CUSTOM_MARKET = "BINANCE_FUTURES:ethusdt";
const LOW_MARKET = "BINANCE_FUTURES:xrpusdt";

const SETTINGS = {
  ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
  mode: "single",
  unit: "usd",
  bucketStep: 10,
  single: { usd: 1, btc: 1 },
  aggregated: { usd: 1, btc: 1 },
};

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

function makeSeries(barCount = 10, startTime = BASE_TIME, intervalMs = MINUTE, price = 2000, priceStep = 1) {
  const series = new FootprintSeries({ intervalMs, priceStep });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: startTime + i * intervalMs,
      open: price,
      high: price * 1.02,
      low: price * 0.98,
      close: price,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makeView(minPrice = 1950, maxPrice = 2050) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 400, height: 200 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.fitPriceRange(minPrice, maxPrice);
  return view;
}

function makeCtx() {
  return {
    canvas: { width: 400, height: 200 },
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "",
    textBaseline: "",
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect() {},
    strokeRect() {},
    fillText() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

test("hasOrderbookHeatmapHistoryForMarket falls back to BTCUSDT when omitted and honors predicate", () => {
  assert.equal(hasOrderbookHeatmapHistoryForMarket(BTC_MARKET), true);
  assert.equal(hasOrderbookHeatmapHistoryForMarket(CUSTOM_MARKET), false);
  assert.equal(hasOrderbookHeatmapHistoryForMarket(null), false);

  const onlyEth = (market) => market.toLowerCase().endsWith(":ethusdt");
  assert.equal(hasOrderbookHeatmapHistoryForMarket(CUSTOM_MARKET, onlyEth), true);
  assert.equal(hasOrderbookHeatmapHistoryForMarket(BTC_MARKET, onlyEth), false);
});

test("custom market with hasOrderbookHeatmapHistory=true fetches via fetchOrderbookHeatmap and preserves gaps", async () => {
  const requests = [];
  const series = makeSeries(5);
  const view = makeView();
  const ctx = makeCtx();
  await withSettings(
    () => SETTINGS,
    async () => {
      const overlay = new OrderbookHeatmapOverlay({
        hasOrderbookHeatmapHistory: (market) => market === CUSTOM_MARKET,
        fetch: async (req) => {
          requests.push(req);
          return {
            schemaVersion: 1,
            generatedAt: BASE_TIME + 10 * MINUTE,
            base: "ETH",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: [
              { t: BASE_TIME, cells: [[2000, 100, 0]] },
              { t: BASE_TIME + 2 * MINUTE, cells: [[2000, 200, 0]] },
            ],
          };
        },
        invalidate: () => {},
        getMarket: () => CUSTOM_MARKET,
        now: () => BASE_TIME + 10 * MINUTE,
      });
      overlay.setCellRasterDisabledForTest(true);
      try {
        overlay.draw(ctx, view, series, [0, 4]);
        await flush();
        assert.equal(requests.length, 1);
        assert.equal(overlay.getStatus().sourceKind, undefined);
        assert.equal(overlay.cachedBarsCount(), 2);
        const tier1m = { name: "1m", periodMs: MINUTE };
        assert.equal(lastHeatmapSubBar(overlay.bars, BASE_TIME + MINUTE, BASE_TIME + 2 * MINUTE, tier1m), undefined);
      } finally {
        overlay.dispose();
      }
    },
  );
});

test("same-minute history and live tail replace rather than double-count", () => {
  const t0 = BASE_TIME;
  const t2 = BASE_TIME + 2 * MINUTE;
  const sanitized = sanitizeHeatmapHistoryBars(
    [
      { t: t0, cells: [[2000, 100, 50]] },
      { t: t0, cells: [[2000, 120, 60]] },
      { t: t2, cells: [[2000, 80, 20]] },
    ],
    false,
    null,
  );
  assert.equal(sanitized.allowed.length, 2);
  assert.equal(sanitized.deferred.length, 0);
  assert.deepEqual(sanitized.allowed.find((b) => b.t === t0)?.cells, [[2000, 120, 60]]);
  assert.equal(sanitized.allowed.some((b) => b.t === BASE_TIME + MINUTE), false);

  const deferred = new Map([
    [BASE_TIME + 1 * MINUTE, 1],
    [BASE_TIME + 2 * MINUTE, 2],
    [BASE_TIME + 3 * MINUTE, 3],
    [BASE_TIME + 4 * MINUTE, 4],
  ]);
  trimDeferredReplayBars(deferred, 2);
  assert.deepEqual([...deferred.keys()], [BASE_TIME + 1 * MINUTE, BASE_TIME + 2 * MINUTE]);
  assert.deepEqual(takeDueDeferredBars(deferred, BASE_TIME + 2 * MINUTE), [1]);
});

test("deferred replay bars rebucket to the updated step during progressive reveal and on replay exit", async () => {
  const price = 2;
  const priceStep = 0.001;
  let multiplier = 1;
  let replayActive = false;
  let replayTime = BASE_TIME + 10 * MINUTE;
  const listeners = new Set();
  const series = makeSeries(20, BASE_TIME, MINUTE, price, priceStep);
  const view = makeView(1.9, 2.1);
  const ctx = makeCtx();
  let prev = null;
  try { prev = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ ...SETTINGS, bucketStep: 0, bucketStepMultiplier: multiplier }),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const overlay = new OrderbookHeatmapOverlay({
    isReplayActive: () => replayActive,
    getReplayTime: () => (replayActive ? replayTime : null),
    invalidate: () => {},
    getMarket: () => LOW_MARKET,
    getIntervalMs: () => MINUTE,
    now: () => BASE_TIME + 25 * MINUTE,
  });
  overlay.setCellRasterDisabledForTest(true);
  try {
    // Seed 20 minutes of 40 levels each spaced by step1 (0.001).
    const step1 = computeRelativeHeatmapBucketStep({ lastPrice: price, priceStep, multiplier: 1 });
    const step4 = computeRelativeHeatmapBucketStep({ lastPrice: price, priceStep, multiplier: 4 });
    assert.ok(step4 > step1);
    const ratio = Math.round(step4 / step1);
    const levelsPerBar = 40;
    const rawCells = Array.from({ length: levelsPerBar }, (_, k) => [
      Number((price + k * step1).toFixed(6)),
      100,
      0,
    ]);
    overlay.draw(ctx, view, series, [0, 19]);
    overlay.applyLiveTailBars(
      Array.from({ length: 20 }, (_, m) => ({ t: BASE_TIME + m * MINUTE, cells: rawCells })),
      LOW_MARKET,
    );
    assert.equal(overlay.bars.get(BASE_TIME + 15 * MINUTE)?.cells.length, levelsPerBar);

    // Enter replay at minute 10 so minutes 10..19 are deferred.
    replayActive = true;
    replayTime = BASE_TIME + 10 * MINUTE;
    overlay.syncReplayState();
    assert.equal(overlay.cachedBarsCount(), 10);

    // Change multiplier 1 -> 4 while replay is active.
    multiplier = 4;
    for (const listener of listeners) listener();

    // Progressive reveal to minute 14: minute 13 must already be rebucketed to step4.
    replayTime = BASE_TIME + 14 * MINUTE;
    overlay.syncReplayState();
    const min13 = overlay.bars.get(BASE_TIME + 13 * MINUTE);
    assert.ok(min13);
    assert.equal(min13.cells.length, Math.ceil(levelsPerBar / ratio));

    // Exit replay: minute 15 (still deferred until exit) must also be rebucketed to step4.
    replayActive = false;
    overlay.syncReplayState();
    const min15 = overlay.bars.get(BASE_TIME + 15 * MINUTE);
    assert.ok(min15);
    assert.equal(min15.cells.length, Math.ceil(levelsPerBar / ratio));
  } finally {
    overlay.dispose();
    if (prev) configureOrderbookHeatmapSettingsSource(prev);
  }
});

test("review #1: advancing replay 100 steps on 1m BTC issues <= 2 requests, reveals progressively, and re-hides on rewind", async () => {
  const requests = [];
  const allBars = Array.from({ length: 120 }, (_, i) => ({
    t: BASE_TIME + i * MINUTE,
    cells: [[84_000, 1000 + i, 0]],
  }));
  const series = makeSeries(120, BASE_TIME, MINUTE, 84_000, 25);
  const view = makeView(83_000, 85_000);
  const ctx = makeCtx();
  let replayTime = BASE_TIME + 5 * MINUTE;
  await withSettings(
    () => ({ ...SETTINGS, bucketStep: 25 }),
    async () => {
      const overlay = new OrderbookHeatmapOverlay({
        isReplayActive: () => true,
        getReplayTime: () => replayTime,
        fetch: async (req) => {
          requests.push(req);
          return {
            schemaVersion: 1,
            generatedAt: BASE_TIME + 200 * MINUTE,
            base: "BTC",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: allBars,
          };
        },
        invalidate: () => {},
        getMarket: () => BTC_MARKET,
        now: () => BASE_TIME + 200 * MINUTE,
      });
      overlay.setCellRasterDisabledForTest(true);
      try {
        overlay.draw(ctx, view, series, [0, 119]);
        await flush();
        assert.equal(requests.length, 1);
        assert.equal(overlay.cachedBarsCount(), 5);
        for (let step = 6; step <= 105; step++) {
          replayTime = BASE_TIME + step * MINUTE;
          overlay.draw(ctx, view, series, [0, 119]);
          assert.equal(overlay.cachedBarsCount(), step);
          assert.equal(Math.max(...overlay.bars.keys()), BASE_TIME + (step - 1) * MINUTE);
        }
        assert.ok(requests.length <= 2);

        replayTime = BASE_TIME + 12 * MINUTE;
        overlay.draw(ctx, view, series, [0, 119]);
        assert.equal(overlay.cachedBarsCount(), 12);
        assert.equal(Math.max(...overlay.bars.keys()), BASE_TIME + 11 * MINUTE);
      } finally {
        overlay.dispose();
      }
    },
  );
});

test("review #3: chunk starting at minute 8 is not marked empty when replay starts at minute 5", async () => {
  const requests = [];
  const bars = Array.from({ length: 12 }, (_, i) => ({
    t: BASE_TIME + (8 + i) * MINUTE,
    cells: [[84_000, 500 + i, 0]],
  }));
  const series = makeSeries(25, BASE_TIME, MINUTE, 84_000, 25);
  const view = makeView(83_000, 85_000);
  const ctx = makeCtx();
  let replayTime = BASE_TIME + 5 * MINUTE;
  await withSettings(
    () => ({ ...SETTINGS, bucketStep: 25 }),
    async () => {
      const overlay = new OrderbookHeatmapOverlay({
        isReplayActive: () => true,
        getReplayTime: () => replayTime,
        fetch: async (req) => {
          requests.push(req);
          return {
            schemaVersion: 1,
            generatedAt: BASE_TIME + 60 * MINUTE,
            base: "BTC",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars,
          };
        },
        invalidate: () => {},
        getMarket: () => BTC_MARKET,
        now: () => BASE_TIME + 60 * MINUTE,
      });
      overlay.setCellRasterDisabledForTest(true);
      try {
        overlay.draw(ctx, view, series, [0, 24]);
        await flush();
        assert.equal(requests.length, 1);
        assert.equal(overlay.cachedBarsCount(), 0);
        for (let m = 6; m <= 19; m++) {
          replayTime = BASE_TIME + m * MINUTE;
          overlay.draw(ctx, view, series, [0, 24]);
        }
        assert.equal(overlay.cachedBarsCount(), 11);
        assert.equal(Math.min(...overlay.bars.keys()), BASE_TIME + 8 * MINUTE);
        assert.equal(Math.max(...overlay.bars.keys()), BASE_TIME + 18 * MINUTE);
      } finally {
        overlay.dispose();
      }
    },
  );
});

test("review #4: auto bucketStep (0) on low-priced history market resolves positive relative step", async () => {
  const requests = [];
  const price = 2;
  const priceStep = 0.001;
  const expectedStep = computeRelativeHeatmapBucketStep({ lastPrice: price, priceStep, multiplier: 1 });
  const series = makeSeries(5, BASE_TIME, MINUTE, price, priceStep);
  const view = makeView(1.9, 2.1);
  const ctx = makeCtx();
  await withSettings(
    () => ({ ...SETTINGS, bucketStep: 0, bucketStepMultiplier: 1 }),
    async () => {
      const overlay = new OrderbookHeatmapOverlay({
        hasOrderbookHeatmapHistory: (market) => market === LOW_MARKET,
        fetch: async (req) => {
          requests.push(req);
          return {
            schemaVersion: 1,
            generatedAt: BASE_TIME + 10 * MINUTE,
            base: "XRP",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: [],
          };
        },
        invalidate: () => {},
        getMarket: () => LOW_MARKET,
        now: () => BASE_TIME + 10 * MINUTE,
      });
      overlay.setCellRasterDisabledForTest(true);
      try {
        overlay.draw(ctx, view, series, [0, 4]);
        await flush();
        assert.equal(requests.length, 1);
        assert.ok(requests[0].bucketStep > 0);
        assert.equal(requests[0].bucketStep, expectedStep);
      } finally {
        overlay.dispose();
      }
    },
  );
});

test("review #5: 5m/15m live tail works on custom history market and hover handles step=0.001", async () => {
  for (const tfMin of [5, 15]) {
    const intervalMs = tfMin * MINUTE;
    const series = makeSeries(5, BASE_TIME, intervalMs, 2000, 1);
    const view = makeView();
    const ctx = makeCtx();
    await withSettings(
      () => SETTINGS,
      async () => {
        const overlay = new OrderbookHeatmapOverlay({
          hasOrderbookHeatmapHistory: (market) => market === CUSTOM_MARKET,
          fetch: async (req) => ({
            schemaVersion: 1,
            generatedAt: BASE_TIME + 10 * intervalMs,
            base: "ETH",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: [],
          }),
          invalidate: () => {},
          getMarket: () => CUSTOM_MARKET,
          getIntervalMs: () => intervalMs,
          now: () => BASE_TIME + 10 * intervalMs,
        });
        overlay.setCellRasterDisabledForTest(true);
        try {
          overlay.draw(ctx, view, series, [0, 4]);
          await flush();
          const liveTs = BASE_TIME + 4 * intervalMs;
          overlay.applyLiveTailBars([{ t: liveTs, cells: [[2000, 100, 50]] }], CUSTOM_MARKET);
          overlay.applyLiveTailBars([{ t: liveTs, cells: [[2000, 140, 60]] }], CUSTOM_MARKET);
          assert.equal(overlay.cachedBarsCount(), 1);
          assert.deepEqual(overlay.bars.get(liveTs)?.cells, [[2000, 140, 60]]);
        } finally {
          overlay.dispose();
        }
      },
    );
  }

  const hoverRequests = [];
  const lowSeries = makeSeries(5, BASE_TIME, MINUTE, 2, 0.001);
  const lowView = makeView(1.99, 2.01);
  const ctx = makeCtx();
  await withSettings(
    () => ({ ...SETTINGS, bucketStep: 0.001 }),
    async () => {
      const overlay = new OrderbookHeatmapOverlay({
        hasOrderbookHeatmapHistory: (market) => market === LOW_MARKET,
        fetch: async (req) => {
          hoverRequests.push(req);
          return {
            schemaVersion: 1,
            generatedAt: BASE_TIME + 10 * MINUTE,
            base: "XRP",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: [],
          };
        },
        invalidate: () => {},
        getMarket: () => LOW_MARKET,
        now: () => BASE_TIME + 10 * MINUTE,
      });
      overlay.setCellRasterDisabledForTest(true);
      try {
        overlay.drawHover(ctx, lowView, lowSeries, { x: 50, y: 100, visible: true });
        await new Promise((resolve) => setTimeout(resolve, 160));
        const hoverReq = hoverRequests.find((r) => r.priceFrom !== undefined && r.priceTo !== undefined);
        assert.ok(hoverReq);
        assert.ok(hoverReq.priceTo >= hoverReq.priceFrom);
        assert.equal(hoverReq.bucketStep, 0.001);
      } finally {
        overlay.dispose();
      }
    },
  );
});
