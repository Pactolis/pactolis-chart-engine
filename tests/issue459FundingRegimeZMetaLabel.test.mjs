import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { chartLocale, configureChartLocale } = await import("../dist/core/chartLocale.js");
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const fundingRegimeMod = await import("../dist/features/indicators/builtins/fundingRegime.js");
const {
  fundingRegimeIndicatorDefinition,
  resetFundingRegimeCachesForTests,
} = fundingRegimeMod;
const formatFundingRegimeZMetaSummary = fundingRegimeMod.formatFundingRegimeZMetaSummary;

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

function makeDrawContext(series, settingsOverrides = {}) {
  const settings = { ...fundingRegimeIndicatorDefinition.defaultSettings(), ...settingsOverrides };
  const view = new View();
  view.area = { left: 0, top: 0, width: 1000, height: 120 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: [0, series.length],
    instance: {
      id: `fr-459-label-${Math.random()}`,
      type: "funding-regime",
      title: "Funding Regime",
      visible: true,
      paneId: "p-fr",
      order: 0,
      settings,
    },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: "1h",
      intervalMs: series.config.intervalMs,
    },
    requestRefresh() {},
  };
}

function withHostLocale(localeTag, translateFn, fn) {
  let prev = null;
  try {
    prev = chartLocale();
  } catch {
    prev = null;
  }
  configureChartLocale({
    locale: () => localeTag,
    timeZone: () => "UTC",
    translate: translateFn,
    onLocaleChange: () => () => {},
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureChartLocale(prev);
  }
}

function withMockFundingSource(handler, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  resetFundingRegimeCachesForTests();
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    requestVenueFundingSeries: (input) => ({ status: "ready", data: handler(input) }),
  });
  try {
    return fn();
  } finally {
    resetFundingRegimeCachesForTests();
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

test("CE #459: formatFundingRegimeZMetaSummary handles warm-up, full window, venue fallback, and non-zScore modes", () => {
  assert.equal(
    typeof formatFundingRegimeZMetaSummary,
    "function",
    "formatFundingRegimeZMetaSummary must be exported",
  );

  for (const mode of ["percentile", "fundingRate", "predictedFundingRate", "spread"]) {
    assert.equal(
      formatFundingRegimeZMetaSummary({
        mode,
        zEffectiveSamples: 35,
        zSpanMs: 12 * DAY_MS,
        zFallbackToVenues: true,
      }),
      null,
      `mode=${mode} must return null`,
    );
  }

  withHostLocale("tr-TR", (key) => key, () => {
    const shortSpan = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 18,
      zSpanMs: 3 * DAY_MS,
      zFallbackToVenues: false,
    });
    assert.equal(shortSpan, "n = 18 etkin settlement · 3 gün (ısınıyor)");

    const lowSamples = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 9.4,
      zSpanMs: 10 * DAY_MS,
      zFallbackToVenues: false,
    });
    assert.equal(lowSamples, "n = 9.4 etkin settlement · 10 gün (ısınıyor)");

    const full = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 90,
      zSpanMs: 30 * DAY_MS,
      zFallbackToVenues: false,
    });
    assert.equal(full, "n = 90 etkin settlement · 30 gün");
    assert.equal(full.includes("ısınıyor"), false);

    const fallback = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 35,
      zSpanMs: 12 * DAY_MS,
      zFallbackToVenues: true,
    });
    assert.equal(fallback, "n = 35 etkin settlement · 12 gün · borsa bazlı yedek");
  });

  withHostLocale("en-US", (key) => key, () => {
    const shortSpan = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 18,
      zSpanMs: 3 * DAY_MS,
      zFallbackToVenues: false,
    });
    assert.equal(shortSpan, "n = 18 eff. settlements · 3d (warming up)");

    const full = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 90,
      zSpanMs: 30 * DAY_MS,
      zFallbackToVenues: false,
    });
    assert.equal(full, "n = 90 eff. settlements · 30d");
    assert.equal(full.includes("warming up"), false);

    const fallback = formatFundingRegimeZMetaSummary({
      mode: "zScore",
      zEffectiveSamples: 35,
      zSpanMs: 12 * DAY_MS,
      zFallbackToVenues: true,
    });
    assert.equal(fallback, "n = 35 eff. settlements · 12d · venue fallback");

    assert.equal(
      formatFundingRegimeZMetaSummary({ mode: "zScore" }),
      "n = 0 eff. settlements · 0d (warming up)",
    );
  });
});

test("CE #459: fundingRegimeHeaderLabel and getReadout surface warm-up summary while preserving insufficientData", () => {
  const visibleStart = T0 + 10 * DAY_MS;
  const series = makeSeries(visibleStart, 24, HOUR_MS);

  withMockFundingSource(
    (input) => {
      const start = input.to - 2 * DAY_MS;
      const points = [];
      for (let t = start + HOUR_MS; t <= input.to; t += HOUR_MS) {
        points.push({
          t,
          rate8h: 0.0001 + Math.sin((t - start) / HOUR_MS) * 0.00003,
          venues: input.venues,
        });
      }
      return {
        market: input.market,
        from: input.from,
        to: input.to,
        venues: input.venues,
        series: [],
        aggregate: {
          points,
          current: { t: input.to, rate8h: 0.00012, venues: input.venues },
          excludedVenues: [],
          source: "backend-oi",
        },
      };
    },
    () => {
      const ctx = makeDrawContext(series, { mode: "zScore", zSource: "aggregate" });
      const prepared = fundingRegimeIndicatorDefinition.prepareData(ctx);
      assert.equal(prepared.meta.insufficientData, true);

      withHostLocale("en-US", (key) => key, () => {
        const header = fundingRegimeIndicatorDefinition.getHeaderLabel({
          settings: ctx.settings,
          chart: ctx.chart,
          prepared,
        });
        assert.ok(header.includes("insufficient data"), `EN header missing insufficient data: ${header}`);
        assert.match(header, /n = \d+(?:\.\d+)? eff\. settlements · \d+d \(warming up\)/);

        const readout = fundingRegimeIndicatorDefinition.getReadout(ctx, prepared, null);
        assert.ok(readout);
        assert.ok(readout.items.some((i) => i.label === "status" && i.value === "insufficient data"));
        const sampleItem = readout.items.find((i) => i.label === "samples");
        assert.ok(sampleItem, `EN readout missing samples item: ${JSON.stringify(readout.items)}`);
        assert.match(sampleItem.value, /n = \d+(?:\.\d+)? eff\. settlements · \d+d \(warming up\)/);
      });

      withHostLocale("tr-TR", (key) => key, () => {
        const header = fundingRegimeIndicatorDefinition.getHeaderLabel({
          settings: ctx.settings,
          chart: ctx.chart,
          prepared,
        });
        assert.ok(header.includes("yetersiz veri"), `TR header missing yetersiz veri: ${header}`);
        assert.match(header, /n = \d+(?:\.\d+)? etkin settlement · \d+ gün \(ısınıyor\)/);

        const readout = fundingRegimeIndicatorDefinition.getReadout(ctx, prepared, null);
        assert.ok(readout);
        assert.ok(readout.items.some((i) => i.label === "durum" && i.value === "yetersiz veri"));
        const sampleItem = readout.items.find((i) => i.label === "örnek");
        assert.ok(sampleItem, `TR readout missing örnek item: ${JSON.stringify(readout.items)}`);
        assert.match(sampleItem.value, /n = \d+(?:\.\d+)? etkin settlement · \d+ gün \(ısınıyor\)/);
      });
    },
  );
});

test("CE #459: full window with venue fallback surfaces sample count without warming up and omits for non-zScore modes", () => {
  const visibleStart = T0 + 11 * DAY_MS;
  const series = makeSeries(visibleStart, 24, HOUR_MS);
  const settled8h = [];
  for (let s = 0; s < 36; s += 1) {
    const rate = 0.0001 + (s % 3) * 0.00005;
    settled8h.push({ t: T0 + s * 8 * HOUR_MS, rate, intervalHours: 8, rate8h: rate });
  }

  withMockFundingSource(
    (input) => ({
      market: input.market,
      from: input.from,
      to: input.to,
      venues: ["binancef"],
      series: [{ venue: "binancef", intervalHours: 8, settled: settled8h, current: null }],
    }),
    () => {
      const zCtx = makeDrawContext(series, {
        mode: "zScore",
        zSource: "aggregate",
        zWindowDays: 30,
        exchanges: { binancef: true, bybitf: false, okxf: false, hyperliquid: false },
      });
      const zPrepared = fundingRegimeIndicatorDefinition.prepareData(zCtx);
      assert.equal(zPrepared.meta.insufficientData, false);
      assert.equal(zPrepared.meta.zFallbackToVenues, true);

      withHostLocale("en-US", (key) => key, () => {
        const header = fundingRegimeIndicatorDefinition.getHeaderLabel({
          settings: zCtx.settings,
          chart: zCtx.chart,
          prepared: zPrepared,
        });
        assert.ok(header.includes("n = 35 eff. settlements · 11d · venue fallback"), `Header: ${header}`);
        assert.equal(header.includes("warming up"), false);

        const readout = fundingRegimeIndicatorDefinition.getReadout(zCtx, zPrepared, null);
        const sampleItem = readout?.items.find((i) => i.label === "samples");
        assert.ok(sampleItem);
        assert.equal(sampleItem.value, "n = 35 eff. settlements · 11d · venue fallback");
      });

      withHostLocale("tr-TR", (key) => key, () => {
        const header = fundingRegimeIndicatorDefinition.getHeaderLabel({
          settings: zCtx.settings,
          chart: zCtx.chart,
          prepared: zPrepared,
        });
        assert.ok(header.includes("n = 35 etkin settlement · 11 gün · borsa bazlı yedek"), `Header: ${header}`);
        assert.equal(header.includes("ısınıyor"), false);

        const readout = fundingRegimeIndicatorDefinition.getReadout(zCtx, zPrepared, null);
        const sampleItem = readout?.items.find((i) => i.label === "örnek");
        assert.ok(sampleItem);
        assert.equal(sampleItem.value, "n = 35 etkin settlement · 11 gün · borsa bazlı yedek");
      });

      const rawCtx = makeDrawContext(series, {
        mode: "fundingRate",
        exchanges: { binancef: true, bybitf: false, okxf: false, hyperliquid: false },
      });
      const rawPrepared = fundingRegimeIndicatorDefinition.prepareData(rawCtx);
      withHostLocale("en-US", (key) => key, () => {
        const header = fundingRegimeIndicatorDefinition.getHeaderLabel({
          settings: rawCtx.settings,
          chart: rawCtx.chart,
          prepared: rawPrepared,
        });
        assert.equal(header.includes("eff. settlements"), false);
        const readout = fundingRegimeIndicatorDefinition.getReadout(rawCtx, rawPrepared, null);
        assert.equal(readout?.items.some((i) => i.label === "samples"), false);
      });
    },
  );
});
