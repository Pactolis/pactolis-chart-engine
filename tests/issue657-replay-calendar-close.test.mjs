import test from "node:test";
import assert from "node:assert/strict";

globalThis.window ??= { setInterval, clearInterval };
globalThis.performance ??= { now: () => Date.now() };
globalThis.$state ??= (value) => value;

const { DAY_MS, MONTH_TOKEN_MS, WEEK_MS, barEndTime, bucketEnd } = await import("../dist/core/time.js");
const { ReplayController } = await import("../dist/features/replay/replayController.js");
const { ChartReplayCoordinator } = await import("../dist/features/chart/ChartReplayCoordinator.js");
const { ChartDataPipeline } = await import("../dist/features/chart/ChartDataPipeline.js");
const { ChartHistoryController } = await import("../dist/features/chart/ChartHistoryController.js");
const { View } = await import("../dist/core/engine/view.js");
const { historyBar, useFakeChartDataSource } = await import("./support/fakeChartDataSource.mjs");

const MARKET = "BINANCE_FUTURES:btcusdt";

function makeBar(startTime, close = 100, extra = {}) {
  return historyBar(startTime, {
    open: close,
    high: close + 2,
    low: close - 2,
    close,
    volume: 10,
    delta: 2,
    count: 5,
    cells: [{ priceBin: close, buyVol: 6, sellVol: 4, count: 5 }],
    ...extra,
  });
}

function makeServices() {
  return {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPriceStepResult: async () => ({ step: 1, resolved: true }),
    fetchPricePrecision: async () => 2,
    notifyActiveMarket() {},
    notifyInteractiveCandlesReady() {},
    notifyInteractiveHistorySettled() {},
    updateAnalysisFromSeries() {},
    triggerAutoSync() {},
  };
}

function withFakeDateNow(t, fixedNow) {
  const originalNow = Date.now;
  Date.now = () => fixedNow;
  t.after(() => {
    Date.now = originalNow;
  });
}

test("#657: barEndTime uses UTC calendar end for calendar-month bars and startTime + intervalMs for fixed/trade bars", () => {
  // 1M across 31d (Jan), 28d (Feb non-leap), 29d (Feb leap), 30d (Apr)
  assert.equal(barEndTime(makeBar(Date.UTC(2026, 0, 1)), MONTH_TOKEN_MS), Date.UTC(2026, 1, 1));
  assert.equal(barEndTime(makeBar(Date.UTC(2026, 1, 1)), MONTH_TOKEN_MS), Date.UTC(2026, 2, 1));
  assert.equal(barEndTime(makeBar(Date.UTC(2024, 1, 1)), MONTH_TOKEN_MS), Date.UTC(2024, 2, 1));
  assert.equal(barEndTime(makeBar(Date.UTC(2026, 3, 1)), MONTH_TOKEN_MS), Date.UTC(2026, 4, 1));

  // 3M and 12M (including leap year 366d vs non-leap 365d)
  assert.equal(barEndTime(makeBar(Date.UTC(2026, 0, 1)), 3 * MONTH_TOKEN_MS), Date.UTC(2026, 3, 1));
  assert.equal(barEndTime(makeBar(Date.UTC(2026, 6, 1)), 3 * MONTH_TOKEN_MS), Date.UTC(2026, 9, 1));
  assert.equal(barEndTime(makeBar(Date.UTC(2024, 0, 1)), 12 * MONTH_TOKEN_MS), Date.UTC(2025, 0, 1));
  assert.equal(barEndTime(makeBar(Date.UTC(2025, 0, 1)), 12 * MONTH_TOKEN_MS), Date.UTC(2026, 0, 1));

  // Fixed durations keep startTime + intervalMs (even when unaligned)
  assert.equal(barEndTime({ startTime: 1_000_000 }, 300_000), 1_300_000);
  assert.equal(barEndTime({ startTime: Date.UTC(2026, 0, 1) }, 29 * DAY_MS), Date.UTC(2026, 0, 1) + 29 * DAY_MS);
  assert.equal(barEndTime({ startTime: Date.UTC(2026, 0, 5) }, WEEK_MS), Date.UTC(2026, 0, 5) + WEEK_MS);

  // Trade bars preserve startTime + intervalMs even when intervalMs matches a month token
  const tradeBar = {
    ...makeBar(Date.UTC(2026, 0, 1, 10, 0)),
    tradeBar: { openTime: Date.UTC(2026, 0, 1, 10, 0), closeTime: Date.UTC(2026, 0, 1, 10, 1), close: "closed" },
  };
  assert.equal(barEndTime(tradeBar, MONTH_TOKEN_MS), tradeBar.startTime + MONTH_TOKEN_MS);
});

test("#657: deterministic table — Jan/Feb/Mar 2026 1M replay seek never exposes an unclosed month", () => {
  const jan = makeBar(Date.UTC(2026, 0, 1), 101);
  const feb = makeBar(Date.UTC(2026, 1, 1), 102);
  const mar = makeBar(Date.UTC(2026, 2, 1), 103);

  const controller = new ReplayController(() => {}, () => {});
  controller.loadForSelection([jan, feb, mar], MONTH_TOKEN_MS);
  assert.equal(controller.snapshot().rangeStart, Date.UTC(2026, 0, 1));
  assert.equal(controller.snapshot().rangeEnd, Date.UTC(2026, 3, 1));

  // Jan 31 00:00 (Jan 1 + 30d) -> none completed
  assert.deepEqual(controller.seek(Date.UTC(2026, 0, 31, 0, 0)), []);
  assert.deepEqual(controller.seek(Date.UTC(2026, 1, 1) - 1), []);

  // Feb 1 00:00 -> Jan only
  assert.deepEqual(controller.seek(Date.UTC(2026, 1, 1)).map((b) => b.startTime), [jan.startTime]);
  assert.deepEqual(controller.seek(Date.UTC(2026, 2, 1) - 1).map((b) => b.startTime), [jan.startTime]);

  // Mar 1 00:00 -> Jan + Feb
  assert.deepEqual(controller.seek(Date.UTC(2026, 2, 1)).map((b) => b.startTime), [jan.startTime, feb.startTime]);
  assert.deepEqual(controller.seek(Date.UTC(2026, 3, 1) - 1).map((b) => b.startTime), [jan.startTime, feb.startTime]);

  // Apr 1 00:00 -> Jan + Feb + Mar
  assert.deepEqual(
    controller.seek(Date.UTC(2026, 3, 1)).map((b) => b.startTime),
    [jan.startTime, feb.startTime, mar.startTime],
  );
  controller.dispose();
});

test("#657: 28/29/30/31-day months, 3M, and 12M enforce exact close and close - 1ms boundaries", () => {
  // 1M across 29d (Feb 2024 leap), 30d (Apr 2024), 28d (Feb 2025), 31d (Jan 2026)
  const bars1M = [
    makeBar(Date.UTC(2024, 1, 1), 200), // 29d -> Mar 1 2024
    makeBar(Date.UTC(2024, 3, 1), 201), // 30d -> May 1 2024
    makeBar(Date.UTC(2025, 1, 1), 202), // 28d -> Mar 1 2025
    makeBar(Date.UTC(2026, 0, 1), 203), // 31d -> Feb 1 2026
  ];
  const c1M = new ReplayController(() => {}, () => {});
  c1M.loadForSelection(bars1M, MONTH_TOKEN_MS);
  for (let i = 0; i < bars1M.length; i++) {
    const closeAt = bucketEnd(bars1M[i].startTime, MONTH_TOKEN_MS);
    assert.equal(c1M.seek(closeAt - 1).length, i, `1M bar ${i} must stay hidden at close - 1ms`);
    assert.equal(c1M.seek(closeAt).length, i + 1, `1M bar ${i} must release at exact close`);
  }
  c1M.dispose();

  // 3M across 91d (Q1 2024 leap), 90d (Q1 2026), 92d (Q3 2026)
  const bars3M = [
    makeBar(Date.UTC(2024, 0, 1), 300),
    makeBar(Date.UTC(2026, 0, 1), 301),
    makeBar(Date.UTC(2026, 6, 1), 302),
  ];
  const c3M = new ReplayController(() => {}, () => {});
  c3M.loadForSelection(bars3M, 3 * MONTH_TOKEN_MS);
  for (let i = 0; i < bars3M.length; i++) {
    const closeAt = bucketEnd(bars3M[i].startTime, 3 * MONTH_TOKEN_MS);
    assert.equal(c3M.seek(closeAt - 1).length, i, `3M bar ${i} must stay hidden at close - 1ms`);
    assert.equal(c3M.seek(closeAt).length, i + 1, `3M bar ${i} must release at exact close`);
  }
  c3M.dispose();

  // 12M across 366d (2024 leap) and 365d (2025)
  const bars12M = [
    makeBar(Date.UTC(2024, 0, 1), 400),
    makeBar(Date.UTC(2025, 0, 1), 401),
  ];
  const c12M = new ReplayController(() => {}, () => {});
  c12M.loadForSelection(bars12M, 12 * MONTH_TOKEN_MS);
  assert.equal(c12M.seek(Date.UTC(2024, 11, 26)).length, 0, "360d mark must not complete leap 12M 2024");
  assert.equal(c12M.seek(Date.UTC(2025, 0, 1) - 1).length, 0);
  assert.equal(c12M.seek(Date.UTC(2025, 0, 1)).length, 1);
  assert.equal(c12M.seek(Date.UTC(2025, 11, 27)).length, 1, "360d mark must not complete 12M 2025");
  assert.equal(c12M.seek(Date.UTC(2026, 0, 1) - 1).length, 1);
  assert.equal(c12M.seek(Date.UTC(2026, 0, 1)).length, 2);
  c12M.dispose();
});

test("#657: step, randomTime, follow, and reconfigure use real calendar close boundaries", () => {
  const jan = makeBar(Date.UTC(2026, 0, 1), 100);
  const feb = makeBar(Date.UTC(2026, 1, 1), 110);
  const mar = makeBar(Date.UTC(2026, 2, 1), 120);

  const released = [];
  const controller = new ReplayController((bar) => released.push(bar.startTime), () => {});
  controller.load([jan, feb, mar], 0, MONTH_TOKEN_MS);

  controller.step();
  assert.deepEqual(released, [jan.startTime]);
  assert.equal(controller.snapshot().virtualTime, Date.UTC(2026, 1, 1));

  controller.step();
  assert.deepEqual(released, [jan.startTime, feb.startTime]);
  assert.equal(controller.snapshot().virtualTime, Date.UTC(2026, 2, 1));

  controller.step();
  assert.deepEqual(released, [jan.startTime, feb.startTime, mar.startTime]);
  assert.equal(controller.snapshot().virtualTime, Date.UTC(2026, 3, 1));
  assert.equal(controller.snapshot().state, "done");

  // randomTime resolves to real calendar end of the chosen bar
  const originalRandom = Math.random;
  try {
    Math.random = () => 0;
    assert.equal(controller.randomTime(), Date.UTC(2026, 1, 1));
    Math.random = () => 0.4;
    assert.equal(controller.randomTime(), Date.UTC(2026, 2, 1));
    Math.random = () => 0.9;
    assert.equal(controller.randomTime(), Date.UTC(2026, 3, 1));
  } finally {
    Math.random = originalRandom;
  }

  // follow() respects calendar close
  controller.loadForSelection([jan, feb, mar], MONTH_TOKEN_MS);
  const r0 = controller.follow(Date.UTC(2026, 0, 31), false);
  assert.deepEqual("replace" in r0 ? r0.replace : [], []);
  const r1 = controller.follow(Date.UTC(2026, 1, 1), false);
  assert.deepEqual(("append" in r1 ? r1.append : []).map((b) => b.startTime), [jan.startTime]);
  const r2 = controller.follow(Date.UTC(2026, 2, 1) - 1, false);
  assert.deepEqual("append" in r2 ? r2.append : [], []);
  const r3 = controller.follow(Date.UTC(2026, 2, 1), false);
  assert.deepEqual(("append" in r3 ? r3.append : []).map((b) => b.startTime), [feb.startTime]);

  // reconfigure() switching from 1d to 1M keeps Jan hidden at Jan 31 and exposes it at Feb 1
  const dailyBars = [];
  for (let d = Date.UTC(2026, 0, 1); d < Date.UTC(2026, 2, 1); d += DAY_MS) {
    dailyBars.push(makeBar(d, 100));
  }
  controller.loadForSelection(dailyBars, DAY_MS);
  controller.seek(Date.UTC(2026, 0, 31));
  const atJan31 = controller.reconfigure([jan, feb], MONTH_TOKEN_MS);
  assert.equal(atJan31.visibleBars.length, 0);

  controller.loadForSelection(dailyBars, DAY_MS);
  controller.seek(Date.UTC(2026, 1, 1));
  const atFeb1 = controller.reconfigure([jan, feb], MONTH_TOKEN_MS);
  assert.deepEqual(atFeb1.visibleBars.map((b) => b.startTime), [jan.startTime]);
  controller.dispose();
});

test("#657: linked charts (ChartReplayCoordinator) keep follower 1M bars hidden until real calendar close", async (t) => {
  useFakeChartDataSource(t, { history: () => [] });

  const makeHost = (intervalMs, initialBars) => {
    const pipeline = new ChartDataPipeline({
      market: MARKET,
      intervalMs,
      priceStep: 1,
      services: makeServices(),
    });
    pipeline.series.loadBars(initialBars);
    const host = {
      pipeline,
      session: { invalidate() {} },
      timeViewport: { applyDataUpdate() {}, placeReplayPrefixEnd() {} },
      svc: makeServices(),
      isDisposed: () => false,
      getMarket: () => MARKET,
      autoFit() {},
      updateHook() {},
      loadHistory: async () => {},
    };
    const coordinator = new ChartReplayCoordinator(host);
    t.after(() => {
      coordinator.dispose();
      pipeline.dispose();
    });
    return { pipeline, coordinator };
  };

  const dailyBars = [];
  for (let d = Date.UTC(2026, 0, 1); d < Date.UTC(2026, 2, 10); d += DAY_MS) {
    dailyBars.push(makeBar(d, 100));
  }
  const monthlyBars = [
    makeBar(Date.UTC(2026, 0, 1), 101),
    makeBar(Date.UTC(2026, 1, 1), 102),
    makeBar(Date.UTC(2026, 2, 1), 103),
  ];

  const owner = makeHost(DAY_MS, dailyBars);
  const follower = makeHost(MONTH_TOKEN_MS, monthlyBars);

  const unsubscribe = owner.coordinator.subscribe((snapshot) => {
    follower.coordinator.applyExternal(snapshot);
  });
  t.after(unsubscribe);

  owner.coordinator.start();
  // Jan 31 00:00 -> owner has 30 daily bars, follower 1M must still have 0 bars
  owner.coordinator.seek(Date.UTC(2026, 0, 31));
  assert.equal(owner.pipeline.series.length, 30);
  assert.equal(follower.pipeline.series.length, 0);

  // Feb 1 00:00 -> follower reveals Jan 1M only
  owner.coordinator.seek(Date.UTC(2026, 1, 1));
  assert.deepEqual(follower.pipeline.series.listReadonly().map((b) => b.startTime), [Date.UTC(2026, 0, 1)]);

  // Mar 1 00:00 -> follower appends Feb 1M
  owner.coordinator.seek(Date.UTC(2026, 2, 1));
  assert.deepEqual(
    follower.pipeline.series.listReadonly().map((b) => b.startTime),
    [Date.UTC(2026, 0, 1), Date.UTC(2026, 1, 1)],
  );
});

test("#657: two-phase history load and deferred cell reload filter unclosed 1M bars by real calendar end", async (t) => {
  withFakeDateNow(t, Date.UTC(2026, 3, 15));
  const jan = makeBar(Date.UTC(2026, 0, 1), 101);
  const feb = makeBar(Date.UTC(2026, 1, 1), 102);
  const mar = makeBar(Date.UTC(2026, 2, 1), 103);
  const allBars = [jan, feb, mar];

  useFakeChartDataSource(t, {
    history: (q) => ({
      bars: allBars.filter((b) => b.startTime >= q.from && b.startTime <= q.to),
      meta: {
        candleCoverage: {
          schemaVersion: 1,
          source: "binance-klines",
          instrument: MARKET,
          ownership: "snapshot",
          status: "verified",
          requestedFrom: q.from,
          requestedTo: q.to,
          snapshotAt: Date.UTC(2026, 3, 15),
          closedThrough: Date.UTC(2026, 3, 1) - 1,
        },
        footprintCoverage: {
          status: "verified",
          requestedFrom: q.from,
          requestedTo: q.to,
          coveredFrom: q.from,
          coveredThrough: q.to,
        },
      },
    }),
  });

  // 1) Two-phase load with maxVisibleBarEnd = Jan 31 -> Jan 1M must stay excluded in phase 1 & deferred cells
  const pipelineJan31 = new ChartDataPipeline({
    market: MARKET,
    intervalMs: MONTH_TOKEN_MS,
    priceStep: 1,
    services: makeServices(),
  });
  t.after(() => pipelineJan31.dispose());

  await pipelineJan31.loadHistory({
    from: Date.UTC(2026, 0, 1),
    to: Date.UTC(2026, 3, 1) - 1,
    twoPhase: true,
    maxVisibleBarEnd: Date.UTC(2026, 0, 31),
    deferFootprintCells: () => true,
  });
  assert.equal(pipelineJan31.series.length, 0, "phase 1 must exclude Jan 1M before Feb 1");
  assert.equal(pipelineJan31.footprintCellsDeferred, true);
  await pipelineJan31.loadDeferredCells(Date.UTC(2026, 0, 1), Date.UTC(2026, 3, 1) - 1);
  assert.equal(pipelineJan31.series.length, 0, "deferred cells must also exclude Jan 1M before Feb 1");

  // 2) Two-phase load with maxVisibleBarEnd = Mar 1 -> Jan + Feb visible, Mar excluded
  const pipelineMar1 = new ChartDataPipeline({
    market: MARKET,
    intervalMs: MONTH_TOKEN_MS,
    priceStep: 1,
    services: makeServices(),
  });
  t.after(() => pipelineMar1.dispose());

  await pipelineMar1.loadHistory({
    from: Date.UTC(2026, 0, 1),
    to: Date.UTC(2026, 3, 1) - 1,
    twoPhase: true,
    maxVisibleBarEnd: Date.UTC(2026, 2, 1),
    deferFootprintCells: () => true,
  });
  assert.deepEqual(
    pipelineMar1.series.listReadonly().map((b) => b.startTime),
    [jan.startTime, feb.startTime],
  );
  assert.equal(pipelineMar1.footprintCellsDeferred, true);
  await pipelineMar1.loadDeferredCells(Date.UTC(2026, 0, 1), Date.UTC(2026, 3, 1) - 1);
  assert.deepEqual(
    pipelineMar1.series.listReadonly().map((b) => b.startTime),
    [jan.startTime, feb.startTime],
  );
});

test("#657: ChartHistoryController timeframe change (1d -> 1M) during replay defers unclosed 1M bars into futureReplayBars", async (t) => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  let rafHandleSeq = 0;
  globalThis.requestAnimationFrame ??= () => ++rafHandleSeq;
  globalThis.cancelAnimationFrame ??= () => {};
  withFakeDateNow(t, Date.UTC(2026, 3, 15));
  const jan = makeBar(Date.UTC(2026, 0, 1), 101);
  const feb = makeBar(Date.UTC(2026, 1, 1), 102);
  const mar = makeBar(Date.UTC(2026, 2, 1), 103);
  const monthlyBars = [jan, feb, mar];

  useFakeChartDataSource(t, {
    history: (q) => ({
      bars: monthlyBars.filter((b) => b.startTime >= q.from && b.startTime <= q.to),
      meta: {
        candleCoverage: "complete",
        coverage: {
          requestedFrom: q.from,
          requestedTo: q.to,
          coveredFrom: q.from,
          coveredThrough: q.to,
          complete: true,
        },
      },
    }),
    liveOhlc: () => [],
  });

  const svc = makeServices();
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs: DAY_MS,
    priceStep: 1,
    services: svc,
  });
  const dailyBars = [];
  for (let d = Date.UTC(2026, 0, 1); d < Date.UTC(2026, 2, 15); d += DAY_MS) {
    dailyBars.push(makeBar(d, 100));
  }
  pipeline.series.loadBars(dailyBars);

  let state = { type: "chart", market: MARKET, timeframe: "1d", scaleMode: "linear" };
  let disposed = false;
  let settled = false;
  const view = new View();
  view.area = { left: 0, top: 0, width: 1000, height: 500 };

  let coordinator;
  let historyController;
  const host = {
    pipeline,
    session: { invalidate() {} },
    view,
    timeViewport: {
      followsLatest: () => true,
      userViewportRevision: () => 0,
      applyDataUpdate() { return false; },
      placeLatestAfterDataReset() {},
      keepViewportAfterHistoryLoad() {},
      completeInitialHistoryFit() {},
      rescaleForIntervalChange() {},
      restoreTimeAnchor() {},
      markUserViewportChange() {},
      placeFocusedRangeEnd() {},
      placeReplayPrefixEnd() {},
    },
    svc,
    capture: {
      beginHistoryLoad: () => 1,
      settleHistoryLoad: () => true,
      failHistoryLoad: () => false,
    },
    replay: {
      isActive: () => coordinator.isActive(),
      getSnapshot: () => coordinator.getSnapshot(),
      prepareForTimeframeChange: () => coordinator.prepareForTimeframeChange(),
      reconfigureAfterTimeframeChange: (ms, bars) => coordinator.reconfigureAfterTimeframeChange(ms, bars),
    },
    getChartId: () => "chart-657-test",
    isDisposed: () => disposed,
    getMarket: () => state.market,
    getState: () => state,
    autoFit() {},
    updateHook() {},
    shouldAutoFitSameBarLiveUpdate: () => false,
    setLoading() {},
    revealCandles() {},
    setFootprintAvailable() {},
    notifyHistorySettled() { settled = true; },
    loadHistory: async () => {},
  };

  coordinator = new ChartReplayCoordinator(host);
  historyController = new ChartHistoryController(host);
  t.after(() => {
    disposed = true;
    historyController.dispose();
    coordinator.dispose();
    pipeline.dispose();
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCaf;
  });

  // Start replay on 1d and seek to Jan 31 00:00 (before Jan 1M closes on Feb 1)
  coordinator.start();
  coordinator.seek(Date.UTC(2026, 0, 31));
  assert.equal(pipeline.series.length, 30);

  const prev = state;
  state = { ...state, timeframe: "1M" };
  historyController.handleSelectionChange(prev, state);

  // Wait for async refreshData -> loadHistory -> reconfigureAfterTimeframeChange -> notifyHistorySettled
  for (let i = 0; i < 50 && (!settled || pipeline.intervalMs !== MONTH_TOKEN_MS); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(settled, true, "refreshData must settle cleanly");
  assert.equal(pipeline.intervalMs, MONTH_TOKEN_MS);
  assert.equal(pipeline.series.length, 0, "Jan 1M must stay hidden at virtualTime = Jan 31 after 1d -> 1M switch");
  assert.equal(coordinator.getSnapshot()?.totalBars, 3, "futureReplayBars must retain Jan/Feb/Mar for later replay steps");

  // Stepping forward releases Jan 1M and advances virtualTime to Feb 1
  coordinator.step();
  assert.deepEqual(pipeline.series.listReadonly().map((b) => b.startTime), [jan.startTime]);
  assert.equal(coordinator.getSnapshot()?.virtualTime, Date.UTC(2026, 1, 1));
});

test("#657: fixed-duration and trade-bar replay boundaries remain unchanged", () => {
  const fixedController = new ReplayController(() => {}, () => {});
  const fixedBars = [makeBar(1_000_000), makeBar(1_300_000), makeBar(1_600_000)];
  fixedController.loadForSelection(fixedBars, 300_000);
  assert.equal(fixedController.snapshot().rangeEnd, 1_900_000);
  assert.equal(fixedController.seek(1_299_999).length, 0);
  assert.equal(fixedController.seek(1_300_000).length, 1);
  fixedController.dispose();

  const tradeBars = [
    {
      ...makeBar(Date.UTC(2026, 0, 1, 0, 0)),
      tradeBar: { openTime: Date.UTC(2026, 0, 1, 0, 0), closeTime: Date.UTC(2026, 0, 1, 0, 5), close: "closed" },
    },
  ];
  const tradeController = new ReplayController(() => {}, () => {});
  tradeController.loadForSelection(tradeBars, MONTH_TOKEN_MS);
  assert.equal(tradeController.snapshot().rangeEnd, Date.UTC(2026, 0, 1) + MONTH_TOKEN_MS);
  assert.equal(tradeController.seek(Date.UTC(2026, 0, 31)).length, 1);
  tradeController.dispose();
});
