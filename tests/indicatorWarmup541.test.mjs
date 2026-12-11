// CE #541: indicator warm-up and higher-timeframe moving averages.
//
// Warm-up is opt-in (`ChartRuntime.setIndicatorWarmup(true)`). With it on, the history load adds
// OHLC-only bars to the left, sized by the largest `warmupBars(settings)` of the loaded, visible
// indicators and clipped to a budget; values that still depend on missing history are not drawn
// and the legend says "ısınıyor". A daily/weekly moving average reads its own timeframe's OHLC
// from the optional `IndicatorDataSource.fetchHigherTimeframeOhlc` port, cached per market and
// timeframe; without the port it keeps deriving candles from the chart's bars.
//
// The math references below are written independently of the engine (plain loops over arrays),
// so they check the indicators, not the engine against itself.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { configureChartLocale } = await import("../dist/core/chartLocale.js");
const {
  configurePerformanceTelemetry,
  isPerformanceTelemetryEnabled,
  snapshotPerformanceTelemetry,
} = await import("../dist/core/performanceTelemetry.js");
const { movingAverageIndicatorDefinition } = await import("../dist/features/indicators/builtins/movingAverage.js");
const { rsiIndicatorDefinition } = await import("../dist/features/indicators/builtins/rsi.js");
const { macdIndicatorDefinition } = await import("../dist/features/indicators/builtins/macd.js");
const { drawPriceOverlayLines } = await import("../dist/features/indicators/builtins/priceOverlayShared.js");
const {
  definitionWarmupBars,
  maxIndicatorWarmupBars,
  warmupDrawFloor,
  readWarmupMeta,
  warmingUpLabel,
} = await import("../dist/features/indicators/warmup.js");
const {
  HIGHER_TIMEFRAME_MS,
  peekHigherTimeframeCandles,
  requestHigherTimeframeCandles,
  resetHigherTimeframeCandlesForTests,
  seedHigherTimeframeCandles,
} = await import("../dist/features/indicators/higherTimeframeOhlc.js");
const { preloadIndicatorDefinition, getIndicatorDefinition } = await import("../dist/features/indicators/registry.js");
const { INDICATOR_WARMUP_MAX_BARS, planIndicatorWarmupWindow } = await import("../dist/features/chart/historyWindowPolicy.js");
const { ChartDataPipeline } = await import("../dist/features/chart/ChartDataPipeline.js");
const { useFakeChartDataSource, historyBar } = await import("./support/fakeChartDataSource.mjs");
const { DrawingManager } = await import("../dist/features/drawings/drawingManager.js");
const { configureChartHost, chartHost } = await import("../dist/features/chart/chartHost.js");
const { mountChartRuntime } = await import("../dist/features/chart/ChartRuntime.js");
const { ChartWorkerPanelRuntime } = await import("../dist/features/chart/worker/chartWorkerRuntime.js");
const { WorkerChartHostBridge } = await import("../dist/features/chart/worker/workerRuntimeAdapter.js");
const { createIndicatorPaneHeadersModel } = await import("../dist/features/indicators/indicatorPaneHeaders.js");
const { configureIndicatorDataSource, tryIndicatorDataSource } = await import("../dist/features/indicators/indicatorDataSource.js");
const { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } = await import("../dist/features/orderbook/heatmapSettingsSource.js");

configureChartLocale({
  locale: () => "tr-TR",
  timeZone: () => "UTC",
  translate: (key) => key,
  onLocaleChange: () => () => {},
});

const MINUTE = 60_000;
const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL_MS = 60_000;
const DAY = 86_400_000;
const EPS = 1e-9;
const OFFSET = 10_000;

// ---------------------------------------------------------------------------------------------
// Independent references
// ---------------------------------------------------------------------------------------------

/** EMA seeded with the simple average of the first `n` values, as the engine documents. */
function refEma(values, n) {
  const out = new Array(values.length).fill(null);
  const alpha = 2 / (n + 1);
  let sum = 0;
  let count = 0;
  let ema = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) continue;
    if (ema === null) {
      sum += v;
      count += 1;
      if (count === n) { ema = sum / n; out[i] = ema; }
      continue;
    }
    ema = alpha * v + (1 - alpha) * ema;
    out[i] = ema;
  }
  return out;
}

/** Wilder RSI: average gain/loss seeded with the mean of the first `n` changes. */
function refRsi(closes, n) {
  const out = new Array(closes.length).fill(null);
  let gainSum = 0;
  let lossSum = 0;
  let avgGain = null;
  let avgLoss = null;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (avgGain === null) {
      gainSum += gain;
      lossSum += loss;
      if (i === n) { avgGain = gainSum / n; avgLoss = lossSum / n; } else continue;
    } else {
      avgGain = (avgGain * (n - 1) + gain) / n;
      avgLoss = (avgLoss * (n - 1) + loss) / n;
    }
    if (avgGain === 0 && avgLoss === 0) out[i] = 50;
    else if (avgLoss === 0) out[i] = 100;
    else out[i] = 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function refMacd(closes, fast, slow, signal) {
  const f = refEma(closes, fast);
  const s = refEma(closes, slow);
  const macd = f.map((v, i) => (v !== null && s[i] !== null ? v - s[i] : null));
  const sig = refEma(macd, signal);
  const hist = macd.map((v, i) => (v !== null && sig[i] !== null ? v - sig[i] : null));
  return { macd, signal: sig, hist };
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** Deterministic closes: bounded waves plus small pseudo-random noise around OFFSET. */
function makeCloses(count, seed = 541) {
  let state = seed >>> 0;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const closes = [];
  for (let i = 0; i < count; i++) {
    closes.push(OFFSET + 8 * Math.sin(i * 0.07) + 3 * Math.sin(i * 0.31 + 1) + (rand() - 0.5) * 2);
  }
  return closes;
}

function seriesOf(closes, t0, intervalMs = MINUTE) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  series.loadBars(closes.map((close, i) => ({
    startTime: t0 + i * intervalMs,
    open: close, high: close + 1, low: close - 1, close,
    volume: 10, delta: 0, count: 1,
    cells: new Map(), hasRef: true, cellRevision: 0,
  })));
  return series;
}

let seq = 0;
function contextFor(definition, series, settings, range, chart) {
  const merged = { ...definition.defaultSettings(), ...settings };
  return {
    ctx: {}, view: {}, series, rect: { top: 0, height: 100 }, range,
    instance: { id: `${definition.type}-541-${++seq}`, type: definition.type, title: definition.type, visible: true, paneId: "p", order: 0, settings: merged, seq },
    settings: merged,
    chart,
    requestRefresh() {},
  };
}

function plotValues(prepared, key) {
  assert.equal(prepared.status, "ok", prepared.message ?? prepared.error);
  const series = key === undefined ? prepared.meta.series[0] : prepared.meta.series.find((item) => item.key === key);
  assert.ok(series, `plot series ${key}`);
  return series.points;
}

function emaLine(id, period, extra = {}) {
  return { id, method: "ema", period, timeframe: "chart", color: "#ffaa44", enabled: true, ...extra };
}

function smaLine(id, period, extra = {}) {
  return { id, method: "sma", period, timeframe: "chart", color: "#44aaff", enabled: true, ...extra };
}

/** Largest |a-b| over indices where both have a value; also counts indices where one is missing. */
function compare(points, reference, offset) {
  let maxDiff = 0;
  let missing = 0;
  for (const point of points) {
    const expected = reference[point.index + offset];
    if (point.value === null || expected === null) { if (point.value !== expected) missing += 1; continue; }
    maxDiff = Math.max(maxDiff, Math.abs(point.value - expected));
  }
  return { maxDiff, missing };
}

function countersDuring(work, prefix) {
  const wasEnabled = isPerformanceTelemetryEnabled();
  configurePerformanceTelemetry({ enabled: true });
  try {
    const before = snapshotPerformanceTelemetry().counters;
    const result = work();
    const after = snapshotPerformanceTelemetry().counters;
    const delta = {};
    for (const [name, value] of Object.entries(after)) {
      const diff = value - (before[name] ?? 0);
      if (diff !== 0 && name.startsWith(prefix)) delta[name] = diff;
    }
    return { result, counters: delta };
  } finally {
    configurePerformanceTelemetry({ enabled: wasEnabled });
  }
}

// The three indicators the issue names, with the warm-ups it suggests.
const CASES = [
  {
    label: "EMA 50",
    definition: movingAverageIndicatorDefinition,
    settings: { lines: [emaLine("ema-50", 50)] },
    warmup: 150,
    plots: [{ key: undefined, reference: (closes) => refEma(closes, 50) }],
  },
  {
    label: "RSI 14",
    definition: rsiIndicatorDefinition,
    settings: { period: 14 },
    warmup: 85,
    plots: [{ key: undefined, reference: (closes) => refRsi(closes, 14) }],
  },
  {
    label: "MACD 12/26/9",
    definition: macdIndicatorDefinition,
    settings: { fast: 12, slow: 26, signal: 9 },
    warmup: 87,
    plots: [
      { key: "macd", reference: (closes) => refMacd(closes, 12, 26, 9).macd },
      { key: "signal", reference: (closes) => refMacd(closes, 12, 26, 9).signal },
      { key: "hist", reference: (closes) => refMacd(closes, 12, 26, 9).hist },
    ],
  },
];

// ---------------------------------------------------------------------------------------------
// Warm-up claims and the history window
// ---------------------------------------------------------------------------------------------

test("CE#541: each definition states the warm-up the issue suggests", () => {
  assert.equal(definitionWarmupBars(movingAverageIndicatorDefinition, { lines: [smaLine("a", 200)] }), 200, "SMA: period");
  assert.equal(definitionWarmupBars(movingAverageIndicatorDefinition, { lines: [emaLine("a", 50)] }), 150, "EMA: 3×period");
  assert.equal(definitionWarmupBars(movingAverageIndicatorDefinition, { lines: [smaLine("a", 20), emaLine("b", 50), smaLine("c", 200)] }), 200, "largest line wins");
  assert.equal(
    definitionWarmupBars(movingAverageIndicatorDefinition, { lines: [smaLine("a", 20), emaLine("d", 200, { timeframe: "daily" })] }),
    20,
    "a daily line warms up on its own candles, not on chart bars",
  );
  assert.equal(definitionWarmupBars(movingAverageIndicatorDefinition, { lines: [emaLine("a", 50, { enabled: false })] }), 0, "disabled lines ask nothing");
  assert.equal(definitionWarmupBars(rsiIndicatorDefinition, { period: 14 }), 85, "RSI: 6×period+1 (Wilder weight 1/period)");
  assert.equal(definitionWarmupBars(macdIndicatorDefinition, { fast: 12, slow: 26, signal: 9 }), 87, "MACD: slow×3+signal");
  assert.deepEqual(
    movingAverageIndicatorDefinition.higherTimeframeRequests({ lines: [smaLine("a", 20), emaLine("d", 200, { timeframe: "daily" }), smaLine("w", 50, { timeframe: "weekly" })] }),
    [{ timeframe: "daily", warmupBars: 600 }, { timeframe: "weekly", warmupBars: 50 }],
  );
  assert.equal(definitionWarmupBars({ warmupBars: () => { throw new Error("bad"); } }, {}), 0, "a throwing claim counts as none");
  assert.equal(definitionWarmupBars({ warmupBars: () => Number.NaN }, {}), 0);
});

test("CE#541: only loaded, visible definitions count (definitions stay lazy)", async () => {
  const instance = (type, settings, visible = true) => ({ id: `${type}-x`, type, title: type, visible, paneId: "p", order: 0, settings });
  assert.equal(getIndicatorDefinition("ce541-unknown"), undefined);
  assert.equal(maxIndicatorWarmupBars([instance("ce541-unknown", {})]), 0, "an unknown or still-loading definition adds nothing");
  if (!getIndicatorDefinition("cci")) {
    assert.equal(maxIndicatorWarmupBars([instance("cci", {})]), 0, "nothing is loaded just to size the warm-up");
    assert.equal(getIndicatorDefinition("cci"), undefined);
  }
  await preloadIndicatorDefinition("rsi");
  assert.equal(maxIndicatorWarmupBars([instance("rsi", { period: 30 })]), 181);
  assert.equal(maxIndicatorWarmupBars([instance("rsi", { period: 30 }, false)]), 0, "hidden indicators ask nothing");
});

test("CE#541: the warm-up window steps back whole buckets and stops at the budget", () => {
  const before = Date.UTC(2026, 5, 1, 12, 0);
  const full = planIndicatorWarmupWindow(before, MINUTE, 150, 5_000);
  assert.deepEqual(full, { from: before - 150 * MINUTE, to: before - 1, bars: 150, requestedBars: 150, truncated: false });
  const clipped = planIndicatorWarmupWindow(before, MINUTE, 600, 200);
  assert.equal(clipped.bars, 200);
  assert.equal(clipped.truncated, true, "a clipped window says the line stays partly unwarmed");
  assert.equal(clipped.from, before - 200 * MINUTE);
  const mid = planIndicatorWarmupWindow(before + 17_000, MINUTE, 3, 10);
  assert.equal(mid.to, before - 1, "the window ends at the bucket before the first loaded bar");
  assert.equal(planIndicatorWarmupWindow(before, MINUTE, 0, 10), null);
  assert.equal(planIndicatorWarmupWindow(before, 0, 5, 10), null);
  assert.equal(INDICATOR_WARMUP_MAX_BARS, 5_000);
  const weekly = planIndicatorWarmupWindow(Date.UTC(2026, 5, 1), 7 * DAY, 2, 10);
  assert.equal((weekly.to + 1 - weekly.from) / (7 * DAY), 2, "weekly buckets step by their own calendar");
});

// ---------------------------------------------------------------------------------------------
// Accuracy against a full-history reference
// ---------------------------------------------------------------------------------------------

const VISIBLE = 200;
const T0 = Date.UTC(2026, 0, 5);

for (const item of CASES) {
  test(`CE#541: ${item.label} with warm-up matches the full-history reference within 1e-9`, () => {
    assert.equal(definitionWarmupBars(item.definition, item.settings), item.warmup);
    // The whole history is the warm-up window plus the visible bars: warm-up reaches the data start.
    const closes = makeCloses(item.warmup + VISIBLE);
    const series = seriesOf(closes, T0);
    const ctx = contextFor(item.definition, series, item.settings, [item.warmup, item.warmup + VISIBLE], { market: "FIXTURE:sample", timeframe: "1m", intervalMs: MINUTE, indicatorWarmup: true });
    const prepared = item.definition.prepareData(ctx);
    for (const plot of item.plots) {
      const points = plotValues(prepared, plot.key);
      assert.equal(points.length, VISIBLE);
      assert.ok(points.every((point) => point.value !== null), `${item.label} ${plot.key ?? ""}: the whole visible range is drawn`);
      const { maxDiff, missing } = compare(points, plot.reference(closes), 0);
      assert.equal(missing, 0);
      assert.ok(maxDiff <= EPS, `${item.label} ${plot.key ?? ""}: max |Δ| ${maxDiff}`);
    }
    assert.equal(readWarmupMeta(prepared)?.visibleUnwarmed, false, "nothing visible is warming up");
  });

  test(`CE#541: ${item.label} warm-up leaves a smaller left-edge error than none when history is longer`, (t) => {
    const extra = 2_000;
    const closes = makeCloses(extra + item.warmup + VISIBLE);
    for (const plot of item.plots) {
      const reference = plot.reference(closes);
      // With warm-up: the chart holds the warm-up window plus the visible bars, not the whole history.
      const warmCloses = closes.slice(extra);
      const warm = item.definition.prepareData(contextFor(item.definition, seriesOf(warmCloses, T0), item.settings, [item.warmup, item.warmup + VISIBLE], { indicatorWarmup: true }));
      // Without warm-up: only the visible bars.
      const coldCloses = closes.slice(extra + item.warmup);
      const cold = item.definition.prepareData(contextFor(item.definition, seriesOf(coldCloses, T0), item.settings, [0, VISIBLE], undefined));
      const warmResult = compare(plotValues(warm, plot.key), reference, extra);
      const coldResult = compare(plotValues(cold, plot.key), reference, extra + item.warmup);
      t.diagnostic(`${item.label} ${plot.key ?? "line"}: warm-up max |Δ| ${warmResult.maxDiff.toExponential(3)}, missing ${warmResult.missing}; without warm-up max |Δ| ${coldResult.maxDiff.toExponential(3)}, missing ${coldResult.missing}`);
      assert.equal(warmResult.missing, 0, "with warm-up every visible value is drawn");
      assert.ok(coldResult.missing > 0 || coldResult.maxDiff > warmResult.maxDiff, "without warm-up the left edge is missing or off");
      assert.ok(warmResult.maxDiff <= coldResult.maxDiff, "warm-up never makes the visible values worse");
    }
  });
}

test("CE#541: SMA with warm-up is exact against the full history, whatever its length", () => {
  const closes = makeCloses(3_000 + 200 + VISIBLE);
  const reference = closes.map((_, i) => (i < 199 ? null : closes.slice(i - 199, i + 1).reduce((a, b) => a + b, 0) / 200));
  const warmCloses = closes.slice(3_000);
  const prepared = movingAverageIndicatorDefinition.prepareData(contextFor(movingAverageIndicatorDefinition, seriesOf(warmCloses, T0), { lines: [smaLine("sma-200", 200)] }, [200, 200 + VISIBLE], { indicatorWarmup: true }));
  const { maxDiff, missing } = compare(plotValues(prepared), reference, 3_000);
  assert.equal(missing, 0);
  assert.ok(maxDiff <= EPS, `max |Δ| ${maxDiff}`);
});

// ---------------------------------------------------------------------------------------------
// The unwarmed region and the legend
// ---------------------------------------------------------------------------------------------

test("CE#541: the unwarmed region is not drawn and is marked; with warm-up off nothing changes", () => {
  const closes = makeCloses(VISIBLE);
  for (const item of CASES) {
    const on = item.definition.prepareData(contextFor(item.definition, seriesOf(closes, T0), item.settings, [0, VISIBLE], { indicatorWarmup: true }));
    const off = item.definition.prepareData(contextFor(item.definition, seriesOf(closes, T0), item.settings, [0, VISIBLE], { indicatorWarmup: false }));
    const floor = item.warmup - 1;
    assert.equal(warmupDrawFloor({ chart: { indicatorWarmup: true } }, item.warmup), floor);
    assert.equal(warmupDrawFloor({ chart: { indicatorWarmup: false } }, item.warmup), 0);
    for (const plot of item.plots) {
      const onPoints = plotValues(on, plot.key);
      const offPoints = plotValues(off, plot.key);
      for (let i = 0; i < VISIBLE; i++) {
        if (i < floor) assert.equal(onPoints[i].value, null, `${item.label} ${plot.key ?? ""}[${i}] is still warming up`);
        else assert.equal(onPoints[i].value, offPoints[i].value, `${item.label} ${plot.key ?? ""}[${i}] warmed values are unchanged`);
      }
    }
    assert.deepEqual(readWarmupMeta(on), { bars: item.warmup, warmedFrom: floor, visibleUnwarmed: true });
    assert.equal(readWarmupMeta(off), null, "warm-up off adds no marker");
    const offReference = item.definition.prepareData(contextFor(item.definition, seriesOf(closes, T0), item.settings, [0, VISIBLE], undefined));
    for (const plot of item.plots) {
      assert.deepEqual(plotValues(off, plot.key).map((p) => p.value), plotValues(offReference, plot.key).map((p) => p.value), "off is the old behaviour");
    }
  }
  // EMA 50 has its own values from bar 49; warm-up hides 49..148 because they still lean on the seed.
  const ema = plotValues(movingAverageIndicatorDefinition.prepareData(contextFor(movingAverageIndicatorDefinition, seriesOf(closes, T0), { lines: [emaLine("ema-50", 50)] }, [0, VISIBLE], undefined)));
  assert.notEqual(ema[49].value, null);
});

test("CE#541: the legend says ısınıyor while part of the view is unwarmed", () => {
  assert.equal(warmingUpLabel(), "ısınıyor");
  const closes = makeCloses(VISIBLE);
  const labels = [];
  const canvas = new Proxy({}, {
    get: (_target, prop) => (prop === "measureText" ? (text) => ({ width: String(text).length * 6 }) : () => {}),
    set: () => true,
  });
  const view = { area: { left: 0, top: 0, width: 800, height: 400 }, colWidth: 4, xOfIndex: (i) => i * 4, yOfPrice: (p) => OFFSET + 50 - p };
  for (const indicatorWarmup of [true, false]) {
    const ctx = contextFor(movingAverageIndicatorDefinition, seriesOf(closes, T0), { lines: [emaLine("ema-50", 50)], showLastValueLabel: true }, [0, VISIBLE], { indicatorWarmup });
    const prepared = movingAverageIndicatorDefinition.prepareData(ctx);
    drawPriceOverlayLines({ ...ctx, ctx: canvas, view, queuePriceLabel: (_price, text) => labels.push({ indicatorWarmup, text }) }, prepared);
  }
  assert.equal(labels.length, 2);
  assert.match(labels[0].text, / · ısınıyor$/);
  assert.doesNotMatch(labels[1].text, /ısınıyor/);

  // Once the warm-up history covers the left edge the marker goes away.
  const covered = makeCloses(150 + VISIBLE);
  const ctx = contextFor(movingAverageIndicatorDefinition, seriesOf(covered, T0), { lines: [emaLine("ema-50", 50)] }, [150, 150 + VISIBLE], { indicatorWarmup: true });
  const prepared = movingAverageIndicatorDefinition.prepareData(ctx);
  labels.length = 0;
  drawPriceOverlayLines({ ...ctx, ctx: canvas, view, queuePriceLabel: (_price, text) => labels.push({ text }) }, prepared);
  assert.doesNotMatch(labels[0].text, /ısınıyor/);
});

test("CE#541: pane headers append ısınıyor from the prepared warm-up marker", () => {
  const source = fs.readFileSync(new URL("../src/features/indicators/IndicatorManager.ts", import.meta.url), "utf8");
  assert.match(source, /readWarmupMeta\(prepared\)\?\.visibleUnwarmed \? `\$\{label\} · \$\{warmingUpLabel\(\)\}` : label/);
  const closes = makeCloses(VISIBLE);
  const prepared = rsiIndicatorDefinition.prepareData(contextFor(rsiIndicatorDefinition, seriesOf(closes, T0), { period: 30 }, [0, VISIBLE], { indicatorWarmup: true }));
  assert.equal(readWarmupMeta(prepared)?.visibleUnwarmed, true);
});

// ---------------------------------------------------------------------------------------------
// Higher-timeframe moving averages
// ---------------------------------------------------------------------------------------------

function dailyCandles(count, lastEnd, seed = 7) {
  const closes = makeCloses(count, seed);
  return closes.map((close, i) => {
    const startTime = lastEnd - (count - i) * DAY;
    return { startTime, endTime: startTime + DAY, open: close, high: close + 2, low: close - 2, close };
  });
}

test("CE#541: a daily EMA 200 on a 1m chart reads the host's daily candles", (t) => {
  resetHigherTimeframeCandlesForTests();
  t.after(() => resetHigherTimeframeCandlesForTests());
  const market = "FIXTURE:htf";
  const today = Math.floor(Date.now() / DAY) * DAY;
  const candles = dailyCandles(700, today);
  seedHigherTimeframeCandles(market, "daily", candles, 700);
  // Two days of 1m bars: far too short to derive 200 daily closes from.
  const minuteCloses = makeCloses(2 * 1440, 99);
  const series = seriesOf(minuteCloses, today - 2 * DAY);
  const line = emaLine("d-200", 200, { timeframe: "daily" });
  const ctx = contextFor(movingAverageIndicatorDefinition, series, { lines: [line] }, [0, series.length], { market, timeframe: "1m", intervalMs: MINUTE, indicatorWarmup: true });
  const { result: prepared, counters } = countersDuring(() => movingAverageIndicatorDefinition.prepareData(ctx), "indicator.htf.");
  assert.equal(counters["indicator.htf.source"] >= 1, true, "the host's daily candles were used");
  assert.equal(counters["indicator.htf.derived"], undefined, "nothing derived from chart bars");
  const reference = refEma(candles.map((candle) => candle.close), 200);
  const points = plotValues(prepared);
  for (const point of points) {
    const time = point.time;
    // The value on a bar is the EMA of the last daily candle that closed at or before the bar.
    const lastClosed = candles.findLastIndex((candle) => candle.endTime <= time);
    assert.ok(Math.abs(point.value - reference[lastClosed]) <= EPS, `bar ${time}: ${point.value} vs ${reference[lastClosed]}`);
  }
  assert.equal(points.at(-1).value === points.at(0).value, false, "the line steps when a day closes");
});

test("CE#541: without the port the daily line derives from chart bars as before", (t) => {
  resetHigherTimeframeCandlesForTests();
  t.after(() => resetHigherTimeframeCandlesForTests());
  const today = Math.floor(Date.now() / DAY) * DAY;
  const series = seriesOf(makeCloses(4 * 1440, 5), today - 4 * DAY);
  const ctx = contextFor(movingAverageIndicatorDefinition, series, { lines: [smaLine("d-2", 2, { timeframe: "daily" })] }, [0, series.length], { market: "FIXTURE:none", intervalMs: MINUTE });
  const { result, counters } = countersDuring(() => movingAverageIndicatorDefinition.prepareData(ctx), "indicator.htf.");
  assert.equal(counters["indicator.htf.source"], undefined);
  assert.ok(counters["indicator.htf.derived"] >= 1);
  const bars = series.listReadonly();
  const dayClose = (d) => bars.filter((bar) => bar.startTime >= today - (4 - d) * DAY && bar.startTime < today - (3 - d) * DAY).at(-1).close;
  const points = plotValues(result);
  const last = points.at(-1);
  // Last bar is in day 3 (0-based): days 1 and 2 have closed.
  assert.ok(Math.abs(last.value - (dayClose(1) + dayClose(2)) / 2) <= EPS);
});

test("CE#541: higher-timeframe requests are cached and deduplicated per market and timeframe", async () => {
  resetHigherTimeframeCandlesForTests();
  const now = Date.UTC(2026, 11, 11, 10);
  const today = Math.floor(now / DAY) * DAY;
  const calls = [];
  let release;
  const fetch = (request) => {
    calls.push(request);
    return new Promise((resolve) => { release = () => resolve(dailyCandles(request.bars, today)); });
  };
  const first = requestHigherTimeframeCandles(fetch, { market: "M", timeframe: "daily", bars: 300 }, now);
  const second = requestHigherTimeframeCandles(fetch, { market: "M", timeframe: "daily", bars: 300 }, now);
  assert.equal(calls.length, 1, "an identical request in flight is shared");
  release();
  await Promise.all([first, second]);
  assert.equal(peekHigherTimeframeCandles("M", "daily").length, 300);
  await requestHigherTimeframeCandles(fetch, { market: "M", timeframe: "daily", bars: 200 }, now + 1000);
  assert.equal(calls.length, 1, "a fresh cache that holds enough candles answers without a request");
  const larger = requestHigherTimeframeCandles(fetch, { market: "M", timeframe: "daily", bars: 500 }, now + 2000);
  assert.equal(calls.length, 2, "asking for more candles fetches again");
  release();
  await larger;
  const nextDay = requestHigherTimeframeCandles(fetch, { market: "M", timeframe: "daily", bars: 200 }, today + DAY + HIGHER_TIMEFRAME_MS.daily);
  assert.equal(calls.length, 3, "after the next candle should have closed the cache refreshes");
  release();
  await nextDay;
  const other = requestHigherTimeframeCandles(fetch, { market: "N", timeframe: "daily", bars: 10 }, now);
  assert.equal(calls.length, 4, "another market has its own cache");
  release();
  await other;
  await requestHigherTimeframeCandles(() => Promise.reject(new Error("offline")), { market: "X", timeframe: "weekly", bars: 10 }, now);
  assert.equal(peekHigherTimeframeCandles("X", "weekly"), null, "a failed request leaves no cache and does not throw");
  resetHigherTimeframeCandlesForTests();
});

// ---------------------------------------------------------------------------------------------
// Network: warm-up bars are OHLC only and do not touch the cell budget
// ---------------------------------------------------------------------------------------------

function pipelineServices() {
  return {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPricePrecision: async () => 2,
    triggerAutoSync: () => {},
  };
}

/** Bars for every minute of [from, to], with one cell each unless the query asks for OHLC only. */
function universeAnswer(query, floor, ceiling) {
  const from = Math.max(floor, Math.ceil(query.from / MINUTE) * MINUTE);
  const to = Math.min(ceiling, query.to);
  const bars = [];
  for (let time = from; time <= to; time += MINUTE) {
    const close = OFFSET + Math.sin(time / MINUTE / 7) * 5;
    bars.push(historyBar(time, {
      open: close, high: close + 1, low: close - 1, close, volume: 10, delta: 2, count: 3,
      cells: query.includeFootprint === false ? [] : [{ priceBin: Math.round(close), buyVol: 6, sellVol: 4, count: 3, buyCount: 2, sellCount: 1, liquidationBuyVol: 0, liquidationSellVol: 0 }],
    }));
  }
  const coverage = {
    schemaVersion: 1, source: "binance-klines", instrument: query.markets?.[0] ?? query.market, ownership: "snapshot", status: "verified",
    requestedFrom: query.from, requestedTo: query.to, snapshotAt: ceiling + MINUTE, closedThrough: to, reasonCode: null,
  };
  return { bars, meta: { candleCoverage: coverage } };
}

test("CE#541: the warm-up request is OHLC only and the cell stream never reaches past the loaded window", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const end = Math.floor(Date.now() / MINUTE) * MINUTE - 2 * MINUTE;
  const from = end - 59 * MINUTE;
  const universeStart = end - 2_000 * MINUTE;
  const source = useFakeChartDataSource(t, { history: (query) => universeAnswer(query, universeStart, end) });
  const pipeline = new ChartDataPipeline({ market, intervalMs: MINUTE, priceStep: 1, services: pipelineServices() });
  t.after(() => pipeline.dispose?.());
  await pipeline.loadHistory({ from, to: end + MINUTE - 1, twoPhase: true, indicatorWarmupBars: 150 });

  const ohlcOnly = source.queriesOf("fetch").filter((query) => query.includeFootprint === false);
  const warmupQueries = ohlcOnly.filter((query) => query.to < from);
  assert.equal(warmupQueries.length, 1, "one extra request for the warm-up window");
  assert.equal(warmupQueries[0].from, from - 150 * MINUTE);
  assert.equal(warmupQueries[0].to, from - 1);
  const withCells = source.queries.filter((query) => query.includeFootprint !== false && query.kind !== "startRefresh" && query.kind !== "refreshStatus");
  assert.ok(withCells.length > 0, "the load still streams cells for its own window");
  for (const query of withCells) assert.ok(query.from >= from, `cell query from ${query.from} stays inside the loaded window (${from})`);

  const bars = pipeline.series.listReadonly();
  assert.equal(bars[0].startTime, from - 150 * MINUTE, "warm-up bars sit in front of the window");
  assert.equal(bars.length, 150 + 60);
  assert.ok(bars.slice(0, 150).every((bar) => bar.cells.size === 0), "warm-up bars carry no cells");
  assert.ok(bars.slice(150).every((bar) => bar.cells.size > 0), "the window's bars keep their cells");
  assert.equal(pipeline.indicatorWarmupLoadedBars(), 150);
});

test("CE#541: without warm-up the load sends exactly the requests it sent before", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const end = Math.floor(Date.now() / MINUTE) * MINUTE - 2 * MINUTE;
  const from = end - 59 * MINUTE;
  const source = useFakeChartDataSource(t, { history: (query) => universeAnswer(query, end - 2_000 * MINUTE, end) });
  const pipeline = new ChartDataPipeline({ market, intervalMs: MINUTE, priceStep: 1, services: pipelineServices() });
  t.after(() => pipeline.dispose?.());
  await pipeline.loadHistory({ from, to: end + MINUTE - 1, twoPhase: true });
  assert.equal(source.queries.filter((query) => query.to < from).length, 0, "nothing is asked for before the window");
  assert.equal(pipeline.series.listReadonly()[0].startTime, from);
  assert.equal(pipeline.indicatorWarmupLoadedBars(), 0);
});

test("CE#541: a later warm-up fetches only the missing OHLC bars and is clipped by the budget", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const end = Math.floor(Date.now() / MINUTE) * MINUTE - 2 * MINUTE;
  const from = end - 59 * MINUTE;
  const source = useFakeChartDataSource(t, { history: (query) => universeAnswer(query, end - 5_000 * MINUTE, end) });
  const pipeline = new ChartDataPipeline({ market, intervalMs: MINUTE, priceStep: 1, services: pipelineServices() });
  t.after(() => pipeline.dispose?.());
  await pipeline.loadHistory({ from, to: end + MINUTE - 1, twoPhase: true });
  const before = source.queries.length;

  assert.equal(await pipeline.loadIndicatorWarmup(30), true);
  let added = source.queries.slice(before);
  assert.equal(added.length, 1);
  assert.equal(added[0].kind, "fetch");
  assert.equal(added[0].includeFootprint, false, "OHLC only");
  assert.deepEqual([added[0].from, added[0].to], [from - 30 * MINUTE, from - 1]);
  assert.equal(pipeline.series.listReadonly()[0].startTime, from - 30 * MINUTE);

  assert.equal(await pipeline.loadIndicatorWarmup(30), false, "already covered: no request");
  assert.equal(source.queries.length, before + 1);

  assert.equal(await pipeline.loadIndicatorWarmup(50), true);
  added = source.queries.slice(before + 1);
  assert.equal(added.length, 1);
  assert.deepEqual([added[0].from, added[0].to], [from - 50 * MINUTE, from - 30 * MINUTE - 1], "only the 20 bars still missing");
  assert.equal(pipeline.indicatorWarmupLoadedBars(), 50);

  assert.equal(await pipeline.loadIndicatorWarmup(10_000, 120), true);
  assert.equal(pipeline.indicatorWarmupLoadedBars(), 120, "the budget clips a long period; the rest stays unwarmed");
  assert.equal(pipeline.series.listReadonly()[0].startTime, from - 120 * MINUTE);
  assert.ok(pipeline.series.listReadonly().slice(0, 120).every((bar) => bar.cells.size === 0));
  assert.ok(source.queries.slice(before).every((query) => query.includeFootprint === false));
});

// ---------------------------------------------------------------------------------------------
// Runtime and worker wiring
// ---------------------------------------------------------------------------------------------

// Main-thread and worker mount helpers follow tests/workerSubpaneInteraction513.test.mjs.

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(data) {
      for (const fn of [...listenersB]) fn({ data });
    },
    addEventListener(_type, fn) {
      listenersA.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersA.delete(fn);
    },
    start() {},
    close() {
      listenersA.clear();
    },
  };
  const portB = {
    postMessage(data) {
      for (const fn of [...listenersA]) fn({ data });
    },
    addEventListener(_type, fn) {
      listenersB.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersB.delete(fn);
    },
    start() {},
    close() {
      listenersB.clear();
    },
  };
  return { portA, portB };
}

function makeRecording2dContext(canvas, logTarget) {
  let fillStyle = "";
  let strokeStyle = "";
  let font = "";
  let textAlign = "left";
  let textBaseline = "alphabetic";
  let lineWidth = 1;
  let lineJoin = "miter";
  let lineCap = "butt";
  let globalAlpha = 1;
  let globalCompositeOperation = "source-over";
  let imageSmoothingEnabled = true;
  let tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  const record = (op, ...args) => {
    logTarget.ops.push({
      op,
      args,
      fillStyle,
      strokeStyle,
      lineWidth,
      globalAlpha,
      font,
      textAlign,
      textBaseline,
    });
  };

  return {
    canvas,
    get ops() { return logTarget.ops; },
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = String(v); },
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(v) { strokeStyle = String(v); },
    get font() { return font; },
    set font(v) { font = String(v); },
    get textAlign() { return textAlign; },
    set textAlign(v) { textAlign = String(v); },
    get textBaseline() { return textBaseline; },
    set textBaseline(v) { textBaseline = String(v); },
    get lineWidth() { return lineWidth; },
    set lineWidth(v) { lineWidth = Number(v); },
    get lineJoin() { return lineJoin; },
    set lineJoin(v) { lineJoin = String(v); },
    get lineCap() { return lineCap; },
    set lineCap(v) { lineCap = String(v); },
    get globalAlpha() { return globalAlpha; },
    set globalAlpha(v) { globalAlpha = Number(v); },
    get globalCompositeOperation() { return globalCompositeOperation; },
    set globalCompositeOperation(v) { globalCompositeOperation = String(v); },
    get imageSmoothingEnabled() { return imageSmoothingEnabled; },
    set imageSmoothingEnabled(v) { imageSmoothingEnabled = Boolean(v); },
    save() { record("save"); },
    restore() { record("restore"); },
    beginPath() { record("beginPath"); },
    rect(x, y, w, h) { record("rect", x, y, w, h); },
    roundRect(x, y, w, h, r) { record("roundRect", x, y, w, h, r); },
    arc(x, y, r, s, e) { record("arc", x, y, r, s, e); },
    clip() { record("clip"); },
    setTransform(a, b, c, d, e, f) {
      tx = { a, b, c, d, e, f };
      logTarget.transforms.push([a, b, c, d, e, f]);
    },
    getTransform() {
      return { ...tx };
    },
    translate(x, y) { record("translate", x, y); },
    scale(x, y) { record("scale", x, y); },
    clearRect(x, y, w, h) { record("clearRect", x, y, w, h); },
    fillRect(x, y, w, h) { record("fillRect", x, y, w, h); },
    strokeRect(x, y, w, h) { record("strokeRect", x, y, w, h); },
    fillText(text, x, y) { record("fillText", String(text), x, y); },
    strokeText(text, x, y) { record("strokeText", String(text), x, y); },
    measureText(text) {
      return { width: String(text ?? "").length * 6 };
    },
    moveTo(x, y) { record("moveTo", x, y); },
    lineTo(x, y) { record("lineTo", x, y); },
    stroke() { record("stroke"); },
    fill() { record("fill"); },
    closePath() { record("closePath"); },
    setLineDash(segments) { record("setLineDash", [...(segments ?? [])]); },
    drawImage() {},
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4) };
    },
    getImageData(_x, _y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4) };
    },
    putImageData() {},
    isContextLost() {
      return false;
    },
  };
}

function makeFreshContextRecordingCanvas(width = 640, height = 480) {
  const contexts = [];
  const canvas = {
    width,
    height,
    contexts,
    getContext(kind) {
      if (kind !== "2d") return null;
      const logTarget = { ops: [], transforms: [] };
      const ctx = makeRecording2dContext(canvas, logTarget);
      contexts.push(ctx);
      return ctx;
    },
  };
  return canvas;
}

async function mountMainChartRuntimeForTest(t, { history, initialHistoryBars, state, expectedBars }, width = 640, height = 480) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }
  t.after(() => configureChartHost(prevHost));
  const dataSource = useFakeChartDataSource(t, { history, initialHistoryBars });

  let registeredRuntime = null;
  configureChartHost({
    registerRuntime(_id, rt) { registeredRuntime = rt; },
    unregisterRuntime(_id, rt) { if (registeredRuntime === rt) registeredRuntime = null; },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => false,
  });

  const rafQueue = new Map();
  let nextRafId = 1;
  const FakeResizeObserver = class {
    observe() {}
    disconnect() {}
  };

  const docListeners = new Map();
  const canvasLogs = new Map();
  let doc;
  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const captured = new Set();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      dataset: {},
      className: "",
      tabIndex: -1,
      textContent: "",
      width: 0,
      height: 0,
      get ownerDocument() { return doc; },
      parentNode: null,
      parentElement: null,
      children,
      style: { cssText: "", width: "", height: "", cursor: "" },
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      appendChild(child) {
        child.parentNode = el;
        child.parentElement = el;
        children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) el.appendChild(n); },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children[idx] = next;
        next.parentNode = el.parentNode;
        next.parentElement = el.parentElement;
        el.parentNode = null;
        el.parentElement = null;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
        el.parentElement = null;
      },
      contains(target) { return target === el || children.some((c) => c === target || c.contains?.(target)); },
      getContext(kind) {
        if (kind !== "2d") return null;
        let logTarget = canvasLogs.get(el);
        if (!logTarget) {
          logTarget = { ops: [], transforms: [] };
          canvasLogs.set(el, logTarget);
        }
        return makeRecording2dContext(el, logTarget);
      },
      getBoundingClientRect() { return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0 }; },
      setPointerCapture(id) { captured.add(id); },
      releasePointerCapture(id) { captured.delete(id); },
      hasPointerCapture(id) { return captured.has(id); },
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatchEvent(ev) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
        return true;
      },
    };
    return el;
  };

  doc = {
    visibilityState: "visible",
    defaultView: null,
    head: null,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => doc.head.children.find((n) => n.id === id) ?? null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };
  doc.head = makeNode("head");
  const win = {
    devicePixelRatio: 1,
    location: { search: "?gpu=canvas2d" },
    performance: { now: () => Date.now() },
    document: doc,
    ResizeObserver: FakeResizeObserver,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  const panelRoot = makeNode("div");
  const services = {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPriceStepResult: async () => ({ step: 1, resolved: true }),
    fetchPricePrecision: async () => 2,
    getAnalysisContext: () => ({
      market: MARKET,
      profileSettings: { enabled: false },
      previousWeekStrategySettings: { enabled: false },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: false },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
      drawings: new DrawingManager(() => {}),
    }),
    notify() {},
    getAnalysisRevisionSnapshot: () => ({
      market: MARKET,
      revision: 1,
      canonical: { status: "complete", market: MARKET, runKey: `${MARKET}|1`, generation: 1, revision: 1, failedPeriods: [] },
    }),
    subscribeAnalysis: () => () => {},
    subscribeAnalysisRevision: () => () => {},
    updateAnalysisFromSeries() {},
    fetchNpocSnapshot: () => Promise.resolve({ levels: [] }),
    notifyActiveMarket() {},
    notifyInteractiveCandlesReady() {},
    notifyInteractiveHistorySettled() {},
    triggerAutoSync() {},
    isFootprintSyncBusy: () => false,
    notifyBarClose() {},
  };

  const surface = {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };

  const handle = mountChartRuntime(
    panelRoot,
    state,
    services,
    "main-warmup-541",
    surface,
    () => {},
  );

  for (let i = 0; i < 40 && (surface.status === "loading" || !registeredRuntime || registeredRuntime.pipeline.series.length < expectedBars); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(surface.status, "ready");
  assert.ok(registeredRuntime);
  assert.ok(registeredRuntime.pipeline.series.length >= expectedBars);

  const flushRafs = () => {
    for (let step = 0; step < 12 && rafQueue.size > 0; step++) {
      const [id, cb] = rafQueue.entries().next().value;
      rafQueue.delete(id);
      cb(0);
    }
  };
  flushRafs();

  const interactionCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "interaction");
  const annotationCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "annotation");
  assert.ok(interactionCanvas);
  assert.ok(annotationCanvas);

  return {
    handle,
    dataSource,
    runtime: registeredRuntime,
    flushRafs,
    interactionCanvas,
    interactionLog: canvasLogs.get(interactionCanvas),
    annotationLog: canvasLogs.get(annotationCanvas),
  };
}

async function mountWorkerRuntimeForTest(bars, width = 640, height = 480) {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const canvases = [];

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "worker-warmup-541",
    marketId: MARKET,
    timeframe: "1m",
    intervalMs: INTERVAL_MS,
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    createScratchCanvas: () => {
      const c = makeFreshContextRecordingCanvas(width, height);
      canvases.push(c);
      return c;
    },
  });
  runtime.attachPorts({
    mainPort: mainPorts.portB,
    historyPort: historyPorts.portB,
  });

  const bridge = new WorkerChartHostBridge({
    panelId: "worker-warmup-541",
    marketId: MARKET,
  });
  bridge.attachPorts({ mainPort: mainPorts.portA });

  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width, height, dpr: 1 },
      { role: "annotation", zIndex: 1, width, height, dpr: 1 },
      { role: "interaction", zIndex: 2, width, height, dpr: 1 },
    ],
    { width, height, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();

  bridge.sendStateUpdate({
    priceStep: 1,
    pricePrecision: 2,
  });
  await new Promise((r) => setTimeout(r, 0));

  historyPorts.portA.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId: "worker-warmup-541",
    marketId: MARKET,
    generation: 0,
    seq: 1,
    revision: 1,
    payload: {
      timeframe: "1m",
      hasMore: false,
      chunkIndex: 0,
      bars: bars.map((bar) => ({
        time: bar.startTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        delta: bar.delta,
        count: bar.count,
      })),
    },
  });

  assert.equal(canvases.length, 3, "worker must create gpu-scene, annotation, and interaction canvases");
  const annotationCanvas = canvases[1];
  const interactionCanvas = canvases[2];
  return {
    runtime,
    bridge,
    annotationCanvas,
    interactionCanvas,
  };
}

async function waitFor(predicate, label, rounds = 400) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("CE#541: the chart runtime keeps warm-up off by default, then loads it and the daily candles through the ports", async (t) => {
  resetHigherTimeframeCandlesForTests();
  t.after(() => resetHigherTimeframeCandlesForTests());
  let previousHeatmapSettings = null;
  try { previousHeatmapSettings = orderbookHeatmapSettingsSource(); } catch { previousHeatmapSettings = null; }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ mode: "off", unit: "usd", bucketStep: 0, single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }),
    onChange: () => () => {},
  });
  t.after(() => { if (previousHeatmapSettings) configureOrderbookHeatmapSettingsSource(previousHeatmapSettings); });
  const previousIndicatorSource = tryIndicatorDataSource();
  t.after(() => configureIndicatorDataSource(previousIndicatorSource));
  const today = Math.floor(Date.now() / DAY) * DAY;
  const htfCalls = [];
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchHigherTimeframeOhlc: async (request) => {
      htfCalls.push(request);
      return dailyCandles(request.bars, today);
    },
  });

  const end = Math.floor(Date.now() / MINUTE) * MINUTE;
  const universeStart = end - 5_000 * MINUTE;
  const instance = {
    id: "ma-541", type: "moving-average", title: "MA", visible: true, paneId: "price", order: 0, placement: "price-overlay",
    settings: { ...movingAverageIndicatorDefinition.defaultSettings(), lines: [emaLine("ema-50", 50), emaLine("d-200", 200, { timeframe: "daily" })] },
  };
  const mounted = await mountMainChartRuntimeForTest(t, {
    history: (query) => universeAnswer(query, universeStart, end),
    initialHistoryBars: 300,
    expectedBars: 250,
    state: { type: "chart", market: MARKET, timeframe: "1m", scaleMode: "linear", chartType: "footprint", candles: true, indicators: [instance] },
  });
  const { runtime, dataSource } = mounted;
  try {

    // The lazy definition loads, then the daily candles are asked for once, OHLC only.
    await waitFor(() => htfCalls.length > 0, "the daily candle request");
    assert.equal(htfCalls.length, 1);
    assert.equal(htfCalls[0].market, MARKET);
    assert.equal(htfCalls[0].timeframe, "daily");
    assert.ok(htfCalls[0].bars >= 600, `EMA 200 asks 3×200 daily candles plus the chart's span, got ${htfCalls[0].bars}`);
    await waitFor(() => peekHigherTimeframeCandles(MARKET, "daily") !== null, "the daily candle cache");

    assert.equal(runtime.getIndicatorWarmup(), false, "warm-up is off by default");
    const firstBefore = runtime.pipeline.series.at(0).startTime;
    assert.equal(dataSource.queries.filter((query) => query.to !== undefined && query.to < firstBefore).length, 0, "off: nothing is loaded in front of the window");

    const before = dataSource.queries.length;
    runtime.setIndicatorWarmup(true);
    assert.equal(runtime.getIndicatorWarmup(), true);
    await waitFor(() => runtime.pipeline.series.at(0).startTime < firstBefore, "the warm-up bars");
    const added = dataSource.queries.slice(before).filter((query) => query.kind === "fetch");
    assert.equal(added.length, 1, "one extra request");
    assert.equal(added[0].includeFootprint, false, "the extra request is OHLC only");
    assert.deepEqual([added[0].from, added[0].to], [firstBefore - 150 * MINUTE, firstBefore - 1], "sized by EMA 50's 3×period; the daily line warms up on its own candles");
    assert.equal(dataSource.queries.slice(before).filter((query) => query.includeFootprint !== false && (query.kind === "stream" || query.kind === "collect" || query.kind === "fetch")).length, 0, "no cell request");
    assert.equal(runtime.pipeline.series.at(0).startTime, firstBefore - 150 * MINUTE);
    assert.equal(htfCalls.length, 1, "the daily candles are cached, not asked for again");
  } finally {
    // Before the after-hooks put the previous chart host back.
    mounted.handle.dispose();
  }
});

test("CE#541: the worker runtime mirrors the warm-up switch and the daily candles", async (t) => {
  resetHigherTimeframeCandlesForTests();
  t.after(() => resetHigherTimeframeCandlesForTests());
  const closes = makeCloses(40);
  const bars = closes.map((close, i) => ({ startTime: 1_700_000_040_000 + i * MINUTE, open: close, high: close + 1, low: close - 1, close, volume: 10, delta: 0, count: 1 }));
  const worker = await mountWorkerRuntimeForTest(bars);
  t.after(() => { worker.runtime.dispose(); worker.bridge.dispose(); });
  assert.equal(worker.runtime.indicatorWarmup, false, "off by default in the worker too");
  worker.bridge.sendIndicatorWarmup(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(worker.runtime.indicatorWarmup, true);
  const today = Math.floor(Date.now() / DAY) * DAY;
  const candles = dailyCandles(30, today);
  worker.bridge.sendHigherTimeframeCandles(MARKET, "daily", candles);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(peekHigherTimeframeCandles(MARKET, "daily").map((candle) => candle.close), candles.map((candle) => candle.close));
  worker.bridge.sendIndicatorWarmup(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(worker.runtime.indicatorWarmup, false);
});
