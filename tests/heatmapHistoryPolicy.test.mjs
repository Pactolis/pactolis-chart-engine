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
  clipHeatmapRequestToReplay,
  hasOrderbookHeatmapHistoryForMarket,
  sanitizeHeatmapHistoryBars,
} from "../dist/features/orderbook/heatmapHistoryPolicy.js";
import { lastHeatmapSubBar } from "../dist/features/orderbook/heatmapModel.js";

const MINUTE = 60_000;
const BASE_TIME = 1_700_000_000_000 - (1_700_000_000_000 % (1000 * MINUTE));
const CUSTOM_MARKET = "BINANCE_FUTURES:ethusdt";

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

function makeSeries(barCount = 10, startTime = BASE_TIME) {
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: startTime + i * MINUTE,
      open: 2000,
      high: 2050,
      low: 1950,
      close: 2010,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makeView() {
  const view = new View();
  view.area = { left: 0, top: 0, width: 400, height: 200 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.fitPriceRange(1950, 2050);
  return view;
}

function makeCtx() {
  const ctx = {
    canvas: { width: 400, height: 200 },
    fillStyle: "",
    strokeStyle: "",
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect() {},
    strokeRect() {},
  };
  return ctx;
}

test("hasOrderbookHeatmapHistoryForMarket falls back to BTCUSDT when omitted and honors predicate", () => {
  assert.equal(hasOrderbookHeatmapHistoryForMarket("BINANCE_FUTURES:btcusdt"), true);
  assert.equal(hasOrderbookHeatmapHistoryForMarket(CUSTOM_MARKET), false);
  assert.equal(hasOrderbookHeatmapHistoryForMarket(null), false);

  const onlyEth = (market) => market.toLowerCase().endsWith(":ethusdt");
  assert.equal(hasOrderbookHeatmapHistoryForMarket(CUSTOM_MARKET, onlyEth), true);
  assert.equal(hasOrderbookHeatmapHistoryForMarket("BINANCE_FUTURES:btcusdt", onlyEth), false);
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
          // Minute 1 intentionally omitted (gap): must stay absent/empty, not zero-filled.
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
        await new Promise((resolve) => setTimeout(resolve, 10));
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
  const minute0 = sanitized.allowed.find((b) => b.t === t0);
  assert.deepEqual(minute0?.cells, [[2000, 120, 60]]);
  assert.equal(sanitized.allowed.some((b) => b.t === BASE_TIME + MINUTE), false);
});

test("replay mode clips fetch request bounds and defers future bars", async () => {
  const replayTime = BASE_TIME + 4 * MINUTE;
  const clipped = clipHeatmapRequestToReplay(BASE_TIME, BASE_TIME + 999 * MINUTE, true, replayTime, BASE_TIME + 100 * MINUTE);
  assert.deepEqual(clipped, { from: BASE_TIME, to: replayTime - 1 });
  assert.equal(
    clipHeatmapRequestToReplay(replayTime + MINUTE, BASE_TIME + 999 * MINUTE, true, replayTime, BASE_TIME + 100 * MINUTE),
    null,
  );

  const sanitized = sanitizeHeatmapHistoryBars(
    [
      { t: BASE_TIME + 2 * MINUTE, cells: [[2000, 50, 0]] },
      { t: replayTime, cells: [[2000, 99, 0]] },
      { t: replayTime + MINUTE, cells: [[2000, 150, 0]] },
    ],
    true,
    replayTime,
  );
  assert.deepEqual(sanitized.allowed.map((b) => b.t), [BASE_TIME + 2 * MINUTE]);
  assert.deepEqual(sanitized.deferred.map((b) => b.t), [replayTime, replayTime + MINUTE]);

  const requests = [];
  const series = makeSeries(10);
  const view = makeView();
  const ctx = makeCtx();
  await withSettings(
    () => SETTINGS,
    async () => {
      const overlay = new OrderbookHeatmapOverlay({
        hasOrderbookHeatmapHistory: (market) => market === CUSTOM_MARKET,
        isReplayActive: () => true,
        getReplayTime: () => replayTime,
        fetch: async (req) => {
          requests.push(req);
          return {
            schemaVersion: 1,
            generatedAt: replayTime,
            base: "ETH",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: [
              { t: BASE_TIME + MINUTE, cells: [[2000, 10, 0]] },
              { t: replayTime + MINUTE, cells: [[2000, 999, 0]] },
            ],
          };
        },
        invalidate: () => {},
        getMarket: () => CUSTOM_MARKET,
        now: () => BASE_TIME + 100 * MINUTE,
      });
      overlay.setCellRasterDisabledForTest(true);
      try {
        overlay.draw(ctx, view, series, [0, 9]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(requests.length, 1);
        assert.ok(requests[0].to < replayTime);
        assert.equal(overlay.cachedBarsCount(), 1);
      } finally {
        overlay.dispose();
      }
    },
  );
});
