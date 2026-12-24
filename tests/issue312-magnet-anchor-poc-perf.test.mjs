import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { settings } from "../dist/core/settings.js";
import { ChartMagnetController } from "../dist/features/chart/ChartMagnetController.js";

test("Issue #312: weak magnet binary search + POC WeakMap cache cuts indexOfTime & cell reads over 60 snaps, and invalidates on live cell updates", () => {
  const INTERVAL = 60_000;
  const T = 1_800_000_000_000;

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.priceTop = 52200;
  view.pricePerPx = 1;

  let cellVolReads = 0;
  const cells = new Map();
  for (let p = 50000; p < 52000; p++) {
    const isInitialPoc = p === 50500;
    const rawBuy = isInitialPoc ? 500 : 10;
    const rawSell = isInitialPoc ? 500 : 10;
    const cell = {
      priceBin: p,
      count: 10,
      buyCount: 5,
      sellCount: 5,
      _buyVol: rawBuy,
      _sellVol: rawSell,
      get buyVol() {
        cellVolReads++;
        return this._buyVol;
      },
      set buyVol(v) {
        this._buyVol = v;
      },
      get sellVol() {
        return this._sellVol;
      },
      set sellVol(v) {
        this._sellVol = v;
      },
    };
    cells.set(p, cell);
  }

  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  series.loadBars([
    {
      startTime: T,
      open: 50100,
      high: 52000,
      low: 50000,
      close: 51000,
      volume: 42000,
      delta: 0,
      count: 2000,
      cells,
      cellRevision: 1,
      hasRef: true,
    },
  ]);

  let indexOfTimeCalls = 0;
  const origIndexOfTime = series.indexOfTime.bind(series);
  series.indexOfTime = (t) => {
    indexOfTimeCalls++;
    return origIndexOfTime(t);
  };

  const manager = new DrawingManager(() => {});
  manager.setMarket("BTC");
  const drawings = [];
  for (let i = 0; i < 500; i++) {
    drawings.push({
      id: `d-${i}`,
      type: "trendline",
      points: [
        { time: T + (i + 10) * INTERVAL, price: 50200 + (i % 400) },
        { time: T + (i + 11) * INTERVAL, price: 50250 + (i % 400) },
      ],
      market: "BTC",
      visible: true,
    });
  }
  manager.replace(drawings);

  const host = new ChartMagnetController({
    view,
    pipeline: { series },
    state: { market: "BTC" },
    session: { invalidate: () => {} },
    setHookAttr: () => {},
    overlay: { getActiveVolumeProfileLevels: () => null },
    analysisContextForChart: () => ({ drawings: manager }),
    replayAsOfTime: () => undefined,
  });

  const prevMagnet = settings.magnet;
  const prevMode = settings.magnetMode;
  settings.magnet = true;
  settings.magnetMode = "weak";

  try {
    const barX = view.xOfIndex(0);
    const pocY = view.yOfPrice(50500.5);
    indexOfTimeCalls = 0;
    cellVolReads = 0;

    for (let i = 0; i < 60; i++) {
      const snapped = host.screenToDrawingPoint(barX, pocY + 1);
      assert.equal(snapped.price, 50500.5);
    }

    // Weak magnet must NOT call indexOfTime for 500*2*60 = 60,000 times
    assert.ok(indexOfTimeCalls <= 60, `Expected <= 60 indexOfTime calls, got ${indexOfTimeCalls}`);
    // POC WeakMap cache must read 2,000 cells only once across 60 snaps
    assert.equal(cellVolReads, 2000, `Expected 2000 cell reads (1x cache fill), got ${cellVolReads}`);

    // Live cell mutation bumps cellRevision -> POC cache invalidates and updates
    const liveBar = series.at(0);
    const newPocCell = cells.get(50800);
    newPocCell.buyVol = 5000;
    newPocCell.sellVol = 5000;
    liveBar.cellRevision = (liveBar.cellRevision ?? 0) + 1;

    const updatedSnap = host.screenToDrawingPoint(barX, view.yOfPrice(50800.5) + 1);
    assert.equal(updatedSnap.price, 50800.5, "POC must update after live cellRevision change");
    assert.equal(cellVolReads, 4000, "Cache should recompute once after cellRevision bump");
  } finally {
    settings.magnet = prevMagnet;
    settings.magnetMode = prevMode;
  }
});

test("Issue #312: tie-break priority order and strong-mode global search are preserved", () => {
  const INTERVAL = 60_000;
  const T = 1_800_000_000_000;

  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 600 };
  view.colWidth = 20;
  view.offsetX = 0;
  view.priceTop = 50300;
  view.pricePerPx = 1;

  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  series.loadBars([
    {
      startTime: T,
      open: 50100,
      high: 50150,
      low: 50050,
      close: 50100,
      volume: 100,
      delta: 0,
      count: 10,
      hasRef: true,
    },
  ]);

  const manager = new DrawingManager(() => {});
  manager.setMarket("BTC");
  manager.replace([
    {
      id: "far-anchor",
      type: "horizontal",
      points: [{ time: T + 100 * INTERVAL, price: 50250 }],
      market: "BTC",
      visible: true,
    },
    {
      id: "tie-anchor",
      type: "horizontal",
      points: [{ time: T, price: 50100 }],
      market: "BTC",
      visible: true,
    },
  ]);

  let lastSnapLabel = "";
  const host = new ChartMagnetController({
    view,
    pipeline: { series },
    state: { market: "BTC" },
    session: { invalidate: () => {} },
    setHookAttr: (_k, v) => {
      lastSnapLabel = v;
    },
    overlay: {
      getActiveVolumeProfileLevels: () => ({ poc: 50100, vah: 50150, val: 50050 }),
    },
    analysisContextForChart: () => ({ drawings: manager }),
    replayAsOfTime: () => undefined,
  });

  const prevMagnet = settings.magnet;
  const prevMode = settings.magnetMode;
  settings.magnet = true;
  settings.magnetMode = "weak";

  try {
    // At exact (T, 50100), ANCHOR, O, C, PPOC are all distance 0; ANCHOR must win
    const barX = view.xOfIndex(0) + view.colWidth / 2;
    host.screenToDrawingPoint(barX, view.yOfPrice(50100));
    assert.equal(lastSnapLabel, "ANCHOR");

    // Strong mode finds far-anchor even when pointer is far beyond 14px
    settings.magnetMode = "strong";
    const farX = view.xOfIndex(100) + view.colWidth / 2;
    const farSnap = host.screenToDrawingPoint(farX + 40, view.yOfPrice(50250) - 40);
    assert.equal(farSnap.price, 50250);
    assert.equal(farSnap.time, T + 100 * INTERVAL);
  } finally {
    settings.magnet = prevMagnet;
    settings.magnetMode = prevMode;
  }
});
