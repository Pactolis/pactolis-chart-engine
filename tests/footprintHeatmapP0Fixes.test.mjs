import { test } from "node:test";
import assert from "node:assert/strict";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { projectCanonicalHeatmapTailBar } from "../dist/features/orderbook/heatmapModel.js";
import { HeatmapPixelPeaks } from "../dist/features/orderbook/heatmapPixelPeaks.js";
import { HeatmapResidentScene } from "../dist/features/orderbook/heatmapResidentScene.js";

test("projectCanonicalHeatmapTailBar aligns floating-point bucket boundaries with +1e-12 tolerance", () => {
  // 0.3 / 0.1 === 2.9999999999999996 in IEEE-754 float64; without +1e-12 it floors to 0.2.
  const bar = {
    t: 60_000,
    sources: ["venue-a"],
    cells: [[0.3, [[0, 100, 50]]]],
  };
  const projected = projectCanonicalHeatmapTailBar(bar, {
    source: "aggregated",
    bucketStep: 0.1,
  });
  assert.deepEqual(projected.cells, [[0.3, 100, 50]]);
});

test("HeatmapPixelPeaks handles negative column coordinates without negative modulo indexing", () => {
  const peaks = new HeatmapPixelPeaks();
  const emitted = [];
  peaks.begin(0, 4, 8, (px, pyStart, pyEnd, value) => {
    emitted.push([px, pyStart, pyEnd, value]);
  });
  peaks.add(-5, -2, 1, 3, 42);
  peaks.finish();
  assert.deepEqual(emitted, [
    [-5, 1, 3, 42],
    [-4, 1, 3, 42],
    [-3, 1, 3, 42],
  ]);
});

test("HeatmapResidentScene coalesces consecutive Infinity tail changes in place", () => {
  const scene = new HeatmapResidentScene({
    dataKey: "test",
    bars: new Map(),
    shown: { floor: 0, ceiling: 0, threshold: 0, opacity: 1 },
    autoScale: { cache: null },
    isReplayActive: () => false,
    subBarTimesFor: () => undefined,
    paletteSpecFor: () => "classic",
  });
  for (let i = 0; i < 40; i++) {
    scene.noteTail(1_000 + (i === 10 ? -500 : i * 60_000));
  }
  assert.equal(scene.changeLog.length, 1);
  assert.equal(scene.changeLog[0].from, 500);
  assert.equal(scene.changeLog[0].to, Number.POSITIVE_INFINITY);
  assert.equal(scene.changeLog[0].revision, 40);
});

test("FootprintSeries.cellsRevision advances on load, upsert, host sync, host trade, and clear", () => {
  const intervalMs = 60_000;
  const t0 = Date.UTC(2026, 11, 20, 10, 0);
  const makeBar = (startTime, vol = 10) => ({
    startTime,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: vol,
    delta: 0,
    count: 1,
    cells: new Map([[100, { priceBin: 100, buyVol: vol / 2, sellVol: vol / 2, count: 1 }]]),
    hasRef: true,
  });

  const series = new FootprintSeries({ intervalMs, priceStep: 1 });
  const r0 = series.cellsRevision;

  series.loadBars([makeBar(t0)]);
  const r1 = series.cellsRevision;
  assert.ok(r1 > r0, "loadBars advances cellsRevision");

  series.upsertBars([makeBar(t0 + intervalMs)]);
  const r2 = series.cellsRevision;
  assert.ok(r2 > r1, "upsertBars advances cellsRevision");

  const hostCells = new Map([
    [t0, { cells: new Map([[100, { priceBin: 100, buyVol: 7, sellVol: 3, count: 2 }]]), through: null }],
  ]);
  series.setHostCells(hostCells);
  const r3 = series.cellsRevision;
  assert.ok(r3 > r2, "setHostCells/syncHostCells advances cellsRevision");

  const liveCell = { priceBin: 100, buyVol: 8, sellVol: 3, count: 3 };
  series.noteHostTrade(t0, liveCell, false);
  const r4 = series.cellsRevision;
  assert.ok(r4 > r3, "noteHostTrade advances cellsRevision");

  series.clear();
  const r5 = series.cellsRevision;
  assert.ok(r5 > r4, "clear advances cellsRevision");
});
