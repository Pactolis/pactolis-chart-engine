// Benchmarks FootprintSeries retained cell memory using timestamps and volume
// distributions derived from the Binance Vision BTCUSDT 2026-11-10 1m archive
// (tests/fixtures/binance-btcusdt-2026-11-10-1m.json).
//
// Run with: node --expose-gc scripts/bench-footprint-memory.mjs
import fs from "node:fs";
import {
  FootprintSeries,
  MAX_SERIES_FOOTPRINT_CELLS,
} from "../dist/core/model/footprint.js";

const FIXTURE = JSON.parse(
  fs.readFileSync(new URL("../tests/fixtures/binance-btcusdt-2026-11-10-1m.json", import.meta.url), "utf8"),
);
const ONE_MIN = 60_000;
const BASE_PRICE = 57_500;
const PRICE_STEP = 1;
const CELLS_PER_BAR = 80;
const CHUNK_BARS = 2_000;
const BAR_COUNTS = [4_000, 12_000, 43_200];

function forceGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
    globalThis.gc();
  }
}

function makeBar(index, startBase) {
  const row = FIXTURE.rows[index % FIXTURE.rows.length];
  const buyTotal = Math.max(0.1, Number(row[3]));
  const sellTotal = Math.max(0.1, Number(row[4]));
  const tradeTotal = Math.max(CELLS_PER_BAR, Number(row[5]));
  const buyPerCell = buyTotal / CELLS_PER_BAR;
  const sellPerCell = sellTotal / CELLS_PER_BAR;
  const countPerCell = Math.max(1, Math.floor(tradeTotal / CELLS_PER_BAR));
  const low = BASE_PRICE + (index % 120);
  const cells = new Map();
  for (let c = 0; c < CELLS_PER_BAR; c++) {
    const priceBin = low + c * PRICE_STEP;
    cells.set(priceBin, {
      priceBin,
      buyVol: buyPerCell,
      sellVol: sellPerCell,
      count: countPerCell,
      buyCount: Math.max(1, countPerCell >> 1),
      sellCount: Math.max(1, countPerCell - (countPerCell >> 1)),
    });
  }
  return {
    startTime: startBase + index * ONE_MIN,
    open: low + 20,
    high: low + CELLS_PER_BAR - 1,
    low,
    close: low + 50,
    volume: buyTotal + sellTotal,
    delta: buyTotal - sellTotal,
    count: tradeTotal,
    cells,
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
  };
}

function measureScenario(barCount, maxCells) {
  forceGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const startBase = FIXTURE.rows[0][0];
  const series = new FootprintSeries({ intervalMs: ONE_MIN, priceStep: PRICE_STEP });
  series.setMaxFootprintCells(maxCells);

  for (let offset = 0; offset < barCount; offset += CHUNK_BARS) {
    const batch = [];
    const end = Math.min(barCount, offset + CHUNK_BARS);
    for (let i = offset; i < end; i++) {
      batch.push(makeBar(i, startBase));
    }
    if (offset === 0) series.loadBars(batch);
    else series.upsertBars(batch);
    if (Number.isFinite(maxCells)) {
      const tailTime = startBase + (end - 1) * ONE_MIN;
      series.evictFootprintCellsToBudget(tailTime - 200 * ONE_MIN, tailTime);
    }
  }

  forceGc();
  const heapAfter = process.memoryUsage().heapUsed;
  const deltaBytes = Math.max(0, heapAfter - heapBefore);
  const retainedCells = series.totalFootprintCells;
  const evictedBars = series.evictedCellBarCount;
  const result = {
    barCount,
    mode: Number.isFinite(maxCells) ? `bounded(${maxCells})` : "unlimited",
    heapMb: deltaBytes / (1024 * 1024),
    kbPerBar: deltaBytes / 1024 / barCount,
    retainedCells,
    evictedBars,
  };
  series.clear();
  forceGc();
  return result;
}

const rows = [];
for (const count of BAR_COUNTS) {
  rows.push(measureScenario(count, Number.POSITIVE_INFINITY));
  rows.push(measureScenario(count, MAX_SERIES_FOOTPRINT_CELLS));
}

console.log(`Source: tests/fixtures/binance-btcusdt-2026-11-10-1m.json (${CELLS_PER_BAR} cells/bar, cap=${MAX_SERIES_FOOTPRINT_CELLS})`);
console.log("| Bars | Mode | Heap Delta (MB) | KB/Bar | Retained Cells | Evicted Bars |");
console.log("| ---: | --- | ---: | ---: | ---: | ---: |");
for (const r of rows) {
  console.log(
    `| ${r.barCount} | ${r.mode} | ${r.heapMb.toFixed(2)} | ${r.kbPerBar.toFixed(2)} | ${r.retainedCells} | ${r.evictedBars} |`,
  );
}
