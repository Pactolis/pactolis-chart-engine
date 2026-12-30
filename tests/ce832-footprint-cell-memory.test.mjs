import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  FootprintSeries,
  MAX_SERIES_FOOTPRINT_CELLS,
  FOOTPRINT_EVICTION_PROTECTED_TAIL_BARS,
} from "../dist/core/model/footprint.js";
import { footprintCellConsumers } from "../dist/core/footprintCellDemand.js";
import { chartLodForSpacing } from "../dist/core/render/chartLod.js";
import {
  indicatorPriceSeriesMutation,
  indicatorSeriesMutation,
} from "../dist/features/indicators/seriesMutationSummary.js";
import { HistoryLoadCoordinator } from "../dist/features/chart/pipeline/historyLoad.js";
import { configureChartDataSource, chartDataSource } from "../dist/features/chart/chartDataSource.js";
import { calculateTpoSessionOrderFlowProfile, updateTpoOrderFlowProfileCache } from "../dist/core/analysis/tpoOrderFlowProfile.js";
import { volumeProfileIndicatorDefinition } from "../dist/features/indicators/builtins/volumeProfile.js";
import { tradeCountIndicatorDefinition } from "../dist/features/indicators/builtins/tradeCount.js";
import { rsiIndicatorDefinition } from "../dist/features/indicators/builtins/rsi.js";
import { tradeBarBuilderKit } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { ChartFootprintCellDemand } from "../dist/features/chart/ChartFootprintCellDemand.js";

// Source: Binance Vision futures/um/daily, BTCUSDT 2026-11-10 1m archive
// (tests/fixtures/binance-btcusdt-2026-11-10-1m.json).
const FIXTURE = JSON.parse(
  fs.readFileSync(new URL("./fixtures/binance-btcusdt-2026-11-10-1m.json", import.meta.url), "utf8"),
);
const ONE_MIN = 60_000;
const DAY_MS = 86_400_000;
const MARKET = "BINANCE_FUTURES:btcusdt";
const BASE_PRICE = 57_500;

function makeBar(index, cellsPerBar = 10, startBase = FIXTURE.rows[0][0]) {
  const row = FIXTURE.rows[index % FIXTURE.rows.length];
  const buyTotal = Math.max(1, Number(row[3]));
  const sellTotal = Math.max(1, Number(row[4]));
  const tradeTotal = Math.max(cellsPerBar, Number(row[5]));
  const low = BASE_PRICE + (index % 50);
  const cells = new Map();
  let maxVol = -1;
  let expectedPoc = low;
  for (let c = 0; c < cellsPerBar; c++) {
    const priceBin = low + c;
    const weight = c === 3 ? 4 : 1;
    const buyVol = (buyTotal * weight) / (cellsPerBar + 3);
    const sellVol = (sellTotal * weight) / (cellsPerBar + 3);
    cells.set(priceBin, {
      priceBin,
      buyVol,
      sellVol,
      count: Math.max(1, Math.floor(tradeTotal / cellsPerBar)),
      buyCount: 1,
      sellCount: 1,
    });
    if (buyVol + sellVol > maxVol) {
      maxVol = buyVol + sellVol;
      expectedPoc = priceBin;
    }
  }
  return {
    bar: {
      startTime: startBase + index * ONE_MIN,
      open: low + 2,
      high: low + Math.max(4, cellsPerBar - 1),
      low,
      close: low + 3,
      volume: buyTotal + sellTotal,
      delta: buyTotal - sellTotal,
      count: tradeTotal,
      cells,
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
    },
    expectedPoc,
  };
}

function makeSeriesBars(count, cellsPerBar = 10, startBase = FIXTURE.rows[0][0]) {
  const bars = [];
  const pocs = [];
  for (let i = 0; i < count; i++) {
    const { bar, expectedPoc } = makeBar(i, cellsPerBar, startBase);
    bars.push(bar);
    pocs.push(expectedPoc);
  }
  return { bars, pocs };
}

test("CE#832: footprint memory benchmark runs under --expose-gc and prints table", () => {
  const scriptPath = fileURLToPath(new URL("../scripts/bench-footprint-memory.mjs", import.meta.url));
  const output = execFileSync(process.execPath, ["--expose-gc", scriptPath], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  console.log(output);
  assert.match(output, /\| 43200 \| bounded\(/);
  assert.match(output, /\| 4000 \| bounded\(/);
});

test("CE#832: LOD gate suppresses chart-type cell demand when zoomed out and requests once zoomed in", () => {
  assert.equal(chartLodForSpacing(2), "candlestick");
  assert.equal(chartLodForSpacing(6), "footprint");

  const zoomedOutConsumers = footprintCellConsumers({
    chartType: "footprint",
    footprintCellsVisible: chartLodForSpacing(2) === "footprint",
  });
  assert.deepEqual(zoomedOutConsumers, []);

  // Without layout yet (`footprintCellsVisible: undefined`), behavior stays eager (CE#549).
  const unlaidOutConsumers = footprintCellConsumers({
    chartType: "footprint",
  });
  assert.deepEqual(unlaidOutConsumers, ["chart-type"]);

  // Other cell consumers still win even while zoomed out.
  const indicatorConsumers = footprintCellConsumers({
    chartType: "footprint",
    footprintCellsVisible: false,
    indicators: [{ type: "volume-profile", visible: true }],
    indicatorReadsCells: (type) => type === "volume-profile",
  });
  assert.deepEqual(indicatorConsumers, ["indicator"]);

  // Zooming in enables chart-type demand.
  const zoomedInConsumers = footprintCellConsumers({
    chartType: "footprint",
    footprintCellsVisible: chartLodForSpacing(8) === "footprint",
  });
  assert.deepEqual(zoomedInConsumers, ["chart-type"]);
});

test("CE#832: global cell budget keeps 4,000-bar chart intact, evicts LRU beyond cap, preserves OHLCV/POC, and avoids startRefresh", async () => {
  // 4,000 bars * 100 cells = 400,000 <= MAX_SERIES_FOOTPRINT_CELLS (480,000) -> 0 evictions.
  const { bars: fourK } = makeSeriesBars(4_000, 100);
  const series4k = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series4k.loadBars(fourK);
  assert.equal(series4k.totalFootprintCells, 400_000);
  assert.equal(series4k.evictFootprintCellsToBudget(), 0);
  assert.equal(series4k.evictedCellBarCount, 0);
  series4k.clear();

  // Over-budget eviction preserves tail 200 bars, visible range, OHLCV, delta, count, and POC.
  const totalBars = 300;
  const cellsPerBar = 10;
  const dayStart = Math.floor((Date.now() - 2 * DAY_MS) / DAY_MS) * DAY_MS;
  const { bars, pocs } = makeSeriesBars(totalBars, cellsPerBar, dayStart);
  const originalBarsByTime = new Map(
    bars.map((b) => [b.startTime, { ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) }]),
  );
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.setMaxFootprintCells(2_200); // 200 tail bars = 2,000 cells + 20 older bars
  series.loadBars(bars);
  const priceRevBeforeEvict = series.priceRevision;
  const cellsRevBeforeEvict = series.cellsRevision;

  // Mark bar 0 as recently accessed so bar 1 is evicted before bar 0.
  series.noteBarCellsAccessed(bars[0].startTime);
  const visibleStart = bars[10].startTime;
  const visibleEnd = bars[20].startTime;
  const evicted = series.evictFootprintCellsToBudget(visibleStart, visibleEnd);

  assert.ok(evicted > 0);
  assert.ok(series.totalFootprintCells <= 2_200);
  assert.equal(series.isBarCellsEvicted(bars[0].startTime), false, "LRU-accessed bar stays retained");
  assert.equal(series.isBarCellsEvicted(bars[1].startTime), true, "oldest unaccessed bar evicted");
  assert.equal(series.hasEvictedCellsInRange(bars[1].startTime, bars[1].startTime), true);
  assert.equal(series.isBarCellsEvicted(bars[15].startTime), false, "visible bar stays protected");
  assert.equal(
    series.isBarCellsEvicted(bars[totalBars - FOOTPRINT_EVICTION_PROTECTED_TAIL_BARS].startTime),
    false,
    "newest 200 bars stay protected",
  );

  // OHLCV, delta, count, and POC remain intact after eviction.
  const evictedBar = series.get(bars[1].startTime);
  assert.equal(evictedBar.cells.size, 0);
  assert.equal(evictedBar.open, bars[1].open);
  assert.equal(evictedBar.high, bars[1].high);
  assert.equal(evictedBar.low, bars[1].low);
  assert.equal(evictedBar.close, bars[1].close);
  assert.equal(evictedBar.volume, bars[1].volume);
  assert.equal(evictedBar.delta, bars[1].delta);
  assert.equal(evictedBar.count, bars[1].count);
  assert.equal(evictedBar.pocPrice, pocs[1]);

  // Eviction bumps cellsRevision without bumping priceRevision.
  assert.ok(series.cellsRevision > cellsRevBeforeEvict);
  assert.equal(series.priceRevision, priceRevBeforeEvict);

  // HistoryLoadCoordinator must NOT treat memory-evicted bars as unsynced / trigger startRefresh.
  let prevDs = null;
  try { prevDs = chartDataSource(); } catch { /* ignore */ }
  let startRefreshCalls = 0;
  let streamHistoryCalls = 0;
  configureChartDataSource({
    startRefresh: async () => { startRefreshCalls++; },
    fetchRefreshStatus: async () => ({ state: "idle" }),
    streamHistory: async (query, onBatch) => {
      streamHistoryCalls++;
      const selected = [];
      for (const b of originalBarsByTime.values()) {
        if (b.startTime >= query.from && b.startTime <= query.to) {
          selected.push({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) });
        }
      }
      await onBatch({ bars: selected, cellCount: selected.reduce((s, b) => s + b.cells.size, 0) });
    },
  });

  try {
    const coord = new HistoryLoadCoordinator({
      isDisposed: () => false,
      getMarket: () => MARKET,
      getIntervalMs: () => ONE_MIN,
      getGeneration: () => 1,
      getSessionWindows: () => null,
      getTradeBarType: () => null,
      emitUpdate: () => {},
      onMeta: () => {},
      onError: () => {},
    }, series);
    assert.equal(coord.hasUnsyncedBars(bars[1].startTime, bars[2].startTime), false);
    coord.fillMissingCells(bars[1].startTime, bars[2].startTime);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(startRefreshCalls, 0, "evicted bars must never trigger startRefresh");

    // Restoring evicted cells brings back exact cell payloads and clears evicted mark.
    const restored = await coord.restoreEvictedCells(bars[1].startTime, bars[2].startTime);
    assert.equal(restored, true);
    assert.equal(streamHistoryCalls, 1);
    assert.equal(series.isBarCellsEvicted(bars[1].startTime), false);
    assert.equal(series.get(bars[1].startTime).cells.size, cellsPerBar);
    assert.equal(series.priceRevision, priceRevBeforeEvict, "cell-only restore must keep priceRevision stable");
  } finally {
    if (prevDs) configureChartDataSource(prevDs);
  }
});

test("CE#832: priceRevision skips price indicator scans on cell-only updates and cell readers flag evicted ranges", () => {
  const { bars } = makeSeriesBars(260, 8);
  const savedPrefixBars = bars.slice(0, 60).map((b) => ({
    ...b,
    cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])),
  }));
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.loadBars(bars);

  const priceBefore = indicatorPriceSeriesMutation(series);
  const fullBefore = indicatorSeriesMutation(series);
  assert.equal(priceBefore.kind, "initial");
  assert.equal(fullBefore.kind, "initial");

  // Capture reference VolumeProfile and TPO OrderFlow results before eviction.
  const vpInst = { id: "vp-1", type: "volume-profile", visible: true, settings: { mode: "visible", valueAreaPercent: 70 } };
  const vpCtx = {
    instance: vpInst,
    settings: vpInst.settings,
    series,
    range: [0, 20],
    view: { area: { left: 0, top: 0, width: 800, height: 400 }, indexOfX: () => 0 },
  };
  const vpBefore = volumeProfileIndicatorDefinition.prepareData(vpCtx);
  assert.equal(vpBefore.status, "ok");

  const tcInst = { id: "tc-1", type: "trade-count", visible: true, settings: { mode: "count", directional: true } };
  const tcCtx = {
    instance: tcInst,
    settings: tcInst.settings,
    series,
    range: [0, 20],
    view: { area: { left: 0, top: 0, width: 800, height: 400 }, indexOfX: () => 0 },
  };
  const tcBefore = tradeCountIndicatorDefinition.prepareData(tcCtx);
  assert.equal(tcBefore.status, "ok");

  // Evict bars[0..59] -> priceRevision stays fixed, cellsRevision advances.
  series.setMaxFootprintCells(200 * 8);
  const evictedCount = series.evictFootprintCellsToBudget();
  assert.ok(evictedCount > 0);
  const priceAfterEvict = indicatorPriceSeriesMutation(series);
  assert.equal(priceAfterEvict.kind, "metadata", "cell-only eviction must report O(1) metadata mutation");
  assert.equal(priceAfterEvict.structureRevision, priceBefore.structureRevision);
  assert.equal(priceAfterEvict.tailIndex, priceBefore.tailIndex);
  assert.equal(priceAfterEvict.revision, series.revision);

  // VolumeProfile and directional TradeCount must report missing/no-data instead of silent wrong profiles.
  const vpEvicted = volumeProfileIndicatorDefinition.prepareData(vpCtx);
  assert.equal(vpEvicted.status, "no-data");
  assert.equal(vpEvicted.meta.evictedCells, true);

  const tcEvicted = tradeCountIndicatorDefinition.prepareData(tcCtx);
  assert.equal(tcEvicted.status, "no-data");
  assert.equal(tcEvicted.meta.evictedCells, true);

  // TPO OrderFlow marks session with evicted cells as unavailable (no silent OHLCV estimate).
  const group = {
    sessionStarts: [bars[0].startTime],
    firstBracketIndex: 0,
    lastBracketIndex: 0,
    firstIdx: 0,
    lastIdx: 19,
  };
  const bracket = { firstIdx: 0, lastIdx: 19, startTime: bars[0].startTime };
  const tpoCache = updateTpoOrderFlowProfileCache(
    null,
    series,
    [group],
    () => bracket,
    "daily",
    { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: true },
    0.7,
  );
  assert.ok(tpoCache && tpoCache.profiles.length === 1);
  assert.equal(tpoCache.profiles[0].unavailable, true);
  assert.equal(tpoCache.profiles[0].hasMissingFootprint, true);

  // Restore exact cells via cell-only upsert -> priceRevision unchanged, VolumeProfile matches bit-for-bit.
  const priceRevBeforeRestore = series.priceRevision;
  const cellsRevBeforeRestore = series.cellsRevision;
  series.upsertBars(savedPrefixBars);
  assert.equal(series.priceRevision, priceRevBeforeRestore);
  assert.ok(series.cellsRevision > cellsRevBeforeRestore);

  const vpRestored = volumeProfileIndicatorDefinition.prepareData(vpCtx);
  assert.equal(vpRestored.status, "ok");
  assert.equal(vpRestored.meta.result.poc, vpBefore.meta.result.poc);
  assert.equal(vpRestored.meta.result.vah, vpBefore.meta.result.vah);
  assert.equal(vpRestored.meta.result.val, vpBefore.meta.result.val);
  assert.equal(vpRestored.meta.result.totalVolume, vpBefore.meta.result.totalVolume);
});

test("CE#832 review 1: tick bar price updates advance priceRevision and update RSI", () => {
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.setTradeBarType({ kind: "tick", count: 3 }, tradeBarBuilderKit);
  series.startTradeBarsWithoutHistory();

  const t0 = FIXTURE.rows[0][0];
  const trade = (id, time, price, qty = 1, isBuy = true) => ({
    id: String(id),
    time,
    price,
    qty,
    isBuy,
    market: MARKET,
    source: "live",
  });

  // Seed 20 closed 3-tick bars with oscillating closes so RSI is strictly in (0, 100).
  let id = 1;
  let ts = t0;
  for (let b = 0; b < 20; b++) {
    const p = BASE_PRICE + (b % 2 === 0 ? 40 : -40);
    series.addTrade(trade(id++, ts++, p));
    series.addTrade(trade(id++, ts++, p + 2));
    series.addTrade(trade(id++, ts++, p + 4));
  }
  assert.equal(indicatorPriceSeriesMutation(series).kind, "initial");

  const rsiInst = { id: "rsi-tb", type: "rsi", visible: true, settings: { period: 14 } };
  const rsiCtx = {
    instance: rsiInst,
    settings: rsiInst.settings,
    series,
    range: [0, 30],
    view: { area: { left: 0, top: 0, width: 800, height: 400 }, indexOfX: () => 0 },
  };
  const rsiBefore = rsiIndicatorDefinition.prepareData(rsiCtx);
  const lastRsiBefore = rsiBefore.points.at(-1)?.value;
  assert.ok(Number.isFinite(lastRsiBefore) && lastRsiBefore > 0 && lastRsiBefore < 100);

  // Same open bar sharp move down -> structure (new bar), then tail (same bar), and RSI drops.
  series.addTrade(trade(id++, ts++, BASE_PRICE - 300));
  const afterNewBar = indicatorPriceSeriesMutation(series);
  assert.equal(afterNewBar.kind, "structure");

  series.addTrade(trade(id++, ts++, BASE_PRICE - 600));
  const afterSameBar = indicatorPriceSeriesMutation(series);
  assert.equal(afterSameBar.kind, "tail");

  const rsiAfter = rsiIndicatorDefinition.prepareData({ ...rsiCtx, range: [0, series.length] });
  const lastRsiAfter = rsiAfter.points.at(-1)?.value;
  assert.ok(Number.isFinite(lastRsiAfter));
  assert.notEqual(lastRsiAfter, lastRsiBefore, "RSI must update on tick-bar price movement");
});

test("CE#832 review 2: restoreEvictedCells aggregates 3m and 10m bars without mutating OHLCV or endTime", async () => {
  for (const minutes of [3, 10]) {
    const intervalMs = minutes * ONE_MIN;
    const baseMs = minutes === 3 ? ONE_MIN : 5 * ONE_MIN;
    const factor = intervalMs / baseMs;
    const startBase = Math.floor((Date.now() - 2 * DAY_MS) / intervalMs) * intervalMs;
    const totalBars = 220;
    const baseBarsByTime = new Map();
    const aggBars = [];

    for (let i = 0; i < totalBars; i++) {
      const start = startBase + i * intervalMs;
      let totalVol = 0;
      const mergedCells = new Map();
      for (let k = 0; k < factor; k++) {
        const subStart = start + k * baseMs;
        const price = BASE_PRICE + k;
        const cellVol = 100 + k * 5;
        const cells = new Map([[price, { priceBin: price, buyVol: cellVol, sellVol: cellVol, count: 2, buyCount: 1, sellCount: 1 }]]);
        baseBarsByTime.set(subStart, {
          startTime: subStart,
          open: BASE_PRICE + 1,
          high: BASE_PRICE + 5 + k,
          low: BASE_PRICE,
          close: BASE_PRICE + 3,
          volume: cellVol * 2,
          delta: 0,
          count: 2,
          cells,
          hasRef: true,
          completeness: "complete",
          sources: ["history"],
        });
        totalVol += cellVol * 2;
        mergedCells.set(price, { priceBin: price, buyVol: cellVol, sellVol: cellVol, count: 2, buyCount: 1, sellCount: 1 });
      }
      aggBars.push({
        startTime: start,
        open: BASE_PRICE + 2,
        high: BASE_PRICE + 120,
        low: BASE_PRICE - 10,
        close: BASE_PRICE + 50,
        volume: totalVol,
        delta: 0,
        count: factor * 2,
        cells: mergedCells,
        hasRef: true,
        completeness: "complete",
        sources: ["history"],
      });
    }

    const expectedVol = [...aggBars[0].cells.values()].reduce((s, c) => s + c.buyVol + c.sellVol, 0);
    const series = new FootprintSeries({ intervalMs, priceStep: 1 });
    series.setMaxFootprintCells(200 * factor);
    series.loadBars(aggBars);
    assert.ok(series.evictFootprintCellsToBudget() > 0);
    assert.equal(series.isBarCellsEvicted(aggBars[0].startTime), true);

    let prevDs = null;
    try { prevDs = chartDataSource(); } catch { /* ignore */ }
    configureChartDataSource({
      startRefresh: async () => {},
      fetchRefreshStatus: async () => ({ state: "idle" }),
      streamHistory: async (query, onBatch) => {
        const selected = [];
        for (const [t, b] of baseBarsByTime) {
          if (t >= query.from && t <= query.to) {
            selected.push({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) });
          }
        }
        await onBatch({ bars: selected, cellCount: selected.reduce((s, b) => s + b.cells.size, 0) });
      },
    });
    try {
      const coord = new HistoryLoadCoordinator({
        isDisposed: () => false,
        getMarket: () => MARKET,
        getIntervalMs: () => intervalMs,
        getGeneration: () => 1,
        getSessionWindows: () => null,
        getTradeBarType: () => null,
        emitUpdate: () => {},
        onMeta: () => {},
        onError: () => {},
      }, series);
      const ok = await coord.restoreEvictedCells(aggBars[0].startTime, aggBars[0].startTime);
      assert.equal(ok, true, `${minutes}m restore should succeed`);
      const restored = series.get(aggBars[0].startTime);
      assert.equal(restored.open, BASE_PRICE + 2);
      assert.equal(restored.high, BASE_PRICE + 120);
      assert.equal(restored.low, BASE_PRICE - 10);
      assert.equal(restored.close, BASE_PRICE + 50);
      assert.equal(restored.volume, factor === 3 ? 630 : 410);
      const restoredCellSum = [...restored.cells.values()].reduce((s, c) => s + c.buyVol + c.sellVol, 0);
      assert.equal(restoredCellSum, expectedVol, `${minutes}m restored cell volume total must match pre-eviction`);
    } finally {
      if (prevDs) configureChartDataSource(prevDs);
    }
  }
});

test("CE#832 review 5 & 6: restoreEvictedCells dedups, bounds retries, aborts, requests only evicted sub-ranges, and preserveCells keeps evicted mark", async () => {
  const { bars } = makeSeriesBars(260, 4);
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.setMaxFootprintCells(200 * 4);
  series.loadBars(bars);
  series.evictFootprintCellsToBudget();

  // preserveCells: true OHLC-only replaceRange must NOT clear evicted mark.
  const targetStart = bars[5].startTime;
  assert.equal(series.isBarCellsEvicted(targetStart), true);
  series.replaceRange(targetStart, targetStart + ONE_MIN, [{
    ...bars[5],
    close: bars[5].close + 1,
    cells: new Map(),
  }], { preserveCells: true });
  assert.equal(series.isBarCellsEvicted(targetStart), true);

  const coord = new HistoryLoadCoordinator({
    isDisposed: () => false,
    getMarket: () => MARKET,
    getIntervalMs: () => ONE_MIN,
    getGeneration: () => 1,
    getSessionWindows: () => null,
    getTradeBarType: () => null,
    emitUpdate: () => {},
    onMeta: () => {},
    onError: () => {},
  }, series);
  assert.equal(coord.hasUnsyncedBars(targetStart, targetStart + ONE_MIN), false);

  // Check evictedCellRangesIn only emits evicted sub-ranges.
  const ranges = series.evictedCellRangesIn(bars[0].startTime, bars[259].startTime);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].from, bars[0].startTime);
  assert.equal(ranges[0].to, bars[59].startTime);

  // In-flight dedup: 5 concurrent calls trigger exactly 1 streamHistory request.
  let prevDs = null;
  try { prevDs = chartDataSource(); } catch { /* ignore */ }
  let calls = 0;
  let aborted = false;
  configureChartDataSource({
    startRefresh: async () => {},
    fetchRefreshStatus: async () => ({ state: "idle" }),
    streamHistory: async (query) => {
      calls++;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 25);
        query.signal?.addEventListener("abort", () => {
          aborted = true;
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
    },
  });
  try {
    const p1 = coord.restoreEvictedCells(bars[0].startTime, bars[10].startTime);
    const p2 = coord.restoreEvictedCells(bars[0].startTime, bars[10].startTime);
    const p3 = coord.restoreEvictedCells(bars[0].startTime, bars[10].startTime);
    const p4 = coord.restoreEvictedCells(bars[0].startTime, bars[10].startTime);
    const p5 = coord.restoreEvictedCells(bars[0].startTime, bars[10].startTime);
    const results = await Promise.all([p1, p2, p3, p4, p5]);
    assert.equal(calls, 1, "5 concurrent checks must send 1 request");
    assert.ok(results.every((r) => r === false), "empty response must return false safely");

    // Empty response cooldown prevents immediate re-request.
    const immediateRetry = await coord.restoreEvictedCells(bars[0].startTime, bars[10].startTime);
    assert.equal(immediateRetry, false);
    assert.equal(calls, 1, "cooldown must block immediate retry after empty response");

    // Rejecting streamHistory never throws unhandledRejection.
    configureChartDataSource({
      startRefresh: async () => {},
      fetchRefreshStatus: async () => ({ state: "idle" }),
      streamHistory: async (query) => {
        calls++;
        if (query.signal) {
          await new Promise((_res, rej) => {
            query.signal.addEventListener("abort", () => {
              aborted = true;
              rej(new Error("aborted"));
            });
          });
        }
        throw new Error("boom");
      },
    });
    const abortPromise = coord.restoreEvictedCells(bars[20].startTime, bars[30].startTime);
    coord.resetForConfigChange(true);
    assert.equal(await abortPromise, false);
    assert.equal(aborted, true, "resetForConfigChange must abort in-flight restore");
  } finally {
    coord.dispose();
    if (prevDs) configureChartDataSource(prevDs);
  }
});

test("CE#832 review 4 & 7: ChartFootprintCellDemand gates zoomed-out chart-type and protects long FRVP drawings", async () => {
  const { bars } = makeSeriesBars(260, 4);
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.setMaxFootprintCells(200 * 4);
  series.loadBars(bars);

  let colWidth = 8;
  const visibleRange = { from: bars[240].startTime, to: bars[259].startTime };
  const restoreCalls = [];
  const longFrvpDrawing = {
    id: "frvp-long",
    type: "fixed-range-volume-profile",
    visible: true,
    points: [{ time: bars[0].startTime, price: BASE_PRICE }, { time: bars[10].startTime, price: BASE_PRICE + 5 }],
  };
  const demand = new ChartFootprintCellDemand({
    disposed: false,
    state: { market: MARKET, chartType: "footprint" },
    svc: {},
    pipeline: {
      footprintCellsDeferred: false,
      deferredCellRanges: () => [],
      intervalMs: ONE_MIN,
      series,
      restoreEvictedCells: async (from, to) => { restoreCalls.push({ from, to }); return true; },
    },
    indicatorController: { listInstances: () => [] },
    historyController: { loadDeferredFootprintCells: async () => false },
    replayCoordinator: { isActive: () => false },
    syncController: { getVisibleTimeRange: () => visibleRange },
    view: { get colWidth() { return colWidth; } },
    analysisContextForChart: () => ({
      drawings: {
        hasFootprintCellDrawings: () => true,
        listForMarket: () => [longFrvpDrawing],
        activeTool: null,
        hasSelectedDrawing: () => false,
      },
    }),
    getTpoOrderFlowProfile: () => ({ enabled: false }),
  });

  // Zoomed out via user zoom -> chart-type suppressed.
  colWidth = 0.49;
  demand.noteUserZoomSpacing(colWidth);
  assert.equal(demand.consumers().includes("chart-type"), false);

  // Zoomed in -> chart-type active again.
  colWidth = 8;
  demand.noteUserZoomSpacing(colWidth);
  assert.equal(demand.consumers().includes("chart-type"), true);

  // Exercise ChartFootprintCellDemand.check() itself: long FRVP drawing [bars[0], bars[10]] stays protected.
  demand.queueCheck();
  await Promise.resolve();
  assert.equal(series.isBarCellsEvicted(bars[0].startTime), false, "FRVP bar 0 must stay protected by ChartFootprintCellDemand");
  assert.equal(series.isBarCellsEvicted(bars[10].startTime), false, "FRVP bar 10 must stay protected by ChartFootprintCellDemand");
  assert.equal(series.isBarCellsEvicted(bars[20].startTime), true, "unprotected bar 20 should evict");
});

test("CE#832 review 2-1a: 60fps pan across evicted bars never self-aborts and fills visible range", async () => {
  const { bars } = makeSeriesBars(260, 4);
  const originalBarsByTime = new Map(bars.map((b) => [
    b.startTime,
    { ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) },
  ]));
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.setMaxFootprintCells(200 * 4);
  series.loadBars(bars);
  assert.ok(series.evictFootprintCellsToBudget() > 0);
  // Bars 0..59 are evicted.

  let prevDs = null;
  try { prevDs = chartDataSource(); } catch { /* ignore */ }
  let calls = 0;
  let aborts = 0;
  const responseDelayMs = 150;
  configureChartDataSource({
    startRefresh: async () => {},
    fetchRefreshStatus: async () => ({ state: "idle" }),
    streamHistory: async (query, onBatch) => {
      calls++;
      let aborted = false;
      const onAbort = () => { aborted = true; aborts++; };
      query.signal?.addEventListener("abort", onAbort, { once: true });
      await new Promise((resolve) => setTimeout(resolve, responseDelayMs));
      query.signal?.removeEventListener("abort", onAbort);
      if (aborted) return;
      const selected = [];
      for (const b of originalBarsByTime.values()) {
        if (b.startTime >= query.from && b.startTime <= query.to) {
          selected.push({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) });
        }
      }
      await onBatch({ bars: selected, cellCount: selected.reduce((s, b) => s + b.cells.size, 0) });
    },
  });

  const coord = new HistoryLoadCoordinator({
    isDisposed: () => false,
    getMarket: () => MARKET,
    getIntervalMs: () => ONE_MIN,
    getGeneration: () => 1,
    getSessionWindows: () => null,
    getTradeBarType: () => null,
    emitUpdate: () => {},
    onMeta: () => {},
    onError: () => {},
  }, series);
  try {
    const startMs = Date.now();
    // Simulate ~60fps pan checks over ~400ms across evicted bars 0..50.
    for (let step = 0; step < 24; step++) {
      const fromIdx = Math.min(40, step);
      const toIdx = fromIdx + 10;
      void coord.restoreEvictedCells(bars[fromIdx].startTime, bars[toIdx].startTime);
      await new Promise((r) => setTimeout(r, 16));
    }
    // Wait for the in-flight request + queued follow-up to complete.
    for (let i = 0; i < 20 && series.hasEvictedCellsInRange(bars[0].startTime, bars[33].startTime); i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const elapsedMs = Date.now() - startMs;
    const maxExpectedCalls = Math.ceil(elapsedMs / responseDelayMs) + 2;
    assert.equal(aborts, 0, "pan must never abort an in-flight restoreEvictedCells request");
    assert.ok(calls <= maxExpectedCalls, `expected <= ${maxExpectedCalls} calls in ${elapsedMs}ms, got ${calls}`);
    assert.equal(series.hasEvictedCellsInRange(bars[23].startTime, bars[33].startTime), false, "final visible range must be filled");
  } finally {
    coord.dispose();
    if (prevDs) configureChartDataSource(prevDs);
  }
});

test("CE#832 review 2-1b: two disjoint missing ranges both restore and stop requesting", async () => {
  const { bars } = makeSeriesBars(260, 4);
  const originalBarsByTime = new Map(bars.map((b) => [
    b.startTime,
    { ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) },
  ]));
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  series.setMaxFootprintCells(200 * 4);
  series.loadBars(bars);
  assert.ok(series.evictFootprintCellsToBudget() > 0);
  // Both [bars[0], bars[5]] (far FRVP) and [bars[40], bars[45]] (visible) are evicted.

  let prevDs = null;
  try { prevDs = chartDataSource(); } catch { /* ignore */ }
  let calls = 0;
  let aborts = 0;
  configureChartDataSource({
    startRefresh: async () => {},
    fetchRefreshStatus: async () => ({ state: "idle" }),
    streamHistory: async (query, onBatch) => {
      calls++;
      let aborted = false;
      const onAbort = () => { aborted = true; aborts++; };
      query.signal?.addEventListener("abort", onAbort, { once: true });
      await new Promise((resolve) => setTimeout(resolve, 120));
      query.signal?.removeEventListener("abort", onAbort);
      if (aborted) return;
      const selected = [];
      for (const b of originalBarsByTime.values()) {
        if (b.startTime >= query.from && b.startTime <= query.to) {
          selected.push({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) });
        }
      }
      await onBatch({ bars: selected, cellCount: selected.reduce((s, b) => s + b.cells.size, 0) });
    },
  });

  const coord = new HistoryLoadCoordinator({
    isDisposed: () => false,
    getMarket: () => MARKET,
    getIntervalMs: () => ONE_MIN,
    getGeneration: () => 1,
    getSessionWindows: () => null,
    getTradeBarType: () => null,
    emitUpdate: () => {},
    onMeta: () => {},
    onError: () => {},
  }, series);
  const demand = new ChartFootprintCellDemand({
    disposed: false,
    state: { market: MARKET, chartType: "footprint" },
    svc: {},
    pipeline: {
      footprintCellsDeferred: false,
      deferredCellRanges: () => [],
      intervalMs: ONE_MIN,
      series,
      restoreEvictedCells: (from, to, opts) => coord.restoreEvictedCells(from, to, opts),
    },
    indicatorController: { listInstances: () => [] },
    historyController: { loadDeferredFootprintCells: async () => false },
    replayCoordinator: { isActive: () => false },
    syncController: { getVisibleTimeRange: () => ({ from: bars[40].startTime, to: bars[45].startTime }) },
    view: { colWidth: 8 },
    analysisContextForChart: () => ({
      drawings: {
        hasFootprintCellDrawings: () => true,
        listForMarket: () => [{
          id: "frvp-far",
          type: "fixed-range-volume-profile",
          visible: true,
          points: [{ time: bars[0].startTime, price: BASE_PRICE }, { time: bars[5].startTime, price: BASE_PRICE + 5 }],
        }],
        activeTool: null,
        hasSelectedDrawing: () => false,
      },
    }),
    getTpoOrderFlowProfile: () => ({ enabled: false }),
  });

  try {
    // Poll every 50ms until both ranges fill.
    for (let i = 0; i < 16; i++) {
      demand.queueCheck();
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(aborts, 0, "two missing ranges must never abort each other");
    assert.equal(series.hasEvictedCellsInRange(bars[0].startTime, bars[5].startTime), false, "far FRVP range must fill");
    assert.equal(series.hasEvictedCellsInRange(bars[40].startTime, bars[45].startTime), false, "visible range must fill");

    const callsAfterFill = calls;
    demand.queueCheck();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(calls, callsAfterFill, "no further requests after both ranges are filled");
  } finally {
    coord.dispose();
    if (prevDs) configureChartDataSource(prevDs);
  }
});

test("CE#832 review 2-2: enabling TPO order flow after eviction restores full session or enforces cap and flags unavailable", async () => {
  const { bars } = makeSeriesBars(260, 4);
  const originalBarsByTime = new Map(bars.map((b) => [
    b.startTime,
    { ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) },
  ]));
  const fullSeries = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  fullSeries.loadBars(bars);
  const group = {
    sessionStarts: [bars[0].startTime],
    firstBracketIndex: 0,
    lastBracketIndex: 0,
    firstIdx: 0,
    lastIdx: 59,
  };
  const bracket = { firstIdx: 0, lastIdx: 59, startTime: bars[0].startTime };
  const refTpo = updateTpoOrderFlowProfileCache(
    null,
    fullSeries,
    [group],
    () => bracket,
    "daily",
    { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
    0.7,
  );
  const refTotalVolume = refTpo.profiles[0].result.totalVolume;
  assert.ok(refTotalVolume > 0);

  let prevDs = null;
  try { prevDs = chartDataSource(); } catch { /* ignore */ }
  configureChartDataSource({
    startRefresh: async () => {},
    fetchRefreshStatus: async () => ({ state: "idle" }),
    streamHistory: async (query, onBatch) => {
      const selected = [];
      for (const b of originalBarsByTime.values()) {
        if (b.startTime >= query.from && b.startTime <= query.to) {
          selected.push({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) });
        }
      }
      await onBatch({ bars: selected, cellCount: selected.reduce((s, b) => s + b.cells.size, 0) });
    },
  });

  // Case A: cap allows full restore after TPO is enabled -> matches pre-eviction total exactly.
  const seriesA = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  seriesA.setMaxFootprintCells(200 * 4);
  seriesA.loadBars(bars.map((b) => ({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) })));
  assert.ok(seriesA.evictFootprintCellsToBudget() > 0);
  seriesA.setMaxFootprintCells(260 * 4);

  const coordA = new HistoryLoadCoordinator({
    isDisposed: () => false,
    getMarket: () => MARKET,
    getIntervalMs: () => ONE_MIN,
    getGeneration: () => 1,
    getSessionWindows: () => null,
    getTradeBarType: () => null,
    emitUpdate: () => {},
    onMeta: () => {},
    onError: () => {},
  }, seriesA);
  const demandA = new ChartFootprintCellDemand({
    disposed: false,
    state: { market: MARKET, chartType: "tpo" },
    svc: {},
    pipeline: {
      footprintCellsDeferred: false,
      deferredCellRanges: () => [],
      intervalMs: ONE_MIN,
      series: seriesA,
      restoreEvictedCells: (from, to, opts) => coordA.restoreEvictedCells(from, to, opts),
    },
    indicatorController: { listInstances: () => [] },
    historyController: { loadDeferredFootprintCells: async () => false },
    replayCoordinator: { isActive: () => false },
    syncController: { getVisibleTimeRange: () => ({ from: bars[240].startTime, to: bars[259].startTime }) },
    view: { colWidth: 8 },
    analysisContextForChart: () => ({ drawings: null }),
    getTpoOrderFlowProfile: () => ({ enabled: true }),
  });

  // Case B: cap stays tight (200 * 4) -> budget preserved and TPO reports unavailable.
  const seriesB = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
  seriesB.setMaxFootprintCells(200 * 4);
  seriesB.loadBars(bars.map((b) => ({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) })));
  assert.ok(seriesB.evictFootprintCellsToBudget() > 0);

  const coordB = new HistoryLoadCoordinator({
    isDisposed: () => false,
    getMarket: () => MARKET,
    getIntervalMs: () => ONE_MIN,
    getGeneration: () => 1,
    getSessionWindows: () => null,
    getTradeBarType: () => null,
    emitUpdate: () => {},
    onMeta: () => {},
    onError: () => {},
  }, seriesB);
  const demandB = new ChartFootprintCellDemand({
    disposed: false,
    state: { market: MARKET, chartType: "tpo" },
    svc: {},
    pipeline: {
      footprintCellsDeferred: false,
      deferredCellRanges: () => [],
      intervalMs: ONE_MIN,
      series: seriesB,
      restoreEvictedCells: (from, to, opts) => coordB.restoreEvictedCells(from, to, opts),
    },
    indicatorController: { listInstances: () => [] },
    historyController: { loadDeferredFootprintCells: async () => false },
    replayCoordinator: { isActive: () => false },
    syncController: { getVisibleTimeRange: () => ({ from: bars[240].startTime, to: bars[259].startTime }) },
    view: { colWidth: 8 },
    analysisContextForChart: () => ({ drawings: null }),
    getTpoOrderFlowProfile: () => ({ enabled: true }),
  });

  try {
    demandA.queueCheck();
    demandB.queueCheck();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(seriesA.evictedCellBarCount, 0, "TPO reader must restore evicted bars outside visible range when cap allows");
    const tpoA = updateTpoOrderFlowProfileCache(
      null,
      seriesA,
      [group],
      () => bracket,
      "daily",
      { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
      0.7,
    );
    assert.equal(tpoA.profiles[0].unavailable, false);
    assert.equal(tpoA.profiles[0].result.totalVolume, refTotalVolume, "restored TPO session total must match pre-eviction");

    assert.ok(seriesB.totalFootprintCells <= seriesB.maxFootprintCells, "memory cap must never be exceeded on restore");
    assert.ok(seriesB.evictedCellBarCount > 0, "bars beyond cap must remain evicted");
    const tpoB = updateTpoOrderFlowProfileCache(
      null,
      seriesB,
      [group],
      () => bracket,
      "daily",
      { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false },
      0.7,
    );
    assert.equal(tpoB.profiles[0].unavailable, true, "incomplete session under cap must be flagged unavailable");
    assert.equal(tpoB.profiles[0].hasMissingFootprint, true);
  } finally {
    coordA.dispose();
    coordB.dispose();
    if (prevDs) configureChartDataSource(prevDs);
  }
});

test("CE#832 review 3: scrolling to evicted bars with protectAll readers restores visible range and bounds memory", async () => {
  const totalBars = 3000;
  const cellsPerBar = 4;
  const maxCells = 8000;
  const { bars } = makeSeriesBars(totalBars, cellsPerBar);
  const originalBarsByTime = new Map(bars.map((b) => [
    b.startTime,
    { ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) },
  ]));

  const modes = [
    { name: "analysisReadsFootprintCells", chartType: "footprint", analysisReads: true, snapshot: false, tpo: false },
    { name: "noteAnalysisSnapshot", chartType: "footprint", analysisReads: false, snapshot: true, tpo: false },
    { name: "tpoOrderFlow", chartType: "tpo", analysisReads: false, snapshot: false, tpo: true },
  ];

  let prevDs = null;
  try { prevDs = chartDataSource(); } catch { /* ignore */ }
  try {
    for (const mode of modes) {
      let calls = 0;
      configureChartDataSource({
        startRefresh: async () => {},
        fetchRefreshStatus: async () => ({ state: "idle" }),
        streamHistory: async (query, onBatch) => {
          calls++;
          const selected = [];
          for (const b of originalBarsByTime.values()) {
            if (b.startTime >= query.from && b.startTime <= query.to) {
              selected.push({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) });
            }
          }
          await onBatch({ bars: selected, cellCount: selected.reduce((s, b) => s + b.cells.size, 0) });
        },
      });

      const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: 1 });
      series.setMaxFootprintCells(maxCells);
      series.loadBars(bars.map((b) => ({ ...b, cells: new Map([...b.cells].map(([p, c]) => [p, { ...c }])) })));
      assert.ok(series.evictFootprintCellsToBudget() > 0, `${mode.name}: initial eviction expected`);
      assert.equal(series.totalFootprintCells, maxCells, `${mode.name}: budget should be full after eviction`);

      let visibleRange = { from: bars[2800].startTime, to: bars[2999].startTime };
      let demand;
      const coord = new HistoryLoadCoordinator({
        isDisposed: () => false,
        getMarket: () => MARKET,
        getIntervalMs: () => ONE_MIN,
        getGeneration: () => 1,
        getSessionWindows: () => null,
        getTradeBarType: () => null,
        emitUpdate: () => { demand?.queueCheck(); },
        onMeta: () => {},
        onError: () => {},
      }, series);
      demand = new ChartFootprintCellDemand({
        disposed: false,
        state: { market: MARKET, chartType: mode.chartType },
        svc: { analysisReadsFootprintCells: mode.analysisReads ? () => true : undefined },
        pipeline: {
          footprintCellsDeferred: false,
          deferredCellRanges: () => [],
          intervalMs: ONE_MIN,
          series,
          restoreEvictedCells: (from, to, opts) => coord.restoreEvictedCells(from, to, opts),
        },
        indicatorController: { listInstances: () => [] },
        historyController: { loadDeferredFootprintCells: async () => false },
        replayCoordinator: { isActive: () => false },
        syncController: { getVisibleTimeRange: () => visibleRange },
        view: { colWidth: 8 },
        analysisContextForChart: () => ({ drawings: null }),
        getTpoOrderFlowProfile: () => ({ enabled: mode.tpo }),
      });

      try {
        if (mode.snapshot) demand.noteAnalysisSnapshot();

        // Scroll left into evicted range bars[400..600] (201 bars).
        visibleRange = { from: bars[400].startTime, to: bars[600].startTime };
        demand.queueCheck();
        await new Promise((r) => setTimeout(r, 80));

        let missingFirst = 0;
        for (let i = 400; i <= 600; i++) {
          if (series.isBarCellsEvicted(bars[i].startTime)) missingFirst++;
        }
        assert.equal(missingFirst, 0, `${mode.name}: visible range bars[400..600] must fully restore`);
        assert.ok(series.totalFootprintCells <= maxCells, `${mode.name}: memory must stay bounded after restore`);

        const callsSettled = calls;
        demand.queueCheck();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(calls, callsSettled, `${mode.name}: requests must stabilize once visible range is restored`);

        // Scroll further left into bars[100..300] and verify memory remains bounded.
        visibleRange = { from: bars[100].startTime, to: bars[300].startTime };
        demand.queueCheck();
        await new Promise((r) => setTimeout(r, 80));

        let missingSecond = 0;
        for (let i = 100; i <= 300; i++) {
          if (series.isBarCellsEvicted(bars[i].startTime)) missingSecond++;
        }
        assert.equal(missingSecond, 0, `${mode.name}: visible range bars[100..300] must fully restore`);
        assert.ok(series.totalFootprintCells <= maxCells, `${mode.name}: long pan must not grow memory unboundedly`);
      } finally {
        coord.dispose();
      }
    }
  } finally {
    if (prevDs) configureChartDataSource(prevDs);
  }
});
