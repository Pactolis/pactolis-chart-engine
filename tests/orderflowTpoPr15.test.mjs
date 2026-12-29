import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

globalThis.$state ??= (value) => value;
import {
  calculateTpoDevelopingLevels,
  calculateTpoProfile,
  classifyTpoValueMigration,
  computeNakedTpoLevels,
  computeTpo80PercentRuleStats,
} from "../dist/core/analysis/tpoProfile.js";
import {
  TPO_EXTENDED_MARKER_COLORS,
  paintNakedTpoLevels,
  paintTpoDevelopingLevels,
} from "../dist/core/render/overlay/tpoMarkerPaint.js";
import {
  FootprintRenderer,
  computeAbsorptionCells,
  computeStackedImbalanceZones,
  computeUnfinishedAuction,
} from "../dist/core/render/footprintRenderer.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { View } from "../dist/core/engine/view.js";
import { DEFAULT_TPO_MARKER_SETTINGS, settings } from "../dist/core/settings.js";
import { cvdIndicatorDefinition } from "../dist/features/indicators/builtins/cvd.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

const MIN = 60_000;
const HALF_HOUR = 30 * MIN;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const D0 = Date.UTC(2026, 10, 2);

function makeTpoBar(startTime, low, high, open = low, close = high) {
  return {
    startTime,
    open,
    high,
    low,
    close,
    volume: 10,
    delta: 0,
    count: 2,
    cells: new Map(),
    hasRef: true,
    cellRevision: 1,
  };
}

function makeCellsBar(startTime, low, high, cellEntries, opts = {}) {
  const cells = new Map();
  let volume = 0;
  let delta = 0;
  let count = 0;
  for (const entry of cellEntries) {
    const cell = {
      priceBin: entry.priceBin,
      buyVol: entry.buyVol,
      sellVol: entry.sellVol,
      count: entry.count ?? 2,
      buyCount: entry.buyCount ?? 1,
      sellCount: entry.sellCount ?? 1,
    };
    cells.set(cell.priceBin, cell);
    volume += cell.buyVol + cell.sellVol;
    delta += cell.buyVol - cell.sellVol;
    count += cell.count;
  }
  return {
    startTime,
    open: opts.open ?? low,
    high,
    low,
    close: opts.close ?? high,
    volume,
    delta,
    count,
    cells,
    hasRef: true,
    cellRevision: opts.cellRevision ?? 1,
    ...(opts.deltaBySize ? { deltaBySize: opts.deltaBySize } : {}),
  };
}

function makeRecordedCanvas(width = 640, height = 320) {
  const rects = [];
  let currentFill = "";
  const ctx = {
    canvas: { width, height },
    globalAlpha: 1,
    get fillStyle() { return currentFill; },
    set fillStyle(v) { currentFill = String(v); },
    save() {},
    restore() {},
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, color: currentFill }); },
  };
  return { ctx, rects };
}

function makeView({ left = 0, top = 0, width = 640, height = 320, colWidth = 60, offsetX = 0, priceTop = 170, pricePerPx = 0.5 } = {}) {
  const view = new View();
  view.area = { left, top, width, height };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  view.pixelRatio = 1;
  return view;
}

function makeSpySurface() {
  const quads = [];
  const sink = {
    rect(x, y, w, h, color) {
      quads.push({ x, y, w, h, r: color.r, g: color.g, b: color.b, a: color.a });
    },
  };
  const surface = {
    kind: "canvas2d",
    canvas: { width: 640, height: 320 },
    beginFrame() {
      quads.length = 0;
      return { quads: sink, flushQuads() {}, end() {} };
    },
    resize() {},
    requestCapture: async () => ({ data: new Uint8ClampedArray(0), width: 0, height: 0 }),
    onLost: () => () => {},
    dispose() {},
  };
  return { surface, quads };
}

function makeCvdCtx(series, overrides = {}, range = [0, series.length], instanceId = "cvd-pr15") {
  const indSettings = { ...cvdIndicatorDefinition.defaultSettings(), ...overrides };
  const view = makeView({ width: 1000, height: 120, colWidth: 10 });
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range,
    instance: {
      id: instanceId,
      type: "cvd",
      title: "CVD",
      visible: true,
      paneId: "pane-cvd",
      order: 0,
      settings: indSettings,
    },
    settings: indSettings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: MIN },
    requestRefresh() {},
  };
}

// --- TPO Developing POC/VA, Value Migration, Naked Levels, 80% Rule ---

test("calculateTpoDevelopingLevels matches incremental calculateTpoProfile prefixes", () => {
  const bars = [
    makeTpoBar(D0, 100, 103),
    makeTpoBar(D0 + HOUR, 100, 106),
    makeTpoBar(D0 + 2 * HOUR, 97, 101), // below refBin + interior overlap
    makeTpoBar(D0 + 3 * HOUR, 105, 112),
    makeTpoBar(D0 + 4 * HOUR, 102, 104), // splits existing run
  ];
  const dev = calculateTpoDevelopingLevels(bars, 1, 0.7);
  assert.equal(dev.length, bars.length);
  for (let i = 0; i < bars.length; i++) {
    const prefix = calculateTpoProfile(bars.slice(0, i + 1), 1, 0.7);
    assert.deepEqual(dev[i], {
      bracketIndex: i,
      startTime: bars[i].startTime,
      poc: prefix.poc,
      vah: prefix.vah,
      val: prefix.val,
    });
  }
  assert.deepEqual(calculateTpoDevelopingLevels([], 1), []);
  assert.deepEqual(calculateTpoDevelopingLevels(bars, 0), []);
});

test("classifyTpoValueMigration reports higher, lower, overlapping, gap, and pocShift", () => {
  const base = { poc: 100, val: 95, vah: 105 };
  assert.deepEqual(
    classifyTpoValueMigration(base, { poc: 112, val: 108, vah: 116 }),
    { relation: "higher", pocShift: 12, overlapRatio: 0, gap: true },
  );
  assert.deepEqual(
    classifyTpoValueMigration(base, { poc: 104, val: 100, vah: 110 }),
    { relation: "higher", pocShift: 4, overlapRatio: 0.5, gap: false },
  );
  assert.deepEqual(
    classifyTpoValueMigration(base, { poc: 88, val: 84, vah: 92 }),
    { relation: "lower", pocShift: -12, overlapRatio: 0, gap: true },
  );
  assert.deepEqual(
    classifyTpoValueMigration(base, { poc: 100, val: 97, vah: 103 }),
    { relation: "overlapping", pocShift: 0, overlapRatio: 0.6, gap: false },
  );
  assert.equal(classifyTpoValueMigration({ poc: null, val: null, vah: null }, base), null);
});

test("computeNakedTpoLevels extends single prints and poor extremes until touched", () => {
  const sessionBars = [
    makeTpoBar(D0, 100, 103),
    makeTpoBar(D0 + HOUR, 100, 106),
    makeTpoBar(D0 + 2 * HOUR, 105, 112),
    makeTpoBar(D0 + 3 * HOUR, 110, 112),
  ];
  const profile = calculateTpoProfile(sessionBars, 1, 0.7);
  const laterBars = [
    makeTpoBar(D0 + DAY, 105, 106),      // idx 4: misses all
    makeTpoBar(D0 + DAY + HOUR, 104.5, 106), // idx 5: quantizes low to 104 -> touches SP 104
    makeTpoBar(D0 + DAY + 2 * HOUR, 108, 115), // idx 6: touches SP 107-109 and poorHigh 112
  ];
  const allBars = [...sessionBars, ...laterBars];
  const naked = computeNakedTpoLevels([{ sessionStart: D0, lastIdx: 3, result: profile }], allBars, 1);

  const sp104 = naked.find((l) => l.kind === "single-print" && l.startPrice === 104);
  const sp107 = naked.find((l) => l.kind === "single-print" && l.startPrice === 107);
  const poorHigh = naked.find((l) => l.kind === "poor-high");
  const poorLow = naked.find((l) => l.kind === "poor-low");

  assert.equal(sp104?.mitigatedAtIdx, 5);
  assert.equal(sp104?.mitigatedAtTime, laterBars[1].startTime);
  assert.equal(sp107?.mitigatedAtIdx, 6);
  assert.equal(poorHigh?.mitigatedAtIdx, 6);
  assert.equal(poorLow?.mitigatedAtIdx, null);
  assert.equal(poorLow?.mitigatedAtTime, null);
});

test("computeTpo80PercentRuleStats computes descriptive rotation rate and medians", () => {
  const sessions = [
    { sessionStart: D0, val: 100, vah: 110, brackets: [] },
    // Triggered from above, rotates in 1 bracket (30m)
    {
      sessionStart: D0 + DAY,
      val: 100,
      vah: 110,
      brackets: [
        makeTpoBar(D0 + DAY, 106, 115, 115, 108),
        makeTpoBar(D0 + DAY + HALF_HOUR, 104, 108, 108, 105),
        makeTpoBar(D0 + DAY + HOUR, 99, 105, 105, 101),
      ],
    },
    // Triggered from below, rotates in 2 brackets (60m)
    {
      sessionStart: D0 + 2 * DAY,
      val: 100,
      vah: 110,
      brackets: [
        makeTpoBar(D0 + 2 * DAY, 95, 103, 95, 102),
        makeTpoBar(D0 + 2 * DAY + HALF_HOUR, 101, 107, 102, 106),
        makeTpoBar(D0 + 2 * DAY + HOUR, 105, 109, 106, 108),
        makeTpoBar(D0 + 2 * DAY + 3 * HALF_HOUR, 107, 112, 108, 111),
      ],
    },
    // Triggered from above, does not rotate
    {
      sessionStart: D0 + 3 * DAY,
      val: 100,
      vah: 110,
      brackets: [
        makeTpoBar(D0 + 3 * DAY, 106, 114, 114, 108),
        makeTpoBar(D0 + 3 * DAY + HALF_HOUR, 105, 109, 108, 107),
        makeTpoBar(D0 + 3 * DAY + HOUR, 106, 113, 107, 112),
      ],
    },
    // Only 1 close inside -> not triggered
    {
      sessionStart: D0 + 4 * DAY,
      val: 100,
      vah: 110,
      brackets: [
        makeTpoBar(D0 + 4 * DAY, 106, 114, 114, 108),
        makeTpoBar(D0 + 4 * DAY + HALF_HOUR, 107, 113, 108, 112),
      ],
    },
  ];
  const stats = computeTpo80PercentRuleStats(sessions);
  assert.equal(stats.sessionsEvaluated, 4);
  assert.equal(stats.triggeredCount, 3);
  assert.equal(stats.rotatedCount, 2);
  assert.equal(stats.rotationRate, 2 / 3);
  assert.equal(stats.medianRotationBrackets, 1.5);
  assert.equal(stats.medianRotationMs, 45 * MIN);

  const limited = computeTpo80PercentRuleStats(sessions, { lookbackSessions: 2 });
  assert.equal(limited.sessionsEvaluated, 2);
  assert.equal(limited.triggeredCount, 1);
  assert.equal(limited.rotatedCount, 0);
  assert.equal(limited.medianRotationBrackets, null);
});

test("paintTpoDevelopingLevels and paintNakedTpoLevels respect plot and mitigation bounds", () => {
  const { ctx, rects } = makeRecordedCanvas();
  const view = makeView({ left: 10, top: 10, width: 300, height: 200, colWidth: 20, priceTop: 120, pricePerPx: 0.2 });
  paintTpoDevelopingLevels(
    ctx,
    view,
    [
      { bracketIndex: 0, startTime: D0, poc: 105, vah: 108, val: 102 },
      { bracketIndex: 1, startTime: D0 + HOUR, poc: 106, vah: 109, val: 103 },
    ],
    1,
    20,
    120,
    10,
    210,
  );
  assert.ok(rects.some((r) => r.color === TPO_EXTENDED_MARKER_COLORS.developingPoc));
  assert.ok(rects.some((r) => r.color === TPO_EXTENDED_MARKER_COLORS.developingVaBand));
  for (const r of rects) {
    assert.ok(r.x >= 20 && r.x + r.w <= 120.01);
    assert.ok(r.y >= 10 && r.y + r.h <= 210.01);
  }

  rects.length = 0;
  paintNakedTpoLevels(
    ctx,
    view,
    [
      { kind: "single-print", sessionStart: D0, originLastIdx: 1, startPrice: 104, endPrice: 105, mitigatedAtIdx: 4, mitigatedAtTime: D0 + 4 * HOUR },
      { kind: "poor-high", sessionStart: D0, originLastIdx: 1, startPrice: 112, endPrice: 112, mitigatedAtIdx: null, mitigatedAtTime: null },
    ],
    1,
    250,
    10,
    210,
    (idx) => 20 + idx * 20,
  );
  const spRects = rects.filter((r) => r.color === TPO_EXTENDED_MARKER_COLORS.nakedSinglePrintFill);
  assert.equal(spRects.length, 1);
  assert.equal(spRects[0].x, 60);
  assert.equal(spRects[0].w, 40, "mitigated at idx 4 stops at xOfIndex(4) = 100");
  const poorRects = rects.filter((r) => r.color === TPO_EXTENDED_MARKER_COLORS.nakedPoor);
  assert.ok(poorRects.length > 0 && poorRects.every((r) => r.x + r.w <= 250.01));
});

// --- Footprint Zone Extension, Unfinished Auction, Absorption ---

test("computeStackedImbalanceZones detects buy/sell stacks, breaks on gaps, and tracks mitigation", () => {
  const buyStackBar = makeCellsBar(D0, 100, 140, [
    { priceBin: 100, buyVol: 0, sellVol: 10 },
    { priceBin: 110, buyVol: 100, sellVol: 1 },
    { priceBin: 120, buyVol: 100, sellVol: 1 },
    { priceBin: 130, buyVol: 100, sellVol: 1 },
  ]);
  const gapBar = makeCellsBar(D0 + MIN, 150, 190, [
    { priceBin: 150, buyVol: 100, sellVol: 1 },
    { priceBin: 170, buyVol: 100, sellVol: 1 }, // gap at 160 breaks stack
    { priceBin: 180, buyVol: 100, sellVol: 1 },
  ]);
  const touchBar = makeCellsBar(D0 + 2 * MIN, 135, 160, [
    { priceBin: 140, buyVol: 10, sellVol: 10 },
  ]);
  const sellStackBar = makeCellsBar(D0 + 3 * MIN, 100, 150, [
    { priceBin: 140, buyVol: 10, sellVol: 0 },
    { priceBin: 130, buyVol: 1, sellVol: 100 },
    { priceBin: 120, buyVol: 1, sellVol: 100 },
    { priceBin: 110, buyVol: 1, sellVol: 100 },
  ]);

  const zones = computeStackedImbalanceZones([buyStackBar, gapBar, touchBar, sellStackBar], 10);
  assert.equal(zones.length, 2);
  assert.deepEqual(zones[0], {
    side: "buy",
    originIndex: 0,
    startTime: D0,
    startPrice: 110,
    endPrice: 140,
    runLength: 3,
    mitigatedAtIndex: 2,
    mitigatedAtTime: D0 + 2 * MIN,
  });
  assert.deepEqual(zones[1], {
    side: "sell",
    originIndex: 3,
    startTime: D0 + 3 * MIN,
    startPrice: 110,
    endPrice: 140,
    runLength: 3,
    mitigatedAtIndex: null,
    mitigatedAtTime: null,
  });
});

test("computeUnfinishedAuction flags two-sided extremes and respects minVolume", () => {
  const bar = makeCellsBar(D0, 100, 130, [
    { priceBin: 100, buyVol: 5, sellVol: 5 },  // unfinished low (10)
    { priceBin: 110, buyVol: 10, sellVol: 10 },
    { priceBin: 120, buyVol: 3, sellVol: 4 },  // unfinished high (7)
  ]);
  const all = computeUnfinishedAuction(bar, 10);
  assert.deepEqual(all.low, { priceBin: 100, buyVol: 5, sellVol: 5, totalVol: 10 });
  assert.deepEqual(all.high, { priceBin: 120, buyVol: 3, sellVol: 4, totalVol: 7 });

  const filtered = computeUnfinishedAuction(bar, 10, { minVolume: 10 });
  assert.ok(filtered.low !== null);
  assert.equal(filtered.high, null);

  const finished = makeCellsBar(D0, 100, 120, [
    { priceBin: 100, buyVol: 0, sellVol: 10 },
    { priceBin: 120, buyVol: 10, sellVol: 0 },
  ]);
  assert.deepEqual(computeUnfinishedAuction(finished, 10), { high: null, low: null });
  assert.deepEqual(computeUnfinishedAuction(bar, 0), { high: null, low: null });
});

test("computeAbsorptionCells detects high-volume opposite-close proxy cells", () => {
  const buyAbsorbedBar = makeCellsBar(
    D0,
    100,
    130,
    [
      { priceBin: 100, buyVol: 5, sellVol: 5 },
      { priceBin: 110, buyVol: 5, sellVol: 5 },
      { priceBin: 120, buyVol: 60, sellVol: 10 },
    ],
    { open: 110, close: 105 },
  );
  assert.deepEqual(computeAbsorptionCells(buyAbsorbedBar, 10), [
    { priceBin: 120, kind: "buy-absorbed", totalVol: 70, delta: 50, barMeanVol: 30 },
  ]);

  const sellAbsorbedBar = makeCellsBar(
    D0,
    100,
    130,
    [
      { priceBin: 100, buyVol: 10, sellVol: 60 },
      { priceBin: 110, buyVol: 5, sellVol: 5 },
      { priceBin: 120, buyVol: 5, sellVol: 5 },
    ],
    { open: 110, close: 115 },
  );
  assert.deepEqual(computeAbsorptionCells(sellAbsorbedBar, 10), [
    { priceBin: 100, kind: "sell-absorbed", totalVol: 70, delta: -50, barMeanVol: 30 },
  ]);

  const alignedCloseBar = makeCellsBar(
    D0,
    100,
    130,
    [
      { priceBin: 100, buyVol: 5, sellVol: 5 },
      { priceBin: 110, buyVol: 5, sellVol: 5 },
      { priceBin: 120, buyVol: 60, sellVol: 10 },
    ],
    { open: 110, close: 125 },
  );
  assert.deepEqual(computeAbsorptionCells(alignedCloseBar, 10), []);
});

test("FootprintRenderer keeps new overlays opt-in and clips emitted quads to plot bounds", () => {
  const prevGrid = settings.grid;
  settings.grid = false;
  try {
    const series = new FootprintSeries({ intervalMs: MIN, priceStep: 10 });
    series.loadBars([
      makeCellsBar(D0, 100, 140, [
        { priceBin: 100, buyVol: 5, sellVol: 10 },
        { priceBin: 110, buyVol: 100, sellVol: 1 },
        { priceBin: 120, buyVol: 100, sellVol: 1 },
        { priceBin: 130, buyVol: 250, sellVol: 1 },
      ], { open: 130, close: 105 }),
      makeCellsBar(D0 + MIN, 145, 160, [
        { priceBin: 150, buyVol: 10, sellVol: 10 },
      ], { open: 150, close: 155 }),
    ]);
    const view = makeView({ left: 0, top: 0, width: 400, height: 240, colWidth: 80, priceTop: 170, pricePerPx: 0.5 });
    const baseCfg = { ...settings, chartType: "footprint", candles: false, heat: false, poc: false, stackedImbalance: false, cellNumbers: false };
    const { surface, quads } = makeSpySurface();
    const renderer = new FootprintRenderer(surface);

    renderer.setChartConfig(baseCfg);
    renderer.render(view, series);
    assert.equal(quads.length, 0, "default-off overlays emit zero quads");

    for (const flag of ["stackedImbalanceZones", "unfinishedAuction", "absorptionFrames"]) {
      renderer.setChartConfig({ ...baseCfg, [flag]: true });
      renderer.render(view, series);
      assert.ok(quads.length > 0, `${flag} emits quads when enabled`);
      for (const q of quads) {
        assert.ok(q.x >= view.area.left - 0.01 && q.x + q.w <= view.area.left + view.area.width + 0.01);
        assert.ok(q.y >= view.area.top - 0.01 && q.y + q.h <= view.area.top + view.area.height + 0.01);
      }
    }
  } finally {
    settings.grid = prevGrid;
  }
});

// --- CVD Apex $1M+ & Apex - Retail Cohort Presets ---

test("CVD apex and apex-minus-retail compute exact sums and match incremental updates", () => {
  const b0 = [1, 2, 0, 0, 0, 10, 20, 30, 100, 50];   // retail=3, apex=150, spread=147
  const b1 = [-4, 1, 0, 0, 0, 0, 0, 0, -20, 70];    // retail=-3, apex=50, spread=53
  const b2 = [10, 5, 0, 0, 0, 0, 0, 0, 40, -10];    // retail=15, apex=30, spread=15
  const series = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  series.loadBars([
    makeTpoBar(D0, 100, 101),
    makeCellsBar(D0 + MIN, 100, 101, [], { deltaBySize: b0 }),
    makeCellsBar(D0 + 2 * MIN, 100, 101, [], { deltaBySize: b1 }),
  ]);

  const missingSeries = new FootprintSeries({ intervalMs: MIN, priceStep: 1 });
  missingSeries.loadBars([makeTpoBar(D0, 100, 101), makeTpoBar(D0 + MIN, 100, 101)]);
  for (const mode of ["apex", "apex-minus-retail"]) {
    const missing = cvdIndicatorDefinition.prepareData(makeCvdCtx(missingSeries, { bucketMode: mode }, [0, 2], `cvd-missing-${mode}`));
    assert.equal(missing.status, "no-data");
    assert.equal(missing.meta?.sizeBucketAvailability, "unavailable");
    assert.ok(missing.meta.series[0].points.every((p) => p.value === null));
  }

  const apex = cvdIndicatorDefinition.prepareData(makeCvdCtx(series, { bucketMode: "apex" }, [0, 3], "cvd-apex-1"));
  assert.equal(apex.status, "ok");
  assert.equal(apex.meta?.sizeBucketAvailability, "partial");
  assert.deepEqual(apex.meta.series[0].points.map((p) => p.value), [null, 150, 200]);

  const spread = cvdIndicatorDefinition.prepareData(makeCvdCtx(series, { bucketMode: "apex-minus-retail" }, [0, 3], "cvd-spread-1"));
  assert.equal(spread.status, "ok");
  assert.equal(spread.meta?.sizeBucketAvailability, "partial");
  assert.deepEqual(spread.meta.series[0].points.map((p) => p.value), [null, 147, 200]);

  // Tail update parity
  const b1Updated = [-4, 1, 0, 0, 0, 0, 0, 0, -20, 80]; // apex=60, spread=63
  series.upsertBar(makeCellsBar(D0 + 2 * MIN, 100, 101, [], { deltaBySize: b1Updated }));
  const spreadTail = cvdIndicatorDefinition.prepareData(makeCvdCtx(series, { bucketMode: "apex-minus-retail" }, [0, 3], "cvd-spread-1"));
  assert.deepEqual(spreadTail.meta.series[0].points.map((p) => p.value), [null, 147, 210]);

  // Append bar parity against fresh rebuild
  series.upsertBar(makeCellsBar(D0 + 3 * MIN, 100, 101, [], { deltaBySize: b2 }));
  const spreadAppend = cvdIndicatorDefinition.prepareData(makeCvdCtx(series, { bucketMode: "apex-minus-retail" }, [0, 4], "cvd-spread-1"));
  const spreadFresh = cvdIndicatorDefinition.prepareData(makeCvdCtx(series, { bucketMode: "apex-minus-retail" }, [0, 4], "cvd-spread-fresh"));
  assert.deepEqual(
    spreadAppend.meta.series[0].points.map((p) => p.value),
    spreadFresh.meta.series[0].points.map((p) => p.value),
  );
  assert.deepEqual(spreadAppend.meta.series[0].points.map((p) => p.value), [null, 147, 210, 225]);
});

// --- Rework Regressions: quantized zone boundary, public exports, runtime/worker forwarding ---

test("computeStackedImbalanceZones uses quantized bin intersection at the upper zone boundary", () => {
  const buyStackBar = makeCellsBar(D0, 100, 140, [
    { priceBin: 100, buyVol: 0, sellVol: 10 },
    { priceBin: 110, buyVol: 100, sellVol: 1 },
    { priceBin: 120, buyVol: 100, sellVol: 1 },
    { priceBin: 130, buyVol: 100, sellVol: 1 },
  ]);
  // low === 140 sits on the next bin above topBin=130, so it must NOT mitigate the zone.
  const exactEdgeBar = makeCellsBar(D0 + MIN, 140, 160, [
    { priceBin: 140, buyVol: 10, sellVol: 10 },
  ]);
  const unmitigated = computeStackedImbalanceZones([buyStackBar, exactEdgeBar], 10);
  assert.equal(unmitigated.length, 1);
  assert.equal(unmitigated[0].startPrice, 110);
  assert.equal(unmitigated[0].endPrice, 140);
  assert.equal(unmitigated[0].mitigatedAtIndex, null);
  assert.equal(unmitigated[0].mitigatedAtTime, null);

  // low === 139.9 quantizes to bin 130 (<= topBin 130), so it mitigates the zone.
  const insideTopBinBar = makeCellsBar(D0 + 2 * MIN, 139.9, 160, [
    { priceBin: 130, buyVol: 10, sellVol: 10 },
  ]);
  const mitigated = computeStackedImbalanceZones([buyStackBar, exactEdgeBar, insideTopBinBar], 10);
  assert.equal(mitigated.length, 1);
  assert.equal(mitigated[0].mitigatedAtIndex, 2);
  assert.equal(mitigated[0].mitigatedAtTime, D0 + 2 * MIN);
});

test("v0.22.0 public APIs are exported in package.json and removed from internal-modules.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const internal = new Set(JSON.parse(readFileSync(new URL("../scripts/internal-modules.json", import.meta.url), "utf8")));
  for (const subpath of [
    "./core/analysis/tpoProfile",
    "./core/render/footprintRenderer",
    "./core/render/overlay/tpoMarkerPaint",
  ]) {
    assert.ok(subpath in pkg.exports, `${subpath} must be in package.json exports`);
    assert.equal(internal.has(subpath.slice(2)), false, `${subpath} must not be in scripts/internal-modules.json`);
  }
  const [major, minor, patch] = pkg.version.split(".").map(Number);
  assert.ok(
    major > 0 || minor > 22 || (minor === 22 && patch >= 0),
    `expected package version >= 0.22.0, got ${pkg.version}`,
  );
  assert.equal("stackedImbalanceZones" in settings, false);
  assert.equal("unfinishedAuction" in settings, false);
  assert.equal("absorptionFrames" in settings, false);
  assert.equal(Object.keys(DEFAULT_TPO_MARKER_SETTINGS).length, 7);
});

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(msg) { for (const fn of listenersB) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
  };
  const portB = {
    postMessage(msg) { for (const fn of listenersA) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
  };
  return { portA, portB };
}

function makeWorkerCanvas(width = 640, height = 360) {
  let currentFill = "";
  const ctx = {
    canvas: null,
    font: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    get fillStyle() { return currentFill; },
    set fillStyle(v) { currentFill = String(v); },
    strokeStyle: "",
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save() {}, restore() {}, setTransform() {}, clearRect() {}, rect() {}, clip() {},
    beginPath() {}, moveTo() {}, lineTo() {}, setLineDash() {}, stroke() {}, fill() {},
    fillRect() {}, strokeRect() {}, fillText() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = {
    width,
    height,
    ownerDocument: { createElement: () => makeWorkerCanvas(width, height) },
    getContext: () => ctx,
  };
  ctx.canvas = canvas;
  return canvas;
}

test("ChartRuntime and ChartWorkerPanelRuntime forward opt-in footprint overlay flags", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const bar = makeCellsBar(D0, 100, 140, [
    { priceBin: 100, buyVol: 5, sellVol: 10 },
    { priceBin: 110, buyVol: 100, sellVol: 1 },
    { priceBin: 120, buyVol: 100, sellVol: 1 },
    { priceBin: 130, buyVol: 250, sellVol: 1 },
  ], { open: 130, close: 105 });

  const mounted = await mountRuntimeForTest(t, {
    market,
    priceStep: 10,
    bars: [bar],
    panelState: {
      market,
      timeframe: "1m",
      chartType: "footprint",
      stackedImbalanceZones: true,
      unfinishedAuction: true,
      absorptionFrames: true,
    },
  });
  const cfg = mounted.runtime.chartViewConfig();
  assert.equal(cfg.stackedImbalanceZones, true);
  assert.equal(cfg.unfinishedAuction, true);
  assert.equal(cfg.absorptionFrames, true);

  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const workerRuntime = new ChartWorkerPanelRuntime({
    panelId: "wp-pr15-flags",
    marketId: market,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeWorkerCanvas(640, 360),
  });
  workerRuntime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId: "wp-pr15-flags", marketId: market });
  bridge.attachPorts({ mainPort: mainPorts.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  try {
    await workerRuntime.waitUntilReady();
    const initialCfg = workerRuntime.chartViewConfig();
    assert.equal(initialCfg.stackedImbalanceZones, undefined);
    assert.equal(initialCfg.unfinishedAuction, undefined);
    assert.equal(initialCfg.absorptionFrames, undefined);

    bridge.sendStateUpdate({
      chartType: "footprint",
      stackedImbalanceZones: true,
      unfinishedAuction: true,
      absorptionFrames: true,
    });
    await new Promise((r) => setTimeout(r, 0));
    const enabledCfg = workerRuntime.chartViewConfig();
    assert.equal(enabledCfg.stackedImbalanceZones, true);
    assert.equal(enabledCfg.unfinishedAuction, true);
    assert.equal(enabledCfg.absorptionFrames, true);

    bridge.sendStateUpdate({
      stackedImbalanceZones: false,
      unfinishedAuction: false,
      absorptionFrames: false,
    });
    await new Promise((r) => setTimeout(r, 0));
    const disabledCfg = workerRuntime.chartViewConfig();
    assert.equal(disabledCfg.stackedImbalanceZones, undefined);
    assert.equal(disabledCfg.unfinishedAuction, undefined);
    assert.equal(disabledCfg.absorptionFrames, undefined);
  } finally {
    workerRuntime.dispose();
    bridge.dispose();
  }
});
