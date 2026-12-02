import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resolveHeatmapColorRange } from "../dist/features/orderbook/heatmapModel.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MINUTE_MS = 60_000;

async function withHeatmapSettings(settingsPatch, run) {
  let prevSource = null;
  try {
    prevSource = orderbookHeatmapSettingsSource();
  } catch {}
  let current = {
    mode: "single",
    unit: "usd",
    bucketStep: 25,
    opacity: 0.85,
    scaleMode: "auto",
    contrast: "medium",
    fixedCeiling: { usd: 10_000_000, btc: 100 },
    single: { usd: 1_000, btc: 0.01 },
    aggregated: { usd: 1_000, btc: 0.01 },
    ...settingsPatch,
  };
  const listeners = new Set();
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => current,
    onChange: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });
  const update = (next) => {
    current = { ...current, ...next };
    for (const cb of listeners) cb();
  };
  try {
    return await run(update);
  } finally {
    if (prevSource) configureOrderbookHeatmapSettingsSource(prevSource);
  }
}

function makeHarness(pxW = 1200, pxH = 600) {
  const noop = () => {};
  const offCtx = {
    fillStyle: "",
    canvas: { width: pxW, height: pxH },
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
  };
  const ctx = {
    canvas: { width: pxW, height: pxH, ownerDocument: { createElement: () => ({ width: 0, height: 0, getContext: () => offCtx }) } },
    fillStyle: "",
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    setTransform: noop,
    drawImage: noop,
    fillRect: noop,
  };
  return ctx;
}

function makeSeries(barCount) {
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 25 });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: i * MINUTE_MS,
      open: 50_000,
      high: 50_800,
      low: 49_800,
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

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

test("#455: auto-scale quantile benchmark (Quickselect vs full sort vs log-histogram) and uncached miss fast path parity", async () => {
  // 1. Comparative algorithm benchmark on 270,000 representative visible cell values
  const n = 270_000;
  const sampleValues = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const base = 1_000 + ((i * 7919) % 100_000) * 10;
    sampleValues[i] = i % 29 === 0 ? base * 15 : base;
  }

  const quickselectTimes = [];
  const fullSortTimes = [];
  const histTimes = [];
  let exactRef = null;
  let sortRef = null;
  let histCeiling = 0;

  for (let iter = 0; iter < 5; iter++) {
    const qsInput = sampleValues.slice();
    const t0 = performance.now();
    exactRef = resolveHeatmapColorRange({
      values: qsInput,
      threshold: 1_000,
      scaleMode: "auto",
      contrast: "medium",
      inPlace: true,
    });
    quickselectTimes.push(performance.now() - t0);

    const sortInput = sampleValues.slice();
    const t1 = performance.now();
    sortInput.sort();
    const p96Idx = Math.floor((n - 1) * 0.96);
    sortRef = sortInput[p96Idx];
    fullSortTimes.push(performance.now() - t1);

    // 128-bin log-histogram approximation baseline for comparison
    const t2 = performance.now();
    const bins = new Uint32Array(128);
    const minLog = 3; // log10(1_000)
    const invSpan = 127 / 5; // up to 1e8
    for (let i = 0; i < n; i++) {
      const idx = Math.max(0, Math.min(127, Math.floor((Math.log10(sampleValues[i]) - minLog) * invSpan)));
      bins[idx]++;
    }
    const targetRank = Math.floor((n - 1) * 0.96);
    let cum = 0;
    for (let b = 0; b < 128; b++) {
      cum += bins[b];
      if (cum >= targetRank) {
        histCeiling = Math.pow(10, minLog + (b + 0.5) / invSpan);
        break;
      }
    }
    histTimes.push(performance.now() - t2);
  }

  const histRelErrorPct = Math.abs(histCeiling - exactRef.ceiling) / Math.max(1, exactRef.ceiling) * 100;
  console.log(
    `#455 bench 270k cells p50: quickselect=${median(quickselectTimes).toFixed(2)}ms`
    + ` fullSort=${median(fullSortTimes).toFixed(2)}ms`
    + ` logHist128=${median(histTimes).toFixed(2)}ms`
    + ` (histRelErr=${histRelErrorPct.toFixed(2)}% exactCeiling=${exactRef.ceiling.toFixed(0)} sortP96=${sortRef.toFixed(0)})`,
  );

  // 2. Overlay diagnostics & exact O(N) Quickselect path for >250k visible cells (histCache bypassed)
  await withHeatmapSettings({}, async (updateSettings) => {
    const barCount = 10_000;
    const cellsPerBar = 28; // 9,999 * 28 = 279,972 > 250,000 histCache limit without hitting 12k worker bar cap
    const series = makeSeries(barCount);
    const view = new View();
    view.area = { left: 0, top: 0, width: 1200, height: 600 };
    view.colWidth = 1200 / barCount;
    view.priceTop = 51_000;
    view.pricePerPx = 2;

    let nowMs = barCount * MINUTE_MS;
    const bars = Array.from({ length: barCount }, (_, i) => ({
      t: i * MINUTE_MS,
      cells: Array.from({ length: cellsPerBar }, (__, k) => [
        50_000 + k * 25,
        10_000 + ((i * 13 + k * 7) % 50) * 10_000,
        0,
      ]),
    }));

    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:solusdt",
      now: () => nowMs,
      hardMaxBars: 16_000,
      hardMaxCells: 500_000,
    });

    try {
      assert.equal(typeof overlay.getAutoScaleDiagnostics, "function", "getAutoScaleDiagnostics must exist");
      overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bars });

      const ctx = makeHarness();
      overlay.setRasterCacheDisabledForTest(true);
      overlay.draw(ctx, view, series, [0, barCount - 1]);

      const diagDense = overlay.getAutoScaleDiagnostics();
      assert.ok(diagDense.quickselectMisses >= 1, "uncached >250k scan must use O(N) Quickselect instead of full sort");
      assert.equal(diagDense.fullSortMisses, 0, "must not run O(N log N) sort when histCache is bypassed");

      // Compare overlay's resolved ceiling/floor against exact resolveHeatmapColorRange
      const flat = [];
      for (const b of bars) {
        for (const c of b.cells) flat.push(c[1] + c[2]);
      }
      const exact = resolveHeatmapColorRange({
        values: new Float64Array(flat),
        threshold: 1_000,
        scaleMode: "auto",
        contrast: "medium",
        inPlace: true,
      });
      const range = overlay.visibleColorRange();
      assert.equal(range.floor, exact.floor);
      assert.ok(Math.abs(range.ceiling - exact.ceiling) < 1e-6, "Quickselect ceiling must match exact oracle");

      // 3. Moderate viewport (<=250k cells): pan reuse (frozenHits), 200ms live update (incrementalLiveHits), fixed ceiling bypass
      nowMs += 200;
      view.offsetX += 10; // simulate viewport motion
      overlay.draw(ctx, view, series, [barCount - 200, barCount - 1]);
      const afterMiss = overlay.getAutoScaleDiagnostics();
      assert.ok(afterMiss.fullSortMisses >= 1, "moderate <=250k viewport populates sorted historical cache");

      // Quiet viewport + live bar push every 200ms hits incremental 2-sorted live path
      nowMs += 500;
      overlay.draw(ctx, view, series, [barCount - 200, barCount - 1]); // settle
      nowMs += 200;
      overlay.ingestWorkerHeatmapTail({
        bars: [{ t: (barCount - 1) * MINUTE_MS, cells: [[50_000, 999_000, 0]] }],
      });
      overlay.draw(ctx, view, series, [barCount - 200, barCount - 1]);
      const afterLive = overlay.getAutoScaleDiagnostics();
      assert.ok(afterLive.incrementalLiveHits >= 1, "200ms live update on static viewport must hit incremental live scan");

      // Pan within motion window reuses frozen range
      view.offsetX += 2;
      nowMs += 20;
      overlay.draw(ctx, view, series, [barCount - 200, barCount - 1]);
      const afterPan = overlay.getAutoScaleDiagnostics();
      assert.ok(afterPan.frozenHits >= 1, "active viewport pan/zoom must reuse frozen scale");

      // Fixed ceiling mode bypasses scan completely
      const beforeFixedMisses = afterPan.fullSortMisses + afterPan.quickselectMisses;
      updateSettings({ scaleMode: "fixed", fixedCeiling: { usd: 5_000_000, btc: 50 } });
      overlay.draw(ctx, view, series, [barCount - 200, barCount - 1]);
      const afterFixed = overlay.getAutoScaleDiagnostics();
      assert.ok(afterFixed.fixedBypassHits >= 1, "fixed ceiling mode must record fixedBypassHits");
      assert.equal(afterFixed.fullSortMisses + afterFixed.quickselectMisses, beforeFixedMisses);
    } finally {
      overlay.dispose();
    }
  });
});
