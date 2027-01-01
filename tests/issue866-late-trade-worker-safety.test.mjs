// CE #866: gap watermarks do not prove coverage, replay bars keep updated totals alongside
// restored late-trade cells, evicted late trades are deduplicated across Phase-1 replays,
// worker frame errors preserve pending dirty bits across consecutive failures, malformed/dropped
// history messages are acknowledged, and malformed initial engine-worker page commands do not
// brick later valid page/mount commands.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartSurfaceDirty } from "../dist/core/render/scene/chartScene.js";
import { HistoryLoadCoordinator } from "../dist/features/chart/pipeline/historyLoad.js";
import { ChartReplayCoordinator } from "../dist/features/chart/ChartReplayCoordinator.js";
import { startChartEngineWorker } from "../dist/features/chart/engineWorker/engineWorker.js";
import { ENGINE_WORKER_CHANNEL } from "../dist/features/chart/engineWorker/engineWorkerProtocol.js";
import { WorkerPageRealm } from "../dist/features/chart/engineWorker/workerPanelSurface.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";
import { HISTORY, LAST, createWorkerPanels } from "./support/workerPanels.mjs";

const { market: MARKET, priceStep, bars15m } = JSON.parse(
  readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"),
);
const M15 = 900_000;
const START = bars15m[0].t;
const busiest = bars15m[0].cells.reduce((a, b) => (b.buyVol > a.buyVol ? b : a));
const poc = bars15m[0].cells.reduce((a, b) => ((b.buyVol + b.sellVol) > (a.buyVol + a.sellVol) ? b : a));

const realBars = () => bars15m.map((bar) => ({
  startTime: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v, delta: bar.d, count: bar.n,
  cells: new Map(bar.cells.map((cell) => [cell.priceBin, { ...cell }])),
  hasRef: true, completeness: "complete", sources: ["history"],
}));

const trade = (fields = {}) => ({
  id: "500", time: START + M15 - 1_000, price: busiest.priceBin, qty: 2.5, isBuy: true, market: MARKET, source: "live", ...fields,
});

function without(bar, ...trades) {
  const cells = new Map([...bar.cells].map(([price, cell]) => [price, { ...cell }]));
  let { volume, delta, count } = bar;
  for (const { price, qty } of trades) {
    const cell = cells.get(price);
    cell.buyVol -= qty;
    volume -= qty;
    delta -= qty;
    count -= 1;
  }
  return { ...bar, cells, volume, delta, count };
}

const cellVolume = (bar) => [...bar.cells.values()].reduce((sum, cell) => sum + cell.buyVol + cell.sellVol, 0);
const cellDelta = (bar) => [...bar.cells.values()].reduce((sum, cell) => sum + cell.buyVol - cell.sellVol, 0);
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message}: ${actual}, expected ${expected}`);

function evictedChart(t, { answer, coverage, trades = [trade()], late = trades }) {
  const bars = realBars();
  const series = new FootprintSeries({ intervalMs: M15, priceStep, referenceMarket: MARKET });
  series.loadBars([without(bars[0], ...trades), ...bars.slice(1)]);
  series.setMaxFootprintCells(series.totalFootprintCells - 1);
  assert.equal(series.evictFootprintCellsToBudget(undefined, undefined, { protectedTailBars: 1 }), 1);
  assert.equal(series.isBarCellsEvicted(START), true);
  series.setMaxFootprintCells(Infinity);
  for (const item of late) series.addTrade(item);

  useFakeChartDataSource(t, {
    history: () => ({
      bars: [answer(realBars()[0])],
      meta: coverage === undefined
        ? { schemaVersion: 2, generatedAt: 0 }
        : { schemaVersion: 2, generatedAt: 0, footprintCoverage: coverage },
    }),
  });
  const loader = new HistoryLoadCoordinator({
    isDisposed: () => false, getMarket: () => MARKET, getIntervalMs: () => M15, getGeneration: () => 1,
    getSessionWindows: () => null, getTradeBarType: () => null, emitUpdate: () => {}, onMeta: () => {}, onError: () => {},
  }, series);
  t.after(() => loader.dispose());
  return { series, loader, bar: () => series.get(START), restore: () => loader.restoreEvictedCells(START, START) };
}

test("CE #866 (1): gap/degraded/error footprintCoverage watermarks do not hide missing late trades in restoreEvictedCells", async (t) => {
  for (const status of ["gap", "degraded", "error"]) {
    const { series, bar, restore } = evictedChart(t, {
      answer: (real) => without(real, trade()),
      coverage: { status, projectionThroughId: "500" },
    });
    assert.equal(await restore(), true);
    assert.equal(series.isBarCellsEvicted(START), false);
    near(bar().volume, bars15m[0].v, `${status}: bar volume`);
    near(cellVolume(bar()), bars15m[0].v, `${status}: cell volume matches bar volume`);
  }
});

test("CE #866 (1): gap footprintCoverage watermark still applies in explicit history reconcile and deferred trade planning", async (t) => {
  const gapMeta = {
    schemaVersion: 2,
    generatedAt: START + M15,
    footprintCoverage: {
      schemaVersion: 1,
      source: "binance-usdm-aggTrade",
      instrument: MARKET,
      authority: "provisional",
      status: "gap",
      requestedFrom: START,
      requestedTo: START + M15 - 1,
      coveredFrom: START,
      coveredThrough: START + M15 - 1,
      durableThroughId: null,
      projectionThroughId: "500",
      authorityToken: "tok",
      reasonCode: "upstream_gap",
    },
  };
  const completeMeta = {
    ...gapMeta,
    footprintCoverage: { ...gapMeta.footprintCoverage, status: "complete", reasonCode: null },
  };
  let nextMeta = gapMeta;
  useFakeChartDataSource(t, {
    history: () => ({ bars: [without(realBars()[0], trade())], meta: nextMeta }),
  });
  const series = new FootprintSeries({ intervalMs: M15, priceStep, referenceMarket: MARKET });
  const observedWatermarks = [];
  const loader = new HistoryLoadCoordinator({
    notifyDataDegraded() {},
    onHistoryCandlesReady() {},
    isDisposed: () => false,
    getGeneration: () => 1,
    getMarket: () => MARKET,
    getIntervalMs: () => M15,
    isBlockingCandleMaintenance: () => false,
    beginExplicitHistory: () => 1,
    finishExplicitHistory: () => true,
    cancelRecentFootprintCoverageRepair() {},
    reportServerPriceStep: () => { observedWatermarks.push(loader.explicitHistoryReconcile?.watermark); },
    getPendingTrades: () => [],
    getPendingTradesCount: () => 0,
    filterPendingTrades() {},
    enqueuePendingTrades: () => false,
    scheduleFlush() {},
    cancelFlush() {},
    beforeUpdateKeepsPlan: () => false,
    emitUpdate() {},
    recordLastAppliedTradeTime() {},
    runPatchDayNow: async () => {},
  }, series);
  t.after(() => loader.dispose());

  // Deferred trade planning must still use watermark 500 on a "gap" answer so trade 501 is queued
  // and trade 500 (already in the snapshot) is not double-counted.
  const state = {
    generation: 1,
    market: MARKET,
    intervalMs: M15,
    fetchIntervalMs: M15,
    aggregationFactor: 1,
    isAggregated: false,
    bootstrapFrom: START + M15,
    preferCache: false,
    traceId: undefined,
    pending: [{ from: START, to: START + M15 - 1 }],
    coverageComplete: false,
    degraded: false,
    retryAfter: 0,
    incompleteChunkAttempts: new Map(),
    trades: [trade({ id: "500" }), trade({ id: "501" })],
  };
  const gapPlan = loader.planDeferredTrades(state, gapMeta, new Map([[START, false]]));
  const completePlan = loader.planDeferredTrades(state, completeMeta, new Map([[START, false]]));
  assert.deepEqual(
    gapPlan.missing.map((item) => item.id),
    ["501"],
    "gap watermark 500 must include trade 501 and skip trade 500",
  );
  assert.deepEqual(
    gapPlan.missing.map((item) => item.id),
    completePlan.missing.map((item) => item.id),
    "gap and complete responses must plan the exact same trades",
  );

  // Explicit history reconcile must preserve watermark 500n on both "gap" and "complete" responses
  // so an already-included live trade (#500) is not double-counted or flagged as a regression.
  const makeReconcileState = () => ({
    generation: 1, requestedFrom: START, requestedTo: START + M15 - 1, bootstrapFrom: START + M15,
    trades: [], applied: new Set(), deferred: new Set(), liveAfterBarrier: new Set(),
    watermark: null, candleCoverage: null, retiredWatermarks: new Map(),
  });
  loader.explicitHistoryReconcile = makeReconcileState();
  await loader._loadHistory({ from: START, to: START + M15 - 1 });
  assert.ok(observedWatermarks.length > 0, "onHistoryMeta must have run");
  assert.ok(observedWatermarks.includes(500n), "gap status must still record watermark 500n in history reconcile");

  observedWatermarks.length = 0;
  nextMeta = completeMeta;
  loader.explicitHistoryReconcile = makeReconcileState();
  await loader._loadHistory({ from: START, to: START + M15 - 1 });
  assert.ok(observedWatermarks.includes(500n), "complete status must record watermark 500n");
});

test("CE #866 (2): withLateCellTrades and mergeReplayCells update totals only for the candle deficit", async (t) => {
  // (a) Both candle and cells lag behind -> candle volume/delta/count match completed cells.
  const { series, loader } = evictedChart(t, {
    answer: (real) => without(real, trade()),
    coverage: { status: "complete", projectionThroughId: "499" },
  });
  let given = null;
  assert.equal(await loader.restoreEvictedCellsInto((bars) => { given = bars; }), true);
  assert.ok(given && given.length === 1);
  near(cellVolume(given[0]), bars15m[0].v, "cell volume");
  near(given[0].volume, bars15m[0].v, "replay bar volume");
  near(given[0].delta, bars15m[0].d, "replay bar delta");
  near(cellDelta(given[0]), given[0].delta, "cell delta matches bar delta");
  assert.equal(given[0].count, bars15m[0].n, "replay bar count");
  assert.equal(given[0].pocPrice, poc.priceBin, "replay bar pocPrice");

  // Confirm ChartReplayCoordinator.mergeReplayCells preserves those totals on both replay bars and series.
  const replayBars = [without(realBars()[0], trade())];
  const shown = new Map([[START, { ...replayBars[0], cells: new Map() }]]);
  const upserted = [];
  const coordinator = new ChartReplayCoordinator({
    pipeline: {
      series: {
        get: (time) => shown.get(time),
        upsertBar: (bar) => { upserted.push(bar); shown.set(bar.startTime, bar); },
        config: { priceStep },
      },
      intervalMs: M15,
    },
    session: { invalidate() {} },
    timeViewport: {},
    svc: {},
    isDisposed: () => false,
    getMarket: () => MARKET,
    autoFit() {},
    updateHook() {},
    loadHistory: async () => {},
  });
  const token = {};
  coordinator.replay = token;
  coordinator.mergeReplayCells(token, replayBars, given);
  near(replayBars[0].volume, bars15m[0].v, "merged replay bar volume");
  near(replayBars[0].delta, bars15m[0].d, "merged replay bar delta");
  assert.equal(replayBars[0].count, bars15m[0].n, "merged replay bar count");
  assert.equal(replayBars[0].pocPrice, poc.priceBin, "merged replay bar pocPrice");
  assert.equal(upserted.length, 1);
  near(upserted[0].volume, bars15m[0].v, "released bar volume");
  near(upserted[0].delta, bars15m[0].d, "released bar delta");
  assert.equal(upserted[0].count, bars15m[0].n, "released bar count");
  assert.equal(series.isBarCellsEvicted(START), true);

  // (b) Only cells lag behind (candle already complete) -> volume/delta/count must NOT double-add.
  const completeCandleLaggingCells = evictedChart(t, {
    answer: (real) => {
      const lagging = without(real, trade());
      return { ...lagging, volume: real.volume, delta: real.delta, count: real.count };
    },
    coverage: { status: "complete", projectionThroughId: "499" },
  });
  let givenLaggingCells = null;
  assert.equal(await completeCandleLaggingCells.loader.restoreEvictedCellsInto((bars) => { givenLaggingCells = bars; }), true);
  assert.ok(givenLaggingCells && givenLaggingCells.length === 1);
  near(cellVolume(givenLaggingCells[0]), bars15m[0].v, "lagging cells completed volume");
  near(givenLaggingCells[0].volume, bars15m[0].v, "complete candle volume must not be doubled");
  near(givenLaggingCells[0].delta, bars15m[0].d, "complete candle delta must not be doubled");
  assert.equal(givenLaggingCells[0].count, bars15m[0].n, "complete candle count must not be doubled");
  assert.equal(givenLaggingCells[0].pocPrice, poc.priceBin, "lagging cells pocPrice updated");
});

test("CE #866 (3): evicted bar trade replayed during Phase-1 preserveCells reload is counted once", async (t) => {
  const { series, bar, restore } = evictedChart(t, {
    answer: (real) => without(real, trade()),
    coverage: { status: "complete", projectionThroughId: "499" },
  });
  // Phase-1 reload keeps evicted bar state and replays the same trade without dedupe.
  const phase1Bar = { ...without(realBars()[0], trade()), cells: new Map() };
  series.replaceRange(START, START + M15, [phase1Bar], { preserveCells: true });
  assert.equal(series.isBarCellsEvicted(START), true);
  series.addFootprintTrades([trade()], false);
  assert.equal(series.lateCellTradeCount, 1, "duplicate late trade id must not be held twice");

  assert.equal(await restore(), true);
  near(cellVolume(bar()), bars15m[0].v, "cell volume counts replayed trade once");
  near(bar().cells.get(busiest.priceBin).buyVol, busiest.buyVol, "cell buyVol counts replayed trade once");
});

test("CE #866 (4): consecutive worker frame errors preserve pendingChanges and pendingSurfaces", async (t) => {
  const worker = createWorkerPanels(t);
  const panel = await worker.panel("a");
  panel.sendHistory("history:chunk", HISTORY);
  while (worker.frameWaits()) worker.runFrame();

  const { runtime } = panel;
  const draw = runtime.renderer.renderLayers.bind(runtime.renderer);
  let attempts = 0;
  runtime.renderer.renderLayers = () => {
    attempts++;
    throw new Error("persistent gpu error");
  };

  panel.sendIngress("ingress:tick", { price: LAST.c, size: 0.5, timestamp: LAST.t + 60_000 });
  runtime.invalidateSurface(ChartSurfaceDirty.Annotation);
  const initialChanges = runtime.pendingChanges;
  const initialSurfaces = runtime.pendingSurfaces;
  assert.notEqual(initialChanges, 0);
  assert.notEqual(initialSurfaces, 0);

  // Frame 1 fails -> retries automatically.
  worker.runFrame();
  assert.equal(attempts, 1);
  assert.equal(worker.frameWaits(), true);

  // Frame 2 fails -> stops auto-retrying, yet keeps pendingChanges & pendingSurfaces intact.
  worker.runFrame();
  assert.equal(attempts, 2);
  assert.equal(worker.frameWaits(), false);
  assert.equal(runtime.pendingChanges & initialChanges, initialChanges);
  assert.equal(runtime.pendingSurfaces & initialSurfaces, initialSurfaces);

  // When the fault clears and the next frame runs, the owed change draws cleanly.
  runtime.renderer.renderLayers = draw;
  runtime.scheduleFrame();
  assert.equal(worker.runFrame(), true);
  assert.equal(runtime.pendingChanges, 0);
  assert.equal(runtime.pendingSurfaces, 0);
});

test("CE #866 (5): malformed history envelope and invalid history:trade-bars payload both send history:ack", async (t) => {
  const worker = createWorkerPanels(t);
  const panel = await worker.panel("a");
  const { history, sendHistory, stats, runtime } = panel;
  history.peer.sent.length = 0;

  // Malformed history envelope (unknown kind) with safe integer seq & generation.
  history.postMessage({
    channel: "history",
    kind: "history:unknown",
    panelId: "a",
    marketId: MARKET,
    generation: 0,
    seq: 77,
    revision: 1,
    payload: {},
  });
  assert.equal(stats().droppedMalformed, 1);
  assert.deepEqual(
    history.peer.sent.map(({ kind, payload }) => [kind, payload.ackedSeq]),
    [["history:ack", 77]],
  );

  // Valid envelope shape but invalid barType in history:trade-bars.
  sendHistory("history:trade-bars", { barType: "not-a-bar-type", placement: "latest", bars: [], priceStep }, { seq: 78 });
  assert.deepEqual(
    history.peer.sent.map(({ kind, payload }) => [kind, payload.ackedSeq]),
    [["history:ack", 77], ["history:ack", 78]],
  );

  // Subsequent valid history chunk still loads normally.
  sendHistory("history:chunk", HISTORY, { seq: 79 });
  worker.runFrame();
  assert.equal(runtime.series.length, HISTORY.bars.length);
  assert.deepEqual(
    history.peer.sent.map(({ kind, payload }) => [kind, payload.ackedSeq]),
    [["history:ack", 77], ["history:ack", 78], ["history:ack", 79]],
  );
});

test("CE #866 (6): malformed initial page commands do not brick subsequent valid page and mount commands", () => {
  const fakeScope = {
    sent: [],
    listeners: new Map(),
    postMessage(message) { this.sent.push(message); },
    addEventListener(type, listener) { this.listeners.set(type, listener); },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
  };

  assert.throws(() => new WorkerPageRealm(undefined, fakeScope), TypeError);
  assert.throws(() => new WorkerPageRealm(null, fakeScope), TypeError);
  assert.throws(() => new WorkerPageRealm({ devicePixelRatio: 0, visibilityState: "visible", coarsePointer: false, search: "" }, fakeScope), TypeError);

  let servicesCalled = 0;
  startChartEngineWorker({
    scope: fakeScope,
    services() {
      servicesCalled++;
      throw new Error("services reached after valid page");
    },
  });

  const deliver = (data) => fakeScope.listeners.get("message")({ data });
  // First two page commands are malformed; worker reports them and keeps realm null.
  deliver({ channel: ENGINE_WORKER_CHANNEL, type: "page", page: undefined });
  deliver({ channel: ENGINE_WORKER_CHANNEL, type: "page", page: null });
  // A mount before any valid page fails because realm is still null.
  deliver({ channel: ENGINE_WORKER_CHANNEL, type: "mount", panelId: "a", mount: { state: {}, hostData: null } });
  assert.equal(servicesCalled, 0);

  // Now a valid page initializes realm and mount proceeds into options.services.
  deliver({
    channel: ENGINE_WORKER_CHANNEL,
    type: "page",
    page: { visibilityState: "visible", devicePixelRatio: 1, search: "", coarsePointer: false },
  });
  deliver({ channel: ENGINE_WORKER_CHANNEL, type: "mount", panelId: "a", mount: { state: {}, hostData: null } });
  assert.equal(servicesCalled, 1);

  const errors = fakeScope.sent.filter((event) => event.type === "error").map((event) => event.message);
  assert.match(errors[0], /invalid page state/);
  assert.match(errors[1], /invalid page state/);
  assert.match(errors[2], /describe itself before it mounts/);
  assert.match(errors[3], /services reached after valid page/);
});
