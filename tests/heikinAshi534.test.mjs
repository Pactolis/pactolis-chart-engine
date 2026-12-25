import assert from "node:assert/strict";
import { test } from "node:test";
import { HeikinAshiCache, heikinAshiFor } from "../dist/core/analysis/heikinAshi.js";
import * as chartPanelStateMod from "../dist/core/chartPanelState.js";
import * as settingsMod from "../dist/core/settings.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { FootprintRenderer } from "../dist/core/render/footprintRenderer.js";
import { drawHud } from "../dist/core/render/overlay/hudRenderer.js";
import { resolveChartDisplayOptions } from "../dist/core/model/chartDisplayOptions.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { loadOptionalModule } from "../dist/features/chart/optionalModules.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

const INTERVAL_1M = 60_000;
const T0 = Date.UTC(2026, 11, 1);

function makeBar(startTime, open, high, low, close) {
  return {
    startTime,
    open,
    high,
    low,
    close,
    volume: 10,
    delta: close >= open ? 2 : -2,
    count: 3,
    cells: new Map([[Math.round(close), { priceBin: Math.round(close), buyVol: 6, sellVol: 4 }]]),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    cellRevision: 1,
  };
}

/** Fixture with hand-computed Heikin Ashi values (all exact in binary floating point). */
const FIXTURE = [
  { open: 100, high: 110, low: 90, close: 104 },
  { open: 104, high: 112, low: 100, close: 108 },
  { open: 108, high: 109, low: 96, close: 99 },
];
const FIXTURE_HA = [
  // close = (100+110+90+104)/4 = 101, open = (100+104)/2 = 102
  { open: 102, high: 110, low: 90, close: 101 },
  // close = (104+112+100+108)/4 = 106, open = (102+101)/2 = 101.5
  { open: 101.5, high: 112, low: 100, close: 106 },
  // close = (108+109+96+99)/4 = 103, open = (101.5+106)/2 = 103.75
  { open: 103.75, high: 109, low: 96, close: 103 },
];

function fixtureSeries(extra = []) {
  const series = new FootprintSeries({ intervalMs: INTERVAL_1M, priceStep: 1, pricePrecision: 2 });
  series.loadBars([...FIXTURE, ...extra].map((b, i) => makeBar(T0 + i * INTERVAL_1M, b.open, b.high, b.low, b.close)));
  return series;
}

function haRow(cache, i) {
  const v = cache.at(i);
  return v ? { open: v.open, high: v.high, low: v.low, close: v.close } : undefined;
}

function makeView(colWidth = 12, width = 960, height = 360, priceTop = 115, pricePerPx = 0.1) {
  const view = new View();
  view.area = { left: 0, top: 0, width, height };
  view.colWidth = colWidth;
  view.offsetX = 0;
  view.priceTop = priceTop;
  view.pricePerPx = pricePerPx;
  return view;
}

function makeMockGpuSurface(width = 960, height = 360) {
  const quads = [];
  const canvas = { width, height, ownerDocument: null };
  const frame = {
    quads: {
      rect(x, y, w, h, color) {
        quads.push({ x, y, w, h, color: { ...color } });
      },
    },
    flushQuads() {},
    end() {},
  };
  return {
    kind: "webgl2",
    canvas,
    getGlContext: () => ({ drawingBufferWidth: width, drawingBufferHeight: height }),
    beginFrame: () => frame,
    dispose() {},
    quads,
  };
}

function makeHudCtx(width = 2000, height = 400) {
  const texts = [];
  return {
    canvas: { width, height },
    font: "",
    textAlign: "left",
    textBaseline: "top",
    fillStyle: "",
    strokeStyle: "",
    texts,
    clearRect() {},
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    fillRect() {},
    strokeRect() {},
    arcTo() {},
    closePath() {},
    roundRect() {},
    rect() {},
    clip() {},
    fillText(text, x, y) { texts.push({ text: String(text), x, y }); },
    measureText(text) { return { width: String(text).length * 6 }; },
  };
}

function makeRecordedCanvas(width = 640, height = 360) {
  const ctx = {
    canvas: null,
    font: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    fillStyle: "",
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
    ownerDocument: { createElement: () => makeRecordedCanvas(width, height).canvas },
    getContext: () => ctx,
  };
  ctx.canvas = canvas;
  return { ctx, canvas };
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

/** Full recompute from the documented formula; the incremental cache must equal it. */
function computeHeikinAshi(bars) {
  const out = [];
  for (const bar of bars) {
    const prev = out.at(-1);
    const close = (bar.open + bar.high + bar.low + bar.close) / 4;
    const open = prev ? (prev.open + prev.close) / 2 : (bar.open + bar.close) / 2;
    out.push({ open, high: Math.max(bar.high, open, close), low: Math.min(bar.low, open, close), close });
  }
  return out;
}

test("CE#534 Heikin Ashi formula matches hand-computed fixture", () => {
  assert.deepEqual(computeHeikinAshi(FIXTURE), FIXTURE_HA);

  const cache = new HeikinAshiCache();
  cache.sync(fixtureSeries());
  assert.equal(cache.length, 3);
  for (let i = 0; i < FIXTURE_HA.length; i++) assert.deepEqual(haRow(cache, i), FIXTURE_HA[i]);
  assert.equal(cache.at(3), undefined);
  assert.equal(cache.at(-1), undefined);
});

test("CE#534 history is computed once; a live tick recomputes only the last bar; a new bar recomputes the closed tail and itself", () => {
  const history = Array.from({ length: 500 }, (_, i) => {
    const o = 100 + Math.sin(i / 7) * 5;
    const c = o + Math.cos(i / 3) * 2;
    return { open: o, high: Math.max(o, c) + 1, low: Math.min(o, c) - 1, close: c };
  });
  const series = new FootprintSeries({ intervalMs: INTERVAL_1M, priceStep: 1, pricePrecision: 2 });
  series.loadBars(history.map((b, i) => makeBar(T0 + i * INTERVAL_1M, b.open, b.high, b.low, b.close)));

  const cache = new HeikinAshiCache();
  cache.sync(series);
  assert.deepEqual(cache.stats, { fullRecomputes: 1, partialRecomputes: 0, barsComputed: 500, lastRecomputedBars: 500 });

  // Re-sync with no change does nothing.
  cache.sync(series);
  assert.equal(cache.stats.barsComputed, 500);

  // Live tick on the open bar: tail-only change, exactly one bar recomputed.
  const lastStart = T0 + 499 * INTERVAL_1M;
  const last = series.at(499);
  series.upsertBar({ ...makeBar(lastStart, last.open, last.high + 3, last.low, last.close + 2) });
  cache.sync(series);
  assert.equal(cache.stats.fullRecomputes, 1);
  assert.equal(cache.stats.partialRecomputes, 1);
  assert.equal(cache.stats.lastRecomputedBars, 1);
  assert.equal(cache.stats.barsComputed, 501);

  // A new bar opens: the previous bar is unchanged, so only the new bar is computed.
  series.upsertBar(makeBar(T0 + 500 * INTERVAL_1M, 101, 103, 100, 102));
  cache.sync(series);
  assert.equal(cache.stats.lastRecomputedBars, 1);
  assert.equal(cache.stats.barsComputed, 502);
  assert.equal(cache.length, 501);

  // The final close of the previous bar arrives together with the new bar: tail + new bar.
  const prev = series.at(500);
  series.upsertBars([
    makeBar(prev.startTime, prev.open, prev.high + 1, prev.low, prev.close + 1),
    makeBar(T0 + 501 * INTERVAL_1M, 103, 104, 102, 103),
  ]);
  cache.sync(series);
  assert.equal(cache.stats.lastRecomputedBars, 2);
  assert.equal(cache.stats.fullRecomputes, 1, "history must not be recomputed");

  // Incremental values equal a from-scratch computation.
  const fresh = computeHeikinAshi(series.listReadonly());
  for (let i = 0; i < series.length; i++) assert.deepEqual(haRow(cache, i), fresh[i], `bar ${i}`);

  // Changing an old bar recomputes from that bar on; a reset recomputes everything.
  const old = series.at(10);
  series.upsertBar(makeBar(old.startTime, old.open, old.high + 5, old.low, old.close));
  cache.sync(series);
  assert.equal(cache.stats.lastRecomputedBars, series.length - 10);
  series.loadBars(history.slice(0, 20).map((b, i) => makeBar(T0 + i * INTERVAL_1M, b.open, b.high, b.low, b.close)));
  cache.sync(series);
  assert.equal(cache.length, 20);
  assert.equal(cache.stats.fullRecomputes, 2);
  const freshAfterReset = computeHeikinAshi(series.listReadonly());
  for (let i = 0; i < series.length; i++) assert.deepEqual(haRow(cache, i), freshAfterReset[i]);
});

test("CE#534 panel option: default standard, old layouts unchanged, candlestick-only", () => {
  assert.deepEqual(settingsMod.CANDLESTICK_STYLES, ["standard", "heikin-ashi"]);
  assert.equal(settingsMod.DEFAULT_CANDLESTICK_STYLE, "standard");
  assert.equal(chartPanelStateMod.DEFAULT_CANDLESTICK_STYLE, "standard");
  assert.equal(settingsMod.resolveCandlestickStyle(undefined), "standard");
  assert.equal(settingsMod.resolveCandlestickStyle("bogus"), "standard");
  assert.equal(settingsMod.resolveCandlestickStyle("heikin-ashi"), "heikin-ashi");
  assert.equal(settingsMod.usesHeikinAshiCandles({ chartType: "candlestick", candleStyle: "heikin-ashi" }), true);
  assert.equal(settingsMod.usesHeikinAshiCandles({ chartType: "candlestick" }), false);
  assert.equal(settingsMod.usesHeikinAshiCandles({ chartType: "footprint", candleStyle: "heikin-ashi" }), false);
  assert.equal(settingsMod.usesHeikinAshiCandles({ chartType: "tpo", candleStyle: "heikin-ashi" }), false);
  assert.equal("candleStyle" in settingsMod.settings, false, "global settings gain no field");
});

function candleQuads(renderer, surface, series, cfg, colWidth = 12) {
  surface.quads.length = 0;
  renderer.setChartConfig({ ...settingsMod.settings, ...cfg });
  renderer.renderLayers(makeView(colWidth), series, new Set(["candles"]));
  return surface.quads.map((q) => ({ ...q }));
}

test("CE#534 renderer draws Heikin Ashi bodies and wicks on candlestick only; footprint and TPO are untouched", async () => {
  // CE #574: the Heikin Ashi module loads on first use; the runtimes start that load, this
  // test drives the renderer directly, so it loads the module first.
  await loadOptionalModule("heikin-ashi");
  const series = fixtureSeries();
  const surface = makeMockGpuSurface();
  const renderer = new FootprintRenderer(surface);
  try {
    const view = makeView();
    const yOf = (p) => view.yOfPrice(p);
    const standard = candleQuads(renderer, surface, series, { chartType: "candlestick" });
    const ha = candleQuads(renderer, surface, series, { chartType: "candlestick", candleStyle: "heikin-ashi" });
    assert.ok(standard.length > 0 && ha.length > 0);
    assert.notDeepEqual(ha, standard);

    // Bar 2: real O 108 C 99 (down), HA O 103.75 C 103 (down), HA high 109, low 96.
    const covers = (quads, top, bottom) => quads.some((q) => Math.abs(q.y - Math.min(top, bottom)) < 1.01
      && Math.abs(q.y + q.h - Math.max(top, bottom)) < 1.01);
    assert.ok(covers(ha, yOf(103.75), yOf(103)), "HA body for bar 2");
    assert.ok(!covers(ha, yOf(108), yOf(99)), "no real-OHLC body for bar 2 in HA mode");
    assert.ok(covers(standard, yOf(108), yOf(99)), "real body for bar 2 in standard mode");

    // Missing option or "standard" draws exactly the same as before.
    assert.deepEqual(candleQuads(renderer, surface, series, { chartType: "candlestick", candleStyle: "standard" }), standard);

    // Footprint and TPO ignore the option.
    for (const chartType of ["footprint", "tpo"]) {
      const extra = chartType === "tpo" ? { tpoPriceView: "chart-candles" } : {};
      const without = candleQuads(renderer, surface, series, { chartType, ...extra });
      const withHa = candleQuads(renderer, surface, series, { chartType, candleStyle: "heikin-ashi", ...extra });
      assert.deepEqual(withHa, without, `${chartType} must ignore candleStyle`);
    }

    // Pixel-bucket LOD (many bars per pixel) also uses HA values.
    const dense = new FootprintSeries({ intervalMs: INTERVAL_1M, priceStep: 1, pricePrecision: 2 });
    dense.loadBars(Array.from({ length: 400 }, (_, i) => makeBar(T0 + i * INTERVAL_1M, 100 + (i % 7), 112 + (i % 5), 90 - (i % 3), 101 + (i % 11))));
    const denseStd = candleQuads(renderer, surface, dense, { chartType: "candlestick" }, 0.5);
    const denseHa = candleQuads(renderer, surface, dense, { chartType: "candlestick", candleStyle: "heikin-ashi" }, 0.5);
    assert.ok(denseStd.length > 0 && denseHa.length > 0);
    assert.notDeepEqual(denseHa, denseStd);
  } finally {
    renderer.dispose();
  }
});

test("CE#534 legend keeps real OHLC and adds an HA label with the drawn values; price data stays real", async () => {
  // CE #574: as above, the module is loaded before drawing the legend directly.
  await loadOptionalModule("heikin-ashi");
  const series = fixtureSeries();
  const view = makeView(12, 1600, 360);
  const deps = (heikinAshi) => {
    const out = { text: null };
    out.deps = {
      showNotional: false,
      displayOptions: resolveChartDisplayOptions(),
      onHudText: (text) => { out.text = text; },
      heikinAshi,
    };
    return out;
  };
  const crosshair = { x: 0, y: 0, visible: false };

  const plain = deps(false);
  drawHud(makeHudCtx(), view, series, crosshair, [0, series.length], plain.deps);
  assert.ok(plain.text.includes("O 108.00 H 109.00 L 96.00 C 99.00"), plain.text);
  assert.ok(!plain.text.includes("HA"), "standard legend has no HA part");

  const ha = deps(true);
  const ctx = makeHudCtx();
  drawHud(ctx, view, series, crosshair, [0, series.length], ha.deps);
  assert.ok(ha.text.includes("O 108.00 H 109.00 L 96.00 C 99.00"), "real OHLC stays in the legend");
  assert.ok(ha.text.includes("HA O 103.75 H 109.00 L 96.00 C 103.00"), ha.text);
  assert.ok(ctx.texts.some((t) => t.text.startsWith("HA O 103.75")), "HA part is drawn");

  // Hovering bar 0 shows that bar's HA values.
  const hoverCtx = makeHudCtx();
  const hover = deps(true);
  drawHud(hoverCtx, view, series, { x: view.xOfIndex(0) + 2, y: 50, visible: true }, [0, series.length], hover.deps);
  assert.ok(hover.text.includes("O 100.00 H 110.00 L 90.00 C 104.00"), hover.text);
  assert.ok(hover.text.includes("HA O 102.00 H 110.00 L 90.00 C 101.00"), hover.text);

  // Last price, crosshair price and autoscale read the series, which keeps real prices.
  assert.equal(series.at(series.length - 1).close, 99);
  assert.equal(heikinAshiFor(series).at(series.length - 1).close, 103);
});

test("CE#534 worker runtime accepts candleStyle and reports it like the main thread", async () => {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const workerRuntime = new ChartWorkerPanelRuntime({
    panelId: "wp-ha-534",
    marketId: "BINANCE_FUTURES:btcusdt",
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas(640, 360).canvas,
  });
  workerRuntime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId: "wp-ha-534", marketId: "BINANCE_FUTURES:btcusdt" });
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
    assert.equal(workerRuntime.getDiagnostics().candleStyle, "standard", "worker default is standard");

    bridge.sendStateUpdate({ chartType: "candlestick", candleStyle: "heikin-ashi" });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(workerRuntime.getDiagnostics().candleStyle, "heikin-ashi");

    bridge.sendStateUpdate({ candleStyle: "nonsense" });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(workerRuntime.getDiagnostics().candleStyle, "standard", "unknown values resolve like the main thread");
  } finally {
    workerRuntime.dispose();
    bridge.dispose();
  }
});

test("CE#534 ChartRuntime: saved panels without candleStyle stay standard; setCandleStyle persists to panel state", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const bars = FIXTURE.map((b, i) => makeBar(T0 + i * INTERVAL_1M, b.open, b.high, b.low, b.close));
  const mounted = await mountRuntimeForTest(t, {
    market,
    priceStep: 1,
    bars,
    panelState: { market, timeframe: "1m", chartType: "candlestick" },
  });
  const { runtime, stateChanges } = mounted;

  assert.equal(runtime.getCandleStyle(), "standard");
  assert.equal("candleStyle" in runtime.getState(), false, "an old layout is not rewritten");

  runtime.setCandleStyle("heikin-ashi");
  await mounted.settle();
  assert.equal(runtime.getCandleStyle(), "heikin-ashi");
  assert.equal(runtime.getState().candleStyle, "heikin-ashi");
  assert.equal(stateChanges.at(-1)?.candleStyle, "heikin-ashi");

  const before = stateChanges.length;
  runtime.setCandleStyle("heikin-ashi");
  assert.equal(stateChanges.length, before, "setting the same style is a no-op");

  runtime.setCandleStyle("standard");
  await mounted.settle();
  assert.equal(runtime.getState().candleStyle, "standard");
});
