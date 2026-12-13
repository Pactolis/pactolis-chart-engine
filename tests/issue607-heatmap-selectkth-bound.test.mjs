import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import {
  HEATMAP_MIN_CEILING_RATIO,
  getHeatmapQuickselectStatsForTest,
  resetHeatmapQuickselectStatsForTest,
  resolveHeatmapColorRange,
  selectKthInPlace,
} from "../dist/features/orderbook/heatmapModel.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MINUTE_MS = 60_000;

function referenceSortPercentile(values, quantile) {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (positive.length === 0) return 0;
  if (positive.length === 1) return positive[0];
  const idx = (positive.length - 1) * quantile;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return positive[lo] + (positive[hi] - positive[lo]) * (idx - lo);
}

function referenceColorRange(values, threshold) {
  const positiveCount = values.reduce((acc, v) => acc + (Number.isFinite(v) && v > 0 ? 1 : 0), 0);
  if (positiveCount === 0) {
    return { floor: threshold, ceiling: threshold > 0 ? threshold * 10 : 0 };
  }
  if (threshold > 0) {
    const pCeiling = referenceSortPercentile(values, 0.96);
    return { floor: threshold, ceiling: Math.max(pCeiling, threshold * HEATMAP_MIN_CEILING_RATIO) };
  }
  const pFloor = referenceSortPercentile(values, 0.15);
  const pCeiling = referenceSortPercentile(values, 0.96);
  return { floor: pFloor, ceiling: Math.max(pCeiling, pFloor * HEATMAP_MIN_CEILING_RATIO) };
}

function makeShuffledSequence(length) {
  const buf = new Float64Array(length);
  for (let i = 0; i < length; i++) buf[i] = i + 1;
  let z = 23;
  for (let i = length - 1; i > 0; i--) {
    z = (z * 16807) % 2147483647;
    const j = z % (i + 1);
    const tmp = buf[i];
    buf[i] = buf[j];
    buf[j] = tmp;
  }
  return buf;
}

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
  try {
    return await run((next) => {
      current = { ...current, ...next };
      for (const cb of listeners) cb();
    });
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
  return {
    canvas: {
      width: pxW,
      height: pxH,
      ownerDocument: {
        createElement: () => ({ width: 0, height: 0, getContext: () => offCtx }),
      },
    },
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

test("CE#607 selectKthInPlace bounds partition steps on ascending, descending, and adversarial inputs", () => {
  for (const length of [32_768, 262_144]) {
    const k = Math.floor((length - 1) * 0.96);

    const shuffled = makeShuffledSequence(length);
    resetHeatmapQuickselectStatsForTest();
    const shuffledVal = selectKthInPlace(shuffled, 0, length - 1, k);
    const shuffledStats = getHeatmapQuickselectStatsForTest();
    assert.equal(shuffledVal, k + 1);

    const ascending = new Float64Array(length);
    for (let i = 0; i < length; i++) ascending[i] = i + 1;
    resetHeatmapQuickselectStatsForTest();
    const ascVal = selectKthInPlace(ascending, 0, length - 1, k);
    const ascStats = getHeatmapQuickselectStatsForTest();
    assert.equal(ascVal, k + 1);
    assert.ok(ascStats.partitionSteps <= 5 * length, `ascending partition steps must stay bounded: ${ascStats.partitionSteps}`);
    assert.ok(
      ascStats.partitionSteps <= Math.max(length * 2, shuffledStats.partitionSteps * 4),
      `ascending steps (${ascStats.partitionSteps}) must remain bounded relative to shuffled (${shuffledStats.partitionSteps})`,
    );

    const descending = new Float64Array(length);
    for (let i = 0; i < length; i++) descending[i] = length - i;
    resetHeatmapQuickselectStatsForTest();
    const descVal = selectKthInPlace(descending, 0, length - 1, k);
    const descStats = getHeatmapQuickselectStatsForTest();
    assert.equal(descVal, k + 1);
    assert.ok(descStats.partitionSteps <= 5 * length, `descending partition steps must stay bounded: ${descStats.partitionSteps}`);
    assert.ok(
      descStats.partitionSteps <= Math.max(length * 2, shuffledStats.partitionSteps * 4),
      `descending steps (${descStats.partitionSteps}) must remain bounded relative to shuffled (${shuffledStats.partitionSteps})`,
    );

    // Symmetrical peaked distribution (adversarial for naive median-of-3 without quarter pivots)
    const peaked = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      const half = length >> 1;
      peaked[i] = i < half ? (i + 1) * 2 : (length - i) * 2 - 1;
    }
    resetHeatmapQuickselectStatsForTest();
    const peakVal = selectKthInPlace(peaked, 0, length - 1, k);
    const peakStats = getHeatmapQuickselectStatsForTest();
    assert.equal(peakVal, k + 1);
    assert.ok(peakStats.partitionSteps <= 4 * length + 64, `peaked input must respect work budget (${peakStats.partitionSteps})`);
  }
});

test("CE#607 resolveHeatmapColorRange matches full-sort P15/P96 reference across all input distributions", () => {
  const n = 4_096;
  const distributions = [
    ["ascending", Array.from({ length: n }, (_, i) => (i + 1) * 100)],
    ["descending", Array.from({ length: n }, (_, i) => (n - i) * 100)],
    ["constant", Array.from({ length: n }, () => 42_000)],
    ["dense-repeats", Array.from({ length: n }, (_, i) => ((i % 7) + 1) * 5_000)],
    ["shuffled", Array.from(makeShuffledSequence(n))],
    ["sparse-realistic", Array.from({ length: n }, (_, i) => (i % 19 === 0 ? 500_000 + i : (i % 5 === 0 ? 1_200 : 0)))],
    ["empty", []],
  ];

  for (const [label, raw] of distributions) {
    for (const threshold of [0, 1_000]) {
      const ref = referenceColorRange(raw, threshold);
      const got = resolveHeatmapColorRange({
        values: new Float64Array(raw),
        threshold,
        scaleMode: "auto",
        contrast: "medium",
        inPlace: true,
      });
      assert.ok(
        Math.abs(got.floor - ref.floor) <= 1e-9,
        `${label} threshold=${threshold} floor mismatch: got=${got.floor} ref=${ref.floor}`,
      );
      assert.ok(
        Math.abs(got.ceiling - ref.ceiling) <= 1e-6,
        `${label} threshold=${threshold} ceiling mismatch: got=${got.ceiling} ref=${ref.ceiling}`,
      );
    }
  }
});

test("CE#607 overlay uses cached sort <=250k and bounded quickselect >250k and in replay", async () => {
  await withHeatmapSettings({}, async () => {
    const barCount = 10_000;
    const cellsPerBar = 28; // 10,000 * 28 = 280,000 > 250,000 limit; 8,500 * 28 = 238,000 <= 250,000
    const series = makeSeries(barCount);
    const view = new View();
    view.area = { left: 0, top: 0, width: 1200, height: 600 };
    view.colWidth = 1200 / barCount;
    view.priceTop = 51_000;
    view.pricePerPx = 2;

    let nowMs = barCount * MINUTE_MS;
    let replayActive = false;
    const bars = Array.from({ length: barCount }, (_, i) => ({
      t: i * MINUTE_MS,
      cells: Array.from({ length: cellsPerBar }, (__, k) => [
        50_000 + k * 25,
        1_000 + i * 28 + k,
        0,
      ]),
    }));

    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => "BINANCE_FUTURES:solusdt",
      now: () => nowMs,
      isReplayActive: () => replayActive,
      hardMaxBars: 16_000,
      hardMaxCells: 500_000,
    });

    try {
      const ctx = makeHarness();
      overlay.setRasterCacheDisabledForTest(true);
      overlay.setCellRasterDisabledForTest(true);
      overlay.ingestWorkerHeatmapChunk({ resolution: "1m", bars });

      // 1. Above 250,000 historical cells: quickselect path runs with bounded steps.
      resetHeatmapQuickselectStatsForTest();
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const denseDiag = overlay.getAutoScaleDiagnostics();
      const denseQs = getHeatmapQuickselectStatsForTest();
      assert.equal(denseDiag.quickselectMisses, 1);
      assert.equal(denseDiag.fullSortMisses, 0);
      assert.ok(denseQs.calls >= 1);
      assert.ok(denseQs.partitionSteps <= 6 * barCount * cellsPerBar);

      // 2. Below 250,000 historical cells (non-replay): sorted historical cache path stays intact.
      view.colWidth = 1200 / 8_500;
      overlay.draw(ctx, view, series, [0, 8_499]);
      nowMs += 300;
      resetHeatmapQuickselectStatsForTest();
      overlay.draw(ctx, view, series, [0, 8_499]);
      const cachedDiag = overlay.getAutoScaleDiagnostics();
      const cachedQs = getHeatmapQuickselectStatsForTest();
      assert.equal(cachedDiag.fullSortMisses, 1);
      assert.equal(cachedQs.calls, 0, "cached <=250k path should not call quickselect");

      // 3. Replay mode bypasses historical cache and bounds quickselect steps cleanly.
      replayActive = true;
      nowMs += 300;
      resetHeatmapQuickselectStatsForTest();
      overlay.draw(ctx, view, series, [0, 8_499]);
      const replayDiag = overlay.getAutoScaleDiagnostics();
      const replayQs = getHeatmapQuickselectStatsForTest();
      assert.ok(replayDiag.quickselectMisses >= 2);
      assert.ok(replayQs.calls >= 1);
      assert.ok(replayQs.partitionSteps <= 6 * 8_500 * cellsPerBar);
    } finally {
      overlay.dispose();
    }
  });
});
