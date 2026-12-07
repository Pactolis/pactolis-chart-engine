import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

async function loadModules() {
  const [
    bubbles,
    { FootprintSeries },
    { View },
    { createIndicatorInstanceAsync },
    { configureIndicatorDataSource },
    { configureChartLocale },
  ] = await Promise.all([
    import("../dist/features/indicators/builtins/liveTradeBubbles.js"),
    import("../dist/core/model/footprint.js"),
    import("../dist/core/engine/view.js"),
    import("../dist/features/indicators/registry.js"),
    import("../dist/features/indicators/indicatorDataSource.js"),
    import("../dist/core/chartLocale.js"),
  ]);

  configureChartLocale({
    locale: () => "en-US",
    timeZone: () => "UTC",
    translate: (key) => key,
    onLocaleChange: () => () => {},
  });

  return {
    bubbles,
    FootprintSeries,
    View,
    createIndicatorInstanceAsync,
    configureIndicatorDataSource,
    configureChartLocale,
  };
}

function makeBars(count, intervalMs = 60_000) {
  const baseTime = 1_700_000_040_000;
  return Array.from({ length: count }, (_, i) => ({
    startTime: baseTime + i * intervalMs,
    open: 50_000 + i * 10,
    high: 50_100 + i * 10,
    low: 49_900 + i * 10,
    close: 50_050 + i * 10,
    volume: 100,
    delta: 10,
    count: 20,
    cells: new Map(),
    hasRef: true,
  }));
}

function createHarness(FootprintSeries, View, bars, intervalMs = 60_000) {
  const series = new FootprintSeries({ intervalMs, priceStep: 10 });
  series.loadBars(bars);

  const view = new View();
  view.area = { left: 0, top: 0, width: 600, height: 300 };
  view.setVisibleIndexRange(0, bars.length);
  view.fitPriceRange(49_800, 50_300, 0.1);

  return { series, view };
}

function baseDataSource(overrides = {}) {
  return {
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    subscribeLiveTradeEvents: () => () => {},
    ...overrides,
  };
}

test("default fixed thresholdMode preserves existing behavior and exposes schema field", async () => {
  const {
    bubbles,
    FootprintSeries,
    View,
    createIndicatorInstanceAsync,
    configureIndicatorDataSource,
  } = await loadModules();
  bubbles.clearLiveTradeEvents();

  const def = bubbles.liveTradeBubblesIndicatorDefinition;
  const defaults = def.defaultSettings();
  assert.equal(defaults.thresholdMode, "fixed");

  const thresholdField = def.settingsSchema.sections[0].fields.find(
    (field) => field.key === "thresholdMode",
  );
  assert.ok(thresholdField, "settingsSchema must expose thresholdMode select field");
  assert.equal(thresholdField.kind, "select");
  assert.equal(thresholdField.labelKey, "indicator.liveTradeBubbles.thresholdMode");
  assert.deepEqual(
    thresholdField.options.map((opt) => ({ value: opt.value, labelKey: opt.labelKey })),
    [
      { value: "fixed", labelKey: "indicator.liveTradeBubbles.thresholdMode.fixed" },
      { value: "auto", labelKey: "indicator.liveTradeBubbles.thresholdMode.auto" },
    ],
  );

  let evaluatorCalls = 0;
  configureIndicatorDataSource(
    baseDataSource({
      evaluateLiveTradeThresholds() {
        evaluatorCalls += 1;
        return [];
      },
    }),
  );

  const intervalMs = 60_000;
  const bars = makeBars(6, intervalMs);
  const { series, view } = createHarness(FootprintSeries, View, bars, intervalMs);
  const instance = await createIndicatorInstanceAsync("live-trade-bubbles", 0);

  bubbles.pushLiveTradeEvents("BTCUSDT", [
    {
      id: "t-below",
      kind: "trade",
      time: bars[1].startTime + 10_000,
      price: 50_020,
      qty: 0.6,
      notionalUsd: 30_000,
      side: "buy",
      venue: "binance",
    },
    {
      id: "t-above",
      kind: "trade",
      time: bars[2].startTime + 10_000,
      price: 50_030,
      qty: 1.5,
      notionalUsd: 75_000,
      side: "sell",
      venue: "bybit",
    },
  ]);

  const prepared = def.prepareData({
    instance,
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });

  assert.equal(evaluatorCalls, 0, "fixed mode must not invoke host adaptive evaluator");
  assert.equal(prepared.meta.bubbles.length, 1);
  assert.equal(prepared.meta.bubbles[0].notionalUsd, 75_000);
  assert.equal(prepared.meta.bubbles[0].appliedThresholdUsd, undefined);

  def.prepareData({
    instance: { ...instance, visible: false },
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });
  bubbles.clearLiveTradeEvents();
});

test("auto thresholdMode uses host evaluateLiveTradeThresholds per event and keeps liquidation thresholds", async () => {
  const {
    bubbles,
    FootprintSeries,
    View,
    createIndicatorInstanceAsync,
    configureIndicatorDataSource,
  } = await loadModules();
  bubbles.clearLiveTradeEvents();

  const receivedRequests = [];
  configureIndicatorDataSource(
    baseDataSource({
      evaluateLiveTradeThresholds(request) {
        receivedRequests.push(request);
        return request.events.map((ev) => {
          if (ev.id === "t-pass-weekend") {
            return { pass: true, thresholdUsd: 35_000, multiplier: 0.7, mode: "auto" };
          }
          if (ev.id === "t-reject-peak") {
            return { pass: false, thresholdUsd: 150_000, multiplier: 1.5, mode: "auto" };
          }
          return { pass: false, thresholdUsd: 100_000, multiplier: 1, mode: "auto" };
        });
      },
    }),
  );

  const intervalMs = 60_000;
  const bars = makeBars(6, intervalMs);
  const { series, view } = createHarness(FootprintSeries, View, bars, intervalMs);
  const instance = await createIndicatorInstanceAsync("live-trade-bubbles", 0);
  instance.settings = {
    ...instance.settings,
    thresholdMode: "auto",
    minTradeNotionalUsd: 100_000,
    minLiquidationNotionalUsd: 25_000,
  };

  const tradePass = {
    id: "t-pass-weekend",
    kind: "trade",
    time: bars[1].startTime + 15_000,
    price: 50_010,
    qty: 0.8,
    notionalUsd: 40_000,
    side: "buy",
    venue: "binance",
  };
  const tradeReject = {
    id: "t-reject-peak",
    kind: "trade",
    time: bars[2].startTime + 15_000,
    price: 50_040,
    qty: 2.4,
    notionalUsd: 120_000,
    side: "sell",
    venue: "bybit",
  };
  const liqPass = {
    id: "l-pass",
    kind: "liquidation",
    time: bars[3].startTime + 15_000,
    price: 50_060,
    qty: 0.6,
    notionalUsd: 30_000,
    side: "long",
    venue: "binance",
  };
  const liqReject = {
    id: "l-reject",
    kind: "liquidation",
    time: bars[4].startTime + 15_000,
    price: 50_070,
    qty: 0.2,
    notionalUsd: 10_000,
    side: "short",
    venue: "okx",
  };

  bubbles.pushLiveTradeEvents("BTCUSDT", [tradePass, tradeReject, liqPass, liqReject]);

  const def = bubbles.liveTradeBubblesIndicatorDefinition;
  const prepared = def.prepareData({
    instance,
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });

  assert.equal(receivedRequests.length, 1);
  assert.equal(receivedRequests[0].market, "BTCUSDT");
  assert.equal(receivedRequests[0].scope, "base");
  assert.equal(receivedRequests[0].mode, "auto");
  assert.equal(receivedRequests[0].fixedMinNotionalUsd, 100_000);
  assert.equal(receivedRequests[0].events.length, 4);

  const tradeBubble = prepared.meta.bubbles.find((b) => b.kind === "trade");
  const liqBubble = prepared.meta.bubbles.find((b) => b.kind === "liquidation");
  assert.equal(prepared.meta.bubbles.length, 2);
  assert.ok(tradeBubble);
  assert.equal(tradeBubble.notionalUsd, 40_000);
  assert.equal(tradeBubble.thresholdMode, "auto");
  assert.equal(tradeBubble.appliedThresholdUsd, 35_000);
  assert.equal(tradeBubble.appliedMultiplier, 0.7);

  assert.ok(liqBubble);
  assert.equal(liqBubble.notionalUsd, 30_000);
  assert.equal(liqBubble.appliedThresholdUsd, undefined);

  // Direct filterLiveTradeEvents check must clone without mutating source events.
  assert.equal(tradePass.appliedThresholdUsd, undefined);
  const direct = bubbles.filterLiveTradeEvents(
    [tradePass, tradeReject],
    {
      kinds: "trades",
      thresholdMode: "auto",
      minTradeNotionalUsd: 100_000,
      minLiquidationNotionalUsd: 25_000,
    },
    [
      { pass: true, thresholdUsd: 35_000, multiplier: 0.7, mode: "auto" },
      { pass: false, thresholdUsd: 150_000, multiplier: 1.5, mode: "auto" },
    ],
  );
  assert.equal(direct.length, 1);
  assert.equal(direct[0].id, "t-pass-weekend");
  assert.equal(direct[0].appliedThresholdUsd, 35_000);
  assert.equal(direct[0].appliedMultiplier, 0.7);
  assert.equal(direct[0].thresholdMode, "auto");
  assert.equal(tradePass.appliedThresholdUsd, undefined);

  def.prepareData({
    instance: { ...instance, visible: false },
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });
  bubbles.clearLiveTradeEvents();
});

test("clusterProjectedBubbles preserves latest threshold metadata across merged bubbles", async () => {
  const { bubbles } = await loadModules();

  const clustered = bubbles.clusterProjectedBubbles(
    [
      {
        x: 101,
        y: 201,
        event: {
          id: "t-old",
          kind: "trade",
          time: 1_000,
          price: 60_000,
          qty: 1,
          notionalUsd: 60_000,
          side: "buy",
          venue: "binance",
          thresholdMode: "auto",
          appliedThresholdUsd: 100_000,
          appliedMultiplier: 1,
        },
      },
      {
        x: 102,
        y: 202,
        event: {
          id: "t-new",
          kind: "trade",
          time: 2_000,
          price: 60_010,
          qty: 2,
          notionalUsd: 120_000,
          side: "buy",
          venue: "bybit",
          thresholdMode: "auto",
          appliedThresholdUsd: 150_000,
          appliedMultiplier: 1.5,
        },
      },
      {
        x: 200,
        y: 250,
        event: {
          id: "t-plain",
          kind: "trade",
          time: 3_000,
          price: 59_500,
          qty: 1,
          notionalUsd: 59_500,
          side: "sell",
          venue: "okx",
        },
      },
    ],
    8,
  );

  const merged = clustered.find((b) => b.side === "buy");
  assert.ok(merged);
  assert.equal(merged.count, 2);
  assert.equal(merged.thresholdMode, "auto");
  assert.equal(merged.appliedThresholdUsd, 150_000);
  assert.equal(merged.appliedMultiplier, 1.5);

  const plain = clustered.find((b) => b.side === "sell");
  assert.ok(plain);
  assert.equal(plain.thresholdMode, undefined);
  assert.equal(plain.appliedThresholdUsd, undefined);
  assert.equal(plain.appliedMultiplier, undefined);
});

test("buildBubbleReadout shows threshold and multiplier only when appliedThresholdUsd is present", async () => {
  const { bubbles, configureChartLocale } = await loadModules();

  const baseBubble = {
    kind: "trade",
    side: "buy",
    venue: "binance",
    x: 100,
    y: 100,
    time: 1_700_000_000_000,
    price: 50_000,
    qty: 3,
    notionalUsd: 180_000,
    count: 1,
    sampled: false,
    radius: 14,
    color: "#22c55e",
  };

  const plainReadout = bubbles.buildBubbleReadout(baseBubble);
  assert.deepEqual(
    plainReadout.items.map((item) => item.label),
    ["Side", "Notional", "Qty", "Price"],
  );

  const autoReadout = bubbles.buildBubbleReadout({
    ...baseBubble,
    thresholdMode: "auto",
    appliedThresholdUsd: 150_000,
    appliedMultiplier: 1.5,
  });
  const thresholdRow = autoReadout.items.find((item) => item.label === "Threshold");
  assert.ok(thresholdRow, "auto bubble readout must include Threshold item");
  assert.equal(thresholdRow.value, "$150.0K (1.5× auto)");

  configureChartLocale({
    locale: () => "tr-TR",
    timeZone: () => "UTC",
    translate: (key) => key,
    onLocaleChange: () => () => {},
  });
  const trReadout = bubbles.buildBubbleReadout({
    ...baseBubble,
    thresholdMode: "auto",
    appliedThresholdUsd: 150_000,
    appliedMultiplier: 1.5,
  });
  const trRow = trReadout.items.find((item) => item.label === "Eşik");
  assert.ok(trRow, "Turkish locale fallback must translate Threshold label");
  assert.equal(trRow.value, "$150.0K (1.5× otomatik)");
});

test("auto thresholdMode falls back cleanly to fixed minTradeNotionalUsd when evaluator is missing or returns null", async () => {
  const {
    bubbles,
    FootprintSeries,
    View,
    createIndicatorInstanceAsync,
    configureIndicatorDataSource,
  } = await loadModules();
  bubbles.clearLiveTradeEvents();

  const intervalMs = 60_000;
  const bars = makeBars(6, intervalMs);
  const { series, view } = createHarness(FootprintSeries, View, bars, intervalMs);
  const instance = await createIndicatorInstanceAsync("live-trade-bubbles", 0);
  instance.settings = {
    ...instance.settings,
    thresholdMode: "auto",
    minTradeNotionalUsd: 60_000,
  };

  bubbles.pushLiveTradeEvents("BTCUSDT", [
    {
      id: "t-small",
      kind: "trade",
      time: bars[1].startTime + 10_000,
      price: 50_020,
      qty: 0.8,
      notionalUsd: 40_000,
      side: "buy",
      venue: "binance",
    },
    {
      id: "t-big",
      kind: "trade",
      time: bars[2].startTime + 10_000,
      price: 50_030,
      qty: 1.6,
      notionalUsd: 80_000,
      side: "sell",
      venue: "bybit",
    },
  ]);

  const def = bubbles.liveTradeBubblesIndicatorDefinition;

  // Case A: host does not implement evaluateLiveTradeThresholds
  configureIndicatorDataSource(baseDataSource());
  const missingEval = def.prepareData({
    instance,
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });
  assert.equal(missingEval.meta.bubbles.length, 1);
  assert.equal(missingEval.meta.bubbles[0].notionalUsd, 80_000);

  // Case B: host returns null
  configureIndicatorDataSource(
    baseDataSource({
      evaluateLiveTradeThresholds: () => null,
    }),
  );
  const nullEval = def.prepareData({
    instance,
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });
  assert.equal(nullEval.meta.bubbles.length, 1);
  assert.equal(nullEval.meta.bubbles[0].notionalUsd, 80_000);

  def.prepareData({
    instance: { ...instance, visible: false },
    settings: instance.settings,
    chart: { market: "BTCUSDT", timeframe: "1m", intervalMs },
    view,
    series,
    requestRefresh: () => {},
    theme: {},
  });
  bubbles.clearLiveTradeEvents();
});
