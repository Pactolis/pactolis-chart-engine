import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.$state = (value) => value;

const { FootprintRenderer, computeBarImbalances } = await import("../dist/core/render/footprintRenderer.js");
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { neighbourBin } = await import("../dist/core/priceStep.js");
const {
  DEFAULT_IMBALANCE_MIN_SHARE,
  DEFAULT_IMBALANCE_RATIO,
  resolveImbalanceMinShare,
  resolveImbalanceRatio,
  settings,
} = await import("../dist/core/settings.js");
const { ChartWorkerPanelRuntime } = await import("../dist/features/chart/worker/chartWorkerRuntime.js");
const { WorkerChartHostBridge } = await import("../dist/features/chart/worker/workerRuntimeAdapter.js");

const T0 = Date.UTC(2024, 0, 1);
const IMB_BUY_CSS = "rgba(64, 242, 153, 0.95)";

function makeSpySurface() {
  const quads = [];
  const sink = {
    rect(x, y, w, h, color) {
      quads.push({ x, y, w, h, r: color.r, g: color.g, b: color.b, a: color.a });
    },
  };
  const surface = {
    kind: "canvas2d",
    canvas: { width: 240, height: 240 },
    beginFrame() {
      quads.length = 0;
      return {
        quads: sink,
        flushQuads() {},
        end() {},
      };
    },
    resize() {},
    requestCapture: async () => ({ data: new Uint8ClampedArray(0), width: 0, height: 0 }),
    onLost: () => () => {},
    dispose() {},
  };
  return { surface, quads };
}

function makeSeriesFromCells(cellEntries, { priceStep = 10, low = 100, high = 160 } = {}) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep });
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
  series.loadBars([{
    startTime: T0,
    open: low,
    high,
    low,
    close: high,
    volume,
    delta,
    count,
    cells,
    hasRef: true,
    cellRevision: 1,
  }]);
  return series;
}

function makeView({ top = 0, height = 240, priceTop = 170, pricePerPx = 0.5 } = {}) {
  const view = new View();
  view.area = { left: 0, top, width: 400, height };
  view.colWidth = 80;
  view.offsetX = 20;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  view.pixelRatio = 1;
  return view;
}

function makeConfig(overrides = {}) {
  return {
    ...settings,
    chartType: "footprint",
    candles: false,
    heat: false,
    poc: false,
    stackedImbalance: true,
    cellNumbers: false,
    ...overrides,
  };
}

function withNoGrid(fn) {
  const prevGrid = settings.grid;
  settings.grid = false;
  try {
    return fn();
  } finally {
    settings.grid = prevGrid;
  }
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(data) {
      for (const fn of [...listenersB]) fn({ data });
    },
    addEventListener(_type, fn) {
      listenersA.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersA.delete(fn);
    },
    start() {},
    close() {},
  };
  const portB = {
    postMessage(data) {
      for (const fn of [...listenersA]) fn({ data });
    },
    addEventListener(_type, fn) {
      listenersB.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersB.delete(fn);
    },
    start() {},
    close() {},
  };
  return { portA, portB };
}

function makeRecordedCanvas(width, height, fillRects) {
  const ctx = {
    canvas: null,
    fillStyle: "",
    strokeStyle: "",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    setTransform() {},
    clearRect() {},
    fillRect(x, y, w, h) {
      fillRects.push({ x, y, w, h, fillStyle: this.fillStyle });
    },
    strokeRect() {},
    fillText() {},
    strokeText() {},
    measureText() {
      return { width: 8 };
    },
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    closePath() {},
    setLineDash() {},
    drawImage() {},
  };
  const canvas = {
    width,
    height,
    ownerDocument: null,
    getContext(kind) {
      return kind === "2d" ? ctx : null;
    },
  };
  ctx.canvas = canvas;
  return canvas;
}

test("#473: default imbalanceRatio is 3 and default imbalanceMinShare is 0.05", () => {
  assert.equal(DEFAULT_IMBALANCE_RATIO, 3);
  assert.equal(DEFAULT_IMBALANCE_MIN_SHARE, 0.05);
  assert.equal(settings.imbalanceRatio, 3);
  assert.equal(settings.imbalanceMinShare, 0.05);

  assert.equal(resolveImbalanceRatio(2), 2);
  assert.equal(resolveImbalanceRatio(3), 3);
  assert.equal(resolveImbalanceRatio(4), 4);
  assert.equal(resolveImbalanceRatio(5), 3);
  assert.equal(resolveImbalanceRatio("2"), 3);
  assert.equal(resolveImbalanceRatio(undefined), 3);

  assert.equal(resolveImbalanceMinShare(0), 0);
  assert.equal(resolveImbalanceMinShare(1), 1);
  assert.equal(resolveImbalanceMinShare(0.05), 0.05);
  assert.equal(resolveImbalanceMinShare(-0.2), 0);
  assert.equal(resolveImbalanceMinShare(1.5), 1);
  assert.equal(resolveImbalanceMinShare(Number.NaN), 0.05);
  assert.equal(resolveImbalanceMinShare(Number.POSITIVE_INFINITY), 0.05);
  assert.equal(resolveImbalanceMinShare("0.1"), 0.05);
  assert.equal(resolveImbalanceMinShare(undefined), 0.05);
});

test("#473: computeBarImbalances enforces minShare on empty neighbors and exact 2/3/4 ratio boundaries", () => {
  // Single-lot thin-edge cells with missing/zero diagonal neighbor (< 5% of bar volume):
  // total = 98 + 1 + 1 = 100 -> 5% = 5.
  const thinSeries = makeSeriesFromCells([
    { priceBin: 100, buyVol: 0, sellVol: 1 },
    { priceBin: 110, buyVol: 49, sellVol: 49 },
    { priceBin: 120, buyVol: 1, sellVol: 0 },
  ]);
  const thinRes = computeBarImbalances(thinSeries.at(0), 10);
  assert.equal(thinRes.sellImb[0], false, "1-lot bottom sell cell (< 5%) must not trigger against missing/below-threshold neighbor");
  assert.equal(thinRes.buyImb[2], false, "1-lot top buy cell (< 5%) must not trigger against missing neighbor");

  // Empty neighbor with >= 5% of bar volume:
  // total = 90 + 5 + 5 = 100 -> 5% = 5.
  const validEdgeSeries = makeSeriesFromCells([
    { priceBin: 100, buyVol: 0, sellVol: 5 },
    { priceBin: 110, buyVol: 45, sellVol: 45 },
    { priceBin: 120, buyVol: 5, sellVol: 0 },
  ]);
  const validEdgeRes = computeBarImbalances(validEdgeSeries.at(0), 10);
  assert.equal(validEdgeRes.sellImb[0], false, "cell 100 has above=110 with buyVol=45, 5 < 3*45");
  assert.equal(validEdgeRes.buyImb[2], false, "cell 120 has below=110 with sellVol=45, 5 < 3*45");

  const emptyNeighborSeries = makeSeriesFromCells([
    { priceBin: 100, buyVol: 0, sellVol: 10 },
    { priceBin: 120, buyVol: 90, sellVol: 0 },
  ]);
  const emptyNeighborRes = computeBarImbalances(emptyNeighborSeries.at(0), 10);
  assert.equal(emptyNeighborRes.sellImb[0], true, "sell cell >= 5% with empty upper neighbor must trigger");
  assert.equal(emptyNeighborRes.buyImb[1], true, "buy cell >= 5% with empty lower neighbor must trigger");

  // Exact ratio boundary checks for both buy and sell sides (at 3x):
  // total = 10 + 30 + 30 + 10 = 80 -> 5% = 4.
  const exactBoundarySeries = makeSeriesFromCells([
    { priceBin: 100, buyVol: 0, sellVol: 10 },
    { priceBin: 110, buyVol: 30, sellVol: 30 },
    { priceBin: 120, buyVol: 10, sellVol: 0 },
  ]);
  const r2 = computeBarImbalances(exactBoundarySeries.at(0), 10, 2, 0.05);
  assert.equal(r2.buyImb[1], true);
  assert.equal(r2.sellImb[1], true);

  const r3 = computeBarImbalances(exactBoundarySeries.at(0), 10, 3, 0.05);
  assert.equal(r3.buyImb[1], true, "30 >= 3 * 10");
  assert.equal(r3.sellImb[1], true, "30 >= 3 * 10");

  const r4 = computeBarImbalances(exactBoundarySeries.at(0), 10, 4, 0.05);
  assert.equal(r4.buyImb[1], false, "30 < 4 * 10");
  assert.equal(r4.sellImb[1], false, "30 < 4 * 10");
});

test("#473: thin-edge 3-cell stack (< 5% of bar volume) is suppressed while genuine 3-cell stack (>= 5%) is drawn", () => {
  withNoGrid(() => {
    // Total bar volume = 200 + 1 + 1 + 1 = 203 -> 5% threshold = 10.15.
    // Cells at 110, 120, 130 each have buyVol=1 (< 10.15) with 0 sellVol below -> thin-edge false positive.
    const thinSeries = makeSeriesFromCells([
      { priceBin: 100, buyVol: 200, sellVol: 0 },
      { priceBin: 110, buyVol: 1, sellVol: 0 },
      { priceBin: 120, buyVol: 1, sellVol: 0 },
      { priceBin: 130, buyVol: 1, sellVol: 0 },
    ]);

    const { surface: thinSurface, quads: thinQuads } = makeSpySurface();
    const thinRenderer = new FootprintRenderer(thinSurface);
    thinRenderer.setChartConfig(makeConfig());
    const view = makeView();
    thinRenderer.render(view, thinSeries);
    assert.equal(thinQuads.length, 0, "1-lot thin-edge stack (< 5% bar volume) must not draw strips");

    // Genuine stack: total bar volume = 10 + 100 + 100 + 100 = 310 -> 5% = 15.5.
    // Cells at 110, 120, 130 have buyVol=100 (>= 15.5) and empty/zero diagonal sellVol -> must draw.
    const genuineSeries = makeSeriesFromCells([
      { priceBin: 100, buyVol: 10, sellVol: 0 },
      { priceBin: 110, buyVol: 100, sellVol: 0 },
      { priceBin: 120, buyVol: 100, sellVol: 0 },
      { priceBin: 130, buyVol: 100, sellVol: 0 },
    ]);

    const { surface: genSurface, quads: genQuads } = makeSpySurface();
    const genRenderer = new FootprintRenderer(genSurface);
    genRenderer.setChartConfig(makeConfig());
    genRenderer.render(view, genuineSeries);
    assert.equal(genQuads.length, 3, "genuine >= 5% stacked cells with empty diagonal neighbor must draw");
  });
});

test("#473: imbalanceRatio 2 / 3 / 4 boundaries and WeakMap cache invalidation without cellRevision change", () => {
  withNoGrid(() => {
    // Ratio 2.5x stack: 100 sell at 100 vs 250 buy at 110; 100 sell at 110 vs 250 buy at 120; 100 sell at 120 vs 250 buy at 130.
    // Total volume = 100 + 350 + 350 + 250 = 1050 -> 5% = 52.5 (250 >= 52.5).
    const ratio25Series = makeSeriesFromCells([
      { priceBin: 100, buyVol: 0, sellVol: 100 },
      { priceBin: 110, buyVol: 250, sellVol: 100 },
      { priceBin: 120, buyVol: 250, sellVol: 100 },
      { priceBin: 130, buyVol: 250, sellVol: 0 },
    ]);
    const { surface, quads } = makeSpySurface();
    const renderer = new FootprintRenderer(surface);
    const view = makeView();

    renderer.setChartConfig(makeConfig({ imbalanceRatio: 2, imbalanceMinShare: 0.05 }));
    renderer.render(view, ratio25Series);
    assert.equal(quads.length, 3, "2.5x stack must draw when imbalanceRatio is 2");

    // Same FootprintBar instance & same cellRevision: changing imbalanceRatio must invalidate WeakMap cache.
    renderer.setChartConfig(makeConfig({ imbalanceRatio: 3, imbalanceMinShare: 0.05 }));
    renderer.render(view, ratio25Series);
    assert.equal(quads.length, 0, "2.5x stack must NOT draw after switching imbalanceRatio to 3");

    // Changing imbalanceMinShare on a bar with zero opposite diagonal neighbors (without changing
    // cellRevision) must also invalidate the WeakMap cache.
    // Total = 10 + 100 + 100 + 100 = 310 -> 100 / 310 ~= 32.3%.
    const emptyOppSeries = makeSeriesFromCells([
      { priceBin: 100, buyVol: 10, sellVol: 0 },
      { priceBin: 110, buyVol: 100, sellVol: 0 },
      { priceBin: 120, buyVol: 100, sellVol: 0 },
      { priceBin: 130, buyVol: 100, sellVol: 0 },
    ]);
    renderer.setChartConfig(makeConfig({ imbalanceRatio: 2, imbalanceMinShare: 0.4 }));
    renderer.render(view, emptyOppSeries);
    assert.equal(quads.length, 0, "32.3% empty-neighbor stack must NOT draw when imbalanceMinShare is 0.40");

    renderer.setChartConfig(makeConfig({ imbalanceRatio: 2, imbalanceMinShare: 0.2 }));
    renderer.render(view, emptyOppSeries);
    assert.equal(quads.length, 3, "32.3% empty-neighbor stack must draw when imbalanceMinShare is lowered to 0.20");

    // Ratio 3.5x stack: draws at ratio 3, does NOT draw at ratio 4.
    const ratio35Series = makeSeriesFromCells([
      { priceBin: 100, buyVol: 0, sellVol: 100 },
      { priceBin: 110, buyVol: 350, sellVol: 100 },
      { priceBin: 120, buyVol: 350, sellVol: 100 },
      { priceBin: 130, buyVol: 350, sellVol: 0 },
    ]);
    renderer.setChartConfig(makeConfig({ imbalanceRatio: 3, imbalanceMinShare: 0.05 }));
    renderer.render(view, ratio35Series);
    assert.equal(quads.length, 3, "3.5x stack must draw when imbalanceRatio is 3");

    renderer.setChartConfig(makeConfig({ imbalanceRatio: 4, imbalanceMinShare: 0.05 }));
    renderer.render(view, ratio35Series);
    assert.equal(quads.length, 0, "3.5x stack must NOT draw when imbalanceRatio is 4");

    // Ratio 4.0x exact boundary: draws at ratio 4.
    const ratio40Series = makeSeriesFromCells([
      { priceBin: 100, buyVol: 0, sellVol: 100 },
      { priceBin: 110, buyVol: 400, sellVol: 100 },
      { priceBin: 120, buyVol: 400, sellVol: 100 },
      { priceBin: 130, buyVol: 400, sellVol: 0 },
    ]);
    renderer.setChartConfig(makeConfig({ imbalanceRatio: 4, imbalanceMinShare: 0.05 }));
    renderer.render(view, ratio40Series);
    assert.equal(quads.length, 3, "exact 4.0x stack must draw when imbalanceRatio is 4");
  });
});

test("#473: worker config forwarding (imbalanceRatio & imbalanceMinShare) matches main-thread renderer", async () => {
  const prevGrid = settings.grid;
  settings.grid = false;
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const fillRects = [];

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "worker-imb-473",
    marketId: "BINANCE_FUTURES:btcusdt",
    timeframe: "1m",
    intervalMs: 60_000,
    priceStep: 10,
    pricePrecision: 1,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas(640, 360, fillRects),
  });
  runtime.attachPorts({
    mainPort: mainPorts.portB,
    historyPort: historyPorts.portB,
  });

  const bridge = new WorkerChartHostBridge({
    panelId: "worker-imb-473",
    marketId: "BINANCE_FUTURES:btcusdt",
  });
  bridge.attachPorts({ mainPort: mainPorts.portA });

  try {
    bridge.sendInit(
      [
        { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
        { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
        { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
      ],
      { width: 640, height: 360, dpr: 1 },
      { backendPreference: "canvas2d" },
    );
    await runtime.waitUntilReady();

    historyPorts.portA.postMessage({
      channel: "history",
      kind: "history:chunk",
      panelId: "worker-imb-473",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: {
        timeframe: "1m",
        hasMore: false,
        chunkIndex: 0,
        bars: [
          {
            time: T0,
            open: 100,
            high: 140,
            low: 100,
            close: 135,
            volume: 1050,
            delta: 450,
            count: 8,
            cells: [
              [100, 0, 100],
              [110, 250, 100],
              [120, 250, 100],
              [130, 250, 0],
            ],
          },
          {
            time: T0 + 60_000,
            open: 100,
            high: 140,
            low: 100,
            close: 135,
            volume: 310,
            delta: 310,
            count: 4,
            cells: [
              [100, 10, 0],
              [110, 100, 0],
              [120, 100, 0],
              [130, 100, 0],
            ],
          },
        ],
      },
    });

    const countWorkerBuyImbStrips = () =>
      fillRects.filter((r) => r.fillStyle === IMB_BUY_CSS && r.w === 2).length;

    bridge.sendStateUpdate({
      chartType: "footprint",
      candles: false,
      heat: false,
      cellNumbers: false,
      poc: false,
      stackedImbalance: true,
      imbalanceRatio: 2,
      imbalanceMinShare: 0.05,
    });
    await new Promise((r) => setTimeout(r, 0));
    fillRects.length = 0;
    assert.equal(runtime.renderNow(), true);
    assert.equal(countWorkerBuyImbStrips(), 6, "worker must draw 6 buy imbalance strips across both bars at imbalanceRatio=2");

    bridge.sendStateUpdate({ imbalanceRatio: 3 });
    await new Promise((r) => setTimeout(r, 0));
    fillRects.length = 0;
    assert.equal(runtime.renderNow(), true);
    assert.equal(countWorkerBuyImbStrips(), 3, "worker must drop 2.5x bar and keep 3 empty-neighbor strips at imbalanceRatio=3");

    bridge.sendStateUpdate({ imbalanceMinShare: 0.4 });
    await new Promise((r) => setTimeout(r, 0));
    fillRects.length = 0;
    assert.equal(runtime.renderNow(), true);
    assert.equal(countWorkerBuyImbStrips(), 0, "worker must draw 0 strips after updating imbalanceMinShare=0.40");

    bridge.sendStateUpdate({ imbalanceMinShare: 0.2 });
    await new Promise((r) => setTimeout(r, 0));
    fillRects.length = 0;
    assert.equal(runtime.renderNow(), true);
    assert.equal(countWorkerBuyImbStrips(), 3, "worker must restore 3 empty-neighbor strips after lowering imbalanceMinShare=0.20");
  } finally {
    settings.grid = prevGrid;
    runtime.dispose();
    bridge.dispose();
  }
});

function countConsecutiveStackedRuns(cells, flags, step, minRun = 3) {
  let stacked = 0;
  let run = 0;
  for (let k = 0; k < flags.length; k++) {
    if (!flags[k]) {
      if (run >= minRun) stacked++;
      run = 0;
      continue;
    }
    if (run > 0 && cells[k].priceBin !== neighbourBin(cells[k - 1].priceBin, step, 1)) {
      if (run >= minRun) stacked++;
      run = 0;
    }
    run++;
  }
  if (run >= minRun) stacked++;
  return stacked;
}

function measureFixtureBars(bars, priceStep, ratio, minShare) {
  let imbalances = 0;
  let stacked = 0;
  for (const bar of bars) {
    const series = makeSeriesFromCells(bar.cells, { priceStep, low: bar.l, high: bar.h });
    const fpBar = series.at(0);
    const res = computeBarImbalances(fpBar, priceStep, ratio, minShare);
    for (let i = 0; i < res.cells.length; i++) {
      if (res.buyImb[i]) imbalances++;
      if (res.sellImb[i]) imbalances++;
    }
    stacked += countConsecutiveStackedRuns(res.cells, res.buyImb, priceStep);
    stacked += countConsecutiveStackedRuns(res.cells, res.sellImb, priceStep);
  }
  return { imbalances, stacked };
}

test("#473 Rule A Test A: real BTC 15m and 1h bars preserve >= 50% of main stacked strips without collapsing", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"),
  );
  const step = fixture.priceStep;
  const m15Main = measureFixtureBars(fixture.bars15m, step, 3, 0);
  const m15Rework = measureFixtureBars(fixture.bars15m, step, 3, 0.05);
  const m1hMain = measureFixtureBars(fixture.bars1h, step, 3, 0);
  const m1hRework = measureFixtureBars(fixture.bars1h, step, 3, 0.05);

  console.log(
    `[ISSUE-473-MEASUREMENT] 15m bars=${fixture.bars15m.length} main_imbalances=${m15Main.imbalances} main_stacked=${m15Main.stacked} rework_imbalances=${m15Rework.imbalances} rework_stacked=${m15Rework.stacked}`,
  );
  console.log(
    `[ISSUE-473-MEASUREMENT] 1h bars=${fixture.bars1h.length} main_imbalances=${m1hMain.imbalances} main_stacked=${m1hMain.stacked} rework_imbalances=${m1hRework.imbalances} rework_stacked=${m1hRework.stacked}`,
  );

  assert.ok(m15Main.imbalances > 0 && m15Main.stacked > 0, "15m real BTC fixture must have non-zero main imbalances and stacked strips");
  assert.ok(m1hMain.imbalances > 0 && m1hMain.stacked > 0, "1h real BTC fixture must have non-zero main imbalances and stacked strips");
  assert.ok(m15Rework.stacked > 0, "15m Rule A stacked count must remain > 0");
  assert.ok(
    m15Rework.stacked >= Math.ceil(m15Main.stacked * 0.5),
    `15m Rule A stacked (${m15Rework.stacked}) must be >= 50% of main (${m15Main.stacked})`,
  );
  assert.ok(m1hRework.stacked > 0, "1h Rule A stacked count must remain > 0");
  assert.ok(
    m1hRework.stacked >= Math.ceil(m1hMain.stacked * 0.5),
    `1h Rule A stacked (${m1hRework.stacked}) must be >= 50% of main (${m1hMain.stacked})`,
  );
});

test("#473 Rule A Test B: zero/missing opposite cell with tiny trade (< 5% of bar total) produces no imbalance", () => {
  // Total = 2 + 498 + 498 + 2 = 1000 -> 5% threshold = 50.
  const series = makeSeriesFromCells([
    { priceBin: 100, buyVol: 0, sellVol: 2 },
    { priceBin: 110, buyVol: 0, sellVol: 498 },
    { priceBin: 120, buyVol: 498, sellVol: 0 },
    { priceBin: 130, buyVol: 2, sellVol: 0 },
  ]);
  const res = computeBarImbalances(series.at(0), 10, 3, 0.05);
  assert.equal(res.sellImb[0], false, "tiny sell trade (2 < 50) with aboveBuy === 0 must not trigger");
  assert.equal(res.buyImb[3], false, "tiny buy trade (2 < 50) with belowSell === 0 must not trigger");
});

test("#473 Rule A Test C: non-zero opposite cell uses ratio only even when cell volume < 5% of bar total (scale invariance)", () => {
  // Dense bar simulation: total = 910 + 4*(15+5) + 10 = 1000 -> 5% = 50.
  // Levels 210, 220, 230 each have buyVol = 15 (1.5% < 5% minShare!) against belowSell = 5 -> 15 >= 3 * 5 (true).
  // Level 190 has sellVol = 15 (1.5% < 5% minShare!) against aboveBuy = 5 -> 15 >= 3 * 5 (true).
  const denseSeries = makeSeriesFromCells(
    [
      { priceBin: 100, buyVol: 455, sellVol: 455 },
      { priceBin: 190, buyVol: 0, sellVol: 15 },
      { priceBin: 200, buyVol: 5, sellVol: 5 },
      { priceBin: 210, buyVol: 15, sellVol: 5 },
      { priceBin: 220, buyVol: 15, sellVol: 5 },
      { priceBin: 230, buyVol: 15, sellVol: 5 },
      { priceBin: 240, buyVol: 0, sellVol: 10 },
    ],
    { low: 100, high: 240 },
  );
  const res = computeBarImbalances(denseSeries.at(0), 10, 3, 0.05);
  assert.equal(res.sellImb[1], true, "sellVol=15 (1.5% < 5%) >= 3 * aboveBuy=5 must trigger under Rule A");
  assert.equal(res.buyImb[3], true, "buyVol=15 (1.5% < 5%) >= 3 * belowSell=5 must trigger under Rule A");
  assert.equal(res.buyImb[4], true, "buyVol=15 (1.5% < 5%) >= 3 * belowSell=5 must trigger under Rule A");
  assert.equal(res.buyImb[5], true, "buyVol=15 (1.5% < 5%) >= 3 * belowSell=5 must trigger under Rule A");

  withNoGrid(() => {
    const { surface, quads } = makeSpySurface();
    const renderer = new FootprintRenderer(surface);
    renderer.setChartConfig(makeConfig({ imbalanceRatio: 3, imbalanceMinShare: 0.05 }));
    const view = makeView({ priceTop: 250, pricePerPx: 1 });
    renderer.render(view, denseSeries);
    assert.equal(quads.length, 3, "dense-bar 3-level stack (< 5% per cell, >= 3x non-zero opposite) must draw");
  });
});
