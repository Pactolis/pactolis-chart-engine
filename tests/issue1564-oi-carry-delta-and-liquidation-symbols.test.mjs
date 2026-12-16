// Ön yüz #1564 (#1562, #1566) için CE tarafı:
// - Cross-Exchange OI: 15 dakikalık grafikte 1 saatlik kaynak örneği taşınırken
//   ara mumlar "sıfır değişim" sayılmaz; delta yalnız yeni gözlem gelen mumda
//   ve önceki gözleme göre hesaplanır. Ardışık iki gerçek gözlem eşitse sıfır
//   delta korunur.
// - Seçili kaynakların hepsi yalnız anlık değer veriyorsa boş durum mesajı
//   "bu aralıkta veri yok" yerine geçmiş olmadığını söyler.
// - Liquidations: başlıktaki "n sym" sayısının arkasındaki sözleşme listesi
//   okumada görünür.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { crossExchangeOpenInterestIndicatorDefinition } = await import(
  "../dist/features/indicators/builtins/crossExchangeOpenInterest.js"
);
const { liquidationsIndicatorDefinition } = await import("../dist/features/indicators/builtins/liquidations.js");

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);

function makeBar(startTime, close = 0.4) {
  return {
    startTime,
    open: close,
    high: close,
    low: close,
    close,
    volume: 100,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  };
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
    requestOpenInterestSeries: () => ({ status: "idle" }),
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

function makeCtx(definition, series, settingsOverrides, { id, type, timeframe }) {
  const settings = { ...definition.defaultSettings(), ...settingsOverrides };
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 200 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range: [0, series.length],
    instance: { id, type, title: type, visible: true, paneId: `pane-${id}`, order: 0, settings },
    settings,
    chart: { market: "BINANCE_FUTURES:dogeusdt", timeframe, intervalMs: series.config.intervalMs },
    requestRefresh() {},
  };
}

function prepareOi(response, id) {
  const series = new FootprintSeries({ intervalMs: 15 * MIN, priceStep: 0.0001 });
  series.loadBars(Array.from({ length: 12 }, (_, i) => makeBar(T0 + i * 15 * MIN)));
  const ctx = makeCtx(
    crossExchangeOpenInterestIndicatorDefinition,
    series,
    { mode: "openInterestDeltaUsd", unit: "base" },
    { id, type: "cross-exchange-open-interest", timeframe: "15m" },
  );
  return withSource(
    { requestOpenInterestSeries: () => ({ status: "ready", data: response }) },
    () => crossExchangeOpenInterestIndicatorDefinition.prepareData(ctx),
  );
}

test("#1564 OI: 15dk grafikte 1s kaynak örneği taşınırken ara mumlar sıfır değişim sayılmaz", () => {
  const prepared = prepareOi(
    {
      status: "ok",
      unit: "base",
      resolution: "1h",
      venues: [
        {
          venue: "binance",
          points: [
            { time: T0, value: 1_000 },
            { time: T0 + HOUR, value: 1_100 },
            { time: T0 + 2 * HOUR, value: 1_100 },
          ],
        },
      ],
    },
    "ce-oi-1564-carry",
  );
  assert.equal(prepared.status, "ok");
  const byIndex = new Map(prepared.points.map((p) => [p.index, p]));
  // Mum 0: ilk gözlem, önceki yok → delta bilinmiyor.
  assert.equal(byIndex.get(0)?.hasDelta, false);
  // Mum 1-3: 1s örneği taşınıyor, yeni gözlem yok → delta yok (sıfır değil).
  for (const index of [1, 2, 3]) {
    const point = byIndex.get(index);
    assert.ok(point, `candle ${index} is present`);
    assert.equal(point.hasDelta, false, `candle ${index} must not show a zero delta`);
    assert.equal(point.openInterestDeltaBase, null);
    assert.equal(point.openInterestBase, 1_000, "the carried level is still shown");
  }
  // Mum 4: yeni gözlem → önceki gözleme göre +100.
  assert.equal(byIndex.get(4)?.hasDelta, true);
  assert.equal(byIndex.get(4)?.openInterestDeltaBase, 100);
  // Mum 8: yeni gözlem, değer aynı → gerçek sıfır delta korunur.
  assert.equal(byIndex.get(8)?.hasDelta, true);
  assert.equal(byIndex.get(8)?.openInterestDeltaBase, 0);
});

test("#1564 OI: kaynak çözünürlüğü mumla aynıyken her mum kendi deltasını taşır (eski davranış korunur)", () => {
  const prepared = prepareOi(
    {
      status: "ok",
      unit: "base",
      resolution: "15m",
      venues: [
        {
          venue: "binance",
          points: [
            { time: T0, value: 1_000 },
            { time: T0 + 15 * MIN, value: 1_010 },
            { time: T0 + 30 * MIN, value: 1_010 },
          ],
        },
      ],
    },
    "ce-oi-1564-native",
  );
  const byIndex = new Map(prepared.points.map((p) => [p.index, p]));
  assert.equal(byIndex.get(1)?.openInterestDeltaBase, 10);
  assert.equal(byIndex.get(2)?.openInterestDeltaBase, 0);
  assert.equal(byIndex.get(2)?.hasDelta, true);
});

test("#1564 OI: seçili kaynakların hepsi yalnız anlık değerse boş durum mesajı geçmiş olmadığını söyler", () => {
  const prepared = prepareOi(
    {
      status: "ok",
      unit: "base",
      resolution: "1h",
      venues: [
        { venue: "hyperliquid", source: "instant-only", points: [{ time: T0 + 10 * 24 * HOUR, value: 2_540_000_000 }] },
      ],
    },
    "ce-oi-1564-instant",
  );
  assert.equal(prepared.status, "no-data");
  assert.equal(prepared.meta.hasInstantOnlyVenue, true);
  assert.notEqual(prepared.message, "Bu aralıkta OI verisi yok");
  assert.notEqual(prepared.message, "No OI data in this range");
  assert.match(prepared.message, /anlık|instant/i);
});

test("#1564 OI: geçmişi olan kaynak varken boş durum mesajı değişmez", () => {
  const prepared = prepareOi(
    {
      status: "ok",
      unit: "base",
      resolution: "1h",
      venues: [
        { venue: "binance", points: [{ time: T0 + 10 * 24 * HOUR, value: 1_000 }] },
        { venue: "hyperliquid", source: "instant-only", points: [{ time: T0 + 10 * 24 * HOUR, value: 2_000 }] },
      ],
    },
    "ce-oi-1564-mixed",
  );
  assert.equal(prepared.status, "no-data");
  assert.doesNotMatch(prepared.message, /anlık|instant/i);
});

test("#1564 Liquidations: okuma, başlıktaki 'n sym' sayısının sözleşme listesini gösterir", () => {
  const series = new FootprintSeries({ intervalMs: 15 * MIN, priceStep: 0.0001 });
  series.loadBars(Array.from({ length: 4 }, (_, i) => makeBar(T0 + i * 15 * MIN)));
  const symbols = ["DOGEUSDT_PERP.A", "DOGEUSD_PERP.A", "DOGEUSDT.6"];
  const ctx = makeCtx(
    liquidationsIndicatorDefinition,
    series,
    {},
    { id: "ce-liq-1564", type: "liquidations", timeframe: "15m" },
  );
  const points = [
    {
      time: T0 + 15 * MIN,
      longLiquidationsUsd: 1_000,
      shortLiquidationsUsd: 2_000,
      totalLiquidationsUsd: 3_000,
      liquidationDeltaUsd: 1_000,
    },
  ];
  const prepared = withSource(
    {
      requestLiquidationSeries: () => ({
        status: "ready",
        data: { interval: "15min", from: T0, to: T0 + HOUR, symbols, truncated: false, points },
      }),
    },
    () => liquidationsIndicatorDefinition.prepareData(ctx),
  );
  assert.equal(prepared.meta.symbolCount, 3);
  assert.deepEqual([...prepared.meta.symbols], symbols);
  const readout = liquidationsIndicatorDefinition.getReadout(ctx, prepared, null);
  assert.ok(readout);
  const symItem = readout.items.find((item) => item.label === "sym");
  assert.ok(symItem, "readout lists the contracts");
  assert.equal(symItem.value, symbols.join(", "));
});
