import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { heatmapChunkEnd, heatmapTierFor } from "../dist/features/orderbook/heatmapModel.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MINUTE_MS = 60_000;

async function withHeatmapSettings(run) {
  let prevSource = null;
  try {
    prevSource = orderbookHeatmapSettingsSource();
  } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single",
      unit: "usd",
      bucketStep: 25,
      opacity: 0.85,
      scaleMode: "fixed",
      fixedCeiling: { usd: 10_000_000, btc: 100 },
      single: { usd: 1_000, btc: 0.01 },
      aggregated: { usd: 1_000, btc: 0.01 },
    }),
    onChange: () => () => {},
  });
  try {
    return await run();
  } finally {
    if (prevSource) configureOrderbookHeatmapSettingsSource(prevSource);
  }
}

function makeMockCanvasHarness(pxW = 2000, pxH = 1000, enableImageData = true) {
  let offFillRects = 0;
  let mainFillRects = 0;
  let putImageDataCalls = 0;
  let lastImageData = null;

  const makeImageData = enableImageData
    ? (w, h) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      })
    : undefined;

  const offCtx = {
    fillStyle: "",
    canvas: { width: pxW, height: pxH },
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    setTransform() {},
    clearRect() {},
    ...(enableImageData ? { createImageData: makeImageData } : {}),
    putImageData(imgData) {
      putImageDataCalls++;
      lastImageData = imgData;
    },
    fillRect() {
      offFillRects++;
    },
  };
  const offCanvas = { width: 0, height: 0, getContext: () => offCtx };
  const ctx = {
    canvas: { width: pxW, height: pxH, ownerDocument: { createElement: () => offCanvas } },
    fillStyle: "",
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    getTransform: () => ({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }),
    setTransform() {},
    drawImage() {},
    ...(enableImageData ? { createImageData: makeImageData } : {}),
    putImageData(imgData) {
      putImageDataCalls++;
      lastImageData = imgData;
    },
    fillRect() {
      mainFillRects++;
    },
  };
  return {
    ctx,
    stats: () => ({ offFillRects, mainFillRects, putImageDataCalls, lastImageData }),
    reset: () => {
      offFillRects = 0;
      mainFillRects = 0;
      putImageDataCalls = 0;
      lastImageData = null;
    },
  };
}

function makeSeries(barCount) {
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 25 });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: i * MINUTE_MS,
      open: 50_000,
      high: 50_500,
      low: 49_500,
      close: 50_100,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

test("#453: CPU heatmap caches enforce hard bar/cell limits via bounded LOD compaction even when all 15k+ bars are visible, and release on switch/dispose", async () => {
  await withHeatmapSettings(async () => {
    const totalBars = 15_050;
    let market = "BINANCE_FUTURES:solusdt";
    const series = makeSeries(totalBars);
    const view = new View();
    view.area = { left: 0, top: 0, width: 1000, height: 500 };
    view.colWidth = 1000 / totalBars;
    view.priceTop = 51_000;
    view.pricePerPx = 5;
    view.pixelRatio = 2;

    const overlays = [];
    try {
      const overlay = new OrderbookHeatmapOverlay({
        invalidate: () => {},
        getMarket: () => market,
        now: () => (totalBars - 1) * MINUTE_MS,
      });
      overlays.push(overlay);

      const harness = makeMockCanvasHarness();
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);

      for (let i = 0; i < totalBars; i++) {
        overlay.ingestWorkerHeatmapTail({
          bars: [
            {
              t: i * MINUTE_MS,
              cells: [
                [50_000, i === totalBars - 1 ? 9_000_000 : 100_000 + (i % 10) * 1000, 0],
                [50_025, 250_000, 0],
              ],
            },
          ],
        });
      }

      const telemetry = overlay.getMemoryBudgetTelemetry();
      assert.ok(telemetry.storedBars > 0, "compacted cache must retain visible bars after LOD compaction");
      assert.ok(telemetry.hardMaxBars <= 12_000, "hardMaxBars must bound total stored bars");
      assert.ok(
        telemetry.storedBars <= telemetry.hardMaxBars,
        `visible-bar protection must not leak past hardMaxBars (${telemetry.storedBars} <= ${telemetry.hardMaxBars})`,
      );
      assert.ok(
        telemetry.storedCells <= telemetry.hardMaxCells,
        `visible-bar protection must not leak past hardMaxCells (${telemetry.storedCells} <= ${telemetry.hardMaxCells})`,
      );
      assert.equal(telemetry.lodActive, true, "LOD compaction must activate when visible span exceeds hard limit");
      assert.equal(telemetry.coverageDegraded, true, "lossy LOD compaction must report coverageDegraded cleanly");
      assert.ok(telemetry.hardLodCompactions > 0, "hardLodCompactions telemetry counter must increment");

      market = "BINANCE_FUTURES:dogeusdt";
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      const afterSwitch = overlay.getMemoryBudgetTelemetry();
      assert.equal(afterSwitch.storedBars, 0, "market switch must clear prior market bars");
      assert.equal(afterSwitch.storedCells, 0, "market switch must clear prior market cells");
    } finally {
      for (const o of overlays) o.dispose();
    }

    const afterDispose = overlays[0].getMemoryBudgetTelemetry();
    assert.equal(afterDispose.storedBars, 0);
    assert.equal(afterDispose.storedCells, 0);
  });
});

test("#453: zoom-out -> LOD -> zoom-in -> same range returns at full resolution and clears lodActive/coverageDegraded", async () => {
  await withHeatmapSettings(async () => {
    const totalBars = 15_000; // 15 chunks x 1000 bars
    const series = makeSeries(totalBars);
    const fullBarsByTime = new Map();
    for (let i = 0; i < totalBars; i++) {
      const t = i * MINUTE_MS;
      fullBarsByTime.set(t, {
        t,
        cells: [[50_000, 100_000 + i * 50, 0]],
      });
    }

    const fetchCalls = [];
    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => {
        fetchCalls.push({ from: req.from, to: req.to });
        const bars = [];
        for (let t = req.from; t <= req.to; t += MINUTE_MS) {
          const b = fullBarsByTime.get(t);
          if (b) bars.push(b);
        }
        return {
          schemaVersion: 1,
          generatedAt: totalBars * MINUTE_MS,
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
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => (totalBars + 100) * MINUTE_MS,
    });

    const statuses = [];
    const unsub = overlay.subscribeStatus((s) => statuses.push(s));

    try {
      const harness = makeMockCanvasHarness(2000, 1000, true);
      const zoomOutView = new View();
      zoomOutView.area = { left: 0, top: 0, width: 1000, height: 500 };
      zoomOutView.colWidth = 1000 / totalBars;
      zoomOutView.priceTop = 51_000;
      zoomOutView.pricePerPx = 5;
      zoomOutView.pixelRatio = 2;

      // Pump draws until all 15 chunks complete (MAX_PARALLEL_CHUNKS = 2)
      for (let round = 0; round < 16; round++) {
        overlay.draw(harness.ctx, zoomOutView, series, [0, totalBars - 1]);
        await new Promise((r) => setTimeout(r, 5));
      }

      const lodTelemetry = overlay.getMemoryBudgetTelemetry();
      assert.equal(lodTelemetry.lodActive, true, "zoom-out past 12k bars must activate LOD compaction");
      assert.equal(lodTelemetry.coverageDegraded, true, "zoom-out LOD must mark coverageDegraded");
      assert.ok(lodTelemetry.storedBars <= lodTelemetry.hardMaxBars, "storedBars must stay within hardMaxBars");
      assert.equal(overlay.getStatus().coverageDegraded, true, "getStatus must expose coverageDegraded while LOD active");
      assert.equal(overlay.getStatus().lodActive, true, "getStatus must expose lodActive while LOD active");
      assert.ok(statuses.some((s) => s.coverageDegraded === true), "subscribeStatus must emit coverageDegraded");

      // Extra draw while still zoomed out must NOT refetch in an infinite loop
      const fetchesAfterZoomOut = fetchCalls.length;
      overlay.draw(harness.ctx, zoomOutView, series, [0, totalBars - 1]);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(fetchCalls.length, fetchesAfterZoomOut, "staying zoomed out must not loop stale chunk refetches");

      // Zoom in to [5000..6999] (chunks 5 and 6 = 2,000 bars <= hardMaxBars)
      const zoomInView = new View();
      zoomInView.area = { left: 0, top: 0, width: 1000, height: 500 };
      zoomInView.colWidth = 1000 / 2_000;
      zoomInView.priceTop = 51_000;
      zoomInView.pricePerPx = 5;
      zoomInView.pixelRatio = 2;

      for (let round = 0; round < 6; round++) {
        overlay.draw(harness.ctx, zoomInView, series, [5_000, 6_999]);
        await new Promise((r) => setTimeout(r, 5));
      }

      assert.ok(
        fetchCalls.length > fetchesAfterZoomOut,
        "zooming back in after LOD must refetch stale chunks at full resolution",
      );
      for (let i = 5_000; i <= 6_999; i++) {
        const t = i * MINUTE_MS;
        const bar = overlay.bars.get(t);
        assert.ok(bar, `bar ${i} must be restored after zoom-in`);
        assert.equal(
          bar.cells[0][1],
          100_000 + i * 50,
          `bar ${i} must have exact full-resolution value after zoom-in`,
        );
      }

      const restoredTelemetry = overlay.getMemoryBudgetTelemetry();
      assert.equal(restoredTelemetry.lodActive, false, "lodActive must clear once full resolution is restored under budget");
      assert.equal(restoredTelemetry.coverageDegraded, false, "coverageDegraded must clear once full resolution is restored");
      assert.ok(!overlay.getStatus().coverageDegraded, "getStatus must clear coverageDegraded after restoration");
    } finally {
      unsub();
      overlay.dispose();
    }
  });
});

test("#453: hard chunk eviction uses inclusive <= chunkEnd bound so last bar of evicted chunk never leaks", async () => {
  await withHeatmapSettings(async () => {
    const tier = heatmapTierFor(MINUTE_MS);
    const totalBars = 13_000; // 13 chunks
    const series = makeSeries(totalBars);
    let nowMs = (totalBars + 100) * MINUTE_MS;
    const overlay = new OrderbookHeatmapOverlay({
      hardMaxCachedChunks: 12,
      fetch: async (req) => {
        nowMs += 1_000;
        const chunkEnd = heatmapChunkEnd(req.from, tier);
        return {
          schemaVersion: 1,
          generatedAt: totalBars * MINUTE_MS,
          base: "BTC",
          source: req.source,
          resolution: req.resolution,
          bucketStep: req.bucketStep,
          from: req.from,
          to: req.to,
          bars: [
            { t: req.from, cells: [[50_000, 100_000, 0]] },
            { t: chunkEnd, cells: [[50_000, 200_000, 0]] },
          ],
        };
      },
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => nowMs,
    });

    try {
      const harness = makeMockCanvasHarness(2000, 1000, true);
      const view = new View();
      view.area = { left: 0, top: 0, width: 1000, height: 500 };
      view.colWidth = 1000 / totalBars; // All 13 chunks visible -> bypasses soft eviction, triggers hard chunk eviction (> 12)
      view.priceTop = 51_000;
      view.pricePerPx = 5;
      view.pixelRatio = 2;

      // First load chunks 0..11 cleanly (12 chunks <= hardMaxCachedChunks)
      for (let round = 0; round < 8; round++) {
        overlay.draw(harness.ctx, view, series, [0, 11_999]);
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(overlay.getMemoryBudgetTelemetry().storedChunks, 12);

      // Now expose chunk 12 (13th chunk -> hard chunk eviction evicts oldest chunk 0)
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      await new Promise((r) => setTimeout(r, 15));

      const telemetry = overlay.getMemoryBudgetTelemetry();
      assert.ok(telemetry.storedChunks <= 12, `hardMaxCachedChunks (12) must bound chunks (got ${telemetry.storedChunks})`);
      const chunk0End = heatmapChunkEnd(0, tier);
      assert.equal(overlay.bars.has(0), false, "evicted chunk 0 start bar must be deleted");
      assert.equal(
        overlay.bars.has(chunk0End),
        false,
        `evicted chunk 0 inclusive end bar (${chunk0End}) must NOT leak`,
      );
      assert.equal(overlay.getStatus().coverageDegraded, true, "hard chunk eviction must report coverageDegraded");
    } finally {
      overlay.dispose();
    }
  });
});

test("#453: non-silent coverageDegraded + top-usd-per-bar cell trimming policy emits via subscribeStatus and telemetry", async () => {
  await withHeatmapSettings(async () => {
    const overlay = new OrderbookHeatmapOverlay({
      hardMaxBars: 100,
      hardMaxCells: 500,
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => 60 * MINUTE_MS,
    });
    const statusEvents = [];
    const unsub = overlay.subscribeStatus((s) => statusEvents.push(s));
    try {
      const bars = [];
      for (let i = 0; i < 50; i++) {
        const cells = [];
        for (let c = 0; c < 20; c++) {
          cells.push([50_000 + c * 25, (c + 1) * 10_000, 0]);
        }
        bars.push({ t: i * MINUTE_MS, cells });
      }
      overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bars });

      const telemetry = overlay.getMemoryBudgetTelemetry();
      assert.ok(telemetry.storedCells <= 500, `storedCells (${telemetry.storedCells}) must be <= 500`);
      assert.equal(telemetry.cellsTrimmed, true, "cellsTrimmed flag must be set");
      assert.equal(telemetry.cellTrimPolicy, "top-usd-per-bar", "cell trimming policy name must be explicit");
      assert.equal(telemetry.cellTrimMaxPerBar, 10, "cellTrimMaxPerBar must equal floor(500 / 50)");
      assert.equal(overlay.getStatus().coverageDegraded, true, "getStatus must emit coverageDegraded=true");
      assert.equal(overlay.getStatus().cellsTrimmed, true, "getStatus must emit cellsTrimmed=true");
      assert.ok(
        statusEvents.some((s) => s.coverageDegraded === true && s.cellsTrimmed === true),
        "subscribeStatus must receive non-silent coverageDegraded + cellsTrimmed notification",
      );

      // Verify top-10 highest-USD cells were retained on bar 0
      const bar0 = overlay.bars.get(0);
      assert.equal(bar0.cells.length, 10);
      assert.equal(bar0.cells[0][0], 50_000 + 10 * 25, "lowest retained cell must be rank 10 (top-USD policy)");
      assert.equal(bar0.cells[9][0], 50_000 + 19 * 25, "highest retained cell must be rank 19");
    } finally {
      unsub();
      overlay.dispose();
    }
  });
});

test("#453: 8-panel concurrent stress + market switch + dispose leaks zero timers and drops memory to zero", async () => {
  await withHeatmapSettings(async () => {
    const activeIntervals = new Set();
    const activeTimeouts = new Set();
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    globalThis.setInterval = (...args) => {
      const id = origSetInterval(...args);
      activeIntervals.add(id);
      return id;
    };
    globalThis.clearInterval = (id) => {
      activeIntervals.delete(id);
      return origClearInterval(id);
    };
    globalThis.setTimeout = (...args) => {
      const id = origSetTimeout(...args);
      activeTimeouts.add(id);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      activeTimeouts.delete(id);
      return origClearTimeout(id);
    };

    const markets = [
      "BINANCE_FUTURES:btcusdt",
      "BINANCE_FUTURES:ethusdt",
      "BINANCE_FUTURES:solusdt",
      "BINANCE_FUTURES:xrpusdt",
      "BINANCE_FUTURES:bnbusdt",
      "BINANCE_FUTURES:adausdt",
      "BINANCE_FUTURES:avaxusdt",
      "BINANCE_FUTURES:dogeusdt",
    ];
    const overlays = [];
    let peakBarsSum = 0;
    let peakCellsSum = 0;
    let peakBytesSum = 0;
    try {
      const series = makeSeries(3_000);
      const view = new View();
      view.area = { left: 0, top: 0, width: 1000, height: 500 };
      view.colWidth = 1000 / 3_000;
      view.priceTop = 51_000;
      view.pricePerPx = 5;
      view.pixelRatio = 2;

      for (let p = 0; p < 8; p++) {
        let currentMarket = markets[p];
        const overlay = new OrderbookHeatmapOverlay({
          hardMaxBars: 2_000,
          hardMaxCells: 20_000,
          invalidate: () => {},
          getMarket: () => currentMarket,
          now: () => 3_000 * MINUTE_MS,
        });
        overlays.push({ overlay, setMarket: (m) => { currentMarket = m; } });
        const harness = makeMockCanvasHarness(1000, 500, true);
        overlay.draw(harness.ctx, view, series, [0, 2_999]);

        const batch = Array.from({ length: 2_500 }, (_, i) => ({
          t: i * MINUTE_MS,
          cells: Array.from({ length: 12 }, (__, c) => [50_000 + c * 25, 100_000 + c * 5_000, 0]),
        }));
        overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bars: batch });
        const t = overlay.getMemoryBudgetTelemetry();
        peakBarsSum += t.peakBars;
        peakCellsSum += t.peakCells;
        peakBytesSum += t.peakEstimatedBytes;
        assert.ok(t.storedBars <= 2_000);
        assert.ok(t.storedCells <= 20_000);
      }

      // Market switch on 4 panels
      for (let p = 0; p < 4; p++) {
        overlays[p].setMarket(`BINANCE_FUTURES:link${p}usdt`);
        const harness = makeMockCanvasHarness(1000, 500, true);
        overlays[p].overlay.draw(harness.ctx, view, series, [0, 2_999]);
        const afterSwitch = overlays[p].overlay.getMemoryBudgetTelemetry();
        assert.equal(afterSwitch.storedBars, 0);
        assert.equal(afterSwitch.storedCells, 0);
      }

      for (const entry of overlays) {
        entry.overlay.dispose();
        const afterDispose = entry.overlay.getMemoryBudgetTelemetry();
        assert.equal(afterDispose.storedBars, 0);
        assert.equal(afterDispose.storedCells, 0);
        assert.equal(afterDispose.estimatedBytes, 0);
      }

      const leakedIntervals = activeIntervals.size;
      const leakedTimeouts = activeTimeouts.size;
      console.log(
        `#453 Stress (8 panels + switch + dispose): peakBarsSum=${peakBarsSum}, peakCellsSum=${peakCellsSum}, peakEstimatedBytesSum=${peakBytesSum}, leakedIntervals=${leakedIntervals}, leakedTimeouts=${leakedTimeouts}`,
      );
      assert.equal(leakedIntervals, 0, "dispose must clear all setInterval timers");
      assert.equal(leakedTimeouts, 0, "dispose must clear all setTimeout timers");
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});
