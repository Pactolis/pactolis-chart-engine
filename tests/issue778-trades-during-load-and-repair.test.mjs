// CE#778, #779, #780: a trade that arrives while history loads or while the 36 h repair runs must
// neither hide the footprint the answer brings nor be counted more than once.
import test from "node:test";
import assert from "node:assert/strict";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const M1 = 60_000;
const M3 = 3 * M1;
const T0 = Date.UTC(2026, 0, 10, 0, 0, 0);
const PATHS = /** @type {const} */ (["two-phase", "single-phase", "deferred"]);
/** The bar under test is the last of 7 closed ones; the clock is 100 s into the open one. */
const BAR = T0 + 6 * M3;
const OPEN = BAR + M3;
const NOW = OPEN + 100_000;
/** The last trade every answer holds. */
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

function answer(query, kind, { step = M1, cells = 24 } = {}) {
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
        durableThroughId: null, projectionThroughId: WATERMARK, authorityToken: "token", reasonCode: null,
      },
    },
  };
}

/**
 * A chart whose queue only empties on `flush()`. `during` runs when the footprint is asked for, by a
 * load or by the repair, before the answer comes.
 */
function makeChart(t, kind, { intervalMs = M3, cells = 24, during = (_chart) => {} } = {}) {
  const realNow = Date.now;
  Date.now = () => NOW;
  t.after(() => { Date.now = realNow; });
  let onTrade;
  let run = null;
  const respond = (query) => {
    if (query.includeFootprint !== false) {
      const once = during;
      during = () => {};
      once(chart);
    }
    return answer(query, kind, { step: Math.min(M1, intervalMs), cells });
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
    /** Puts a bar on the chart; `fields.cells` are given as a volume. */
    seed: (startTime, volume, fields = {}) => pipeline.series.replaceRange(startTime, startTime + intervalMs, [
      candle(startTime, volume, { ...fields, ...("cells" in fields ? { cells: cellsOf(fields.cells) } : {}) }),
    ]),
    emit: (id, fields = {}) => onTrade({
      id, time: OPEN - 5_000, price: 100, qty: 2, isBuy: true, liquidation: false, market: MARKET, source: "live", receivedAt: NOW, ...fields,
    }),
    flush: () => { const cb = run; run = null; cb?.(); },
    load: async (path) => {
      await pipeline.loadHistory({
        from: T0, to: NOW, twoPhase: path !== "single-phase", deferFootprintCells: () => path === "deferred",
      });
      if (path === "deferred") await pipeline.loadDeferredCells(T0, NOW);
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

// ── #778: a trade for a bar without cells does not hide the answer's cells ───

for (const path of PATHS) {
  for (const kind of /** @type {const} */ (["uncovered", "mismatch"])) {
    for (const start of /** @type {const} */ (["absent", "without cells"])) {
      for (const applied of [false, true]) {
        const when = applied ? "applied during the load" : "queued";
        test(`CE#778 ${path}, ${kind}, bar ${start}: a trade ${when} leaves the answer's cells on the bar`, async (t) => {
          const chart = makeChart(t, kind, { during: ({ emit, flush }) => { if (applied) { emit("90"); flush(); } } });
          if (start !== "absent") chart.seed(BAR, 30, { cells: 0 });
          if (!applied) chart.emit("90");
          await chart.load(path);
          assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
          assert.equal(chart.pipeline.series.get(BAR).completeness, "partial");
        });

        // A deferred cell read has no trades left to add back, with or without this bar's cells (#779).
        if (path === "deferred") continue;
        test(`CE#778 ${path}, ${kind}, bar ${start}: a new trade ${when} is added to the answer's cells once`, async (t) => {
          const chart = makeChart(t, kind, { during: ({ emit, flush }) => { if (applied) { emit("101"); flush(); } } });
          if (start !== "absent") chart.seed(BAR, 30, { cells: 0 });
          if (!applied) chart.emit("101");
          await chart.load(path);
          assert.deepEqual(chart.bar(), { volume: 30, cells: 26 });
        });
      }
    }
  }

  test(`CE#778 ${path}: a liquidation queued for a bar without cells stays next to the answer's cells`, async (t) => {
    const chart = makeChart(t, "uncovered");
    chart.emit("", { liquidation: true, qty: 5 });
    await chart.load(path);
    assert.deepEqual(chart.bar(), { volume: 30, cells: 24 });
    assert.equal(chart.liquidations(), 5);
  });

  test(`CE#778 ${path}: the trade's cells stay when the answer has none for the bar`, async (t) => {
    const chart = makeChart(t, "uncovered", { cells: 0, during: ({ emit, flush }) => { emit("101"); flush(); } });
    chart.seed(BAR, 30, { cells: 0 });
    await chart.load(path);
    assert.deepEqual(chart.bar(), { volume: 30, cells: 2 });
  });

  test(`CE#778 ${path}: cells that were there before the load still stay when a trade joins them`, async (t) => {
    const chart = makeChart(t, "uncovered", { during: ({ emit, flush }) => { emit("90"); flush(); } });
    chart.seed(BAR, 30, { cells: 28 });
    await chart.load(path);
    assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
  });
}

test("CE#778 replay gets the answer's cells for a bar that had none when the load began", async (t) => {
  const chart = makeChart(t, "uncovered");
  chart.emit("90");
  await chart.pipeline.loadHistory({ from: T0, to: NOW, twoPhase: true, deferFootprintCells: () => true });
  const taken = [];
  await chart.pipeline.loadDeferredCellsInto((bars) => taken.push(...bars));
  assert.equal(taken.find((bar) => bar.startTime === BAR).cells.get(100).buyVol, 24);
});

for (const kind of /** @type {const} */ (["uncovered", "mismatch"])) {
  for (const [id, expected] of /** @type {const} */ ([["90", { volume: 30, cells: 24 }], ["101", { volume: 32, cells: 26 }]])) {
    test(`CE#778 36 h repair, ${kind}: trade ${id} applied meanwhile leaves the answer's cells on the bar`, async (t) => {
      const chart = makeChart(t, kind, { during: ({ emit, flush }) => { emit(id); emit("", { liquidation: true, qty: 5 }); flush(); } });
      chart.seed(BAR, 30, { cells: 0 });
      await chart.repair();
      assert.deepEqual(chart.bar(), expected);
      assert.equal(chart.liquidations(), 5);
    });
  }
}

// ── #779: a trade that waits twice for a bar the answer fills counts once ────

const COPIES = /** @type {const} */ (["both queued", "both applied during the load", "one applied, one queued"]);

for (const path of /** @type {const} */ (["two-phase", "single-phase"])) {
  for (const intervalMs of [M1, M3]) {
    const bar = OPEN - intervalMs;
    const full = 10 * (intervalMs / M1);
    for (const copies of COPIES) {
      test(`CE#779 ${path}, ${intervalMs / M1}m, ${copies}: a new trade is counted once`, async (t) => {
        const chart = makeChart(t, "whole", {
          intervalMs,
          during: ({ emit, flush }) => {
            emit("101");
            if (copies === "one applied, one queued") flush();
            emit("101");
            if (copies === "both applied during the load") flush();
          },
        });
        chart.seed(bar, full);
        await chart.load(path);
        assert.deepEqual(chart.bar(bar), { volume: full, cells: full + 2 });
        chart.emit("101");
        chart.flush();
        assert.deepEqual(chart.bar(bar), { volume: full, cells: full + 2 }, "a third copy after the load");
      });
    }

    test(`CE#779 ${path}, ${intervalMs / M1}m: a trade applied before the load is added to an answer that lacks it`, async (t) => {
      const chart = makeChart(t, "whole", { intervalMs });
      chart.seed(bar, full);
      chart.emit("101");
      chart.flush();
      chart.emit("101");
      chart.emit("101");
      await chart.load(path);
      assert.deepEqual(chart.bar(bar), { volume: full, cells: full + 2 });
    });

    test(`CE#779 ${path}, ${intervalMs / M1}m: trades without an id and liquidations are all added, as before`, async (t) => {
      const chart = makeChart(t, "whole", { intervalMs });
      chart.seed(bar, full);
      for (const copy of [1, 2]) {
        chart.emit("", { time: OPEN - 5_000 - copy });
        chart.emit("", { time: OPEN - 5_000 });
        chart.emit("7", { liquidation: true, qty: 5 });
        chart.emit(String(100 + copy), { time: OPEN - 4_000 });
      }
      await chart.load(path);
      assert.deepEqual(chart.bar(bar), { volume: full, cells: full + 12 });
      assert.equal(chart.liquidations(bar), 10);
    });
  }
}

// ── #780: a trade that arrives again while the 36 h repair runs counts once ──

for (const intervalMs of [M1, M3]) {
  const minutes = `${intervalMs / M1}m`;
  const open = Math.floor(NOW / intervalMs) * intervalMs;
  const inOpen = { time: open + 5_000 };
  const bar = OPEN - intervalMs;
  const full = 10 * (intervalMs / M1);

  test(`CE#780 ${minutes}, open bar: a trade applied before the repair and delivered again is counted once`, async (t) => {
    const chart = makeChart(t, "whole", { intervalMs, during: ({ emit }) => emit("150", inOpen) });
    chart.emit("150", inOpen);
    chart.flush();
    await chart.repair();
    assert.deepEqual(chart.bar(open), { volume: 2, cells: 2 });
  });

  for (const flushed of [false, true]) {
    test(`CE#780 ${minutes}, open bar: two copies during the repair${flushed ? ", the first applied," : ""} are counted once`, async (t) => {
      const chart = makeChart(t, "whole", {
        intervalMs,
        during: ({ emit, flush }) => { emit("150", inOpen); if (flushed) flush(); emit("150", inOpen); },
      });
      await chart.repair();
      assert.deepEqual(chart.bar(open), { volume: 2, cells: 2 });
      chart.emit("150", inOpen);
      chart.emit("151", inOpen);
      chart.flush();
      assert.deepEqual(chart.bar(open), { volume: 4, cells: 4 }, "after the repair: the repeat no, the new trade yes");
    });

    test(`CE#780 ${minutes}, replaced bar: two copies past the watermark${flushed ? ", the first applied," : ""} are counted once`, async (t) => {
      const chart = makeChart(t, "whole", {
        intervalMs,
        during: ({ emit, flush }) => { emit("101"); if (flushed) flush(); emit("101"); emit("102", { time: OPEN - 4_000 }); emit("90"); },
      });
      chart.seed(bar, full);
      assert.equal(await chart.repair(), "complete");
      assert.deepEqual(chart.bar(bar), { volume: full + 4, cells: full + 4 });
    });
  }

  test(`CE#780 ${minutes}, replaced bar: a trade applied before the repair is added to a snapshot that lacks it`, async (t) => {
    const chart = makeChart(t, "whole", { intervalMs, during: ({ emit }) => { emit("101"); emit("101"); } });
    chart.seed(bar, full);
    chart.emit("101");
    chart.flush();
    assert.equal(await chart.repair(), "complete");
    assert.deepEqual(chart.bar(bar), { volume: full + 2, cells: full + 2 });
  });

  test(`CE#780 ${minutes}, open bar: trades without an id and liquidations are all added, as before`, async (t) => {
    const twice = ({ emit }) => {
      emit("", inOpen);
      emit("", inOpen);
      emit("7", { ...inOpen, liquidation: true, qty: 5 });
      emit("7", { ...inOpen, liquidation: true, qty: 5 });
      emit("150", inOpen);
    };
    const chart = makeChart(t, "whole", { intervalMs, during: twice });
    await chart.repair();
    assert.deepEqual(chart.bar(open), { volume: 6, cells: 6 });
    assert.equal(chart.liquidations(open), 10);
  });
}

for (const kind of /** @type {const} */ (["uncovered", "mismatch"])) {
  test(`CE#780 closed bar the repair leaves alone (${kind}): only the new trade is added`, async (t) => {
    const chart = makeChart(t, kind, { during: ({ emit }) => { emit("90"); emit("101"); emit("101"); } });
    chart.seed(BAR, 28);
    chart.emit("90");
    chart.flush();
    assert.deepEqual(chart.bar(), { volume: 30, cells: 30 });
    await chart.repair();
    assert.deepEqual(chart.bar(), { volume: 32, cells: 32 });
  });
}
