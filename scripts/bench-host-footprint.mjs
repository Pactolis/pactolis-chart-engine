// CE#804: what one part of host footprint cells costs on a chart that already holds its candles.
//
//   npm run build && node scripts/bench-host-footprint.mjs [bars] [cellsPerBar] [parts] [runs]
//
// "reload" is the only way a host had before: hand the whole history over again with the cells
// known so far. "part" is `applyHostFootprintCells`. Both end with the same cells on the chart.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { setHostFootprintSupport } from "../dist/core/syncAllowlist.js";

const [BARS, CELLS, PARTS, RUNS] = [4_000, 40, 40, 15].map((fallback, i) => Number(process.argv[2 + i]) || fallback);
const MARKET = "BINANCE_FUTURES:ondousdt";
const M = 60_000;
const start = Date.UTC(2026, 10, 1);

const cellsOf = (k) => Array.from({ length: CELLS }, (_, p) => ({
  priceBin: 100 + ((k * 7) % 50) + p, buyVol: 1 + ((k + p) % 9), sellVol: 1 + ((k * 3 + p) % 7), count: 4, buyCount: 2, sellCount: 2,
}));
const candle = (k, cells = new Map()) => {
  const low = 100 + ((k * 7) % 50);
  return {
    startTime: start + k * M, open: low + 1, high: low + CELLS, low, close: low + 2, volume: 100, delta: 5, count: 40,
    cells, hasRef: true, completeness: "complete", sources: ["history"],
  };
};
const order = Array.from({ length: BARS }, (_, i) => BARS - 1 - i); // newest first
const size = Math.ceil(BARS / PARTS);
const parts = Array.from({ length: PARTS }, (_, i) => order.slice(i * size, (i + 1) * size)).filter((part) => part.length > 0);

function pipelineWithCandles() {
  const pipeline = new ChartDataPipeline({
    market: MARKET, intervalMs: M, priceStep: 1,
    services: { subscribeToTrades: () => () => {}, fetchPriceStep: async () => 1, fetchPricePrecision: async () => 1, triggerAutoSync() {} },
  });
  pipeline.series.loadBars(order.map((k) => candle(k)));
  return pipeline;
}

function measure(route) {
  const samples = [];
  let signature = 0;
  for (let run = 0; run < RUNS + 3; run++) {
    const pipeline = pipelineWithCandles();
    const known = new Map();
    for (const part of parts) {
      const supplied = part.map((k) => ({ startTime: start + k * M, cells: cellsOf(k) }));
      const began = performance.now();
      if (route === "part") {
        pipeline.applyHostFootprintCells({ market: MARKET, intervalMs: M, priceStep: 1, bars: supplied });
      } else {
        for (const [i, k] of part.entries()) known.set(k, new Map(supplied[i].cells.map((cell) => [cell.priceBin, cell])));
        pipeline.series.loadBars(order.map((k) => candle(k, known.get(k))));
      }
      if (run >= 3) samples.push(performance.now() - began); // the first three runs warm the code up
    }
    signature = pipeline.series.listReadonly().reduce((sum, bar) => sum + [...bar.cells.values()].reduce((s, c) => s + c.buyVol * c.priceBin, 0), 0);
    pipeline.dispose();
  }
  samples.sort((a, b) => a - b);
  const at = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))].toFixed(3);
  return { signature, row: { route, "p50 ms": at(0.5), "p95 ms": at(0.95), "max ms": at(1), parts: samples.length } };
}

setHostFootprintSupport(MARKET, false);
const reload = measure("reload");
setHostFootprintSupport(MARKET, true);
const part = measure("part");
assert.equal(part.signature, reload.signature, "both routes show the same cells");
console.log(`Node ${process.version}, ${BARS} bars x ${CELLS} cells, ${parts.length} parts of ${size} bars, ${RUNS} runs`);
console.table([reload.row, part.row]);
