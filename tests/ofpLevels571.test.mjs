import assert from "node:assert/strict";
import { test } from "node:test";
import * as chartPanelStateMod from "../dist/core/chartPanelState.js";
import * as settingsMod from "../dist/core/settings.js";
import {
  accumulateOrderFlowProfileBar,
  calculateOrderFlowProfile,
  calculateOrderFlowProfileVolumeLevels,
  createOrderFlowProfileAccumulator,
} from "../dist/core/analysis/orderFlowProfile.js";
import { calculateTpoSessionOrderFlowProfile } from "../dist/core/analysis/tpoOrderFlowProfile.js";
import { buildTpoProfileGroups } from "../dist/core/analysis/tpoProfile.js";
import { buildChartAnalysisSnapshot } from "../dist/features/chart/analysisSnapshot.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { Overlay } from "../dist/core/render/overlay.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { tpoPalette } from "../dist/core/ui/seriesPalette.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const INTERVAL_30M = 30 * 60_000;
const DAY0 = Date.UTC(2026, 1, 2);
const METRICS = ["volume", "delta", "trade-count", "average-trade-size"];

function makeBar(startTime, open, high, low, close, cellsList = [], opts = {}) {
  const cells = new Map();
  let volume = 0;
  let delta = 0;
  let count = 0;
  for (const [priceBin, buyVol, sellVol, buyCount, sellCount] of cellsList) {
    const cellCount = buyCount !== undefined && sellCount !== undefined ? buyCount + sellCount : undefined;
    cells.set(priceBin, {
      priceBin,
      buyVol,
      sellVol,
      ...(cellCount !== undefined ? { count: cellCount, buyCount, sellCount } : {}),
    });
    if (Number.isFinite(buyVol) && Number.isFinite(sellVol)) {
      volume += buyVol + sellVol;
      delta += buyVol - sellVol;
    }
    if (cellCount !== undefined) count += cellCount;
  }
  return {
    startTime,
    open,
    high,
    low,
    close,
    volume: opts.volume ?? volume,
    delta: opts.delta ?? delta,
    count: opts.count ?? (count || 1),
    cells,
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    cellRevision: 1,
  };
}

/** One BTC-like day (48 x 30m) with footprint; optional cell-less or bad-cell brackets. */
function makeDay(dayStart, opts = {}) {
  return Array.from({ length: 48 }, (_, i) => {
    const t = dayStart + i * INTERVAL_30M;
    if (opts.ohlcvOnly || i === opts.missingIndex) {
      return makeBar(t, 60_000, 60_040, 59_960, 60_010, [], { volume: 120, delta: 0, count: 10 });
    }
    const cells = [
      [59_960, 4 + (i % 3), 3, 1, 1],
      [59_980, 10 + (i % 5), 6 + (i % 2), 2, 2],
      [60_000, 22 + (i % 4), 18 + (i % 3), 4, 3],
      [60_020, 9 + (i % 2), 12, 2, 2],
      [60_040, 2, 5 + (i % 3), 1, 1],
    ];
    if (i === opts.badCellIndex) cells[1] = [59_980, Number.NaN, 6, 2, 2];
    return makeBar(t, 60_000, 60_040, 59_960, 60_010, cells);
  });
}

function makeRecordedCanvas(width = 960, height = 360) {
  const texts = [];
  let currentFill = "";
  const makeChildCanvas = () => makeRecordedCanvas(width, height).canvas;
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
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    rect() {},
    clip() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    setLineDash() {},
    stroke() {},
    fill() {},
    fillRect() {},
    strokeRect() {},
    fillText(text, x, y) { texts.push({ text: String(text), x, y, color: currentFill }); },
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = { width, height, ownerDocument: { createElement: () => makeChildCanvas() }, getContext: () => ctx };
  ctx.canvas = canvas;
  return { ctx, canvas, texts };
}

function makeView(colWidth = 12, width = 960, height = 360, priceTop = 60_080, pricePerPx = 0.5) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = colWidth;
  view.offsetX = 0;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  return view;
}

function withTurkish(fn) {
  let previous = null;
  try {
    previous = chartLocale();
  } catch {
    previous = null;
  }
  configureChartLocale({ locale: () => "tr-TR", timeZone: () => "UTC", translate: (k) => k, onLocaleChange: () => () => {} });
  try {
    return fn();
  } finally {
    if (previous) configureChartLocale(previous);
  }
}

function renderTpo(bars, ofp, extra = {}) {
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars(bars);
  const recorded = makeRecordedCanvas();
  const overlay = new Overlay(recorded.ctx);
  try {
    overlay.setChartConfig({
      ...settingsMod.settings,
      chartType: "tpo",
      tpoProfilePeriod: "daily",
      tpoBracketSize: "30m",
      tpoPriceView: "open-close",
      tpoOrderFlowProfile: ofp,
      ...extra.config,
    });
    overlay.renderAnnotations(makeView(extra.colWidth ?? 12), series, { x: 0, y: 0, visible: false }, [0, series.length], ["tpo"], ChartChange.All);
    return { series, texts: recorded.texts, meta: overlay.getTpoRenderMeta(), profiles: overlay.getTpoOrderFlowProfiles() };
  } finally {
    overlay.dispose();
  }
}

function standaloneVolumeLevels(bars) {
  const result = calculateOrderFlowProfile(bars, { profileMetric: "volume", profileSide: "total", priceStep: 10, valueAreaPercent: 0.7 });
  return { poc: result.poc, vah: result.vah, val: result.val };
}

test("CE#571 every metric draws volume VPOC/VAH/VAL with their own colours and labels; delta keeps its peak line", () => {
  withTurkish(() => {
    const bars = makeDay(DAY0);
    const expected = standaloneVolumeLevels(bars);
    assert.ok(expected.poc !== null && expected.vah !== null && expected.val !== null);
    for (const metric of METRICS) {
      const { meta, texts, profiles } = renderTpo(bars, { enabled: true, metric, side: "total", allowOhlcvEstimate: false });
      const session = meta.sessions[0];
      const byKind = Object.fromEntries(session.orderFlowLevels.map((l) => [l.kind, l]));
      assert.deepEqual(Object.keys(byKind).sort(), ["poc", "vah", "val"], `${metric}: all three levels drawn`);
      assert.equal(byKind.poc.price, expected.poc, `${metric}: VPOC is volume based`);
      assert.equal(byKind.vah.price, expected.vah, `${metric}: VAH (V) is volume based`);
      assert.equal(byKind.val.price, expected.val, `${metric}: VAL (V) is volume based`);
      assert.equal(byKind.poc.label, "VPOC");
      assert.equal(byKind.vah.label, "VAH (V)");
      assert.equal(byKind.val.label, "VAL (V)");
      assert.equal(byKind.poc.color, tpoPalette.ofpPoc);
      assert.equal(byKind.vah.color, tpoPalette.ofpVa);
      for (const color of [tpoPalette.ofpPoc, tpoPalette.ofpVa]) {
        assert.notEqual(color, tpoPalette.leaderPoc);
        assert.notEqual(color, tpoPalette.leaderVa);
      }
      // Line runs from the OFP strip across the TPO area.
      assert.equal(byKind.poc.left, session.profileRect.left);
      assert.ok(byKind.poc.right > session.tpoRect.left, `${metric}: line reaches into the TPO area`);
      assert.ok(texts.some((t) => t.text === "VPOC" && t.color === tpoPalette.ofpPoc), `${metric}: VPOC label drawn`);
      assert.deepEqual(
        { poc: profiles[0].volumeLevels.poc, vah: profiles[0].volumeLevels.vah, val: profiles[0].volumeLevels.val },
        expected,
      );
      if (metric === "delta") {
        assert.ok(texts.some((t) => t.text.startsWith("|Delta| max")), "delta peak line stays");
      }
    }
  });
});

test("CE#571 OFP labels sit beside TPO labels at the same price without overlap", () => {
  withTurkish(() => {
    const bars = makeDay(DAY0);
    const { meta, texts } = renderTpo(bars, { enabled: true, metric: "delta", side: "total" });
    const session = meta.sessions[0];
    const tpoLabels = texts.filter((t) => (t.text === "POC" || t.text === "VAH" || t.text === "VAL")
      && (t.color === tpoPalette.leaderPoc || t.color === tpoPalette.leaderVa));
    assert.equal(tpoLabels.length, 3, "TPO levels still drawn");
    const tpoLabelX = Math.min(...tpoLabels.map((t) => t.x));
    const labelH = 10;
    for (const level of session.orderFlowLevels) {
      // Horizontal: the OFP label is capped before the TPO label column.
      assert.ok(level.labelX + level.labelMaxWidth <= tpoLabelX, `${level.kind}: label ends before the TPO labels`);
      // Vertical: the label sits above its own line, clear of a TPO label centred on the same line.
      assert.ok(level.labelY <= level.y - 5);
    }
    for (let i = 0; i < session.orderFlowLevels.length; i++) {
      for (let j = i + 1; j < session.orderFlowLevels.length; j++) {
        assert.ok(Math.abs(session.orderFlowLevels[i].labelY - session.orderFlowLevels[j].labelY) >= labelH, "OFP labels do not overlap each other");
      }
    }
    // A narrow, single-price session stacks the three labels instead of drawing them over each other.
    const flat = [makeBar(DAY0, 60_000, 60_000, 60_000, 60_000, [[60_000, 5, 5, 1, 1]])];
    const flatMeta = renderTpo(flat, { enabled: true, metric: "volume", side: "total" }).meta;
    const ys = flatMeta.sessions[0].orderFlowLevels.map((l) => l.labelY).sort((a, b) => a - b);
    assert.equal(ys.length, 3);
    assert.ok(ys[1] - ys[0] >= labelH && ys[2] - ys[1] >= labelH);
  });
});

test("CE#571 a bad cell volume still draws the levels from the valid data, labelled eksik", () => {
  withTurkish(() => {
    const bars = makeDay(DAY0, { badCellIndex: 5 });
    const { meta, profiles } = renderTpo(bars, { enabled: true, metric: "volume", side: "total" });
    assert.equal(profiles[0].result.poc, null, "the profile result's own gate still drops the levels");
    assert.equal(profiles[0].volumeLevels.missingData, true);
    const levels = meta.sessions[0].orderFlowLevels;
    assert.equal(levels.length, 3, "levels are not silently lost");
    for (const level of levels) {
      assert.ok(level.label.includes("eksik"), `${level.kind}: ${level.label}`);
      assert.equal(level.missingData, true);
    }
  });
});

test("CE#571 a missing footprint bracket draws the levels labelled eksik; OHLCV-only sessions draw them labelled tahmini", () => {
  withTurkish(() => {
    const missing = renderTpo(makeDay(DAY0, { missingIndex: 17 }), { enabled: true, metric: "trade-count", side: "total" });
    assert.equal(missing.profiles[0].hasMissingFootprint, true);
    assert.equal(missing.meta.sessions[0].orderFlowLevels.length, 3);
    assert.ok(missing.meta.sessions[0].orderFlowLevels.every((l) => l.label.endsWith("· eksik")));

    // Estimated selection the histogram cannot show (delta on OHLCV): levels still come from the OHLCV spread.
    for (const allowOhlcvEstimate of [true, false]) {
      for (const metric of METRICS) {
        const est = renderTpo(makeDay(DAY0, { ohlcvOnly: true }), { enabled: true, metric, side: "total", allowOhlcvEstimate });
        const levels = est.meta.sessions[0].orderFlowLevels;
        assert.equal(levels.length, 3, `${metric}/${allowOhlcvEstimate}: estimated levels drawn`);
        assert.ok(levels.every((l) => l.label.endsWith("· tahmini") && l.estimated), `${metric}/${allowOhlcvEstimate}: ${levels.map((l) => l.label)}`);
        if (!allowOhlcvEstimate) {
          assert.equal(est.profiles[0].result.estimatedBarCount, 0, "the histogram never falls back to OHLCV on its own");
        }
      }
    }
  });
});

test("CE#571 each levels switch removes only its own line; TPO levels follow only profilePoc/Vah/Val", () => {
  withTurkish(() => {
    const bars = makeDay(DAY0);
    for (const kind of ["poc", "vah", "val"]) {
      const { meta, texts } = renderTpo(bars, { enabled: true, metric: "volume", side: "total", levels: { [kind]: false } });
      const kinds = meta.sessions[0].orderFlowLevels.map((l) => l.kind).sort();
      assert.deepEqual(kinds, ["poc", "vah", "val"].filter((k) => k !== kind).sort(), `levels.${kind}=false`);
      const tpo = texts.filter((t) => ["POC", "VAH", "VAL"].includes(t.text)).map((t) => t.text).sort();
      assert.deepEqual(tpo, ["POC", "VAH", "VAL"], "TPO levels unaffected");
    }
    const none = renderTpo(bars, { enabled: true, metric: "delta", side: "total", levels: { poc: false, vah: false, val: false } });
    assert.equal(none.meta.sessions[0].orderFlowLevels.length, 0);

    const previous = { poc: settingsMod.settings.profilePoc, vah: settingsMod.settings.profileVah, val: settingsMod.settings.profileVal };
    try {
      settingsMod.settings.profilePoc = false;
      settingsMod.settings.profileVah = false;
      settingsMod.settings.profileVal = false;
      const tpoOff = renderTpo(bars, { enabled: true, metric: "volume", side: "total" });
      assert.equal(tpoOff.meta.sessions[0].orderFlowLevels.length, 3, "TPO switches do not hide OFP levels");
      assert.ok(!tpoOff.texts.some((t) => ["POC", "VAH", "VAL"].includes(t.text)), "TPO switches still hide TPO levels");
    } finally {
      settingsMod.settings.profilePoc = previous.poc;
      settingsMod.settings.profileVah = previous.vah;
      settingsMod.settings.profileVal = previous.val;
    }
  });
});

test("CE#571 levels setting is optional: absent stays absent, partial switches resolve on, patches merge", () => {
  const plain = settingsMod.resolveTpoOrderFlowProfileSettings({ enabled: true, metric: "volume", side: "total" });
  assert.equal("levels" in plain, false, "old layouts resolve without a levels key");
  assert.deepEqual(settingsMod.resolveTpoOrderFlowProfileLevels(undefined), { poc: true, vah: true, val: true });
  const partial = settingsMod.resolveTpoOrderFlowProfileSettings({ enabled: true, metric: "delta", side: "buy", levels: { vah: false } });
  assert.deepEqual(partial.levels, { poc: true, vah: false, val: true });
  const merged = settingsMod.mergeTpoOrderFlowProfileSettings(partial, { levels: { val: false } });
  assert.deepEqual(merged.levels, { poc: true, vah: false, val: false }, "a levels patch only changes the switches it names");
  assert.equal(merged.metric, "delta");

  const legacy = chartPanelStateMod.resolveTpoPanelState({
    type: "chart", market: "BINANCE_FUTURES:btcusdt", timeframe: "30m", scaleMode: "linear", chartType: "tpo",
    tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total" },
  });
  assert.equal("levels" in legacy.tpoOrderFlowProfile, false);
  const saved = chartPanelStateMod.resolveTpoPanelState({
    type: "chart", market: "BINANCE_FUTURES:btcusdt", timeframe: "30m", scaleMode: "linear", chartType: "tpo",
    tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total", levels: { poc: false } },
  });
  assert.deepEqual(saved.tpoOrderFlowProfile.levels, { poc: false, vah: true, val: true });
});

test("CE#571 volume level helper: exact, partial and OHLCV fallback", () => {
  const exact = createOrderFlowProfileAccumulator();
  for (const bar of makeDay(DAY0)) accumulateOrderFlowProfileBar(exact, bar, { profileMetric: "delta", priceStep: 10, trackLevelVolume: true });
  const exactLevels = calculateOrderFlowProfileVolumeLevels(exact, 0.7);
  assert.deepEqual({ poc: exactLevels.poc, vah: exactLevels.vah, val: exactLevels.val }, standaloneVolumeLevels(makeDay(DAY0)));
  assert.equal(exactLevels.partial, false);
  assert.equal(exactLevels.estimated, false);

  const ohlcv = createOrderFlowProfileAccumulator();
  for (const bar of makeDay(DAY0, { ohlcvOnly: true })) accumulateOrderFlowProfileBar(ohlcv, bar, { profileMetric: "volume", priceStep: 10, trackLevelVolume: true });
  const est = calculateOrderFlowProfileVolumeLevels(ohlcv, 0.7);
  assert.equal(est.estimated, true);
  assert.ok(est.poc !== null && est.vah >= est.poc && est.val <= est.poc);
  assert.equal(ohlcv.estimatedBarCount, 0, "trackLevelVolume never feeds the histogram");

  const untracked = createOrderFlowProfileAccumulator();
  for (const bar of makeDay(DAY0, { ohlcvOnly: true })) accumulateOrderFlowProfileBar(untracked, bar, { profileMetric: "volume", priceStep: 10 });
  assert.equal(untracked.levelVolumeFallback, undefined, "no spread is kept unless asked");
});

test("CE#571 analysisSnapshot carries OFP levels in their own field beside the TPO levels", () => {
  const bars = makeDay(DAY0, { missingIndex: 9 });
  const set = buildTpoProfileGroups(bars, 0, bars.length, "daily", INTERVAL_30M, INTERVAL_30M, 10, 0.7);
  const group = set.groups[0];
  const ofp = calculateTpoSessionOrderFlowProfile(bars, group, (i) => set.brackets[i], {
    metric: "average-trade-size", side: "total", priceStep: 10, valueAreaPercent: 0.7,
  }).volumeLevels;
  assert.equal(ofp.missingData, true);
  const series = new FootprintSeries({ intervalMs: INTERVAL_30M, priceStep: 10, pricePrecision: 0 });
  series.loadBars(bars);
  const entry = {
    sessionStarts: [...group.sessionStarts],
    status: "complete",
    poc: group.result.poc,
    vah: group.result.vah,
    val: group.result.val,
    orderFlowLevels: { poc: ofp.poc, vah: ofp.vah, val: ofp.val, status: "missing" },
  };
  const snapshot = buildChartAnalysisSnapshot({
    panelId: "p", market: "BTCUSDT", timeframe: "30m", intervalMs: INTERVAL_30M, selectionGeneration: 1,
    series,
    analysis: {
      market: "BTCUSDT",
      profileSettings: { enabled: false, mode: "visible", valueAreaPercent: 0.7, showPoc: true, showVah: true, showVal: true },
      previousWeekStrategySettings: { enabled: false, visible: {}, groups: [], levels: [], labelFormat: "label", presets: [] },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: false, visible: {}, groups: [], levels: [], labelFormat: "label", presets: [] },
      mondayRangeLevels: [], nakedPocs: [], referenceLevels: [],
      drawings: { listForMarket: () => [] },
    },
    analysisRevision: { revision: 1, market: "BTCUSDT", canonical: { status: "complete", market: "BTCUSDT", runKey: "x", generation: 1, revision: 1, failedPeriods: [] } },
    indicators: [],
    tpoProfiles: [entry],
    options: { now: DAY0 + 2 * 86_400_000 },
  });
  assert.deepEqual(snapshot.tpoProfiles[0].orderFlowLevels, { poc: ofp.poc, vah: ofp.vah, val: ofp.val, status: "missing" });
  assert.equal(snapshot.tpoProfiles[0].poc, group.result.poc, "TPO levels keep their own fields");
  assert.notEqual(snapshot.tpoProfiles[0].orderFlowLevels, entry.orderFlowLevels, "snapshot copies the OFP level object");
});

test("CE#571 worker runtime takes the levels switches like the main thread", async () => {
  const makePortPair = () => {
    const a = new Set();
    const b = new Set();
    return {
      portA: { postMessage: (m) => { for (const fn of b) fn({ data: m }); }, addEventListener: (t, fn) => t === "message" && a.add(fn), removeEventListener: (t, fn) => a.delete(fn) },
      portB: { postMessage: (m) => { for (const fn of a) fn({ data: m }); }, addEventListener: (t, fn) => t === "message" && b.add(fn), removeEventListener: (t, fn) => b.delete(fn) },
    };
  };
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const workerRuntime = new ChartWorkerPanelRuntime({
    panelId: "wp-tpo-571",
    marketId: "BINANCE_FUTURES:btcusdt",
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas(640, 360).canvas,
  });
  workerRuntime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId: "wp-tpo-571", marketId: "BINANCE_FUTURES:btcusdt" });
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
    await workerRuntime.waitUntilReady();
    bridge.sendStateUpdate({ chartType: "tpo", tpoOrderFlowProfile: { enabled: true, metric: "volume", side: "total" } });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal("levels" in workerRuntime.getDiagnostics().tpoOrderFlowProfile, false, "absent levels stay absent");

    bridge.sendStateUpdate({ tpoOrderFlowProfile: { levels: { vah: false } } });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(workerRuntime.getDiagnostics().tpoOrderFlowProfile, {
      enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false, levels: { poc: true, vah: false, val: true },
    });
    bridge.sendStateUpdate({ tpoOrderFlowProfile: { levels: { val: false } } });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(workerRuntime.getDiagnostics().tpoOrderFlowProfile.levels, { poc: true, vah: false, val: false });
  } finally {
    workerRuntime.dispose();
    bridge.dispose();
  }
});
