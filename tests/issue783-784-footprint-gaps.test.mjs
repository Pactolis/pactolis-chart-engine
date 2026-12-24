// CE#783: a trade the answer lacks is not lost when a bar's cells are read after the load.
// CE#784: a trade that was alone on a bar before a load or a repair does not hide the answer's cells.
// Shares its answers and chart with tests/issue778-trades-during-load-and-repair.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { DEFERRED_CELL_TRADE_CAP } from "../dist/features/chart/pipeline/historyLoad.js";
import { configurePerformanceTelemetry, resetPerformanceTelemetry, snapshotPerformanceTelemetry } from "../dist/core/performanceTelemetry.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const M1 = 60_000;
const M3 = 3 * M1;
const T0 = Date.UTC(2026, 0, 10, 0, 0, 0);
/** The bar under test is the last of 7 closed ones; the clock is 100 s into the open one. */
const BAR = T0 + 6 * M3;
const OPEN = BAR + M3;
const NOW = OPEN + 100_000;
/** The last trade an answer holds, unless the test says otherwise. */
const WATERMARK = "100";

const cellsOf = (volume) => (volume > 0
  ? [{ priceBin: 100, buyVol: volume, sellVol: 0, count: 3, buyCount: 3, sellCount: 0 }]
  : []);
const candle = (startTime, volume, fields = {}) => historyBar(startTime, {
  open: 100, high: 101, low: 99, close: 100, volume, delta: volume, count: 1, cells: cellsOf(volume), ...fields,
});

/**
 * How the answer sees `BAR`, whose candle is 30: whole, with a footprint that ends before the bar does,
 * or with one minute whose volumes differ. The last two hold `cells` instead of 30.
 */
const ANSWERS = /** @type {const} */ (["whole", "uncovered", "mismatch"]);

function answer(query, kind, { step = M1, cells = 24, watermark = WATERMARK } = {}) {
  const candlesOnly = query.includeFootprint === false;
  const lastStart = OPEN - step;
  const perBar = 10 * (step / M1);
  const short = kind === "whole" ? perBar : cells - (30 - perBar);
  const bars = Array.from({ length: (OPEN - T0) / step }, (_, index) => T0 + index * step)
    .filter((time) => time >= query.from && time <= query.to)
    .map((time) => candle(time, perBar, {
      ...(candlesOnly || cells === 0 && time >= BAR ? { cells: [] } : time === lastStart ? { cells: cellsOf(short) } : {}),
      completeness: kind === "mismatch" && !candlesOnly && time === lastStart ? "partial" : "complete",
    }));
  const meta = {
    schemaVersion: 2,
    generatedAt: NOW,
    candleCoverage: {
      schemaVersion: 1, source: "binance-klines", instrument: MARKET, ownership: "snapshot", status: "verified",
      requestedFrom: query.from, requestedTo: query.to, snapshotAt: NOW, closedThrough: OPEN - 1, reasonCode: null,
    },
  };
  if (candlesOnly) return { bars, meta };
  const mismatch = kind === "mismatch";
  const uncovered = kind === "uncovered";
  return {
    bars,
    meta: {
      ...meta,
      ...(mismatch ? { degraded: true } : {}),
      footprint: { allowed: true, available: true, droppedBars: 0, ...(mismatch ? { mismatchedBars: 1 } : {}) },
      footprintCoverage: {
        schemaVersion: 1, source: "binance-usdm-aggTrade", instrument: MARKET, authority: "mixed",
        status: uncovered ? "pending" : "complete",
        requestedFrom: query.from, requestedTo: query.to,
        coveredFrom: query.from, coveredThrough: uncovered ? OPEN - 30_000 : query.to,
        durableThroughId: null, projectionThroughId: watermark, authorityToken: "token", reasonCode: null,
      },
    },
  };
}

/**
 * A chart whose queue only empties on `flush()`. `during` runs when the footprint is asked for, by a
 * load or by the repair, before the answer comes. `next` may change the answers later on.
 */
function makeChart(t, kind, { intervalMs = M3, cells = 24, watermark = WATERMARK, during = (_chart) => {} } = {}) {
  const realNow = Date.now;
  Date.now = () => NOW;
  t.after(() => { Date.now = realNow; });
  let onTrade;
  let run = null;
  const next = { kind, cells, watermark };
  const respond = (query) => {
    if (query.includeFootprint !== false) {
      const once = during;
      during = () => {};
      once(chart);
    }
    return answer(query, next.kind, { step: Math.min(M1, intervalMs), cells: next.cells, watermark: next.watermark });
  };
  useFakeChartDataSource(t, { history: respond });
  const pipeline = new ChartDataPipeline({
    market: MARKET,
    intervalMs,
    priceStep: 1,
    services: {
      subscribeToTrades: (_market, cb) => { onTrade = cb; return () => {}; },
      fetchPriceStep: async () => 1,
      fetchPricePrecision: async () => 1,
      triggerAutoSync() {},
      fetchHistory: async (query) => {
        const { bars, meta } = respond(query);
        query.onMeta?.(meta);
        return bars;
      },
    },
    scheduler: { request: (cb) => { run = cb; return 1; }, cancel() { run = null; } },
  });
  t.after(() => pipeline.dispose());
  const chart = {
    pipeline,
    next,
    /** Puts a bar on the chart; `fields.cells` are given as a volume. */
    seed: (startTime, volume, fields = {}) => pipeline.series.replaceRange(startTime, startTime + intervalMs, [
      candle(startTime, volume, { ...fields, ...("cells" in fields ? { cells: cellsOf(fields.cells) } : {}) }),
    ]),
    emit: (id, fields = {}) => onTrade({
      id, time: OPEN - 5_000, price: 100, qty: 2, isBuy: true, liquidation: false, market: MARKET, source: "live", receivedAt: NOW, ...fields,
    }),
    flush: () => { const cb = run; run = null; cb?.(); },
    /** Loads the candles and leaves the cells for `readCells`. */
    loadCandles: () => pipeline.loadHistory({ from: T0, to: NOW, twoPhase: true, deferFootprintCells: () => true }),
    load: async (path) => {
      if (path === "deferred") {
        await chart.loadCandles();
        await chart.readCells();
        return;
      }
      await pipeline.loadHistory({ from: T0, to: NOW, twoPhase: path === "two-phase" });
      chart.flush();
    },
    readCells: async (from = T0, to = NOW) => {
      await pipeline.loadDeferredCells(from, to);
      chart.flush();
    },
    repair: async () => {
      const outcome = await pipeline.repairRecentFootprintCoverage(T0, OPEN - 1);
      chart.flush();
      return outcome;
    },
    /** Volume of the candle and of its cells. */
    bar: (startTime = BAR) => {
      const bar = pipeline.series.get(startTime);
      return { volume: bar.volume, cells: [...bar.cells.values()].reduce((sum, cell) => sum + cell.buyVol + cell.sellVol, 0) };
    },
    liquidations: (startTime = BAR) => pipeline.series.get(startTime).liquidationBuyVol,
  };
  return chart;
}

/** When a trade reaches the chart: `at` runs it at that point of a load whose cells are read later. */
const ARRIVALS = /** @type {const} */ ([
  "queued before the load", "during the load", "queued after the load", "applied after the load",
  "queued during the cell read", "applied during the cell read",
]);

async function loadWithTrades(t, arrival, send, { kind = "whole", ...options } = {}) {
  const chart = makeChart(t, /** @type {any} */ (kind), {
    ...options,
    during: (it) => { if (arrival.endsWith("the cell read")) deliver(it); },
  });
  const deliver = ({ flush }) => { send(chart); if (arrival.startsWith("applied")) flush(); };
  if (options.seed !== undefined) chart.seed(OPEN - (options.intervalMs ?? M3), ...options.seed);
  if (arrival === "queued before the load") deliver(chart);
  const loading = chart.loadCandles();
  if (arrival === "during the load") deliver(chart);
  await loading;
  if (arrival.endsWith("after the load")) deliver(chart);
  await chart.readCells();
  return chart;
}

for (const intervalMs of [M1, M3]) {
  const minutes = `${intervalMs / M1}m`;
  const bar = OPEN - intervalMs;
  const full = 10 * (intervalMs / M1);
  for (const arrival of ARRIVALS) {
    test(`CE#783 ${minutes}, ${arrival}: a new trade is added to the answer's cells once`, async (t) => {
      const chart = await loadWithTrades(t, arrival, ({ emit }) => { emit("101"); emit("101"); emit("102", { time: OPEN - 4_000 }); }, { intervalMs });
      assert.deepEqual(chart.bar(bar), { volume: full, cells: full + 4 });
      chart.emit("101");
      chart.emit("103");
      chart.flush();
      assert.deepEqual(chart.bar(bar), { volume: full + 2, cells: full + 6 }, "afterwards: the repeat no, the new trade yes");
    });

    test(`CE#783 ${minutes}, ${arrival}: a trade the answer holds is not added again`, async (t) => {
      const chart = await loadWithTrades(t, arrival, ({ emit }) => { emit("90"); emit("100", { time: OPEN - 4_000 }); }, { intervalMs });
      assert.deepEqual(chart.bar(bar), { volume: full, cells: full });
    });
  }
}

for (const kind of ["uncovered", "mismatch"]) {
  for (const arrival of ARRIVALS) {
    test(`CE#783 ${kind}, bar without cells, ${arrival}: the bar shows the answer's cells and the new trade`, async (t) => {
      const chart = await loadWithTrades(t, arrival, ({ emit }) => { emit("90"); emit("101"); }, { kind, seed: [30, { cells: 0 }] });
      assert.deepEqual(chart.bar(), { volume: 30, cells: 26 });
    });

    test(`CE#783 ${kind}, bar with cells, ${arrival}: both trades join the cells that stay, once`, async (t) => {
      const chart = await loadWithTrades(t, arrival, ({ emit }) => { emit("90"); emit("101"); }, { kind, seed: [30, { cells: 26 }] });
      assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
    });
  }
}

test("CE#783 an uncovered bar that is read again keeps the new trade until an answer holds it", async (t) => {
  const chart = await loadWithTrades(t, "applied after the load", ({ emit }) => emit("101"), { kind: "uncovered" });
  assert.deepEqual(chart.bar(), { volume: 30, cells: 26 });
  await chart.readCells();
  assert.deepEqual(chart.bar(), { volume: 30, cells: 26 }, "the same answer again");
  chart.next.kind = "whole";
  chart.emit("102", { time: OPEN - 4_000 });
  await chart.readCells();
  assert.deepEqual(chart.bar(), { volume: 30, cells: 34 }, "a whole answer that still lacks both");
  assert.equal(chart.pipeline.footprintCellsDeferred, false);
});

test("CE#783 a later answer that holds the trade does not get it twice", async (t) => {
  const chart = await loadWithTrades(t, "applied after the load", ({ emit }) => emit("101"), { kind: "uncovered" });
  Object.assign(chart.next, { kind: "whole", watermark: "101" });
  await chart.readCells();
  assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
});

for (const flushed of [false, true]) {
  test(`CE#783 a trade ${flushed ? "applied" : "queued"} while the 36 h repair runs is counted once after the cells are read`, async (t) => {
    const chart = makeChart(t, "whole", { during: ({ emit, flush }) => { emit("101"); if (flushed) flush(); } });
    await chart.loadCandles();
    assert.equal(await chart.repair(), "complete");
    assert.deepEqual(chart.bar(), { volume: 32, cells: 32 });
    await chart.readCells();
    assert.deepEqual(chart.bar(), { volume: 30, cells: 32 });
  });

  test(`CE#783 the cells are read while the 36 h repair runs: a trade ${flushed ? "applied" : "queued"} before that is counted once`, async (t) => {
    let read = Promise.resolve();
    const chart = makeChart(t, "whole", {
      during: ({ emit, flush, readCells }) => { emit("101"); if (flushed) flush(); read = readCells(); },
    });
    await chart.loadCandles();
    await chart.repair();
    await read;
    assert.equal(chart.bar().cells, 32);
  });
}

test("CE#783 the open bar's trades stay with the live stream", async (t) => {
  const chart = await loadWithTrades(t, "applied after the load", ({ emit }) => { emit("150", { time: OPEN + 5_000 }); emit("151", { time: OPEN + 6_000 }); });
  assert.deepEqual(chart.bar(OPEN), { volume: 4, cells: 4 });
  assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
});

test("CE#783 trades without an id and liquidations behave as before", async (t) => {
  const send = ({ emit }) => { emit(""); emit("", { time: OPEN - 4_000 }); emit("7", { liquidation: true, qty: 5 }); };
  await t.test("queued: the flush adds them", async (st) => {
    const chart = await loadWithTrades(st, "queued after the load", send);
    assert.deepEqual(chart.bar(), { volume: 34, cells: 34 });
    assert.equal(chart.liquidations(), 5);
  });
  await t.test("applied: the answer's cells replace them", async (st) => {
    const chart = await loadWithTrades(st, "applied after the load", send);
    assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
  });
});

test("CE#783 an answer without a watermark says nothing about a trade, so none is added", async (t) => {
  const chart = await loadWithTrades(t, "applied after the load", ({ emit }) => emit("101"), { watermark: null });
  assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
});

test("CE#783 replay gets the new trade in the answer's cells", async (t) => {
  const chart = makeChart(t, "whole");
  await chart.loadCandles();
  for (const id of ["90", "101", "101"]) chart.emit(id);
  chart.flush();
  chart.emit("102", { time: OPEN - 4_000 });
  chart.pipeline.setPaused(true);
  const taken = [];
  await chart.pipeline.loadDeferredCellsInto((bars) => taken.push(...bars));
  assert.equal(taken.find((bar) => bar.startTime === BAR).cells.get(100).buyVol, 34);
  assert.equal(taken.find((bar) => bar.startTime === BAR).volume, 30);
  assert.equal(taken.find((bar) => bar.startTime === BAR - M3).cells.get(100).buyVol, 30);
});

test("CE#783 past the cap the oldest held trades give way: they are missing from the cells, none is counted twice", async (t) => {
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  t.after(() => { resetPerformanceTelemetry(); configurePerformanceTelemetry({ enabled: false }); });
  const chart = makeChart(t, "whole");
  await chart.loadCandles();
  // 5 too many, all new to the answer; flushed as they come so the live queue stays short.
  for (let index = 0; index < DEFERRED_CELL_TRADE_CAP + 5; index++) {
    chart.emit(String(101 + index), { qty: 1 });
    if (index % 100 === 0) chart.flush();
  }
  while (chart.pipeline.pendingTrades.length > 0) chart.flush();
  await chart.readCells();
  assert.deepEqual(chart.bar(), { volume: 30, cells: 30 + DEFERRED_CELL_TRADE_CAP });
  assert.equal(snapshotPerformanceTelemetry().counters["history.cells.deferred.trade_dropped"], 5);
});

// ── #784: a lone trade from before a load or a repair ────────────────────────

const WAYS = /** @type {const} */ (["two-phase", "single-phase", "deferred", "repair"]);
const SHORT = /** @type {const} */ (["uncovered", "mismatch"]);
const run = (chart, way) => (way === "repair" ? chart.repair() : chart.load(way));

for (const way of WAYS) {
  for (const kind of SHORT) {
    for (const start of /** @type {const} */ (["without cells", "absent"])) {
      test(`CE#784 ${way}, ${kind}, bar ${start}: a trade applied before leaves the answer's cells on the bar`, async (t) => {
        const chart = makeChart(t, kind);
        if (start !== "absent") chart.seed(BAR, 30, { cells: 0 });
        chart.emit("90");
        chart.flush();
        assert.equal(chart.bar().cells, 2);
        const outcome = await run(chart, way);
        assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
        if (way === "repair") assert.equal(outcome, kind === "mismatch" ? "complete" : "retry");
        chart.emit("90");
        chart.emit("103");
        chart.flush();
        assert.deepEqual(chart.bar(), { volume: 32, cells: 26 }, "afterwards: the repeat no, the new trade yes");
      });
    }

    test(`CE#784 ${way}, ${kind}: a trade delivered again meanwhile is not added to an answer that holds it`, async (t) => {
      const chart = makeChart(t, kind, { during: ({ emit }) => emit("90") });
      chart.seed(BAR, 30, { cells: 0 });
      chart.emit("90");
      chart.flush();
      await run(chart, way);
      assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
    });

    test(`CE#784 ${way}, ${kind}: a liquidation from before stays, one from meanwhile is added once`, async (t) => {
      for (const flushed of [false, true]) {
        const chart = makeChart(t, kind, {
          during: ({ emit, flush }) => { emit("", { liquidation: true, qty: 7 }); if (flushed) flush(); },
        });
        chart.seed(BAR, 30, { cells: 0 });
        chart.emit("90");
        chart.emit("", { liquidation: true, qty: 5 });
        chart.flush();
        await run(chart, way);
        assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
        assert.equal(chart.liquidations(), 12, flushed ? "applied meanwhile" : "queued meanwhile");
      }
    });

    test(`CE#784 ${way}, ${kind}: a bar keeps its cells when they hold more than the answer's`, async (t) => {
      const chart = makeChart(t, kind);
      chart.seed(BAR, 30, { cells: 26 });
      await run(chart, way);
      assert.deepEqual(chart.bar(), { volume: 30, cells: 26 });
    });

    test(`CE#784 ${way}, ${kind}: a bar keeps cells that add up to its candle`, async (t) => {
      // The answer's cells hold more than its own candle: they are the ones that are off.
      const chart = makeChart(t, kind, { cells: 34 });
      chart.seed(BAR, 30);
      await run(chart, way);
      assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
      assert.equal(chart.pipeline.series.get(BAR).completeness, "complete");
    });

    test(`CE#784 ${way}, ${kind}: a bar live since its middle takes the answer's cells when they hold more`, async (t) => {
      const chart = makeChart(t, kind);
      for (let id = 91; id <= 95; id++) chart.emit(String(id));
      chart.flush();
      assert.deepEqual(chart.bar(), { volume: 10, cells: 10 });
      await run(chart, way);
      assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
    });
  }
}

for (const kind of SHORT) {
  for (const flushed of [false, true]) {
    test(`CE#784 repair, ${kind}, bar absent when it begins: a trade ${flushed ? "applied" : "queued"} meanwhile leaves the answer's candle and cells`, async (t) => {
      for (const [id, expected] of /** @type {const} */ ([["90", { volume: 30, cells: 24 }], ["101", { volume: 32, cells: 26 }]])) {
        const chart = makeChart(t, kind, { during: ({ emit, flush }) => { emit(id); emit(id); if (flushed) flush(); } });
        await chart.repair();
        assert.deepEqual(chart.bar(), expected, `trade ${id}`);
      }
    });
  }
}

test("CE#784 a trade the answer lacks and nobody delivers again is missing until an answer holds it", async (t) => {
  const chart = makeChart(t, "uncovered");
  chart.seed(BAR, 30, { cells: 0 });
  chart.emit("101");
  chart.flush();
  assert.equal(await chart.repair(), "retry");
  assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
  Object.assign(chart.next, { kind: "whole", watermark: "101" });
  assert.equal(await chart.repair(), "complete");
  assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
});
