import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { getHeatmapPackedRgbaLut } from "../dist/features/orderbook/heatmapModel.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MINUTE_MS = 60_000;

async function withHeatmapSettings(run, fixedCeilingUsd = 10_000_000) {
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
      fixedCeiling: { usd: fixedCeilingUsd, btc: 100 },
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

function makeMockCanvasHarness(pxW = 400, pxH = 400, enableImageData = true, dpr = 2) {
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
    canvas: null,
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
  offCtx.canvas = offCanvas;
  const ctx = {
    canvas: { width: pxW, height: pxH, ownerDocument: { createElement: () => offCanvas } },
    fillStyle: "",
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    getTransform: () => ({ a: dpr, b: 0, c: 0, d: dpr, e: 0, f: 0 }),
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
    offCanvas,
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

function computeColumnMaxReference({
  bars,
  view,
  canvasW,
  canvasH,
  dpr,
  floor,
  ceiling,
  opacity,
  threshold = 1_000,
  palette = "pactolis",
  clipPxLeft = 0,
  clipPxTop = 0,
  clipPxRight = canvasW,
  clipPxBottom = canvasH,
}) {
  const refU32 = new Uint32Array(canvasW * canvasH);
  const packedLut = getHeatmapPackedRgbaLut(1, opacity, palette);
  const hasPositiveFloor = floor > 0;
  const effectiveCeiling = hasPositiveFloor ? Math.max(ceiling, floor * 2) : ceiling;
  const logSpan = hasPositiveFloor ? Math.log10(effectiveCeiling / floor) : 0;
  const log10_101 = Math.log10(101);
  const drawWidth = Math.max(1, view.colWidth);
  const step = 25;

  const colBuckets = new Map();
  for (let i = 0; i < bars.length; i++) {
    const x = view.xOfIndex(i);
    const px0 = x * dpr;
    const px1 = (x + drawWidth) * dpr;
    let ix0 = Math.round(px0);
    let ix1 = Math.round(px1);
    if (ix1 <= ix0 && px1 > px0) ix1 = ix0 + 1;
    if (ix0 < clipPxLeft) ix0 = clipPxLeft;
    if (ix1 > clipPxRight) ix1 = clipPxRight;
    if (ix1 <= ix0) continue;

    for (const [priceStart, bid, ask] of bars[i].cells) {
      const yTop = view.area.top + (view.priceTop - (priceStart + step)) / view.pricePerPx;
      const yBottom = view.area.top + (view.priceTop - priceStart) / view.pricePerPx;
      const cellHeight = Math.max(1, yBottom - yTop);
      const py0 = yTop * dpr;
      const py1 = (yTop + cellHeight) * dpr;
      let iy0 = Math.round(py0);
      let iy1 = Math.round(py1);
      if (iy1 <= iy0 && py1 > py0) iy1 = iy0 + 1;
      if (iy0 < clipPxTop) iy0 = clipPxTop;
      if (iy1 > clipPxBottom) iy1 = clipPxBottom;
      if (iy1 <= iy0) continue;

      const value = bid + ask;
      if (threshold > 0 && value < threshold) continue;
      let bucket = colBuckets.get(ix0);
      if (!bucket) {
        bucket = { pxEnd: ix1, ys: new Map() };
        colBuckets.set(ix0, bucket);
      } else if (ix1 > bucket.pxEnd) {
        bucket.pxEnd = ix1;
      }
      const prev = bucket.ys.get(iy0);
      if (!prev) {
        bucket.ys.set(iy0, { val: value, iy1 });
      } else {
        if (value > prev.val) prev.val = value;
        if (iy1 > prev.iy1) prev.iy1 = iy1;
      }
    }
  }

  for (const [ix0, bucket] of colBuckets) {
    for (const [iy0, entry] of bucket.ys) {
      let k = 0;
      if (entry.val > 0) {
        if (hasPositiveFloor) {
          if (logSpan > 0) {
            const ratio = Math.log10(entry.val / floor) / logSpan;
            k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
          }
        } else if (ceiling > 0) {
          const ratio = Math.log10(1 + (entry.val / ceiling) * 100) / log10_101;
          k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
        }
      }
      const srcPacked = packedLut[Math.round(k * 1000)];
      if (srcPacked === 0) continue;
      for (let py = iy0; py < entry.iy1; py++) {
        const rowOffset = py * canvasW;
        for (let px = ix0; px < bucket.pxEnd; px++) {
          refU32[rowOffset + px] = srcPacked;
        }
      }
    }
  }

  return new Uint8ClampedArray(refU32.buffer);
}

function measureRgbaDiff(bufA, bufB) {
  let maxDiff = 0;
  let sumDiff = 0;
  for (let i = 0; i < bufA.length; i++) {
    const d = Math.abs(bufA[i] - bufB[i]);
    if (d > maxDiff) maxDiff = d;
    sumDiff += d;
  }
  return { maxDiff, meanDiff: sumDiff / Math.max(1, bufA.length) };
}

test("#454: colWidth < 0.5 uses column-first bucket aggregation via ImageData with zero fillRect calls and exact column-max LUT parity", async () => {
  await withHeatmapSettings(async () => {
    const totalBars = 1_000;
    const series = makeSeries(totalBars);
    const view = new View();
    view.area = { left: 0, top: 0, width: 200, height: 200 };
    view.colWidth = 200 / totalBars; // 0.2 < 0.5
    view.priceTop = 50_200;
    view.pricePerPx = 2;
    view.pixelRatio = 2;

    const bars = Array.from({ length: totalBars }, (_, i) => ({
      t: i * MINUTE_MS,
      cells: [
        [50_000, 120_000 + (i % 7) * 250_000, 0],
        [50_025, 450_000 + (i % 5) * 400_000, 0],
      ],
    }));

    const fetchMock = async (req) => ({
      schemaVersion: 1,
      generatedAt: totalBars * MINUTE_MS,
      base: "BTC",
      source: req.source,
      resolution: req.resolution,
      bucketStep: req.bucketStep,
      from: req.from,
      to: req.to,
      bars,
    });

    const overlayImg = new OrderbookHeatmapOverlay({
      fetch: fetchMock,
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => totalBars * MINUTE_MS,
    });
    // CE #545: linear Canvas2D draws from the cell raster; this test covers the device-pixel raster that log axes and fallbacks still use.
    overlayImg.setCellRasterDisabledForTest(true);
    const overlayFillFallback = new OrderbookHeatmapOverlay({
      fetch: fetchMock,
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => totalBars * MINUTE_MS,
    });
    // CE #545: linear Canvas2D draws from the cell raster; this test covers the device-pixel raster that log axes and fallbacks still use.
    overlayFillFallback.setCellRasterDisabledForTest(true);

    try {
      const imageHarness = makeMockCanvasHarness(400, 400, true, 2);
      overlayImg.draw(imageHarness.ctx, view, series, [0, totalBars - 1]);
      await new Promise((r) => setTimeout(r, 25));
      imageHarness.reset();
      overlayImg.draw(imageHarness.ctx, view, series, [0, totalBars - 1]);

      const stats = imageHarness.stats();
      assert.equal(stats.offFillRects + stats.mainFillRects, 0, "colWidth < 0.5 ImageData path must emit zero fillRect calls");
      assert.ok(stats.putImageDataCalls >= 1, "colWidth < 0.5 must render via putImageData");
      assert.ok(stats.lastImageData, "putImageData must receive ImageData");
      assert.equal(overlayImg.getRasterDiagnostics().lastFillRectCalls, 0);
      assert.ok(overlayImg.getRasterDiagnostics().imageDataPaints >= 1);

      const expectedRgba = computeColumnMaxReference({
        bars,
        view,
        canvasW: 400,
        canvasH: 400,
        dpr: 2,
        floor: 1_000,
        ceiling: 10_000_000,
        opacity: 0.85,
      });
      const diff = measureRgbaDiff(stats.lastImageData.data, expectedRgba);
      assert.equal(diff.maxDiff, 0, "column-first ImageData must match column-max reference bytes identically");
      assert.equal(diff.meanDiff, 0);

      // Moderate subpixel overlap (0.5 <= colWidth < 1) must preserve fillRect Skia parity.
      view.colWidth = 0.65;
      overlayImg.releaseRasterCache();
      imageHarness.reset();
      overlayImg.draw(imageHarness.ctx, view, series, [0, totalBars - 1]);
      const midStats = imageHarness.stats();
      assert.ok(midStats.offFillRects > 0, "0.5 <= colWidth < 1 must keep fillRect Skia parity path");
      assert.equal(midStats.putImageDataCalls, 0, "0.5 <= colWidth < 1 must not use ImageData");

      // Fallback when createImageData is unavailable must still paint via fillRect.
      view.colWidth = 0.2;
      const fillHarness = makeMockCanvasHarness(400, 400, false, 2);
      overlayFillFallback.draw(fillHarness.ctx, view, series, [0, totalBars - 1]);
      await new Promise((r) => setTimeout(r, 25));
      fillHarness.reset();
      overlayFillFallback.draw(fillHarness.ctx, view, series, [0, totalBars - 1]);
      const fillStats = fillHarness.stats();
      assert.ok(fillStats.offFillRects + fillStats.mainFillRects > 0, "fallback without ImageData must paint via fillRect");
    } finally {
      overlayImg.dispose();
      overlayFillFallback.dispose();
    }
  });
});

test("#454: setSubpixelImageDataDisabledForTest toggles colWidth < 0.5 between legacy fillRect and column-aggregated ImageData", async () => {
  await withHeatmapSettings(async () => {
    const totalBars = 600;
    const series = makeSeries(totalBars);
    const view = new View();
    view.area = { left: 0, top: 0, width: 150, height: 200 };
    view.colWidth = 150 / totalBars; // 0.25 < 0.5
    view.priceTop = 50_200;
    view.pricePerPx = 2;
    view.pixelRatio = 2;

    const bars = Array.from({ length: totalBars }, (_, i) => ({
      t: i * MINUTE_MS,
      cells: [[50_000, 250_000 + (i % 4) * 200_000, 0]],
    }));

    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => ({
        schemaVersion: 1,
        generatedAt: totalBars * MINUTE_MS,
        base: "BTC",
        source: req.source,
        resolution: req.resolution,
        bucketStep: req.bucketStep,
        from: req.from,
        to: req.to,
        bars,
      }),
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => totalBars * MINUTE_MS,
    });
    // CE #545: linear Canvas2D draws from the cell raster; this test covers the device-pixel raster that log axes and fallbacks still use.
    overlay.setCellRasterDisabledForTest(true);

    try {
      const harness = makeMockCanvasHarness(300, 400, true, 2);
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(typeof overlay.setSubpixelImageDataDisabledForTest, "function");

      overlay.setSubpixelImageDataDisabledForTest(true);
      overlay.releaseRasterCache();
      harness.reset();
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      const legacyStats = harness.stats();
      assert.equal(legacyStats.offFillRects, totalBars, "disabled subpixel ImageData must invoke fillRect per visible cell");
      assert.equal(legacyStats.putImageDataCalls, 0);

      overlay.setSubpixelImageDataDisabledForTest(false);
      overlay.releaseRasterCache();
      harness.reset();
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      const aggStats = harness.stats();
      assert.equal(aggStats.offFillRects, 0, "re-enabled subpixel ImageData must emit zero fillRect calls");
      assert.equal(aggStats.putImageDataCalls, 1);
    } finally {
      overlay.dispose();
    }
  });
});

test("#454: colWidth < 0.5 column-first aggregation clips out-of-bounds bars cleanly and handles vertical canvas growth", async () => {
  await withHeatmapSettings(async () => {
    const totalBars = 500;
    const series = makeSeries(totalBars);
    const view = new View();
    view.area = { left: 20, top: 20, width: 100, height: 100 };
    view.colWidth = 0.2;
    view.offsetX = -10; // bars 0..49 lie left of view.area.left
    view.priceTop = 50_150;
    view.pricePerPx = 2;
    view.pixelRatio = 2;

    const bars = Array.from({ length: totalBars }, (_, i) => ({
      t: i * MINUTE_MS,
      cells: [
        [50_000, i === 0 ? 9_000_000 : 150_000, 0],
        [50_025, 0, 0],
      ],
    }));

    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => ({
        schemaVersion: 1,
        generatedAt: totalBars * MINUTE_MS,
        base: "BTC",
        source: req.source,
        resolution: req.resolution,
        bucketStep: req.bucketStep,
        from: req.from,
        to: req.to,
        bars,
      }),
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      now: () => totalBars * MINUTE_MS,
    });
    // CE #545: linear Canvas2D draws from the cell raster; this test covers the device-pixel raster that log axes and fallbacks still use.
    overlay.setCellRasterDisabledForTest(true);

    try {
      const harness = makeMockCanvasHarness(300, 300, true, 2);
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      await new Promise((r) => setTimeout(r, 25));

      harness.reset();
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      const firstStats = harness.stats();
      assert.equal(firstStats.offFillRects, 0);
      assert.ok(firstStats.putImageDataCalls >= 1);

      // Leftmost column px = 40 (area.left * 2) must NOT be polluted by out-of-clip bar 0 at x=10 (px=20..22).
      const expectedFirst = computeColumnMaxReference({
        bars,
        view,
        canvasW: 300,
        canvasH: 300,
        dpr: 2,
        floor: 1_000,
        ceiling: 10_000_000,
        opacity: 0.85,
        clipPxLeft: 40,
        clipPxTop: 40,
        clipPxRight: 240,
        clipPxBottom: 240,
      });
      const diffFirst = measureRgbaDiff(firstStats.lastImageData.data, expectedFirst);
      assert.equal(diffFirst.maxDiff, 0, "clipped off-screen bars must not leak phantom pixels into clip edges");

      // Grow canvas height to exercise scratch buffer growth.
      harness.ctx.canvas.height = 600;
      harness.offCanvas.height = 600;
      view.area = { left: 20, top: 20, width: 100, height: 240 };
      harness.reset();
      overlay.draw(harness.ctx, view, series, [0, totalBars - 1]);
      const grownStats = harness.stats();
      assert.equal(grownStats.offFillRects, 0);
      assert.ok(grownStats.putImageDataCalls >= 1);
      assert.equal(grownStats.lastImageData.height, 600);
    } finally {
      overlay.dispose();
    }
  });
});
