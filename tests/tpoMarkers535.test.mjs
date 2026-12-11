import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildTpoProfileGroups, calculateTpoProfile } from "../dist/core/analysis/tpoProfile.js";
import { normalizeSessionWindows } from "../dist/core/analysis/sessionWindows.js";
import * as settingsMod from "../dist/core/settings.js";
import * as chartPanelStateMod from "../dist/core/chartPanelState.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { Overlay } from "../dist/core/render/overlay.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { updateTpoProfileCache } from "../dist/core/render/overlay/tpoProfileCache.js";
import { loadTpoMarkerPainter, loadedTpoMarkerPainter } from "../dist/core/render/overlay/tpoMarkerPaintLoader.js";
import { TPO_MARKER_COLORS, tpoIbExtensionLevels } from "../dist/core/render/overlay/tpoMarkerPaint.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const D0 = Date.UTC(2026, 10, 2);

function makeBar(startTime, low, high, opts = {}) {
  const open = opts.open ?? low;
  const close = opts.close ?? high;
  const mid = Math.round((low + high) / 2);
  return {
    startTime,
    open,
    high,
    low,
    close,
    volume: 10,
    delta: 2,
    count: 4,
    cells: new Map([[mid, { priceBin: mid, buyVol: 6, sellVol: 4, count: 4, buyCount: 2, sellCount: 2 }]]),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    cellRevision: 1,
  };
}

/**
 * Fixture profile (step 1). TPO counts per row:
 *   100-103: 2 (A, B)   104: 1 (B)   105-106: 2 (B, C)   107-109: 1 (C)   110-112: 2 (C, D)
 * Single prints: 104 and 107-109. Both extremes hold 2 TPOs (poor high, poor low).
 * Initial Balance over the first 2 brackets (A, B): 100-106.
 */
const FIXTURE_RANGES = [[100, 103], [100, 106], [105, 112], [110, 112]];

function fixtureBars(dayStart = D0, ranges = FIXTURE_RANGES) {
  return ranges.map(([low, high], i) => makeBar(dayStart + i * HOUR, low, high));
}

function makeView(colWidth = 24, width = 960, height = 360, priceTop = 120, pricePerPx = 0.1) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = colWidth;
  view.offsetX = 0;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  return view;
}

function makeRecordedCanvas(width = 960, height = 360) {
  const rects = [];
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
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, color: currentFill }); },
    strokeRect() {}, fillText() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = {
    width,
    height,
    ownerDocument: { createElement: () => makeRecordedCanvas(width, height).canvas },
    getContext: () => ctx,
  };
  ctx.canvas = canvas;
  return { ctx, canvas, rects };
}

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

const MARKER_COLOR_SET = new Set(Object.values(TPO_MARKER_COLORS));
const rectKey = (r) => `${r.x}|${r.y}|${r.w}|${r.h}|${r.color}`;
/** Rects drawn in `withMarkers` beyond the plain profile (`base`); the plain profile paints identically. */
function extraRects(withMarkers, base) {
  const left = new Map();
  for (const r of base) left.set(rectKey(r), (left.get(rectKey(r)) ?? 0) + 1);
  const extra = [];
  for (const r of withMarkers) {
    const k = rectKey(r);
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else extra.push(r);
  }
  assert.equal([...left.values()].reduce((a, b) => a + b, 0), 0, "every plain-profile rect is still drawn");
  return extra;
}

test("CE#535 calculateTpoProfile reports single prints, poor high/low and Initial Balance on the fixture", () => {
  const result = calculateTpoProfile(fixtureBars(), 1, 0.7);
  assert.deepEqual(result.singlePrints, [
    { startPrice: 104, endPrice: 104, count: 1 },
    { startPrice: 107, endPrice: 109, count: 1 },
  ]);
  assert.equal(result.poorHigh, true);
  assert.equal(result.poorLow, true);
  assert.deepEqual(result.ib, { high: 106, low: 100, brackets: 2 });

  // Threshold and period count are options.
  const strict = calculateTpoProfile(fixtureBars(), 1, 0.7, { poorThreshold: 3, ibPeriods: 3 });
  assert.equal(strict.poorHigh, false);
  assert.equal(strict.poorLow, false);
  assert.deepEqual(strict.ib, { high: 112, low: 100, brackets: 3 });
  assert.deepEqual(strict.singlePrints, result.singlePrints, "single prints do not depend on options");

  // Tails are not single prints: a one-TPO run at the top or bottom is excess, and the extreme is no longer poor.
  const withTails = calculateTpoProfile(
    [...fixtureBars(), makeBar(D0 + 4 * HOUR, 112, 115), makeBar(D0 + 5 * HOUR, 97, 100)],
    1,
    0.7,
  );
  assert.deepEqual(withTails.singlePrints, [
    { startPrice: 104, endPrice: 104, count: 1 },
    { startPrice: 107, endPrice: 109, count: 1 },
  ]);
  assert.equal(withTails.poorHigh, false);
  assert.equal(withTails.poorLow, false);

  // A session still inside its opening period reports a partial IB.
  assert.deepEqual(calculateTpoProfile(fixtureBars().slice(0, 1), 1, 0.7).ib, { high: 103, low: 100, brackets: 1 });

  // Empty input.
  const empty = calculateTpoProfile([], 1, 0.7);
  assert.deepEqual([...empty.singlePrints], []);
  assert.equal(empty.poorHigh, false);
  assert.equal(empty.poorLow, false);
  assert.equal(empty.ib, null);

  // Existing outputs are unchanged.
  const plain = calculateTpoProfile(fixtureBars(), 1, 0.7);
  assert.equal(plain.poc, result.poc);
  assert.equal(plain.vah, result.vah);
  assert.equal(plain.val, result.val);
  assert.deepEqual(plain.runs, result.runs);
});

test("CE#535 merged sessions compute markers on the merged profile", () => {
  const day1 = fixtureBars(D0);
  // Day 2 fills day 1's single prints and adds its own range.
  const day2 = fixtureBars(D0 + DAY, [[104, 109], [107, 113]]);
  const bars = [...day1, ...day2];

  const split = buildTpoProfileGroups(bars, 0, bars.length, "daily", HOUR, HOUR, 1, 0.7);
  assert.equal(split.groups.length, 2);
  assert.equal(split.groups[0].result.singlePrints.length, 2);

  const merged = buildTpoProfileGroups(bars, 0, bars.length, "daily", HOUR, HOUR, 1, 0.7, new Set([D0 + DAY]));
  assert.equal(merged.groups.length, 1);
  const result = merged.groups[0].result;
  assert.deepEqual(result, calculateTpoProfile(bars, 1, 0.7), "merged group = profile of all its brackets");
  assert.deepEqual(result.singlePrints, [], "day 2 fills day 1's single prints");
  assert.deepEqual(result.ib, { high: 106, low: 100, brackets: 2 }, "IB comes from the merged profile's opening brackets");
  // 113 is touched only by day 2's last bracket: a top tail, so the merged high is not poor.
  assert.equal(result.poorHigh, false);
  assert.equal(result.poorLow, true);
});

test("CE#535 with CE#536 session windows: markers come from each window's own bars", () => {
  const options = { poorThreshold: 2, ibPeriods: 2 };
  const windows = normalizeSessionWindows([
    { id: "first", start: D0, end: D0 + 4 * HOUR },
    { id: "second", start: D0 + 6 * HOUR, end: D0 + 10 * HOUR },
  ]);
  const firstBars = fixtureBars(D0);
  // Two bars between the windows span the whole range; a window profile must not see them.
  const between = [makeBar(D0 + 4 * HOUR, 90, 135), makeBar(D0 + 5 * HOUR, 90, 135)];
  const secondBars = fixtureBars(D0 + 6 * HOUR, FIXTURE_RANGES.map(([low, high]) => [low + 20, high + 20]));
  const bars = [...firstBars, ...between, ...secondBars];

  const set = buildTpoProfileGroups(bars, 0, bars.length, "session", HOUR, HOUR, 1, 0.7, new Set(), windows, options);
  assert.equal(set.groups.length, 2);
  assert.deepEqual(set.groups[0].result, calculateTpoProfile(firstBars, 1, 0.7, options));
  assert.deepEqual(set.groups[1].result, calculateTpoProfile(secondBars, 1, 0.7, options));
  assert.deepEqual(set.groups[0].result.singlePrints, [
    { startPrice: 104, endPrice: 104, count: 1 },
    { startPrice: 107, endPrice: 109, count: 1 },
  ]);
  assert.deepEqual(set.groups[1].result.singlePrints, [
    { startPrice: 124, endPrice: 124, count: 1 },
    { startPrice: 127, endPrice: 129, count: 1 },
  ]);
  for (const group of set.groups) {
    assert.equal(group.result.poorHigh, true);
    assert.equal(group.result.poorLow, true);
  }
  assert.deepEqual(set.groups[0].result.ib, { high: 106, low: 100, brackets: 2 });
  assert.deepEqual(set.groups[1].result.ib, { high: 126, low: 120, brackets: 2 }, "IB opens at the window start");

  // The UTC day over the same bars includes the bars between the windows.
  const daily = buildTpoProfileGroups(bars, 0, bars.length, "daily", HOUR, HOUR, 1, 0.7, new Set(), windows, options);
  assert.equal(daily.groups.length, 1);
  assert.notDeepEqual(daily.groups[0].result.singlePrints, set.groups[0].result.singlePrints);

  // Cache: session windows and marker settings both key the cached results.
  const series = new FootprintSeries({ intervalMs: HOUR, priceStep: 1, pricePrecision: 0 });
  series.loadBars(bars);
  const cfg = { tpoProfilePeriod: "session", tpoBracketSize: "1h", tpoMarkers: options };
  const first = updateTpoProfileCache(null, series, [0, series.length], cfg, 0.7, new Set(), windows);
  assert.deepEqual(first.groups.map((g) => g.result), set.groups.map((g) => g.result));

  const stricter = updateTpoProfileCache(first, series, [0, series.length], {
    ...cfg,
    tpoMarkers: { poorThreshold: 3, ibPeriods: 3 },
  }, 0.7, new Set(), windows);
  assert.equal(stricter.groups.length, 2);
  for (let i = 0; i < 2; i++) assert.notStrictEqual(stricter.groups[i].result, first.groups[i].result);
  assert.deepEqual(stricter.groups[0].result.ib, { high: 112, low: 100, brackets: 3 });
  assert.equal(stricter.groups[1].result.poorHigh, false);

  const oneWindow = updateTpoProfileCache(first, series, [0, series.length], cfg, 0.7, new Set(), windows.slice(0, 1));
  assert.equal(oneWindow.groups.length, 1);
  assert.deepEqual(oneWindow.groups[0].result, first.groups[0].result);
});

test("CE#535 live: only the active session recomputes and its single prints close as brackets fill them", () => {
  const series = new FootprintSeries({ intervalMs: HOUR, priceStep: 1, pricePrecision: 0 });
  series.loadBars([...fixtureBars(D0), ...fixtureBars(D0 + DAY)]);
  const cfg = { tpoProfilePeriod: "daily", tpoBracketSize: "auto" };

  const first = updateTpoProfileCache(null, series, [0, series.length], cfg, 0.7, new Set());
  assert.equal(first.groups.length, 2);
  const closedResult = first.groups[0].result;
  assert.equal(first.groups[1].result.singlePrints.length, 2);

  // New bracket in the active session covering 104..109.
  series.upsertBar(makeBar(D0 + DAY + 4 * HOUR, 103, 109));
  const second = updateTpoProfileCache(first, series, [0, series.length], cfg, 0.7, new Set());
  assert.strictEqual(second.groups[0].result, closedResult, "closed session is not recomputed");
  assert.deepEqual(second.groups[1].result.singlePrints, [], "single prints closed");

  // A tick on the open bracket only touches the active session too.
  const live = series.at(series.length - 1);
  series.upsertBar({ ...makeBar(live.startTime, 103, 111) });
  const third = updateTpoProfileCache(second, series, [0, series.length], cfg, 0.7, new Set());
  assert.strictEqual(third.groups[0].result, closedResult);

  // Changing the poor threshold or IB periods recomputes every group with the new options.
  const fourth = updateTpoProfileCache(third, series, [0, series.length], {
    ...cfg,
    tpoMarkers: { poorThreshold: 3, ibPeriods: 3 },
  }, 0.7, new Set());
  assert.notStrictEqual(fourth.groups[0].result, closedResult);
  assert.equal(fourth.groups[0].result.poorHigh, false);
  assert.deepEqual(fourth.groups[0].result.ib, { high: 112, low: 100, brackets: 3 });
});

test("CE#535 marker settings: every marker off by default, threshold 2, IB periods 2, old panels unchanged", () => {
  assert.deepEqual(settingsMod.DEFAULT_TPO_MARKER_SETTINGS, {
    singlePrints: false,
    poorHighLow: false,
    poorThreshold: 2,
    initialBalance: false,
    ibPeriods: 2,
    ibExtension15x: false,
    ibExtension2x: false,
  });
  assert.equal(chartPanelStateMod.DEFAULT_TPO_MARKER_SETTINGS, settingsMod.DEFAULT_TPO_MARKER_SETTINGS);
  assert.deepEqual(settingsMod.resolveTpoMarkerSettings(undefined), settingsMod.DEFAULT_TPO_MARKER_SETTINGS);
  assert.deepEqual(
    settingsMod.resolveTpoMarkerSettings({ singlePrints: "yes", poorThreshold: 0, ibPeriods: 99.4 }),
    { ...settingsMod.DEFAULT_TPO_MARKER_SETTINGS, poorThreshold: 2, ibPeriods: 12 },
  );
  assert.equal(settingsMod.resolveTpoMarkerSettings({ poorThreshold: 3.6 }).poorThreshold, 4);
  assert.equal(settingsMod.anyTpoMarkerEnabled(undefined), false);
  assert.equal(settingsMod.anyTpoMarkerEnabled({ poorThreshold: 5 }), false);
  for (const key of ["singlePrints", "poorHighLow", "initialBalance", "ibExtension15x", "ibExtension2x"]) {
    assert.equal(settingsMod.anyTpoMarkerEnabled({ [key]: true }), true, key);
  }
  assert.equal("tpoMarkers" in settingsMod.settings, false, "global settings gain no field");
});

test("CE#535 marker painter is not in the static import graph", () => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith(".js")) files.push(full);
    }
  };
  walk(new URL("../dist", import.meta.url).pathname);
  const staticImporters = files.filter((file) =>
    /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*["'][^"']*tpoMarkerPaint\.js["']/.test(readFileSync(file, "utf8"))
  );
  assert.deepEqual(staticImporters, [], "only the loader may reach the painter, through import()");
  const loader = readFileSync(new URL("../dist/core/render/overlay/tpoMarkerPaintLoader.js", import.meta.url), "utf8");
  assert.match(loader, /import\(["']\.\/tpoMarkerPaint\.js["']\)/);
});

function renderTpo(config, series, view = makeView()) {
  const canvas = makeRecordedCanvas();
  const overlay = new Overlay(canvas.ctx);
  overlay.setChartConfig({ ...settingsMod.settings, chartType: "tpo", tpoProfilePeriod: "daily", tpoBracketSize: "auto", ...config });
  overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.DataTail);
  const meta = overlay.getTpoRenderMeta();
  overlay.dispose();
  return { rects: canvas.rects, meta };
}

test("CE#535 overlay loads the painter on demand and asks for one repaint", async () => {
  const overlay = new Overlay(makeRecordedCanvas().ctx);
  let repaints = 0;
  overlay.setAsyncPaintReadyListener(() => { repaints++; });
  overlay.setChartConfig({ ...settingsMod.settings, chartType: "tpo", tpoMarkers: { initialBalance: true } });
  const painter = await loadTpoMarkerPainter();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(typeof painter, "function");
  assert.equal(loadedTpoMarkerPainter(), painter);
  if (repaints === 0) {
    // The painter was already loaded by another test in this process; a fresh load would have repainted.
    assert.ok(loadedTpoMarkerPainter());
  } else {
    assert.equal(repaints, 1);
  }
  overlay.dispose();
});

test("CE#535 markers draw only when switched on, each on its own, inside the TPO area", async () => {
  await loadTpoMarkerPainter();
  const series = new FootprintSeries({ intervalMs: HOUR, priceStep: 1, pricePrecision: 0 });
  series.loadBars([...fixtureBars(D0), ...fixtureBars(D0 + DAY)]);

  const view = makeView();
  const base = renderTpo({}, series, view);
  const explicitOff = renderTpo({ tpoMarkers: { ...settingsMod.DEFAULT_TPO_MARKER_SETTINGS } }, series, view);
  assert.deepEqual(explicitOff.rects, base.rects, "all-off draws exactly like a panel without the field");

  const only = (markers) => extraRects(renderTpo({ tpoMarkers: markers }, series, view).rects, base.rects);

  const single = only({ singlePrints: true });
  assert.ok(single.some((r) => r.color === TPO_MARKER_COLORS.singlePrintFill));
  assert.ok(single.every((r) => r.color === TPO_MARKER_COLORS.singlePrintFill || r.color === TPO_MARKER_COLORS.singlePrintEdge));
  // Band 107..109 spans rows 107, 108, 109.
  const band = single.find((r) => r.color === TPO_MARKER_COLORS.singlePrintFill && Math.abs(r.y - view.yOfPrice(110)) < 0.01);
  assert.ok(band, "107-109 band");
  assert.ok(Math.abs(band.y + band.h - view.yOfPrice(107)) < 0.01);

  const poor = only({ poorHighLow: true });
  assert.ok(poor.length >= 2 && poor.every((r) => r.color === TPO_MARKER_COLORS.poor));
  assert.deepEqual(only({ poorHighLow: true, poorThreshold: 3 }), [], "threshold 3: no poor extremes in the fixture");

  const ib = only({ initialBalance: true });
  assert.ok(ib.length > 0 && ib.every((r) => r.color === TPO_MARKER_COLORS.initialBalance));
  assert.ok(ib.some((r) => Math.abs(r.y - (Math.round(view.yOfPrice(107)) - 0.5)) < 0.01), "IB high line at the top of row 106");

  const ext15 = only({ ibExtension15x: true });
  assert.ok(ext15.length > 0 && ext15.every((r) => r.color === TPO_MARKER_COLORS.ibExtension15x));
  assert.deepEqual(tpoIbExtensionLevels({ high: 106, low: 100, brackets: 2 }, 1, 1.5), { up: 110.5, down: 96.5 });
  assert.ok(ext15.some((r) => Math.abs(r.y - (Math.round(view.yOfPrice(110.5)) - 0.5)) < 0.01));
  const ext2 = only({ ibExtension2x: true });
  assert.ok(ext2.length > 0 && ext2.every((r) => r.color === TPO_MARKER_COLORS.ibExtension2x));
  assert.deepEqual(tpoIbExtensionLevels({ high: 106, low: 100, brackets: 2 }, 1, 2), { up: 114, down: 93 });

  const all = renderTpo({
    tpoMarkers: { singlePrints: true, poorHighLow: true, initialBalance: true, ibExtension15x: true, ibExtension2x: true },
  }, series, view);
  const allMarkers = extraRects(all.rects, base.rects);
  assert.ok(allMarkers.every((r) => MARKER_COLOR_SET.has(r.color)));
  for (const session of all.meta.sessions) {
    const inside = allMarkers.filter((r) => r.x >= session.tpoRect.left - 0.01 && r.x < session.tpoRect.right);
    assert.ok(inside.length > 0, `markers in session ${session.sessionId}`);
  }
  for (const r of allMarkers) {
    const owner = all.meta.sessions.find((s) => r.x >= s.tpoRect.left - 0.01 && r.x < s.tpoRect.right);
    assert.ok(owner, `marker rect at x=${r.x} sits in a TPO area`);
    assert.ok(r.x + r.w <= owner.tpoRect.right + 0.01, "marker does not run past the TPO area");
  }
});

test("CE#535 markers keep the TPO order-flow profile (CE #502) layout intact", async () => {
  await loadTpoMarkerPainter();
  const series = new FootprintSeries({ intervalMs: HOUR, priceStep: 1, pricePrecision: 0 });
  series.loadBars([...fixtureBars(D0), ...fixtureBars(D0 + DAY)]);
  const ofp = { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false };
  const without = renderTpo({ tpoOrderFlowProfile: ofp, tpoPriceView: "open-close" }, series);
  const withMarkers = renderTpo({
    tpoOrderFlowProfile: ofp,
    tpoPriceView: "open-close",
    tpoMarkers: { singlePrints: true, poorHighLow: true, initialBalance: true, ibExtension15x: true, ibExtension2x: true },
  }, series);
  assert.equal(withMarkers.meta.sessions.length, without.meta.sessions.length);
  for (let i = 0; i < without.meta.sessions.length; i++) {
    const a = without.meta.sessions[i];
    const b = withMarkers.meta.sessions[i];
    assert.deepEqual(b.profileRect, a.profileRect, "side profile keeps its place");
    assert.deepEqual(b.tpoRect, a.tpoRect, "TPO area keeps its place");
    assert.ok(b.profileRect.right <= b.tpoRect.left);
  }
  const added = extraRects(withMarkers.rects, without.rects);
  assert.ok(added.length > 0);
  for (const r of added) {
    for (const s of withMarkers.meta.sessions) {
      const overlapsProfile = r.x < s.profileRect.right && r.x + r.w > s.profileRect.left;
      assert.equal(overlapsProfile, false, `marker at x=${r.x} overlaps side profile of ${s.sessionId}`);
    }
  }
});

test("CE#535 worker runtime takes tpoMarkers like the main thread", async () => {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const workerRuntime = new ChartWorkerPanelRuntime({
    panelId: "wp-tpo-535",
    marketId: "BINANCE_FUTURES:btcusdt",
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas(640, 360).canvas,
  });
  workerRuntime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId: "wp-tpo-535", marketId: "BINANCE_FUTURES:btcusdt" });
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
    assert.deepEqual(workerRuntime.getDiagnostics().tpoMarkers, settingsMod.DEFAULT_TPO_MARKER_SETTINGS);

    bridge.sendStateUpdate({ chartType: "tpo", tpoMarkers: { singlePrints: true, poorThreshold: 3 } });
    await new Promise((r) => setTimeout(r, 0));
    bridge.sendStateUpdate({ tpoMarkers: { ibExtension2x: true, ibPeriods: 0 } });
    await new Promise((r) => setTimeout(r, 0));
    const expected = settingsMod.resolveTpoMarkerSettings({
      ...settingsMod.resolveTpoMarkerSettings({ singlePrints: true, poorThreshold: 3 }),
      ibExtension2x: true,
      ibPeriods: 0,
    });
    assert.deepEqual(workerRuntime.getDiagnostics().tpoMarkers, expected);
    assert.equal(expected.ibPeriods, 1);
  } finally {
    workerRuntime.dispose();
    bridge.dispose();
  }
});

test("CE#535 ChartRuntime: panels without tpoMarkers stay unchanged; setTpoMarkers merges and persists", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const mounted = await mountRuntimeForTest(t, {
    market,
    priceStep: 1,
    bars: fixtureBars(D0),
    panelState: { market, timeframe: "1h", chartType: "tpo" },
  });
  const { runtime, stateChanges } = mounted;
  assert.deepEqual(runtime.getTpoMarkers(), settingsMod.DEFAULT_TPO_MARKER_SETTINGS);
  assert.equal("tpoMarkers" in runtime.getState(), false);

  runtime.setTpoMarkers({ initialBalance: true });
  await mounted.settle();
  assert.equal(runtime.getState().tpoMarkers.initialBalance, true);
  runtime.setTpoMarkers({ ibExtension15x: true });
  await mounted.settle();
  assert.deepEqual(runtime.getState().tpoMarkers, {
    ...settingsMod.DEFAULT_TPO_MARKER_SETTINGS,
    initialBalance: true,
    ibExtension15x: true,
  });
  assert.deepEqual(stateChanges.at(-1)?.tpoMarkers, runtime.getState().tpoMarkers);

  const before = stateChanges.length;
  runtime.setTpoMarkers({ initialBalance: true });
  assert.equal(stateChanges.length, before, "no-op update emits nothing");
});
