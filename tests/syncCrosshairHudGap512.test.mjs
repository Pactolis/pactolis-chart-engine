import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resolveChartDisplayOptions } from "../dist/core/model/chartDisplayOptions.js";
import { renderInteractionPass } from "../dist/core/render/overlay/interactionOverlayRenderer.js";
import { drawHud } from "../dist/core/render/overlay/hudRenderer.js";
import { ChartSyncController } from "../dist/features/chart/ChartSyncController.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { bucketEnd, DAY_MS, MONTH_TOKEN_MS } from "../dist/core/time.js";
import { syncCrosshairLineColor } from "../dist/core/ui/seriesPalette.js";

const MINUTE_MS = 60_000;
const FIFTEEN_MIN_MS = 15 * MINUTE_MS;

function makeBar(startTime, open, close = open + 1) {
  return {
    startTime,
    open,
    high: Math.max(open, close) + 2,
    low: Math.min(open, close) - 2,
    close,
    volume: 100,
    delta: close >= open ? 25 : -25,
    count: 10,
    cells: new Map(),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
  };
}

function makeCanvasCtx(width = 1200, height = 500) {
  const strokes = [];
  const texts = [];
  let currentPathPoints = [];
  return {
    canvas: { width, height },
    font: "",
    textAlign: "left",
    textBaseline: "top",
    fillStyle: "",
    strokeStyle: "",
    strokes,
    texts,
    clearRect() {},
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {
      currentPathPoints = [];
    },
    moveTo(x, y) {
      currentPathPoints.push({ op: "moveTo", x, y });
    },
    lineTo(x, y) {
      currentPathPoints.push({ op: "lineTo", x, y });
    },
    stroke() {
      strokes.push({ strokeStyle: this.strokeStyle, points: [...currentPathPoints] });
    },
    fillRect() {},
    strokeRect() {},
    roundRect() {},
    fill() {},
    fillText(text, x, y) {
      texts.push({ text: String(text), x, y, color: this.fillStyle });
    },
    measureText(text) {
      return { width: String(text).length * 7 };
    },
  };
}

function makeView(colWidth = 20) {
  const view = new View({ barSpacing: colWidth });
  view.area = { left: 0, top: 0, width: 1000, height: 400 };
  view.offsetX = 40;
  return view;
}

for (const [timeframe, intervalMs] of [["1m", MINUTE_MS], ["1h", 60 * MINUTE_MS], ["1d", DAY_MS], ["1M", MONTH_TOKEN_MS]]) {
  test(`#512: time and index round-trip across gaps and the last bucket on ${timeframe}`, () => {
    const first = Date.UTC(2025, 8, 1);
    const last = timeframe === "1M" ? Date.UTC(2026, 0, 1) : first + 4 * intervalMs;
    const end = bucketEnd(last, intervalMs);
    const series = new FootprintSeries({ intervalMs, priceStep: 1 });
    series.loadBars([makeBar(first, 100), makeBar(last, 110)]);
    for (const time of [first - intervalMs / 2, first, (first + last) / 2, last, last + 1, end - 1, end, end + intervalMs / 2]) {
      assert.ok(Math.abs(series.timeOfIndex(series.indexOfTime(time)) - time) <= 1, `time: ${time}`);
    }
    for (const index of [-0.5, 0, 0.5, 1, 1.5, 2, 2.5]) {
      assert.ok(Math.abs(series.indexOfTime(series.timeOfIndex(index)) - index) <= 1 / intervalMs, `index: ${index}`);
    }
    assert.equal(series.timeOfIndex(series.length), end);
  });
}

test("#512: a future monthly drawing point renders at the same x after save and reload", () => {
  const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  series.loadBars([makeBar(Date.UTC(2025, 11, 1), 100), makeBar(Date.UTC(2026, 0, 1), 110)]);
  const view = makeView();
  const index = 2.5;
  const point = { time: series.timeOfIndex(index), price: 100 };
  const market = "TEST:asset";
  const source = new DrawingManager(() => {});
  source.replace([{
    id: "future", type: "vertical", points: [point, point], market,
    color: "#fff", lineWidth: 1, visible: true, locked: true, showLabel: false,
  }]);
  const restored = new DrawingManager(() => {});
  restored.replace(JSON.parse(JSON.stringify(source.list())));

  const ctx = makeCanvasCtx();
  restored.render(ctx, view, { indexForTime: (time) => series.indexOfTime(time) }, undefined, undefined, market);
  assert.equal(ctx.strokes[0]?.points[0]?.x, view.xOfIndex(index) + view.colWidth / 2);
});

function renderSyncAndHud(view, series, syncTime, range = [0, series.length]) {
  const interactionCtx = makeCanvasCtx();
  const hudCtx = makeCanvasCtx();
  let hudText = null;
  const displayOptions = resolveChartDisplayOptions();
  const deps = {
    showNotional: false,
    displayOptions,
    getSyncCrosshairTime: () => syncTime,
    onHudText: (text) => { hudText = text; },
  };
  const host = {
    ...deps,
    ctx: interactionCtx,
    resetInteractionHitRects() {},
    setPriceScaleControlRects() {},
    pushIndicatorScaleControlRects() {},
    setTouchMenuButton() {},
  };
  const inactiveCrosshair = { x: 0, y: 0, visible: false };
  renderInteractionPass(host, view, series, inactiveCrosshair, range, ["crosshair"]);
  drawHud(hudCtx, view, series, inactiveCrosshair, range, deps);

  const syncStrokes = interactionCtx.strokes.filter((s) => s.strokeStyle === syncCrosshairLineColor);
  const ghostX = syncStrokes.length > 0 ? syncStrokes[0].points[0]?.x ?? null : null;
  const hasHoverMarker = hudCtx.texts.some((entry) => entry.text.startsWith("◆ "));
  return { ghostX, hudText, hasHoverMarker, hudTexts: hudCtx.texts };
}

function makeSyncController(series) {
  let state = {
    type: "chart",
    market: "BINANCE_FUTURES:btcusdt",
    timeframe: "1m",
    scaleMode: "linear",
    linkGroup: "red",
  };
  return new ChartSyncController({
    pipeline: { series },
    session: { invalidate: () => undefined },
    view: makeView(),
    timeViewport: { markUserViewportChange: () => undefined },
    isDisposed: () => false,
    getState: () => ({ ...state }),
    updateState: (next) => { state = { ...next }; },
    persistState: (next) => { state = { ...next }; },
    autoFit: () => undefined,
    applyExternalReplay: () => undefined,
    subscribeReplayState: () => () => undefined,
  });
}

test("gapped series maps ghost crosshair X and HUD OHLCV to exact source bar after multiple gaps", () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0);
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1, pricePrecision: 0 });
  series.loadBars([
    makeBar(t0, 100, 101),
    makeBar(t0 + MINUTE_MS, 200, 202),
    makeBar(t0 + 6 * MINUTE_MS, 300, 303),
    makeBar(t0 + 12 * MINUTE_MS, 400, 404),
    makeBar(t0 + 13 * MINUTE_MS, 500, 505),
  ]);
  const view = makeView(20);
  const syncTime = t0 + 12 * MINUTE_MS + 20_000;
  const expectedIdx = series.indexOfTime(syncTime);
  const expectedX = view.xOfIndex(expectedIdx) + view.colWidth / 2;

  const { ghostX, hudText, hasHoverMarker } = renderSyncAndHud(view, series, syncTime);

  assert.ok(Math.abs(expectedIdx - (3 + 1 / 3)) < 1e-9);
  assert.equal(ghostX, expectedX);
  assert.equal(hasHoverMarker, true);
  assert.ok(hudText?.includes("O 400 H 406 L 398 C 404"), `expected bar 3 OHLCV, got: ${hudText}`);
});

test("1M calendar month series spanning 28/29/30/31-day months maps last 31-day bar within [n-1, n)", () => {
  const feb2024 = Date.UTC(2024, 1, 1); // 29 days (leap)
  const apr2024 = Date.UTC(2024, 3, 1); // 30 days
  const feb2025 = Date.UTC(2025, 1, 1); // 28 days
  const jan2026 = Date.UTC(2026, 0, 1); // 31 days (last bar)

  const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1, pricePrecision: 0 });
  series.loadBars([
    makeBar(feb2024, 110, 115),
    makeBar(apr2024, 210, 215),
    makeBar(feb2025, 310, 315),
    makeBar(jan2026, 410, 415),
  ]);
  const view = makeView(24);

  const jan31 = Date.UTC(2026, 0, 31, 18, 0);
  const lastIdx = series.indexOfTime(jan31);
  assert.ok(lastIdx >= 3 && lastIdx < 4, `Jan 31 index must stay within [3, 4), got ${lastIdx}`);

  const lastRes = renderSyncAndHud(view, series, jan31);
  assert.equal(lastRes.ghostX, view.xOfIndex(lastIdx) + view.colWidth / 2);
  assert.equal(lastRes.hasHoverMarker, true);
  assert.ok(lastRes.hudText?.includes("O 410"), `expected Jan 2026 bar OHLCV, got: ${lastRes.hudText}`);

  const feb29Leap = Date.UTC(2024, 1, 29, 12, 0);
  const leapRes = renderSyncAndHud(view, series, feb29Leap);
  assert.equal(leapRes.ghostX, view.xOfIndex(series.indexOfTime(feb29Leap)) + view.colWidth / 2);
  assert.equal(leapRes.hasHoverMarker, true);
  assert.ok(leapRes.hudText?.includes("O 110"), `expected Feb 2024 leap bar OHLCV, got: ${leapRes.hudText}`);

  const feb1AfterLast = Date.UTC(2026, 1, 1, 0, 0);
  assert.equal(series.indexOfTime(feb1AfterLast), 4);
  const pastRes = renderSyncAndHud(view, series, feb1AfterLast);
  assert.equal(pastRes.hasHoverMarker, false);
});

test("syncTime inside a gap renders HUD with hovered = false and does not display neighbor bar OHLCV", () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0);
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1, pricePrecision: 0 });
  series.loadBars([
    makeBar(t0, 111, 112),
    makeBar(t0 + MINUTE_MS, 222, 223),
    makeBar(t0 + 5 * MINUTE_MS, 333, 334),
    makeBar(t0 + 15 * MINUTE_MS, 444, 445),
    makeBar(t0 + 16 * MINUTE_MS, 555, 556),
  ]);
  const view = makeView(20);

  // Inside gap [t0 + 2m, t0 + 5m); linear division would wrongly select bar index 3 (t0 + 15m, O 444).
  const inGap = renderSyncAndHud(view, series, t0 + 3 * MINUTE_MS);
  assert.equal(inGap.hasHoverMarker, false);
  assert.ok(inGap.hudText?.includes("O 555"), `expected fallback latest bar without hover, got: ${inGap.hudText}`);
  assert.equal(inGap.hudText?.includes("O 222"), false);
  assert.equal(inGap.hudText?.includes("O 333"), false);
  assert.equal(inGap.hudText?.includes("O 444"), false);

  // Exact barEnd boundary (t0 + 2m) belongs to the gap, not bar index 1.
  const atGapStart = renderSyncAndHud(view, series, t0 + 2 * MINUTE_MS);
  assert.equal(atGapStart.hasHoverMarker, false);
  assert.ok(atGapStart.hudText?.includes("O 555"));

  // Last millisecond inside bar index 1 (t0 + 2m - 1) still selects bar index 1.
  const insideBar1 = renderSyncAndHud(view, series, t0 + 2 * MINUTE_MS - 1);
  assert.equal(insideBar1.hasHoverMarker, true);
  assert.ok(insideBar1.hudText?.includes("O 222"));
});

test("linked cross-timeframe charts map 1m source timestamp into containing 15m target bar", () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0);
  const target15m = new FootprintSeries({ intervalMs: FIFTEEN_MIN_MS, priceStep: 1, pricePrecision: 0 });
  target15m.loadBars([
    makeBar(t0, 1000, 1010),
    makeBar(t0 + 15 * MINUTE_MS, 2000, 2010),
    makeBar(t0 + 45 * MINUTE_MS, 3000, 3010),
  ]);
  const view = makeView(20);
  const controller = makeSyncController(target15m);

  controller.showCrosshair(t0 + 7 * MINUTE_MS);
  const firstRes = renderSyncAndHud(view, target15m, controller.ghostCrosshairTime);
  assert.equal(firstRes.ghostX, view.xOfIndex(7 / 15) + view.colWidth / 2);
  assert.equal(firstRes.hasHoverMarker, true);
  assert.ok(firstRes.hudText?.includes("O 1000"));

  // 1m timestamp inside the 00:45 15m bar after a 15m gap.
  controller.showCrosshair(t0 + 48 * MINUTE_MS);
  const afterGapRes = renderSyncAndHud(view, target15m, controller.ghostCrosshairTime);
  assert.equal(afterGapRes.ghostX, view.xOfIndex(2 + 3 / 15) + view.colWidth / 2);
  assert.equal(afterGapRes.hasHoverMarker, true);
  assert.ok(afterGapRes.hudText?.includes("O 3000"));
});

test("contiguous gap-free series regression and ChartSyncController non-double-projection across backfill prepend", () => {
  const t0 = Date.UTC(2026, 0, 1, 0, 0);
  const contiguous = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1, pricePrecision: 0 });
  contiguous.loadBars([
    makeBar(t0, 100, 101),
    makeBar(t0 + MINUTE_MS, 200, 201),
    makeBar(t0 + 2 * MINUTE_MS, 300, 301),
    makeBar(t0 + 3 * MINUTE_MS, 400, 401),
    makeBar(t0 + 4 * MINUTE_MS, 500, 501),
  ]);
  const view = makeView(20);
  const midRes = renderSyncAndHud(view, contiguous, t0 + 2 * MINUTE_MS + 30_000);
  assert.equal(midRes.ghostX, view.xOfIndex(2.5) + view.colWidth / 2);
  assert.equal(midRes.hasHoverMarker, true);
  assert.ok(midRes.hudText?.includes("O 300"));

  // Non-double-projection and stability across backfill prepend.
  const target = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1, pricePrecision: 0 });
  target.loadBars([
    makeBar(t0 + 10 * MINUTE_MS, 200, 205),
    makeBar(t0 + 20 * MINUTE_MS, 300, 305),
  ]);
  const controller = makeSyncController(target);
  const rawTime = t0 + 20 * MINUTE_MS;
  controller.showCrosshair(rawTime);

  assert.equal(controller.ghostCrosshairTime, rawTime, "controller must return raw sync timestamp without pre-projection");
  assert.equal(controller.ghostCrosshairSourceTime, rawTime);

  // Prepend older backfill bars without re-invoking showCrosshair.
  target.upsertBars([
    makeBar(t0, 50, 55),
    makeBar(t0 + MINUTE_MS, 100, 105),
  ]);

  assert.equal(controller.ghostCrosshairTime, rawTime);
  const afterBackfill = renderSyncAndHud(view, target, controller.ghostCrosshairTime);
  assert.equal(afterBackfill.ghostX, view.xOfIndex(3) + view.colWidth / 2);
  assert.equal(afterBackfill.hasHoverMarker, true);
  assert.ok(afterBackfill.hudText?.includes("O 300"));
});
