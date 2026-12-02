import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const {
  alignVenueSeriesToHourEnd,
  buildHourlyFundingTimeline,
  fundingRegimeIndicatorDefinition,
  resetFundingRegimeCachesForTests,
} = await import("../dist/features/indicators/builtins/fundingRegime.js");

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

function makeSeries(startTime, count, intervalMs = HOUR_MS) {
  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  series.loadBars(
    Array.from({ length: count }, (_, i) => ({
      startTime: startTime + i * intervalMs,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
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

function makeCtx(series, settingsOverrides = {}, extra = {}) {
  const settings = { ...fundingRegimeIndicatorDefinition.defaultSettings(), ...settingsOverrides };
  const view = new View();
  view.area = { left: 0, top: 0, width: 1000, height: 120 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: extra.ctx ?? {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: extra.range ?? [0, series.length],
    instance: {
      id: extra.id ?? `fr-issue-test-${Math.random()}`,
      type: "funding-regime",
      title: "Funding Regime",
      visible: true,
      paneId: "pane-fr",
      order: 0,
      settings,
    },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: extra.timeframe ?? "1h",
      intervalMs: series.config.intervalMs,
      ...(extra.asOfTime !== undefined ? { asOfTime: extra.asOfTime } : {}),
    },
    requestRefresh() {},
  };
}

function withFundingSource(responseBuilder, fn) {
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
    requestVenueFundingSeries: (input) => ({
      status: "ready",
      data: responseBuilder(input),
    }),
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

test("#457: strict point-in-time causality eliminates retrospective look-ahead and sub-hourly replay repainting", () => {
  // 1. Single 8h settlement ONLY at T0 + 8h must NOT leak backward into T0+1h .. T0+7h
  const futureOnly8h = {
    venue: "binancef",
    intervalHours: 8,
    settled: [{ t: T0 + 8 * HOUR_MS, rate: 0.0008, intervalHours: 8, rate8h: 0.0008 }],
    current: null,
  };
  for (let h = 0; h <= 7; h += 1) {
    assert.equal(
      alignVenueSeriesToHourEnd(futureOnly8h, T0 + h * HOUR_MS),
      null,
      `hour T0+${h}h must NOT see future settlement at T0+8h`,
    );
  }
  assert.equal(alignVenueSeriesToHourEnd(futureOnly8h, T0 + 8 * HOUR_MS)?.rate8h, 0.0008);

  // 2. Causal forward carry: T0 settled carries T0..T0+7h, then transitions at T0+8h
  const causal8h = {
    venue: "binancef",
    intervalHours: 8,
    settled: [
      { t: T0, rate: 0.0001, intervalHours: 8, rate8h: 0.0001 },
      { t: T0 + 8 * HOUR_MS, rate: 0.0009, intervalHours: 8, rate8h: 0.0009 },
    ],
    current: null,
  };
  assert.equal(alignVenueSeriesToHourEnd(causal8h, T0 + 3 * HOUR_MS)?.rate8h, 0.0001);
  assert.equal(alignVenueSeriesToHourEnd(causal8h, T0 + 8 * HOUR_MS)?.rate8h, 0.0009);

  // 3. Sub-hourly (15m) replay invariance: candle [07:00, 07:15) must read 0.0001 whether asOfTime is 04:00 or 09:00
  resetFundingRegimeCachesForTests();
  const series15m = makeSeries(T0, 40, 15 * 60_000); // 10 hours of 15m bars: T0 .. T0+9h45m
  const buildResp = () => ({
    market: "BTCUSDT",
    from: T0,
    to: T0 + 10 * HOUR_MS,
    venues: ["binancef"],
    series: [causal8h],
  });

  const replayEarly = withFundingSource(buildResp, () =>
    fundingRegimeIndicatorDefinition.prepareData(
      makeCtx(series15m, { mode: "fundingRate", zSource: "venues", exchanges: { binancef: true, bybitf: false, okxf: false, hyperliquid: false } }, [0, 40], {
        timeframe: "15m",
        asOfTime: T0 + 4 * HOUR_MS,
        id: "fr-457-replay-early",
      }),
    ),
  );
  const replayLate = withFundingSource(buildResp, () =>
    fundingRegimeIndicatorDefinition.prepareData(
      makeCtx(series15m, { mode: "fundingRate", zSource: "venues", exchanges: { binancef: true, bybitf: false, okxf: false, hyperliquid: false } }, [0, 40], {
        timeframe: "15m",
        asOfTime: T0 + 9 * HOUR_MS,
        id: "fr-457-replay-late",
      }),
    ),
  );

  // Candle 28 is [07:00, 07:15) -> strictly <= asOfTime early? wait candle 16 is [04:00, 04:15); compare bars [0..16)
  for (let i = 0; i < 16; i += 1) {
    assert.equal(
      replayLate.points[i]?.value,
      replayEarly.points[i]?.value,
      `causal replay bar ${i} must never repaint after later settlement arrives`,
    );
  }
  // Specifically bar 28 [07:00, 07:15) in replayLate must read T0 settlement (0.0001), NOT 08:00 (0.0009)
  assert.equal(replayLate.points[28]?.value, 0.0001);
  // Bar 32 [08:00, 08:15) reads T0+8h settlement (0.0009)
  assert.equal(replayLate.points[32]?.value, 0.0009);
});

test("#458: current predicted funding & spread never leak onto historical hours in venues or aggregate mode", () => {
  // Venues mode: historical settled hours + current quote at T0 + 8h30m (live bucket = T0 + 9h)
  const timelineA = buildHourlyFundingTimeline(
    {
      market: "BTCUSDT",
      from: T0,
      to: T0 + 9 * HOUR_MS,
      venues: ["binancef", "bybitf"],
      series: [
        {
          venue: "binancef",
          intervalHours: 8,
          settled: [
            { t: T0, rate: 0.0002, intervalHours: 8, rate8h: 0.0002 },
            { t: T0 + 8 * HOUR_MS, rate: 0.0004, intervalHours: 8, rate8h: 0.0004 },
          ],
          current: { t: T0 + 8 * HOUR_MS + 1_800_000, rate: 0.0010, rate8h: 0.0010 },
        },
        {
          venue: "bybitf",
          intervalHours: 4,
          settled: [], // Empty settled history MUST NOT smear current across all past hours!
          current: { t: T0 + 8 * HOUR_MS + 1_800_000, rate: 0.0005, rate8h: 0.0010 },
        },
      ],
    },
    ["binancef", "bybitf"],
    "venues",
    T0,
    T0 + 9 * HOUR_MS,
  );

  // Every historical hour (T0..T0+8h) must have NaN predicted & NaN spread, and ignore empty-settled bybitf current!
  for (let i = 0; i <= 8; i += 1) {
    assert.equal(Number.isNaN(timelineA[i].predictedFundingRate), true, `venues hist hour ${i} predicted must be NaN`);
    assert.equal(Number.isNaN(timelineA[i].spread), true, `venues hist hour ${i} spread must be NaN`);
    assert.equal(timelineA[i].fundingRate, i < 8 ? 0.0002 : 0.0004);
  }
  const liveVenuePt = timelineA.find((p) => p.t === T0 + 9 * HOUR_MS);
  assert.ok(liveVenuePt);
  assert.ok(Math.abs(liveVenuePt.predictedFundingRate - 0.0010) < 1e-12);
  // Live spread = current (0.0010) - last settled (0.0004) = +0.0006 (NOT 0!)
  assert.ok(Math.abs(liveVenuePt.spread - 0.0006) < 1e-12);

  // Aggregate mode: historical hours get NaN predicted/spread; changing current doesn't alter past hours
  const makeAggTimeline = (currentRate) =>
    buildHourlyFundingTimeline(
      {
        market: "BTCUSDT",
        from: T0,
        to: T0 + 9 * HOUR_MS,
        venues: ["binancef"],
        series: [],
        aggregate: {
          points: Array.from({ length: 9 }, (_, h) => ({
            t: T0 + h * HOUR_MS,
            rate8h: 0.0003,
            venues: ["binancef"],
          })),
          current: { t: T0 + 8 * HOUR_MS + 1_800_000, rate8h: currentRate, venues: ["binancef"] },
        },
      },
      ["binancef"],
      "aggregate",
      T0,
      T0 + 9 * HOUR_MS,
    );

  const agg1 = makeAggTimeline(0.0012);
  const agg2 = makeAggTimeline(0.0099);
  for (let i = 0; i <= 8; i += 1) {
    assert.equal(Number.isNaN(agg1[i].predictedFundingRate), true, `agg hist hour ${i} predicted must be NaN`);
    assert.equal(Number.isNaN(agg1[i].spread), true, `agg hist hour ${i} spread must be NaN`);
    assert.equal(agg1[i].spread, agg2[i].spread); // NaN === NaN via assertion below? Check both NaN + fundingRate equal
    assert.equal(agg1[i].fundingRate, agg2[i].fundingRate);
  }
  const liveAgg = agg1.find((p) => p.t === T0 + 9 * HOUR_MS);
  assert.ok(liveAgg);
  assert.ok(Math.abs(liveAgg.predictedFundingRate - 0.0012) < 1e-12);
  assert.ok(Math.abs(liveAgg.spread - 0.0009) < 1e-12);
});

test("#459: event-based time-weighted rolling Z-score removes 8h sawtooth decay, enforces strong warm-up, and preserves live reaction", () => {
  resetFundingRegimeCachesForTests();

  // 1. Pure 8h venue over 12 days (36 settlements: 35 baseline oscillating 0.0001 / 0.0002, then 1 spike 0.0010 at day 11 16:00)
  const visibleStart = T0 + 11 * DAY_MS;
  const visibleBars = makeSeries(visibleStart, 24, HOUR_MS);
  const settled8h = [];
  for (let s = 0; s < 35; s += 1) {
    const rate = s % 2 === 0 ? 0.0001 : 0.0002;
    settled8h.push({ t: T0 + s * 8 * HOUR_MS, rate, intervalHours: 8, rate8h: rate });
  }
  const spikeT = T0 + 35 * 8 * HOUR_MS; // T0 + 11d 16h
  settled8h.push({ t: spikeT, rate: 0.0010, intervalHours: 8, rate8h: 0.0010 });

  const prior35 = settled8h.slice(0, 35).map((p) => p.rate8h);
  const mean35 = prior35.reduce((a, b) => a + b, 0) / prior35.length;
  const var35 = prior35.reduce((a, b) => a + (b - mean35) ** 2, 0) / (prior35.length - 1);
  const expectedEventZ = (0.0010 - mean35) / Math.sqrt(var35);

  const prep = withFundingSource(
    (input) => ({
      market: input.market,
      from: input.from,
      to: input.to,
      venues: ["binancef"],
      series: [{ venue: "binancef", intervalHours: 8, settled: settled8h, current: null }],
    }),
    () =>
      fundingRegimeIndicatorDefinition.prepareData(
        makeCtx(
          visibleBars,
          {
            mode: "zScore",
            zSource: "venues",
            zWindowDays: 30,
            exchanges: { binancef: true, bybitf: false, okxf: false, hyperliquid: false },
          },
          [0, 24],
          { id: "fr-459-sawtooth" },
        ),
      ),
  );

  // Hours 16..23 inside day 11 MUST carry identical exact event Z-score (zero sawtooth decay!)
  const carryZs = prep.points.slice(16, 24).map((p) => p.zScore);
  for (let i = 0; i < carryZs.length; i += 1) {
    assert.ok(
      Math.abs(carryZs[i] - expectedEventZ) < 1e-6,
      `hour ${16 + i} expected exact event Z ${expectedEventZ}, got ${carryZs[i]}`,
    );
  }
  assert.ok(Number.isFinite(prep.meta.zSampleCount) && prep.meta.zSampleCount === 35);
  assert.ok(Number.isFinite(prep.meta.zEffectiveSamples) && prep.meta.zEffectiveSamples >= 34);
  assert.ok(Number.isFinite(prep.meta.zSpanMs) && prep.meta.zSpanMs >= 7 * DAY_MS);

  // 2. Sparse 2 settlements over 10 days -> strong warm-up guard marks insufficientData = true
  resetFundingRegimeCachesForTests();
  const sparseBars = makeSeries(T0 + 10 * DAY_MS, 4, HOUR_MS);
  const sparsePrep = withFundingSource(
    (input) => ({
      market: input.market,
      from: input.from,
      to: input.to,
      venues: ["binancef"],
      series: [
        {
          venue: "binancef",
          intervalHours: 8,
          settled: [
            { t: T0, rate: 0.0001, intervalHours: 8, rate8h: 0.0001 },
            { t: T0 + 10 * DAY_MS, rate: 0.0005, intervalHours: 8, rate8h: 0.0005 },
          ],
          current: null,
        },
      ],
    }),
    () =>
      fundingRegimeIndicatorDefinition.prepareData(
        makeCtx(
          sparseBars,
          {
            mode: "zScore",
            zSource: "venues",
            zWindowDays: 30,
            exchanges: { binancef: true, bybitf: false, okxf: false, hyperliquid: false },
          },
          [0, 4],
          { id: "fr-459-sparse" },
        ),
      ),
  );
  assert.equal(sparsePrep.meta.insufficientData, true, "2 isolated settlements across 10 days must remain insufficientData");
});
