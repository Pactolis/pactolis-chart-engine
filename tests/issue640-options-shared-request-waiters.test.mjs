// CE #640: GEX Wall and Expected Move share one in-flight request per key. Every chart that
// asks for the same key while it is loading must be told once when it settles, a chart that
// closes or moves to another key must stop waiting, and keys must not mix markets, expiries
// or data sources.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

import { FootprintSeries } from "../dist/core/model/footprint.js";
import { configureIndicatorDataSource, tryIndicatorDataSource } from "../dist/features/indicators/indicatorDataSource.js";
import { purgeIndicatorBuiltinState } from "../dist/features/indicators/builtins/stateRegistry.js";
import { optionsGexWallIndicatorDefinition as gexDef } from "../dist/features/indicators/builtins/optionsGexWall.js";
import { optionsExpectedMoveIndicatorDefinition as emDef } from "../dist/features/indicators/builtins/optionsExpectedMove.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

let clock = 1_800_000_000_000;
const realNow = Date.now;

function advanceClock() {
  // Past the 60 s cache TTL, so every test starts from an empty cache for its keys.
  clock += 10 * 60_000;
  Date.now = () => clock;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function gexSurface(spotPrice = 60_000) {
  return { spotPrice, strikeNetGexCrossing: spotPrice + 500, maxPain: spotPrice, callWall: spotPrice + 4_000, putWall: spotPrice - 2_000 };
}

function volTerm(nowMs, ivOffset = 0) {
  return {
    base: "BTC",
    updatedAtMs: nowMs - 30_000,
    points: [
      { expiry: "A", expirationTime: nowMs + 0.5 * DAY_MS, atmIvPct: 60 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
      { expiry: "B", expirationTime: nowMs + 2 * DAY_MS, atmIvPct: 50 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 120 },
      { expiry: "C", expirationTime: nowMs + 10 * DAY_MS, atmIvPct: 64 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 140 },
      { expiry: "D", expirationTime: nowMs + 44 * DAY_MS, atmIvPct: 72 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 160 },
    ],
  };
}

/** A data source whose options requests stay open until the test settles them. */
function controlledSource() {
  const calls = [];
  const source = {
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface(request) {
      const d = deferred();
      calls.push({ kind: "gex", request, ...d });
      return d.promise;
    },
    fetchOptionsVolTerm(request) {
      const d = deferred();
      calls.push({ kind: "em", request, ...d });
      return d.promise;
    },
  };
  return { source, calls };
}

function makeSeries() {
  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  const start = Math.floor(clock / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
  const bars = [0, 1, 2].map((i) => ({
    startTime: start + i * HOUR_MS,
    open: 100_000 + i * 100,
    high: 100_200 + i * 100,
    low: 99_900 + i * 100,
    close: 100_100 + i * 100,
    volume: 100,
    delta: 10,
    count: 15,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  }));
  series.loadBars(bars);
  return series;
}

const canvasStub = new Proxy({}, { get: () => () => {} });

/**
 * One chart: its own instance id, series and refresh counter. `prepare()` builds a new
 * requestRefresh closure on every call, the way IndicatorManager does on every frame.
 */
function makeChart(def, id, { market = "BINANCE_FUTURES:btcusdt", settings = {} } = {}) {
  const chart = {
    refreshes: 0,
    series: makeSeries(),
    instance: {
      id,
      type: def.type ?? def.id,
      title: id,
      visible: true,
      paneId: "main",
      order: 0,
      settings: { ...def.defaultSettings(), ...settings },
    },
    market,
    prepare() {
      return def.prepareData({
        ctx: canvasStub,
        view: { area: { left: 0, top: 0, width: 800, height: 320 }, yOfPrice: () => 100 },
        series: chart.series,
        rect: { top: 0, height: 320 },
        range: [0, chart.series.length],
        instance: chart.instance,
        settings: chart.instance.settings,
        chart: { market: chart.market, timeframe: "1h", intervalMs: HOUR_MS },
        requestRefresh: () => { chart.refreshes++; },
      });
    },
  };
  return chart;
}

const INDICATORS = [
  {
    name: "GEX Wall",
    def: gexDef,
    kind: "gex",
    okValue: () => gexSurface(),
    otherKeySettings: { maxExpiryDays: 30 },
  },
  {
    name: "Expected Move",
    def: emDef,
    kind: "em",
    okValue: () => volTerm(clock),
    otherKeySettings: null,
    otherKeyMarket: "BINANCE_FUTURES:ethusdt",
  },
];

let uniqueId = 0;
function ids(prefix) {
  uniqueId++;
  return [`${prefix}-a-${uniqueId}`, `${prefix}-b-${uniqueId}`];
}

async function withSource(fn) {
  const previous = tryIndicatorDataSource();
  advanceClock();
  const controlled = controlledSource();
  configureIndicatorDataSource(controlled.source);
  try {
    await fn(controlled);
  } finally {
    if (previous) configureIndicatorDataSource(previous);
    Date.now = realNow;
  }
}

for (const indicator of INDICATORS) {
  const { name, def, kind } = indicator;

  test(`CE#640 ${name}: two charts waiting on one request are both refreshed once on success`, async () => {
    await withSource(async ({ calls }) => {
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      assert.equal(a.prepare().status, "loading");
      assert.equal(b.prepare().status, "loading");
      const own = calls.filter((call) => call.kind === kind);
      assert.equal(own.length, 1, "one shared upstream request");

      own[0].resolve(indicator.okValue());
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [1, 1]);
      assert.equal(a.prepare().status, "ok");
      assert.equal(b.prepare().status, "ok");
    });
  });

  test(`CE#640 ${name}: two charts waiting on one request are both refreshed once on error`, async () => {
    await withSource(async ({ calls }) => {
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      a.prepare();
      b.prepare();
      const own = calls.filter((call) => call.kind === kind);
      assert.equal(own.length, 1);

      own[0].reject(new Error("upstream down"));
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [1, 1]);
      assert.equal(a.prepare().status, "error");
      assert.equal(b.prepare().status, "error");
    });
  });

  test(`CE#640 ${name}: 100 redraws with new callbacks while loading still refresh the chart once`, async () => {
    await withSource(async ({ calls }) => {
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      for (let i = 0; i < 100; i++) a.prepare();
      b.prepare();
      const own = calls.filter((call) => call.kind === kind);
      assert.equal(own.length, 1);

      own[0].resolve(indicator.okValue());
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [1, 1]);
    });
  });

  test(`CE#640 ${name}: closing the first chart drops its waiter and still refreshes the second`, async () => {
    await withSource(async ({ calls }) => {
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      a.prepare();
      b.prepare();
      // IndicatorManager runs this on remove, restore-away and dispose.
      purgeIndicatorBuiltinState(idA);

      const own = calls.filter((call) => call.kind === kind);
      own[0].resolve(indicator.okValue());
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [0, 1]);
    });
  });

  test(`CE#640 ${name}: hiding a chart while loading drops its waiter`, async () => {
    await withSource(async ({ calls }) => {
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      a.prepare();
      b.prepare();
      a.instance = { ...a.instance, visible: false };
      assert.equal(a.prepare().status, "hidden");

      const own = calls.filter((call) => call.kind === kind);
      own[0].resolve(indicator.okValue());
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [0, 1]);
    });
  });

  test(`CE#640 ${name}: a chart that moves to another key stops waiting on the old one`, async () => {
    await withSource(async ({ calls }) => {
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      a.prepare();
      b.prepare();
      if (indicator.otherKeySettings) {
        a.instance = { ...a.instance, settings: { ...a.instance.settings, ...indicator.otherKeySettings } };
      } else {
        a.market = indicator.otherKeyMarket;
      }
      assert.equal(a.prepare().status, "loading");
      const own = calls.filter((call) => call.kind === kind);
      assert.equal(own.length, 2, "the new key opens its own request");

      own[0].resolve(indicator.okValue());
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [0, 1], "old key refreshes only the chart still on it");

      own[1].resolve(indicator.okValue());
      await flush();
      assert.deepEqual([a.refreshes, b.refreshes], [1, 1], "new key refreshes the chart that moved");
    });
  });

  test(`CE#640 ${name}: a request from a replaced data source does not fill the new source's key`, async () => {
    const previous = tryIndicatorDataSource();
    advanceClock();
    const first = controlledSource();
    const second = controlledSource();
    try {
      configureIndicatorDataSource(first.source);
      const [idA, idB] = ids(kind);
      const a = makeChart(def, idA);
      const b = makeChart(def, idB);
      a.prepare();

      configureIndicatorDataSource(second.source);
      b.prepare();
      const firstCalls = first.calls.filter((call) => call.kind === kind);
      const secondCalls = second.calls.filter((call) => call.kind === kind);
      assert.equal(firstCalls.length, 1);
      assert.equal(secondCalls.length, 1, "the new source gets its own request");

      // The old source answers first. Its result must not stand in for the new source.
      firstCalls[0].resolve(kind === "gex" ? gexSurface(11_111) : volTerm(clock, 5));
      await flush();
      assert.equal(b.prepare().status, "loading", "chart on the new source still waits for its own answer");
      assert.equal(second.calls.filter((call) => call.kind === kind).length, 1, "no extra request on the new source");

      secondCalls[0].resolve(kind === "gex" ? gexSurface(22_222) : volTerm(clock, 9));
      await flush();
      const prepared = b.prepare();
      assert.equal(prepared.status, "ok");
      if (kind === "gex") {
        assert.equal(prepared.meta.surface.spotPrice, 22_222);
      } else {
        assert.equal(prepared.meta.bands.length > 0, true);
      }
      assert.equal(b.refreshes, 1);
    } finally {
      if (previous) configureIndicatorDataSource(previous);
      Date.now = realNow;
    }
  });
}

test("CE#640 GEX Wall: different markets and expiries never share a result", async () => {
  await withSource(async ({ calls }) => {
    const [idA, idB] = ids("gex-keys");
    const btc = makeChart(gexDef, idA, { market: "BINANCE:BTCUSDT", settings: { maxExpiryDays: 7 } });
    const eth = makeChart(gexDef, idB, { market: "BINANCE:ETHUSDT", settings: { maxExpiryDays: 7 } });
    const btcLong = makeChart(gexDef, `${idA}-long`, { market: "BINANCE:BTCUSDT", settings: { maxExpiryDays: 90 } });
    btc.prepare();
    eth.prepare();
    btcLong.prepare();
    const own = calls.filter((call) => call.kind === "gex");
    assert.deepEqual(own.map((call) => `${call.request.base}:${call.request.maxExpiryDays}`), ["BTC:7", "ETH:7", "BTC:90"]);

    own[0].resolve(gexSurface(1));
    own[1].resolve(gexSurface(2));
    own[2].resolve(gexSurface(3));
    await flush();
    assert.deepEqual([btc.refreshes, eth.refreshes, btcLong.refreshes], [1, 1, 1]);
    assert.equal(btc.prepare().meta.surface.spotPrice, 1);
    assert.equal(eth.prepare().meta.surface.spotPrice, 2);
    assert.equal(btcLong.prepare().meta.surface.spotPrice, 3);
  });
});

test("CE#640 shared request waiters: one failing refresh does not stop the others, and nothing is left behind", async () => {
  const { createSharedRequestWaiters } = await import("../dist/features/indicators/builtins/sharedRequestWaiters.js");
  const waiters = createSharedRequestWaiters();
  const request = {};
  const seen = [];
  waiters.wait("issue640-helper-a", request, () => { seen.push("a"); throw new Error("refresh failed"); });
  waiters.wait("issue640-helper-b", request, () => { seen.push("b"); });
  assert.equal(waiters.waiterCount(request), 2);
  assert.throws(() => waiters.settle(request), /refresh failed/);
  assert.deepEqual(seen, ["a", "b"]);
  assert.equal(waiters.waiterCount(request), 0);
  assert.equal(waiters.waiterCount(), 0);

  // Settling twice notifies nobody again.
  waiters.settle(request);
  assert.deepEqual(seen, ["a", "b"]);
});

test("CE#640 shared request waiters: the owner's cleanup in the state registry releases it", async () => {
  const { createSharedRequestWaiters } = await import("../dist/features/indicators/builtins/sharedRequestWaiters.js");
  const { runIndicatorCleanup } = await import("../dist/features/indicators/builtins/stateRegistry.js");
  const waiters = createSharedRequestWaiters();
  const request = {};
  waiters.wait("issue640-helper-cleanup", request, () => {});
  runIndicatorCleanup("issue640-helper-cleanup");
  assert.equal(waiters.waiterCount(request), 0);

  // Waiting again after a cleanup registers again.
  waiters.wait("issue640-helper-cleanup", request, () => {});
  assert.equal(waiters.waiterCount(request), 1);
  runIndicatorCleanup("issue640-helper-cleanup");
  assert.equal(waiters.waiterCount(request), 0);
});
