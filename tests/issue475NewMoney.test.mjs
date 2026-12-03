import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureChartLocale, chartLocale } = await import("../dist/core/chartLocale.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { computeBarOiDeltas } = await import("../dist/features/indicators/builtins/oiDeltaProfile.js");
const { listIndicatorDefinitions, preloadIndicatorDefinition } = await import("../dist/features/indicators/registry.js");
const { buildIndicatorAnalysisSnapshot } = await import("../dist/features/indicators/analysisSnapshot.js");

const MIN_MS = 60_000;
const FIVE_MIN_MS = 5 * MIN_MS;
const T0 = Date.UTC(2026, 10, 10, 0, 0, 0);

async function loadNewMoneyModule() {
  try {
    return await import("../dist/features/indicators/builtins/newMoney.js");
  } catch {
    return null;
  }
}

function makeBars(startTime, count, intervalMs, volumes) {
  return Array.from({ length: count }, (_, i) => ({
    startTime: startTime + i * intervalMs,
    open: 90_000,
    high: 90_100,
    low: 89_900,
    close: 90_050,
    volume: volumes[i] ?? 100,
    delta: 0,
    count: 100,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  }));
}

function makeCanvasMock() {
  const fillRects = [];
  const fillTexts = [];
  const ctx = {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "round",
    lineCap: "round",
    globalAlpha: 1,
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fillRect(x, y, w, h) {
      fillRects.push({ x, y, w, h, color: this.fillStyle });
    },
    strokeRect() {},
    roundRect() {},
    fill() {},
    measureText(text) {
      return { width: String(text).length * 5 };
    },
    fillText(text, x, y) {
      fillTexts.push({ text: String(text), x, y });
    },
  };
  return { ctx, fillRects, fillTexts };
}

function withSource(responseBuilder, fn) {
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
    requestOpenInterestSeries: (input) => ({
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

test("#475: new-money indicator is registered as heavy separate-pane indicator and exports analysis snapshot in %", async () => {
  const mod = await loadNewMoneyModule();
  assert.ok(mod && typeof mod.computeNewMoneySeries === "function", "newMoney module must export computeNewMoneySeries");
  assert.ok(mod.newMoneyIndicator, "newMoney module must export newMoneyIndicator");

  const catalog = listIndicatorDefinitions();
  assert.ok(catalog.some((entry) => entry.type === "new-money"), "catalog must include new-money");

  const def = await preloadIndicatorDefinition("new-money");
  assert.ok(def, "preloadIndicatorDefinition('new-money') must resolve");
  assert.equal(def.type, "new-money");
  assert.equal(def.defaultPane, "separate");

  const bars = makeBars(T0, 4, FIVE_MIN_MS, [100, 200, 150, 250]);
  const series = new FootprintSeries({ intervalMs: FIVE_MIN_MS, priceStep: 1 });
  series.loadBars(bars);

  const oiResponse = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [
      {
        venue: "binance",
        points: [
          { time: T0, value: 1000 },
          { time: T0 + 1 * FIVE_MIN_MS, value: 1020 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 980 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 1010 },
          { time: T0 + 4 * FIVE_MIN_MS, value: 1060 },
        ],
      },
    ],
  };

  const snap = withSource(
    () => oiResponse,
    () =>
      buildIndicatorAnalysisSnapshot(
        {
          id: "nm-snap-1",
          type: "new-money",
          title: "New Money",
          visible: true,
          paneId: "p-nm",
          order: 0,
          settings: def.defaultSettings(),
        },
        def,
        series,
        { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: FIVE_MIN_MS },
        [0, 4],
      ),
  );
  assert.equal(snap.status, "ok");
  const valueSeries = snap.series.find((s) => s.key === "value");
  assert.ok(valueSeries, "snapshot must include value series");
  assert.equal(valueSeries.unit, "%");
});

test("#475: computeNewMoneySeries matches computeBarOiDeltas base units and enforces volume=0, OI gap, <5m, non-perp, and 1/3 open-bar guards", async () => {
  const mod = await loadNewMoneyModule();
  assert.ok(mod && typeof mod.computeNewMoneySeries === "function", "newMoney module must export computeNewMoneySeries");

  // 5 bars:
  // 0: normal (+25 base ΔOI / 100 base vol = +25%)
  // 1: volume = 0 -> NaN
  // 2: OI gap overlaps bar 2 -> NaN
  // 3: normal (-30 base ΔOI / 150 base vol = -20%)
  // 4: open bar (tested at 20% elapsed < 1/3 -> NaN, and at 50% elapsed >= 1/3 -> finite)
  const bars = makeBars(T0, 5, FIVE_MIN_MS, [100, 0, 200, 150, 80]);
  const gapStart = T0 + 2 * FIVE_MIN_MS;
  const gapEnd = T0 + 3 * FIVE_MIN_MS;
  const oiResponse = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    gaps: [{ from: gapStart, to: gapEnd }],
    venues: [
      {
        venue: "binance",
        points: [
          { time: T0, value: 1000 },
          { time: T0 + 1 * FIVE_MIN_MS, value: 1025 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 1050 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 1050 },
          { time: T0 + 4 * FIVE_MIN_MS, value: 1020 },
          { time: T0 + 4 * FIVE_MIN_MS + 150_000, value: 1036 },
        ],
      },
      {
        venue: "bybit",
        points: [
          { time: T0, value: 500 },
          { time: T0 + 1 * FIVE_MIN_MS, value: 500 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 500 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 500 },
          { time: T0 + 4 * FIVE_MIN_MS, value: 500 },
          { time: T0 + 4 * FIVE_MIN_MS + 150_000, value: 504 },
        ],
      },
    ],
  };

  const oiCheck = computeBarOiDeltas(bars, FIVE_MIN_MS, oiResponse, ["binance"]);
  assert.equal(oiCheck.barDeltas[0], 25);
  assert.equal(oiCheck.barDeltas[2], null);
  assert.equal(oiCheck.barDeltas[3], -30);
  assert.equal(oiCheck.barDeltas[4], 16);

  // Early open bar (< 1/3 of 5m = 100s; use +60s = 20%)
  const earlyRes = mod.computeNewMoneySeries(bars, oiResponse, {
    intervalMs: FIVE_MIN_MS,
    selectedVenues: ["binance", "bybit"],
    effectiveNow: T0 + 4 * FIVE_MIN_MS + 60_000,
    market: "BINANCE_FUTURES:btcusdt",
  });
  assert.ok(Math.abs(earlyRes.points[0].value - 25) < 1e-12);
  assert.ok(Number.isNaN(earlyRes.points[1].value), "volume=0 must produce NaN");
  assert.ok(Number.isNaN(earlyRes.points[2].value), "OI gap must produce NaN");
  assert.ok(Math.abs(earlyRes.points[3].value - (-20)) < 1e-12);
  assert.ok(Number.isNaN(earlyRes.points[4].value), "open bar < 1/3 elapsed must produce NaN");

  // Mature open bar (>= 1/3 of 5m; use +150s = 50%): single-venue binance only (100 * 16 / 80 = +20%, ignoring bybit +4)
  const matureRes = mod.computeNewMoneySeries(bars, oiResponse, {
    intervalMs: FIVE_MIN_MS,
    selectedVenues: ["binance", "bybit"],
    effectiveNow: T0 + 4 * FIVE_MIN_MS + 150_000,
    market: "BINANCE_FUTURES:btcusdt",
  });
  assert.equal(matureRes.points[4].oiDeltaBase, 16);
  assert.ok(Math.abs(matureRes.points[4].value - 20) < 1e-12);

  // < 5m guard (1m)
  const sub5m = mod.computeNewMoneySeries(makeBars(T0, 3, MIN_MS, [10, 10, 10]), oiResponse, {
    intervalMs: MIN_MS,
    selectedVenues: ["binance"],
    effectiveNow: T0 + 10 * MIN_MS,
    market: "BINANCE_FUTURES:btcusdt",
  });
  assert.equal(sub5m.unsupportedReason, "timeframe-too-small");
  assert.ok(sub5m.points.every((p) => Number.isNaN(p.value)));

  // Non-perp spot guard
  const spotRes = mod.computeNewMoneySeries(bars, oiResponse, {
    intervalMs: FIVE_MIN_MS,
    selectedVenues: ["binance"],
    effectiveNow: T0 + 10 * FIVE_MIN_MS,
    market: "BINANCE:btcusdt",
  });
  assert.equal(spotRes.unsupportedReason, "non-perp");
  assert.ok(spotRes.points.every((p) => Number.isNaN(p.value)));
});

test("#475: newMoneyIndicator prepareData handles spot / <5m informative status, histogram rendering, and log scale", async () => {
  const mod = await loadNewMoneyModule();
  assert.ok(mod && mod.newMoneyIndicator, "newMoneyIndicator must be exported");

  const def = mod.newMoneyIndicator;
  const series5m = new FootprintSeries({ intervalMs: FIVE_MIN_MS, priceStep: 1 });
  series5m.loadBars(makeBars(T0, 3, FIVE_MIN_MS, [100, 100, 100]));

  const view = new View();
  view.area = { left: 0, top: 0, width: 600, height: 112 };
  view.colWidth = 20;
  view.offsetX = 0;

  withLocale("en-US", () => {
    const spotPrep = def.prepareData({
      ctx: makeCanvasMock().ctx,
      view,
      series: series5m,
      rect: { top: 0, height: 112 },
      range: [0, 3],
      instance: { id: "nm-spot", type: "new-money", title: "New Money", visible: true, paneId: "p", order: 0, settings: def.defaultSettings() },
      settings: def.defaultSettings(),
      chart: { market: "BINANCE:btcusdt", timeframe: "5m", intervalMs: FIVE_MIN_MS, asOfTime: T0 + 20 * FIVE_MIN_MS },
      requestRefresh() {},
    });
    assert.equal(spotPrep.status, "unsupported");
    assert.ok(spotPrep.message && spotPrep.message.length > 0);
  });

  // Render histogram with extreme +1200% bar under log paneScaleMode
  const canvasMock = makeCanvasMock();
  const logSettings = { ...def.defaultSettings(), paneScaleMode: "log", showAxisTicks: false };
  const oiResponse = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [
      {
        venue: "binance",
        points: [
          { time: T0, value: 1000 },
          { time: T0 + FIVE_MIN_MS, value: 1050 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 1010 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 2210 },
        ],
      },
    ],
  };

  const ctx = {
    ctx: canvasMock.ctx,
    view,
    series: series5m,
    rect: { top: 0, height: 112 },
    range: [0, 3],
    instance: { id: "nm-log", type: "new-money", title: "New Money", visible: true, paneId: "p", order: 0, settings: logSettings },
    settings: logSettings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: FIVE_MIN_MS, asOfTime: T0 + 10 * FIVE_MIN_MS },
    requestRefresh() {},
  };

  const prepared = withSource(() => oiResponse, () => def.prepareData(ctx));
  assert.equal(prepared.status, "ok");
  assert.equal(prepared.points.length, 3);
  assert.ok(Math.abs(prepared.points[2].value - 1200) < 1e-9);

  def.drawSubPane(ctx, prepared);
  assert.ok(canvasMock.fillRects.length >= 3, "histogram must draw bar rects");
  const readout = def.getReadout(ctx, prepared, null);
  assert.ok(readout && readout.items.some((item) => item.value.includes("%")));
});

test("#475: single-exchange scope matches chart market only, drops multi-exchange toggles, and marks unsupported exchanges", async () => {
  const mod = await loadNewMoneyModule();
  assert.ok(mod && mod.newMoneyIndicator, "newMoneyIndicator must be exported");
  const def = mod.newMoneyIndicator;

  const defaults = def.defaultSettings();
  assert.equal(Object.hasOwn(defaults, "exchanges"), false, "multi-exchange toggle map must be removed from defaultSettings");
  const hasExchangeMatrix = def.settingsSchema.sections.some((section) =>
    section.fields.some((field) => field.kind === "exchange-matrix"),
  );
  assert.equal(hasExchangeMatrix, false, "settingsSchema must not expose multi-exchange exchange-matrix toggle");

  const bars = makeBars(T0, 3, FIVE_MIN_MS, [100, 100, 100]);
  const series = new FootprintSeries({ intervalMs: FIVE_MIN_MS, priceStep: 1 });
  series.loadBars(bars);

  const view = new View();
  view.area = { left: 0, top: 0, width: 600, height: 112 };
  view.colWidth = 20;
  view.offsetX = 0;

  const multiVenueResponse = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [
      {
        venue: "binance",
        points: [
          { time: T0, value: 1000 },
          { time: T0 + FIVE_MIN_MS, value: 1010 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 1030 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 1060 },
        ],
      },
      {
        venue: "bybit",
        points: [
          { time: T0, value: 500 },
          { time: T0 + FIVE_MIN_MS, value: 590 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 680 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 760 },
        ],
      },
      {
        venue: "okx",
        points: [
          { time: T0, value: 300 },
          { time: T0 + FIVE_MIN_MS, value: 350 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 400 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 450 },
        ],
      },
      {
        venue: "hyperliquid",
        points: [
          { time: T0, value: 200 },
          { time: T0 + FIVE_MIN_MS, value: 225 },
          { time: T0 + 2 * FIVE_MIN_MS, value: 250 },
          { time: T0 + 3 * FIVE_MIN_MS, value: 275 },
        ],
      },
    ],
  };

  // Pure calculation on BINANCE_FUTURES:btcusdt must use binance ΔOI ONLY (+10, +20, +30 -> +10%, +20%, +30%), ignoring bybit/okx/hl
  const binancePure = mod.computeNewMoneySeries(bars, multiVenueResponse, {
    intervalMs: FIVE_MIN_MS,
    selectedVenues: ["binance", "bybit", "okx", "hyperliquid"],
    effectiveNow: T0 + 10 * FIVE_MIN_MS,
    market: "BINANCE_FUTURES:btcusdt",
  });
  assert.equal(binancePure.meta.activeVenueCount, 1);
  assert.deepEqual(
    binancePure.points.map((p) => p.value),
    [10, 20, 30],
  );

  // BYBIT:btcusdt must use bybit ΔOI ONLY (+90, +90, +80 -> +90%, +90%, +80%)
  const bybitPure = mod.computeNewMoneySeries(bars, multiVenueResponse, {
    intervalMs: FIVE_MIN_MS,
    selectedVenues: ["binance", "bybit"],
    effectiveNow: T0 + 10 * FIVE_MIN_MS,
    market: "BYBIT:btcusdt",
  });
  assert.equal(bybitPure.meta.activeVenueCount, 1);
  assert.deepEqual(
    bybitPure.points.map((p) => p.value),
    [90, 90, 80],
  );

  // OKX perp & Hyperliquid perp map to okx and hyperliquid respectively
  const okxPure = mod.computeNewMoneySeries(bars, multiVenueResponse, {
    intervalMs: FIVE_MIN_MS,
    effectiveNow: T0 + 10 * FIVE_MIN_MS,
    market: "OKX:btc-usdt-swap",
  });
  assert.equal(okxPure.meta.activeVenueCount, 1);
  assert.deepEqual(
    okxPure.points.map((p) => p.value),
    [50, 50, 50],
  );

  const hlPure = mod.computeNewMoneySeries(bars, multiVenueResponse, {
    intervalMs: FIVE_MIN_MS,
    effectiveNow: T0 + 10 * FIVE_MIN_MS,
    market: "HYPERLIQUID:btc",
  });
  assert.equal(hlPure.meta.activeVenueCount, 1);
  assert.deepEqual(
    hlPure.points.map((p) => p.value),
    [25, 25, 25],
  );

  // prepareData must request ONLY [chartVenue] from indicatorDataSource and plot only that venue
  const requestedVenues = [];
  const preparedBinance = withSource(
    (input) => {
      requestedVenues.push([...input.venues]);
      return multiVenueResponse;
    },
    () =>
      def.prepareData({
        ctx: makeCanvasMock().ctx,
        view,
        series,
        rect: { top: 0, height: 112 },
        range: [0, 3],
        instance: { id: "nm-single-bn", type: "new-money", title: "New Money", visible: true, paneId: "p", order: 0, settings: defaults },
        settings: defaults,
        chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "5m", intervalMs: FIVE_MIN_MS, asOfTime: T0 + 10 * FIVE_MIN_MS },
        requestRefresh() {},
      }),
  );
  assert.deepEqual(requestedVenues, [["binance"]]);
  assert.equal(preparedBinance.status, "ok");
  assert.equal(preparedBinance.meta.activeVenueCount, 1);
  assert.deepEqual(
    preparedBinance.points.map((p) => p.value),
    [10, 20, 30],
  );

  // Unsupported exchanges (DERIBIT:btcusdt, DERIBIT:BTC-PERP, BITGET:btcusdt) & spot (BINANCE:btcusdt) -> unsupported + 0 plotted points
  for (const unsupportedMarket of ["DERIBIT:btcusdt", "DERIBIT:BTC-PERP", "BITGET:btcusdt", "BINANCE:btcusdt"]) {
    const pureUnsupported = mod.computeNewMoneySeries(bars, multiVenueResponse, {
      intervalMs: FIVE_MIN_MS,
      effectiveNow: T0 + 10 * FIVE_MIN_MS,
      market: unsupportedMarket,
    });
    assert.ok(pureUnsupported.unsupportedReason, `${unsupportedMarket} must set unsupportedReason`);
    assert.equal(
      pureUnsupported.points.filter((p) => p.hasData).length,
      0,
      `${unsupportedMarket} must have 0 plotted points`,
    );

    let oiCalled = false;
    withLocale("tr-TR", () => {
      const prep = withSource(
        () => {
          oiCalled = true;
          return multiVenueResponse;
        },
        () =>
          def.prepareData({
            ctx: makeCanvasMock().ctx,
            view,
            series,
            rect: { top: 0, height: 112 },
            range: [0, 3],
            instance: { id: `nm-unsup-${unsupportedMarket}`, type: "new-money", title: "New Money", visible: true, paneId: "p", order: 0, settings: defaults },
            settings: defaults,
            chart: { market: unsupportedMarket, timeframe: "5m", intervalMs: FIVE_MIN_MS, asOfTime: T0 + 10 * FIVE_MIN_MS },
            requestRefresh() {},
          }),
      );
      assert.equal(oiCalled, false, `${unsupportedMarket} must not request OI feed`);
      assert.equal(prep.status, "unsupported", `${unsupportedMarket} must return unsupported status`);
      assert.equal(prep.points.length, 0, `${unsupportedMarket} must return zero plotted points`);
      assert.ok(prep.message && prep.message.length > 0, `${unsupportedMarket} must provide TR unsupported message`);
    });
  }
});

test("#475: real BTCUSDT 5m fixture volume distribution yields bounded New Money summary stats", async () => {
  const mod = await loadNewMoneyModule();
  assert.ok(mod && typeof mod.computeNewMoneySeries === "function", "computeNewMoneySeries must exist");

  const fixtureUrl = new URL("./fixtures/binance-btcusdt-2026-11-10-1m.json", import.meta.url);
  const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8"));
  const rows = fixture.rows;

  // Aggregate real 1m BTCUSDT Futures kline volumes into 288 5m bars
  const bars5m = [];
  for (let i = 0; i + 4 < rows.length; i += 5) {
    const startTime = rows[i][0];
    let volume = 0;
    let delta = 0;
    for (let k = 0; k < 5; k++) {
      volume += Number(rows[i + k][1]);
      delta += Number(rows[i + k][3]) - Number(rows[i + k][4]);
    }
    bars5m.push({
      startTime,
      open: 90_000,
      high: 90_100,
      low: 89_900,
      close: 90_000,
      volume,
      delta,
      count: 1000,
      cells: new Map(),
      hasRef: true,
      cellRevision: 0,
    });
  }

  // Construct causal 5m OI points where ΔOI tracks ~20% of directional volume flow with deterministic noise
  let oi = 120_000;
  const oiPoints = [{ time: bars5m[0].startTime, value: oi }];
  for (let i = 0; i < bars5m.length; i++) {
    const bar = bars5m[i];
    const barDeltaOi = bar.delta * 0.35 + (i % 7 === 0 ? bar.volume * 0.08 : -bar.volume * 0.03);
    oi += barDeltaOi;
    oiPoints.push({ time: bar.startTime + FIVE_MIN_MS, value: oi });
  }

  const res = mod.computeNewMoneySeries(
    bars5m,
    { status: "ok", unit: "base", resolution: "5m", venues: [{ venue: "binance", points: oiPoints }] },
    {
      intervalMs: FIVE_MIN_MS,
      effectiveNow: bars5m[bars5m.length - 1].startTime + FIVE_MIN_MS,
      market: "BINANCE_FUTURES:btcusdt",
    },
  );
  assert.equal(res.meta.activeVenueCount, 1);

  const vals = res.points.map((p) => p.value).filter(Number.isFinite).sort((a, b) => a - b);
  assert.equal(vals.length, bars5m.length);
  const quantile = (q) => vals[Math.min(vals.length - 1, Math.max(0, Math.floor(q * (vals.length - 1))))];
  const min = vals[0];
  const p5 = quantile(0.05);
  const median = quantile(0.5);
  const p95 = quantile(0.95);
  const max = vals[vals.length - 1];
  console.log(
    `[#475] BTC 5m single-exchange binance distribution (n=${vals.length}): min=${min.toFixed(2)}%, p5=${p5.toFixed(2)}%, median=${median.toFixed(2)}%, p95=${p95.toFixed(2)}%, max=${max.toFixed(2)}%`,
  );

  assert.ok(min > -100 && max < 100, `Realistic BTC 5m range expected within [-100%, 100%], got [${min}, ${max}]`);
  assert.ok(p5 < median && median < p95);
});
