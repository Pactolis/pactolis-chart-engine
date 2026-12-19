import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartSyncController } from "../dist/features/chart/ChartSyncController.js";

// A linked chart in an inactive tab (auto-rotate, or any hidden tab) has no plot width.
// Fitting a peer's visible range there dropped the bar spacing to the zoom-out floor
// (width / 4000 once shown) and left the latest bar at the left edge with ~42 days of
// empty future on 15m. The range now waits until the chart has a plot again.

const STEP = 15 * 60_000;
const T0 = Date.UTC(2026, 11, 1);

function bar(startTime) {
  return {
    startTime, open: 100, high: 102, low: 98, close: 101, volume: 1, delta: 0, count: 1,
    cells: new Map(), hasRef: true, completeness: "complete", sources: ["history"],
  };
}

function setup() {
  const series = new FootprintSeries({ intervalMs: STEP, priceStep: 1, pricePrecision: 0 });
  series.loadBars(Array.from({ length: 2000 }, (_, i) => bar(T0 + i * STEP)));
  const view = new View({ barSpacing: 8 });
  view.area = { left: 0, top: 0, width: 0, height: 0 };
  let userChanges = 0;
  const sync = new ChartSyncController({
    pipeline: { series },
    session: { invalidate: () => undefined },
    view,
    timeViewport: { markUserViewportChange: () => { userChanges++; } },
    isDisposed: () => false,
    getState: () => ({ type: "chart", market: "BINANCE_FUTURES:spyusdt", timeframe: "15m", scaleMode: "linear", linkGroup: "blue" }),
    updateState: () => undefined,
    persistState: () => undefined,
    autoFit: () => undefined,
    applyExternalReplay: () => undefined,
    subscribeReplayState: () => () => undefined,
  });
  return { series, view, sync, userChanges: () => userChanges };
}

test("a linked range sent to a hidden chart is fitted once the chart has a plot", () => {
  const { series, view, sync, userChanges } = setup();
  const colWidthBefore = view.colWidth;
  // Peer shows the last 100 bars plus 10 bars of right padding.
  const range = { from: series.timeOfIndex(1900), to: series.timeOfIndex(2009) };
  sync.setVisibleTimeRange(range);
  assert.equal(view.colWidth, colWidthBefore, "no fit without a plot");
  assert.equal(userChanges(), 0);

  view.area = { left: 0, top: 0, width: 1090, height: 400 };
  sync.applyPendingVisibleTimeRange();
  assert.equal(userChanges(), 1, "the range is applied once");
  assert.ok(Math.abs(view.colWidth - 10) < 1e-9, `colWidth ${view.colWidth}`);
  assert.ok(Math.abs(view.xOfIndex(1900) - view.area.left) < 1e-6, "the peer's first bar is at the left edge");
  const latestX = view.xOfIndex(1999);
  assert.ok(latestX > view.area.width * 0.85 && latestX < view.area.width, `latest bar near the right edge, x=${latestX}`);
  const visible = sync.getVisibleTimeRange();
  assert.deepEqual(visible, { from: range.from, to: series.timeOfIndex(view.indexOfX(view.area.width)) });

  sync.applyPendingVisibleTimeRange();
  assert.equal(userChanges(), 1, "a consumed range is not applied again");
});

test("only the newest range waits while hidden, and a visible chart fits a range at once", () => {
  const { series, view, sync, userChanges } = setup();
  sync.setVisibleTimeRange({ from: series.timeOfIndex(100), to: series.timeOfIndex(300) });
  sync.setVisibleTimeRange({ from: series.timeOfIndex(1500), to: series.timeOfIndex(1600) });
  view.area = { left: 0, top: 0, width: 1000, height: 400 };
  sync.applyPendingVisibleTimeRange();
  assert.equal(userChanges(), 1);
  assert.ok(Math.abs(view.xOfIndex(1500)) < 1e-6, "the newer range wins");

  sync.setVisibleTimeRange({ from: series.timeOfIndex(1800), to: series.timeOfIndex(1900) });
  assert.equal(userChanges(), 2, "applied immediately with a plot");
  assert.ok(Math.abs(view.xOfIndex(1800)) < 1e-6);
});
