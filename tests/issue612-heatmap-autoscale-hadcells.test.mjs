import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import {
  configurePerformanceTelemetry,
  isPerformanceTelemetryEnabled,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MINUTE_MS = 60_000;
const MARKET = "BINANCE_FUTURES:solusdt";

async function withHeatmapSettings(settingsPatch, run) {
  let prevSource = null;
  try {
    prevSource = orderbookHeatmapSettingsSource();
  } catch {}
  let current = {
    mode: "single",
    unit: "usd",
    bucketStep: 25,
    opacity: 0.85,
    scaleMode: "auto",
    contrast: "medium",
    fixedCeiling: { usd: 10_000_000, btc: 100 },
    single: { usd: 1_000, btc: 0.01 },
    aggregated: { usd: 1_000, btc: 0.01 },
    ...settingsPatch,
  };
  const listeners = new Set();
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => current,
    onChange: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });
  const update = (next) => {
    current = { ...current, ...next };
    for (const cb of listeners) cb();
  };
  try {
    return await run(update);
  } finally {
    if (prevSource) configureOrderbookHeatmapSettingsSource(prevSource);
  }
}

function makeHarness(pxW = 1200, pxH = 600) {
  const noop = () => {};
  const offCtx = {
    fillStyle: "",
    canvas: { width: pxW, height: pxH },
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
  };
  return {
    canvas: {
      width: pxW,
      height: pxH,
      ownerDocument: {
        createElement: () => ({ width: 0, height: 0, getContext: () => offCtx }),
      },
    },
    fillStyle: "",
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    setTransform: noop,
    drawImage: noop,
    fillRect: noop,
  };
}

function makeSeries(barCount) {
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 25 });
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => ({
      startTime: i * MINUTE_MS,
      open: 50_000,
      high: 50_800,
      low: 49_800,
      close: 50_100,
      volume: 10,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
    })),
  );
  return series;
}

function makePopulatedBars(barCount, cellsPerBar = 28) {
  return Array.from({ length: barCount }, (_, i) => ({
    t: i * MINUTE_MS,
    cells: Array.from({ length: cellsPerBar }, (__, k) => [
      50_000 + k * 25,
      10_000 + ((i * 13 + k * 7) % 50) * 10_000,
      0,
    ]),
  }));
}

function makeView(barCount) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 1200, height: 600 };
  view.colWidth = 1200 / barCount;
  view.priceTop = 51_000;
  view.pricePerPx = 2;
  return view;
}

test("CE#612 auto-scale preserves hadCells from history when incremental live bar falls below threshold", async () => {
  await withHeatmapSettings({}, async (updateSettings) => {
    const barCount = 1_000;
    const cellsPerBar = 28;
    const series = makeSeries(barCount);
    const view = makeView(barCount);
    const ctx = makeHarness();

    let nowMs = barCount * MINUTE_MS;
    let replayActive = false;
    const prevTelemetryEnabled = isPerformanceTelemetryEnabled();
    configurePerformanceTelemetry({ enabled: true });
    resetPerformanceTelemetry();

    const overlay = new OrderbookHeatmapOverlay({
      invalidate: () => {},
      getMarket: () => MARKET,
      now: () => nowMs,
      isReplayActive: () => replayActive,
    });

    try {
      overlay.setRasterCacheDisabledForTest(true);
      overlay.setCellRasterDisabledForTest(true);
      overlay.ingestWorkerHeatmapChunk({
        resolution: "1m",
        bars: makePopulatedBars(barCount, cellsPerBar),
      });

      // 1. Initial settled draw builds sorted historical auto-scale cache.
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const d0 = overlay.getAutoScaleDiagnostics();
      assert.equal(d0.fullSortMisses, 1, "initial draw must populate sorted historical cache");
      assert.equal(d0.lastCellCount, barCount * cellsPerBar);
      const populatedCeiling = d0.visibleCeiling;
      assert.ok(populatedCeiling > 100_000, `expected populated auto ceiling > 100k, got ${populatedCeiling}`);

      // 2. Reduce live bar to 1 below-threshold cell (1 USD < 1,000 USD threshold).
      nowMs += 200;
      const beforeIncScanCells = snapshotPerformanceTelemetry().counters["chart.heatmap.scale.scan.cells"] ?? 0;
      overlay.ingestWorkerHeatmapTail({
        bars: [{ t: (barCount - 1) * MINUTE_MS, cells: [[50_000, 1, 0]] }],
      });
      overlay.draw(ctx, view, series, [0, barCount - 1]);

      const d1 = overlay.getAutoScaleDiagnostics();
      const afterIncScanCells = snapshotPerformanceTelemetry().counters["chart.heatmap.scale.scan.cells"] ?? 0;
      assert.equal(d1.incrementalLiveHits - d0.incrementalLiveHits, 1, "live update must take incremental path");
      assert.equal(d1.fullSortMisses, d0.fullSortMisses, "incremental live path must not trigger full sort");
      assert.equal(
        afterIncScanCells - beforeIncScanCells,
        0,
        "telemetry scanned cells must record liveCells (0), not historical cell count",
      );
      assert.equal(
        d1.lastCellCount,
        (barCount - 1) * cellsPerBar,
        "lastCellCount must include historical cells when live bar is below threshold",
      );
      assert.ok(d1.visibleCeiling > 100_000, "historical scale ceiling must remain intact");

      // 3. 8 static draws: 0 incremental scans, 0 full sorts, 8 frozen hits.
      for (let i = 0; i < 8; i++) {
        overlay.draw(ctx, view, series, [0, barCount - 1]);
      }
      const dStatic = overlay.getAutoScaleDiagnostics();
      const afterStaticScanCells = snapshotPerformanceTelemetry().counters["chart.heatmap.scale.scan.cells"] ?? 0;
      assert.equal(dStatic.incrementalLiveHits, d1.incrementalLiveHits, "static frames must not re-run incremental scan");
      assert.equal(dStatic.fullSortMisses, d1.fullSortMisses, "static frames must not re-run full sort");
      assert.equal(dStatic.frozenHits - d1.frozenHits, 8, "8 static frames must reuse frozen cache");
      assert.equal(afterStaticScanCells, afterIncScanCells, "8 static frames must scan 0 cells");

      // 4. 8 small horizontal pans (< 150ms total): 0 full sorts, 8 frozen reuses.
      for (let i = 0; i < 8; i++) {
        view.offsetX += 2;
        nowMs += 16;
        overlay.draw(ctx, view, series, [0, barCount - 1]);
      }
      const dPan = overlay.getAutoScaleDiagnostics();
      assert.equal(dPan.fullSortMisses, dStatic.fullSortMisses, "8 pan frames must run 0 full sorts");
      assert.equal(dPan.incrementalLiveHits, dStatic.incrementalLiveHits, "8 pan frames must run 0 incremental scans");
      assert.equal(dPan.frozenHits - dStatic.frozenHits, 8, "8 pan frames must record 8 frozen reuses");

      // 5. Truly empty view drops stale color scale and does not freeze empty range.
      view.priceTop = 90_000;
      overlay.draw(ctx, view, series, [0, barCount - 1]); // initial move draw
      nowMs += 300;
      overlay.draw(ctx, view, series, [0, barCount - 1]); // settled draw on empty band
      const dEmpty = overlay.getAutoScaleDiagnostics();
      assert.equal(dEmpty.fullSortMisses, dPan.fullSortMisses + 1, "settled empty view must re-scan");
      assert.equal(dEmpty.lastCellCount, 0, "truly empty view must report 0 cells");
      assert.ok(
        dEmpty.visibleCeiling < populatedCeiling,
        `empty view must drop stale ceiling (${dEmpty.visibleCeiling} < ${populatedCeiling})`,
      );

      // Returning quickly from truly empty view must not freeze the empty scale (hadCells === false).
      view.priceTop = 51_000;
      nowMs += 16;
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const dReturn = overlay.getAutoScaleDiagnostics();
      assert.equal(dReturn.fullSortMisses, dEmpty.fullSortMisses + 1, "hadCells=false must not freeze empty scale");
      assert.ok(dReturn.visibleCeiling > 100_000, "returning to populated band must restore populated ceiling");

      // 6. Live bar returning above threshold increases lastCellCount cleanly.
      // Clear viewport-motion settle window from the quick return above before sending a static live update.
      nowMs += 300;
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const dBeforeRecover = overlay.getAutoScaleDiagnostics();
      nowMs += 200;
      overlay.ingestWorkerHeatmapTail({
        bars: [{ t: (barCount - 1) * MINUTE_MS, cells: [[50_000, 900_000, 0]] }],
      });
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const dRecover = overlay.getAutoScaleDiagnostics();
      assert.equal(dRecover.incrementalLiveHits, dBeforeRecover.incrementalLiveHits + 1);
      assert.equal(dRecover.lastCellCount, (barCount - 1) * cellsPerBar + 1);

      // 7. Offscreen live bar retains hadCells across live tail updates.
      view.offsetX = 0;
      overlay.draw(ctx, view, series, [0, 800]);
      nowMs += 300;
      overlay.draw(ctx, view, series, [0, 800]);
      const dOff0 = overlay.getAutoScaleDiagnostics();
      assert.equal(dOff0.lastCellCount, 801 * cellsPerBar);
      nowMs += 200;
      overlay.ingestWorkerHeatmapTail({
        bars: [{ t: (barCount - 1) * MINUTE_MS, cells: [[50_000, 2, 0]] }],
      });
      overlay.draw(ctx, view, series, [0, 800]);
      const dOff1 = overlay.getAutoScaleDiagnostics();
      assert.equal(dOff1.incrementalLiveHits, dOff0.incrementalLiveHits + 1);
      assert.equal(dOff1.lastCellCount, 801 * cellsPerBar);
      overlay.draw(ctx, view, series, [0, 800]);
      const dOff2 = overlay.getAutoScaleDiagnostics();
      assert.equal(dOff2.frozenHits, dOff1.frozenHits + 1, "offscreen live bar must keep hadCells=true");

      // 8. Replay toggle uses quickselect and recovers live cache cleanly.
      replayActive = true;
      nowMs += 300;
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const dReplay = overlay.getAutoScaleDiagnostics();
      assert.ok(dReplay.quickselectMisses >= 1, "replay mode must use quickselect path");
      replayActive = false;
      nowMs += 300;
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const dPostReplay = overlay.getAutoScaleDiagnostics();
      assert.ok(dPostReplay.fullSortMisses >= dReplay.fullSortMisses + 1);

      // 9. Fixed positive-threshold / fixedCeiling mode bypasses auto-scale scan.
      const missesBeforeFixed = dPostReplay.fullSortMisses + dPostReplay.quickselectMisses;
      updateSettings({ scaleMode: "fixed", fixedCeiling: { usd: 5_000_000, btc: 50 } });
      overlay.draw(ctx, view, series, [0, barCount - 1]);
      const dFixed = overlay.getAutoScaleDiagnostics();
      assert.ok(dFixed.fixedBypassHits >= 1, "fixed scaleMode must bypass scan");
      assert.equal(dFixed.fullSortMisses + dFixed.quickselectMisses, missesBeforeFixed);
    } finally {
      overlay.dispose();
      resetPerformanceTelemetry();
      configurePerformanceTelemetry({ enabled: prevTelemetryEnabled });
    }
  });
});
