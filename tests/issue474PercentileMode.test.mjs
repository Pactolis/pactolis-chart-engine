import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { rollingZScore, DAY_MS, DEFAULT_ZSCORE_MIN_SPAN_MS } = await import("../dist/core/analysis/rollingZScore.js");
const { chartLocale, configureChartLocale } = await import("../dist/core/chartLocale.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const {
  computeVenueNativeZSeries,
  resetWhaleCrowdCachesForTests,
  whaleVsCrowdIndicatorDefinition,
} = await import("../dist/features/indicators/builtins/whaleVsCrowd.js");
const {
  fundingRegimeIndicatorDefinition,
  resetFundingRegimeCachesForTests,
} = await import("../dist/features/indicators/builtins/fundingRegime.js");

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

async function loadRollingPercentile() {
  try {
    return await import("../dist/core/analysis/rollingPercentile.js");
  } catch {
    return null;
  }
}

function makeSeries(startTime, count, intervalMs = HOUR_MS) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  series.loadBars(
    Array.from({ length: count }, (_, i) => ({
      startTime: startTime + i * intervalMs,
      open: 90_000,
      high: 90_100,
      low: 89_900,
      close: 90_050,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
      cellRevision: 0,
    })),
  );
  return series;
}

function makeCanvasMock() {
  const fillTexts = [];
  const dashedLines = [];
  const strokes = [];
  let currentDash = [];
  let currentStrokeStyle = "";
  let path = [];
  const ctx = {
    font: "",
    fillStyle: "",
    get strokeStyle() {
      return currentStrokeStyle;
    },
    set strokeStyle(v) {
      currentStrokeStyle = String(v);
    },
    lineWidth: 1,
    lineJoin: "round",
    lineCap: "round",
    globalAlpha: 1,
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    setLineDash(d) {
      currentDash = [...d];
    },
    beginPath() {
      path = [];
    },
    moveTo(x, y) {
      path.push({ op: "moveTo", x, y });
    },
    lineTo(x, y) {
      path.push({ op: "lineTo", x, y });
    },
    stroke() {
      if (currentDash.length === 2 && path.length === 2 && path[0].y === path[1].y) {
        dashedLines.push({ y: path[0].y, dash: [...currentDash], color: currentStrokeStyle });
      } else if (path.length > 0) {
        strokes.push({ color: currentStrokeStyle, ops: path.map((p) => ({ ...p })) });
      }
    },
    fillRect() {},
    strokeRect() {},
    roundRect() {},
    fill() {},
    arc() {},
    measureText(text) {
      return { width: String(text).length * 5 };
    },
    fillText(text, x, y) {
      fillTexts.push({ text: String(text), x, y });
    },
  };
  return { ctx, fillTexts, dashedLines, strokes };
}

function withLocale(localeTag, fn) {
  let prev = null;
  try {
    prev = chartLocale();
  } catch {
    prev = null;
  }
  configureChartLocale({
    locale: () => localeTag,
    timeZone: () => "UTC",
    translate: (key) => key,
    onLocaleChange: () => () => {},
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureChartLocale(prev);
  }
}

function withSource(overrides, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    ...overrides,
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

test("#474: rollingPercentile enforces 7d + 14-sample warm-up, mid-rank tie rule, and RollingPercentileWindow parity", async () => {
  const mod = await loadRollingPercentile();
  assert.ok(mod && typeof mod.rollingPercentile === "function", "rollingPercentile module must export rollingPercentile");
  assert.equal(typeof mod.RollingPercentileWindow, "function", "RollingPercentileWindow must be exported");

  // 1. Mid-rank tie rule: prior window [10, 20, 20, 30], evaluating 20 -> (1 + 0.5 * 2) / 4 * 100 = 50
  const tieSamples = [
    { t: T0 + 0 * HOUR_MS, value: 10 },
    { t: T0 + 1 * HOUR_MS, value: 20 },
    { t: T0 + 2 * HOUR_MS, value: 20 },
    { t: T0 + 3 * HOUR_MS, value: 30 },
    { t: T0 + 4 * HOUR_MS, value: 20 },
  ];
  const tieRes = mod.rollingPercentile(tieSamples, {
    windowMs: 10 * HOUR_MS,
    minSpanMs: 4 * HOUR_MS,
    minSamples: 4,
  });
  assert.equal(tieRes[0].percentile, null);
  assert.equal(tieRes[3].percentile, null);
  assert.equal(tieRes[3].insufficientData, true);
  assert.equal(tieRes[4].insufficientData, false);
  assert.equal(tieRes[4].percentile, 50);

  // 2. Default warm-up requires BOTH spanMs >= 7d AND minSamples >= 14
  const sparseSamples = Array.from({ length: 10 }, (_, i) => ({
    t: T0 + i * DAY_MS,
    value: i * 0.01,
  }));
  const sparseRes = mod.rollingPercentile(sparseSamples);
  // At day 9: span is 9d >= 7d, but sample count is only 9 < 14 -> still null
  assert.equal(sparseRes[9].percentile, null);
  assert.equal(sparseRes[9].insufficientData, true);

  // Dense hourly samples over 9 days: first 168 points (0..167) have span < 7d -> null; index 168 has span 7d & 168 >= 14 samples
  const denseSamples = Array.from({ length: 9 * 24 }, (_, i) => ({
    t: T0 + i * HOUR_MS,
    value: i === 50 ? Number.NaN : Math.sin(i / 5),
  }));
  const denseRes = mod.rollingPercentile(denseSamples);
  const sevenDayIdx = DEFAULT_ZSCORE_MIN_SPAN_MS / HOUR_MS;
  for (let i = 0; i < sevenDayIdx; i++) {
    assert.equal(denseRes[i].percentile, null, `index ${i} (<7d) must be null`);
    assert.equal(denseRes[i].insufficientData, true);
  }
  assert.equal(denseRes[sevenDayIdx].insufficientData, false);
  assert.ok(Number.isFinite(denseRes[sevenDayIdx].percentile));

  // 3. Incremental RollingPercentileWindow parity with batch rollingPercentile (including eviction & NaN)
  const win = new mod.RollingPercentileWindow({ windowMs: 3 * DAY_MS, minSpanMs: DAY_MS, minSamples: 14 });
  const batch = mod.rollingPercentile(denseSamples, { windowMs: 3 * DAY_MS, minSpanMs: DAY_MS, minSamples: 14 });
  const inc = denseSamples.map((s) => win.push(s.t, s.value));
  assert.equal(inc.length, batch.length);
  for (let i = 0; i < batch.length; i++) {
    assert.equal(inc[i].percentile, batch[i].percentile);
    assert.equal(inc[i].insufficientData, batch[i].insufficientData);
    assert.equal(inc[i].count, batch[i].count);
  }
});

test("#474: heavy-tailed synthetic series exposes z-score > 2 distortion while percentile band accurately marks ~5% tail", async () => {
  const mod = await loadRollingPercentile();
  assert.ok(mod && typeof mod.rollingPercentile === "function", "rollingPercentile must exist");

  // Deterministic PRNG + skewed heavy-tailed Pareto-like positive tail series (30d window, 60d total hourly = 1440 points)
  let seed = 0x12345678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed + 0.5) / 4294967296;
  };
  const samples = Array.from({ length: 60 * 24 }, (_, i) => {
    const u = rand();
    // Heavy right tail (alpha = 1.6 Pareto shifted, capped to finite values): high kurtosis inflates std
    const pareto = Math.pow(1 - u, -1 / 1.6) - 1;
    const value = i % 120 === 0 ? 45 + pareto : pareto;
    return { t: T0 + i * HOUR_MS, value };
  });

  const zRes = rollingZScore(samples, { windowMs: 30 * DAY_MS, minSpanMs: DEFAULT_ZSCORE_MIN_SPAN_MS });
  const pRes = mod.rollingPercentile(samples, { windowMs: 30 * DAY_MS, minSpanMs: DEFAULT_ZSCORE_MIN_SPAN_MS });

  const startEval = 30 * 24;
  let zExceed = 0;
  let pExceed = 0;
  let total = 0;
  for (let i = startEval; i < samples.length; i++) {
    total += 1;
    if (zRes[i].zScore !== null && zRes[i].zScore > 2) zExceed += 1;
    if (pRes[i].percentile !== null && pRes[i].percentile > 95) pExceed += 1;
  }

  const zRate = (zExceed / total) * 100;
  const pRate = (pExceed / total) * 100;
  console.log(`[#474] heavy-tail (n=${total}): z>2 rate=${zRate.toFixed(2)}%, p>95 rate=${pRate.toFixed(2)}%`);

  // Under heavy right-tailed spikes, sample std is inflated so z > 2 under-marks (< 3.5%),
  // whereas percentile > 95 stays calibrated around 5% (+/- 2%).
  assert.ok(zRate < 3.5, `Expected heavy-tail z>2 under-marking (<3.5%), got ${zRate.toFixed(2)}%`);
  assert.ok(pRate >= 3.5 && pRate <= 7.0, `Expected percentile>95 near 5%, got ${pRate.toFixed(2)}%`);
});

test("#474: evaluateWeightedPercentile and percentileTier enforce Kish n_eff >= 14 and tier thresholds", async () => {
  const mod = await loadRollingPercentile();
  assert.ok(mod && typeof mod.evaluateWeightedPercentile === "function", "evaluateWeightedPercentile must be exported");
  assert.ok(typeof mod.percentileTier === "function", "percentileTier must be exported");

  // 20 events spanning 8 days with equal weight -> n_eff = 20 >= 14
  const evenEvents = Array.from({ length: 20 }, (_, i) => ({
    t: T0 + i * 9 * HOUR_MS,
    value: i + 1,
    weight: 8 * HOUR_MS,
  }));
  const evalEven = mod.evaluateWeightedPercentile(evenEvents, T0 + 20 * 9 * HOUR_MS, 10.5);
  assert.equal(evalEven.insufficientData, false);
  assert.ok(Math.abs(evalEven.percentile - 50) < 1e-9);

  // One dominant weight destroys Kish n_eff -> must return null
  const skewedEvents = evenEvents.map((e, i) => ({
    ...e,
    weight: i === 0 ? 10_000 * HOUR_MS : HOUR_MS,
  }));
  const evalSkewed = mod.evaluateWeightedPercentile(skewedEvents, T0 + 20 * 9 * HOUR_MS, 10.5);
  assert.equal(evalSkewed.insufficientData, true);
  assert.equal(evalSkewed.percentile, null);
  assert.ok(evalSkewed.effectiveSamples < 14);

  // percentileTier defaults: <5 / >95 extreme, <10 / >90 unusual
  assert.equal(mod.percentileTier(3), "extreme-low");
  assert.equal(mod.percentileTier(7), "unusual-low");
  assert.equal(mod.percentileTier(50), "normal");
  assert.equal(mod.percentileTier(92), "unusual-high");
  assert.equal(mod.percentileTier(97), "extreme-high");
  assert.equal(mod.percentileTier(null), null);
});

test("#474: rollingPercentile O(log n) handles 10,000 bars within tight frame budget", async () => {
  const mod = await loadRollingPercentile();
  assert.ok(mod && typeof mod.rollingPercentile === "function", "rollingPercentile must exist");

  // 10,000 5m bars (~34.7 days -> window holds 8,640 items)
  const samples = Array.from({ length: 10_000 }, (_, i) => ({
    t: T0 + i * 5 * MIN_MS,
    value: Math.sin(i / 19) + 0.5 * Math.cos(i / 7),
  }));
  // Warm JIT
  mod.rollingPercentile(samples.slice(0, 500));

  const t0 = performance.now();
  const res = mod.rollingPercentile(samples, { windowMs: 30 * DAY_MS, minSpanMs: DEFAULT_ZSCORE_MIN_SPAN_MS });
  const elapsedMs = performance.now() - t0;
  const perBarUs = (elapsedMs * 1000) / samples.length;
  console.log(`[#474] 10k-bar rollingPercentile elapsed: ${elapsedMs.toFixed(2)}ms (${perBarUs.toFixed(2)} us/bar)`);

  assert.equal(res.length, 10_000);
  assert.ok(Number.isFinite(res[9_999].percentile));
  assert.ok(elapsedMs < 1500, `Expected O(log n) 10k-bar run < 1500ms, got ${elapsedMs.toFixed(2)}ms`);
});

test("#474: whaleVsCrowd supports percentile mode with 0..100 scale, 50 baseline, 10/90/5/95 dashed lines, and warming guard", () => {
  resetWhaleCrowdCachesForTests();

  const fields = whaleVsCrowdIndicatorDefinition.settingsSchema.sections.flatMap((s) => s.fields);
  const modeField = fields.find((f) => f.key === "mode");
  assert.deepEqual(modeField?.options?.map((o) => o.value), ["zScore", "percentile", "spread", "ratios"]);
  assert.equal(whaleVsCrowdIndicatorDefinition.defaultSettings().mode, "zScore");

  const zWindowField = fields.find((f) => f.key === "zWindowDays");
  assert.deepEqual(zWindowField?.visibleWhen, { key: "mode", values: ["zScore", "percentile"] });

  const startMs = T0;
  const count = (10 * DAY_MS) / HOUR_MS;
  const binancePts = Array.from({ length: count }, (_, i) => ({
    t: startMs + (i + 1) * HOUR_MS,
    whaleRatio: 1.4 + 0.25 * Math.sin(i / 8),
    crowdRatio: 1.0 + 0.08 * Math.cos(i / 11),
    resolution: "1h",
    source: "backend",
  }));

  const native = computeVenueNativeZSeries({ venue: "binance", status: "ready", points: binancePts }, 30);
  assert.ok(Number.isFinite(native.points[native.points.length - 1].percentile));

  const series = makeSeries(startMs + 9 * DAY_MS, 24, HOUR_MS);
  const canvasMock = makeCanvasMock();
  const settings = { ...whaleVsCrowdIndicatorDefinition.defaultSettings(), mode: "percentile", showAxisTicks: false };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 132 };
  view.colWidth = 20;
  view.offsetX = 0;
  const ctx = {
    ctx: canvasMock.ctx,
    view,
    series,
    rect: { top: 0, height: 132 },
    range: [0, 24],
    instance: { id: "wc-pct-1", type: "whale-vs-crowd", title: "Whale vs Crowd", visible: true, paneId: "p-wc", order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
    requestRefresh() {},
  };

  withLocale("en-US", () => {
    const prepared = withSource({
      requestWhaleCrowdSeries: () => ({
        status: "ready",
        data: {
          status: "ready",
          source: "backend",
          venues: [{ venue: "binance", status: "ready", points: binancePts }],
        },
      }),
    }, () => whaleVsCrowdIndicatorDefinition.prepareData(ctx));

    assert.equal(prepared.status, "ok");
    assert.deepEqual(prepared.range, { min: 0, max: 100, baseline: 50 });

    whaleVsCrowdIndicatorDefinition.drawSubPane(ctx, prepared);
    // 4 dashed threshold lines at 10, 90, 5, 95
    assert.equal(canvasMock.dashedLines.length, 4);
    const header = whaleVsCrowdIndicatorDefinition.getHeaderLabel({ settings, chart: ctx.chart, prepared });
    assert.ok(/Percentile|Yüzdelik/.test(header), `Expected percentile in header: ${header}`);
  });
});

test("#474: fundingRegime supports percentile mode with weighted mid-rank, 0..100 scale, and 10/90/5/95 dashed lines", () => {
  resetFundingRegimeCachesForTests();

  const fields = fundingRegimeIndicatorDefinition.settingsSchema.sections.flatMap((s) => s.fields);
  const modeField = fields.find((f) => f.key === "mode");
  assert.deepEqual(
    modeField?.options?.map((o) => o.value),
    ["zScore", "percentile", "fundingRate", "predictedFundingRate", "spread"],
  );
  assert.equal(fundingRegimeIndicatorDefinition.defaultSettings().mode, "zScore");

  const zWindowField = fields.find((f) => f.key === "zWindowDays");
  assert.deepEqual(zWindowField?.visibleWhen, { key: "mode", values: ["zScore", "percentile"] });
  const zSourceField = fields.find((f) => f.key === "zSource");
  assert.deepEqual(zSourceField?.visibleWhen, { key: "mode", values: ["zScore", "percentile"] });

  const startMs = T0;
  const totalHours = 12 * 24;
  const aggPoints = Array.from({ length: totalHours }, (_, i) => ({
    t: startMs + (i + 1) * HOUR_MS,
    rate8h: 0.0001 + Math.sin(i / 6) * 0.00005,
    venues: ["binancef", "bybitf", "okxf", "hyperliquid"],
  }));

  const series = makeSeries(startMs + 10 * DAY_MS, 24, HOUR_MS);
  const canvasMock = makeCanvasMock();
  const settings = { ...fundingRegimeIndicatorDefinition.defaultSettings(), mode: "percentile", showAxisTicks: false };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 120 };
  view.colWidth = 20;
  view.offsetX = 0;
  const ctx = {
    ctx: canvasMock.ctx,
    view,
    series,
    rect: { top: 0, height: 120 },
    range: [0, 24],
    instance: { id: "fr-pct-1", type: "funding-regime", title: "Funding Regime", visible: true, paneId: "p-fr", order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
    requestRefresh() {},
  };

  withLocale("en-US", () => {
    const prepared = withSource({
      requestVenueFundingSeries: () => ({
        status: "ready",
        data: {
          market: "BTCUSDT",
          from: startMs,
          to: startMs + totalHours * HOUR_MS,
          venues: ["binancef", "bybitf", "okxf", "hyperliquid"],
          series: [],
          aggregate: {
            source: "backend",
            points: aggPoints,
            current: null,
            excludedVenues: [],
          },
        },
      }),
    }, () => fundingRegimeIndicatorDefinition.prepareData(ctx));

    assert.equal(prepared.status, "ok");
    assert.deepEqual(prepared.range, { min: 0, max: 100, baseline: 50 });
    assert.ok(prepared.points.every((p) => Number.isFinite(p.value) && p.value >= 0 && p.value <= 100));

    fundingRegimeIndicatorDefinition.drawSubPane(ctx, prepared);
    assert.equal(canvasMock.dashedLines.length, 4);
    const header = fundingRegimeIndicatorDefinition.getHeaderLabel({ settings, chart: ctx.chart, prepared });
    assert.ok(/30d/.test(header), `Expected 30d window in header: ${header}`);
    assert.ok(/Percentile|Yüzdelik/.test(header), `Expected percentile label in header: ${header}`);
  });
});
