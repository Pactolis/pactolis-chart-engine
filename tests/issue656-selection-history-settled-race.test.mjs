import test from "node:test";
import assert from "node:assert/strict";
import { ChartHistoryController } from "../dist/features/chart/ChartHistoryController.js";
import { ChartLevelContextController } from "../dist/features/chart/ChartLevelContextController.js";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { View } from "../dist/core/engine/view.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const INTERVAL_MS = 60_000;
const BASE_TIME = Date.UTC(2026, 0, 10, 0, 0, 0);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drain(rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function spyConsoleWarn(t) {
  const originalWarn = console.warn;
  const calls = [];
  console.warn = (...args) => {
    calls.push(args);
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  return calls;
}

function spyConsoleError(t) {
  const originalError = console.error;
  const calls = [];
  console.error = (...args) => {
    calls.push(args);
  };
  t.after(() => {
    console.error = originalError;
  });
  return calls;
}

function stubAnimationFrame(t) {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  let nextId = 1;
  const scheduled = new Map();
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++;
    const handle = setImmediate(() => {
      scheduled.delete(id);
      cb(Date.now());
    });
    scheduled.set(id, handle);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const handle = scheduled.get(id);
    if (handle !== undefined) {
      clearImmediate(handle);
      scheduled.delete(id);
    }
  };
  t.after(() => {
    for (const handle of scheduled.values()) clearImmediate(handle);
    scheduled.clear();
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCaf;
  });
}

function createHarness(t, options = {}) {
  stubAnimationFrame(t);
  const warnCalls = spyConsoleWarn(t);
  let disposed = false;
  let state = {
    type: "chart",
    market: options.initialMarket ?? "BINANCE_FUTURES:btcusdt",
    timeframe: options.initialTimeframe ?? "1m",
    scaleMode: "linear",
    nakedPocVisibility: { "1D": true },
  };
  const settledNotifications = [];
  const loadingEvents = [];
  let captureSeq = 0;
  let activeCaptureSeq = 0;
  let activeCaptureMarket = state.market;
  let activeCaptureTf = state.timeframe;

  const historyHandler = options.history ?? ((query) => ({
    bars: [
      historyBar(BASE_TIME, { open: 100, high: 105, low: 95, close: 102, volume: 25 }),
      historyBar(BASE_TIME + INTERVAL_MS, { open: 102, high: 108, low: 101, close: 106, volume: 30 }),
    ],
    meta: {
      schemaVersion: 2,
      generatedAt: query.to,
      footprint: { allowed: true, available: true },
      footprintCoverage: {
        schemaVersion: 1,
        source: "binance-usdm-aggTrade",
        instrument: query.reference,
        authority: "canonical",
        status: "verified",
        requestedFrom: query.from,
        requestedTo: query.to,
        coveredFrom: query.from,
        coveredThrough: query.to,
        durableThroughId: null,
        projectionThroughId: null,
        authorityToken: "canonical",
        reasonCode: null,
      },
    },
  }));

  useFakeChartDataSource(t, { history: historyHandler, liveOhlc: () => [] });

  const npocFetch = options.fetchNpocSnapshot ?? (async (market) => ({
    levels: [
      { period: "1D", periodStart: BASE_TIME, pocLower: market.endsWith(":solusdt") ? 200 : 100, pocUpper: 205, age: 1 },
    ],
  }));

  let historyController;
  let pipeline;

  const services = {
    subscribeToTrades: () => () => {},
    fetchPriceStep: options.fetchPriceStep ?? (async () => 1),
    fetchPriceStepResult: options.fetchPriceStepResult,
    fetchPricePrecision: options.fetchPricePrecision ?? (async () => 1),
    triggerAutoSync() {},
    notifyActiveMarket() {},
    notifyInteractiveHistorySettled() {},
    updateAnalysisFromSeries() {},
    fetchNpocSnapshot: npocFetch,
    getAnalysisContext: (market) => ({
      market,
      previousWeekStrategySettings: { enabled: true, visible: {} },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: true, visible: {} },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
    }),
    getAnalysisRevisionSnapshot: () => ({ revision: 1 }),
  };

  pipeline = new ChartDataPipeline({
    market: state.market,
    intervalMs: INTERVAL_MS,
    priceStep: 1,
    services,
    priceStepResolveTimeoutMs: options.priceStepResolveTimeoutMs ?? 60_000,
    priceStepRetryDelaysMs: options.priceStepRetryDelaysMs ?? [0],
    onServerPriceStep: options.onServerPriceStep
      ? (step) => options.onServerPriceStep(step, { pipeline, historyController })
      : undefined,
  });

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.priceRange = () => ({ minValue: () => 50, maxValue: () => 250 });

  const session = { invalidate() {} };
  const replayCoordinator = {
    isActive: () => false,
    getSnapshot: () => null,
    prepareForTimeframeChange() {},
    reconfigureAfterTimeframeChange() {},
  };

  const levelController = new ChartLevelContextController({
    get state() { return state; },
    pipeline,
    view,
    svc: services,
    session,
    replayCoordinator,
    isDisposed: () => disposed,
    updateHook() {},
  });

  historyController = new ChartHistoryController({
    pipeline,
    session,
    view,
    timeViewport: {
      followsLatest: () => true,
      userViewportRevision: () => 0,
      applyDataUpdate: () => false,
      keepViewportAfterHistoryLoad() {},
      placeLatestAfterDataReset() {},
      completeInitialHistoryFit() {},
      rescaleForIntervalChange() {},
      restoreTimeAnchor() {},
      markUserViewportChange() {},
      placeFocusedRangeEnd() {},
    },
    svc: services,
    capture: {
      beginHistoryLoad(market, timeframe) {
        activeCaptureSeq = ++captureSeq;
        activeCaptureMarket = market;
        activeCaptureTf = timeframe;
        return activeCaptureSeq;
      },
      settleHistoryLoad(gen, market, timeframe) {
        return gen === activeCaptureSeq && market === activeCaptureMarket && timeframe === activeCaptureTf;
      },
      failHistoryLoad() { return false; },
    },
    replay: replayCoordinator,
    isDisposed: () => disposed,
    getState: () => state,
    autoFit() {},
    shouldAutoFitSameBarLiveUpdate: () => false,
    setLoading: (value) => loadingEvents.push(value),
    revealCandles() {},
    setFootprintAvailable() {},
    notifyHistorySettled(market, timeframe) {
      settledNotifications.push({ market, timeframe });
      levelController.notifyNpocHistorySettled(market, timeframe);
    },
    shouldDeferFootprintCells: () => false,
    reloadTradeBars: options.reloadTradeBars,
  });

  const selectMarket = (market, timeframe = state.timeframe) => {
    const previous = state;
    state = { ...state, market, timeframe };
    levelController.beginNpocRequest(market);
    historyController.handleSelectionChange(previous, state);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    historyController.dispose();
    levelController.dispose();
    pipeline.dispose();
  };

  t.after(dispose);

  return {
    get state() { return state; },
    pipeline,
    historyController,
    levelController,
    settledNotifications,
    loadingEvents,
    warnCalls,
    selectMarket,
    dispose,
  };
}

test("CE#656 A -> B -> C: deferred B resolving last must not suppress C settled notification or nPOC application", async (t) => {
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const marketC = "BINANCE_FUTURES:solusdt";
  const bMetadataGate = deferred();

  const h = createHarness(t, {
    initialMarket: marketA,
    fetchPriceStep: async (market) => {
      if (market === marketB) return bMetadataGate.promise;
      return 1;
    },
    fetchPricePrecision: async (market) => {
      if (market === marketB) {
        await bMetadataGate.promise;
        return 1;
      }
      return 1;
    },
    fetchNpocSnapshot: async (market) => ({
      levels: [
        {
          period: "1D",
          periodStart: BASE_TIME,
          pocLower: market === marketC ? 333 : market === marketB ? 222 : 111,
          pocUpper: 340,
          age: 1,
        },
      ],
    }),
  });

  // 1. Complete initial load A
  h.levelController.beginNpocRequest(marketA);
  await h.historyController.loadHistory(INTERVAL_MS, { twoPhase: true });
  await drain();
  assert.deepEqual(h.settledNotifications, [{ market: marketA, timeframe: "1m" }]);
  assert.equal(h.levelController.getNpocLevels()[0]?.price, 111);

  // 2. Switch to B (B metadata stays pending), then switch quickly to C
  h.selectMarket(marketB);
  await drain(2);
  h.selectMarket(marketC);
  await drain(15);

  // 3. C settled cleanly despite B still pending
  const cNotificationsBeforeB = h.settledNotifications.filter((n) => n.market === marketC);
  assert.equal(cNotificationsBeforeB.length, 1, "C must fire exactly 1 settled notification while B is still pending");
  assert.equal(h.settledNotifications.filter((n) => n.market === marketB).length, 0, "B must have 0 notifications");
  assert.equal(h.levelController.isNpocHistoryReady(), true);
  assert.equal(h.levelController.getNpocLevels()[0]?.price, 333, "C nPOC must be applied immediately");

  // 4. Resolve B metadata last; B must fire 0 notifications and not disturb C
  bMetadataGate.resolve(1);
  await drain(15);
  assert.equal(h.settledNotifications.filter((n) => n.market === marketB).length, 0, "stale B finishing last must fire 0 notifications");
  assert.equal(h.settledNotifications.filter((n) => n.market === marketC).length, 1, "C must still have exactly 1 notification");
  assert.equal(h.levelController.getNpocLevels()[0]?.price, 333);
  assert.equal(h.warnCalls.length, 0);
});

test("CE#656 A -> B -> C reverse finish order: B resolves first, C finishes last and fires once", async (t) => {
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const marketC = "BINANCE_FUTURES:solusdt";
  const bMetadataGate = deferred();
  const cHistoryGate = deferred();

  const h = createHarness(t, {
    initialMarket: marketA,
    fetchPriceStep: async (market) => {
      if (market === marketB) return bMetadataGate.promise;
      return 1;
    },
    fetchPricePrecision: async () => 1,
    history: async (query) => {
      if (query.markets[0] === marketC) {
        await cHistoryGate.promise;
      }
      return {
        bars: [historyBar(BASE_TIME, { open: 100, high: 105, low: 95, close: 102, volume: 25 })],
        meta: { schemaVersion: 2, generatedAt: query.to, footprint: { allowed: true, available: true } },
      };
    },
  });

  h.selectMarket(marketB);
  await drain(2);
  h.selectMarket(marketC);
  await drain(5);

  // B finishes BEFORE C finishes
  bMetadataGate.resolve(1);
  await drain(10);
  assert.deepEqual(h.settledNotifications, [], "stale B finishing first must not fire while C is loading");
  assert.equal(h.levelController.isNpocHistoryReady(), false);

  // Now C finishes
  cHistoryGate.resolve();
  await drain(15);
  assert.deepEqual(h.settledNotifications, [{ market: marketC, timeframe: "1m" }]);
  assert.equal(h.levelController.isNpocHistoryReady(), true);
  assert.equal(h.levelController.getNpocLevels()[0]?.price, 200);
  assert.equal(h.warnCalls.length, 0);
});

test("CE#656 cancelled superseded B produces 0 notifications while current refreshData failure settles once", async (t) => {
  spyConsoleError(t);
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const marketC = "BINANCE_FUTURES:solusdt";
  const bHistoryGate = deferred();
  let failMarketC = true;

  const h = createHarness(t, {
    initialMarket: marketA,
    history: async (query) => {
      if (query.markets[0] === marketB) {
        await bHistoryGate.promise;
      }
      if (query.markets[0] === marketC && failMarketC) {
        throw new Error("controlled history error");
      }
      return {
        bars: [historyBar(BASE_TIME, { open: 100, high: 105, low: 95, close: 102, volume: 25 })],
        meta: { schemaVersion: 2, generatedAt: query.to, footprint: { allowed: true, available: true } },
      };
    },
  });

  // Cancel B by switching to C while B history is in-flight; C throws an error inside refreshData
  h.selectMarket(marketB);
  await drain(5);
  h.selectMarket(marketC);
  await drain(10);

  // Even when B's promise later resolves, cancelled B fires 0; current generation C settled once
  bHistoryGate.resolve();
  await drain(10);
  assert.deepEqual(
    h.settledNotifications,
    [{ market: marketC, timeframe: "1m" }],
    "cancelled B must fire 0 and current generation C refreshData must settle once",
  );

  // Recover on a fresh forced reload of C
  failMarketC = false;
  h.historyController.handleSelectionChange(h.state, h.state, { force: true });
  await drain(15);
  assert.equal(h.settledNotifications.filter((n) => n.market === marketC).length, 2);
  assert.equal(h.levelController.isNpocHistoryReady(), true);
  assert.equal(h.warnCalls.length, 0);
});

test("CE#656 dispose clears tracking state and suppresses late settled notifications", async (t) => {
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const bMetadataGate = deferred();

  const h = createHarness(t, {
    initialMarket: marketA,
    fetchPriceStep: async (market) => {
      if (market === marketB) return bMetadataGate.promise;
      return 1;
    },
  });

  h.selectMarket(marketB);
  await drain(4);
  h.dispose();

  bMetadataGate.resolve(1);
  await drain(10);
  assert.deepEqual(h.settledNotifications, []);
  assert.equal(h.levelController.getNpocLevels().length, 0);
  assert.equal(h.warnCalls.length, 0);
});

test("CE#656 same-generation correction load clears pending notification and fires once after correction finishes", async (t) => {
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const bPhase1Gate = deferred();
  const stepCorrectionGate = deferred();
  const correctionHistoryGate = deferred();
  let bHistoryRequests = 0;

  const h = createHarness(t, {
    initialMarket: marketA,
    history: async (query) => {
      if (query.markets[0] === marketB && query.includeFootprint === false) {
        bHistoryRequests++;
        if (bHistoryRequests === 1) {
          await bPhase1Gate.promise;
        } else {
          await correctionHistoryGate.promise;
        }
      }
      return {
        bars: [historyBar(BASE_TIME, { open: 100, high: 105, low: 95, close: 102, volume: 25 })],
        meta: {
          schemaVersion: 2,
          generatedAt: query.to,
          footprint: { allowed: true, available: true, priceStep: 1 },
        },
      };
    },
  });

  h.selectMarket(marketB);
  await drain(6);
  // changeConfig has completed and initial loadHistory is inside Phase 1;
  // install pendingStepCorrection deterministically before Phase 1 completes.
  h.pipeline.pendingStepCorrection = stepCorrectionGate.promise;
  bPhase1Gate.resolve();
  await drain(12);

  assert.equal(h.settledNotifications.length, 0, "must not notify before pendingStepCorrection finishes");
  assert.equal(h.levelController.isNpocHistoryReady(), false);

  // Start a same-generation correction load while pendingStepCorrection is still open,
  // then let refreshData finish BEFORE the correction load finishes.
  h.pipeline.setPriceStep(5);
  const correctionLoad = h.historyController.loadHistory(undefined, { twoPhase: true });
  await drain(5);
  stepCorrectionGate.resolve(5);
  await drain(10);

  assert.equal(h.settledNotifications.length, 0, "must not notify while same-gen correction load is still running");
  assert.equal(h.levelController.isNpocHistoryReady(), false);

  // Complete the same-generation correction load
  correctionHistoryGate.resolve();
  await correctionLoad;
  await drain(12);

  assert.equal(h.settledNotifications.length, 1, "same-gen correction load must produce exactly 1 settled notification");
  assert.deepEqual(h.settledNotifications[0], { market: marketB, timeframe: "1m" });
  assert.equal(h.levelController.isNpocHistoryReady(), true);
  assert.equal(h.levelController.getNpocLevels().length, 1);
  assert.equal(h.warnCalls.length, 0);
});

test("CE#656 tradeBarMode selection change notifies once for current generation and 0 for stale generation", async (t) => {
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const marketC = "BINANCE_FUTURES:solusdt";
  const bMetadataGate = deferred();
  const reloadCalls = [];

  const h = createHarness(t, {
    initialMarket: marketA,
    fetchPriceStep: async (market) => {
      if (market === marketB) return bMetadataGate.promise;
      return 1;
    },
    reloadTradeBars: async () => {
      reloadCalls.push(h.state.market);
    },
  });

  h.pipeline.setTradeBarType({ kind: "tick", count: 100 });
  h.selectMarket(marketB);
  await drain(2);
  h.selectMarket(marketC);
  await drain(12);

  assert.deepEqual(
    h.settledNotifications,
    [{ market: marketC, timeframe: "1m" }],
    "tradeBarMode current selection C must fire 1 settled notification",
  );
  assert.deepEqual(reloadCalls, [marketC]);

  bMetadataGate.resolve(1);
  await drain(12);
  assert.deepEqual(
    h.settledNotifications,
    [{ market: marketC, timeframe: "1m" }],
    "stale tradeBarMode B finishing last must fire 0 notifications",
  );
  assert.equal(h.warnCalls.length, 0);
});

test("CE#656 failed load inside refreshData notifies once for current generation, 0 when superseded or disposed", async (t) => {
  const marketA = "BINANCE_FUTURES:btcusdt";
  const marketB = "BINANCE_FUTURES:ethusdt";
  const marketC = "BINANCE_FUTURES:solusdt";

  await t.test("current generation settles once while superseded failing load fires 0", async (st) => {
    spyConsoleError(st);
    const bHistoryGate = deferred();
    const cHistoryGate = deferred();

    const h1 = createHarness(st, {
      initialMarket: marketA,
      history: async (query) => {
        if (query.markets[0] === marketB) {
          await bHistoryGate.promise;
          throw new Error("superseded B error");
        }
        if (query.markets[0] === marketC) {
          await cHistoryGate.promise;
          throw new Error("current C error");
        }
        return { bars: [], meta: { schemaVersion: 2, generatedAt: query.to } };
      },
    });

    h1.selectMarket(marketB);
    await drain(4);
    h1.selectMarket(marketC);
    await drain(4);

    // Superseded B rejects -> 0 notifications
    bHistoryGate.reject(new Error("superseded B rejected"));
    await drain(10);
    assert.deepEqual(h1.settledNotifications, [], "superseded failed refreshData must fire 0 notifications");

    // Current C rejects -> 1 notification for C
    cHistoryGate.reject(new Error("current C rejected"));
    await drain(10);
    assert.deepEqual(
      h1.settledNotifications,
      [{ market: marketC, timeframe: "1m" }],
      "current failed refreshData must fire 1 settled notification",
    );
    assert.equal(h1.warnCalls.length, 0);
  });

  await t.test("failed load inside refreshData after dispose fires 0 notifications", async (st) => {
    spyConsoleError(st);
    const bDisposeGate = deferred();
    const h2 = createHarness(st, {
      initialMarket: marketA,
      history: async (query) => {
        if (query.markets[0] === marketB) {
          await bDisposeGate.promise;
          throw new Error("disposed B error");
        }
        return { bars: [], meta: { schemaVersion: 2, generatedAt: query.to } };
      },
    });

    h2.selectMarket(marketB);
    await drain(4);
    h2.dispose();
    bDisposeGate.reject(new Error("disposed B rejected"));
    await drain(10);
    assert.deepEqual(h2.settledNotifications, [], "disposed failed refreshData must fire 0 notifications");
    assert.equal(h2.warnCalls.length, 0);
  });
});

test("CE#656 standalone failed loadHistory produces 0 settled notifications", async (t) => {
  spyConsoleError(t);
  const h = createHarness(t, {
    history: async () => {
      throw new Error("standalone loadHistory failure");
    },
  });

  await assert.rejects(
    h.historyController.loadHistory(INTERVAL_MS, { twoPhase: true }),
    /standalone loadHistory failure/,
  );
  await drain(10);
  assert.deepEqual(h.settledNotifications, [], "standalone failed loadHistory must fire 0 notifications");
  assert.equal(h.levelController.isNpocHistoryReady(), false);
  assert.equal(h.warnCalls.length, 0);
});
