import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { configureChartLocale } from "../dist/core/chartLocale.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { configureChartHost, chartHost } from "../dist/features/chart/chartHost.js";
import { mountChartRuntime } from "../dist/features/chart/ChartRuntime.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { createIndicatorPaneHeadersModel } from "../dist/features/indicators/indicatorPaneHeaders.js";
import { resolveBuiltInLayerPreset } from "../dist/core/render/scene/chartLayerPreset.js";
import { annotationPass } from "../dist/core/render/overlay/annotationPassCache.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import { DEFAULT_BOOK_PROFILE_SETTINGS } from "../dist/features/orderbook/bookProfileContracts.js";
import { optionalModuleStates, overrideOptionalModuleLoaderForTest } from "../dist/features/chart/optionalModules.js";
import {
  BookProfileController,
  resolveBookProfileStep,
} from "../dist/features/orderbook/bookProfileController.js";
import {
  BookProfileRenderer,
  bookProfileBucketPrice,
  bookProfileStrip,
  formatBookProfileValue,
  groupBookLevels,
  layoutBookProfileBars,
  normalizeBookProfileSettings,
} from "../dist/features/orderbook/bookProfile.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

// Main-thread and worker mount helpers follow tests/workerSubpaneInteraction513.test.mjs.

const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL_MS = 60_000;
const BASE_TIME = 1_700_000_040_000;

configureChartLocale({
  locale: () => "en-US",
  timeZone: () => "UTC",
  translate: (key) => key,
  onLocaleChange: () => () => {},
});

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
    close() {
      listenersA.clear();
    },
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
    close() {
      listenersB.clear();
    },
  };
  return { portA, portB };
}

function makeRecording2dContext(canvas, logTarget) {
  let fillStyle = "";
  let strokeStyle = "";
  let font = "";
  let textAlign = "left";
  let textBaseline = "alphabetic";
  let lineWidth = 1;
  let lineJoin = "miter";
  let lineCap = "butt";
  let globalAlpha = 1;
  let globalCompositeOperation = "source-over";
  let imageSmoothingEnabled = true;
  let tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  const record = (op, ...args) => {
    logTarget.ops.push({
      op,
      args,
      fillStyle,
      strokeStyle,
      lineWidth,
      globalAlpha,
      font,
      textAlign,
      textBaseline,
    });
  };

  return {
    canvas,
    get ops() { return logTarget.ops; },
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = String(v); },
    get strokeStyle() { return strokeStyle; },
    set strokeStyle(v) { strokeStyle = String(v); },
    get font() { return font; },
    set font(v) { font = String(v); },
    get textAlign() { return textAlign; },
    set textAlign(v) { textAlign = String(v); },
    get textBaseline() { return textBaseline; },
    set textBaseline(v) { textBaseline = String(v); },
    get lineWidth() { return lineWidth; },
    set lineWidth(v) { lineWidth = Number(v); },
    get lineJoin() { return lineJoin; },
    set lineJoin(v) { lineJoin = String(v); },
    get lineCap() { return lineCap; },
    set lineCap(v) { lineCap = String(v); },
    get globalAlpha() { return globalAlpha; },
    set globalAlpha(v) { globalAlpha = Number(v); },
    get globalCompositeOperation() { return globalCompositeOperation; },
    set globalCompositeOperation(v) { globalCompositeOperation = String(v); },
    get imageSmoothingEnabled() { return imageSmoothingEnabled; },
    set imageSmoothingEnabled(v) { imageSmoothingEnabled = Boolean(v); },
    save() { record("save"); },
    restore() { record("restore"); },
    beginPath() { record("beginPath"); },
    rect(x, y, w, h) { record("rect", x, y, w, h); },
    roundRect(x, y, w, h, r) { record("roundRect", x, y, w, h, r); },
    arc(x, y, r, s, e) { record("arc", x, y, r, s, e); },
    clip() { record("clip"); },
    setTransform(a, b, c, d, e, f) {
      tx = { a, b, c, d, e, f };
      logTarget.transforms.push([a, b, c, d, e, f]);
    },
    getTransform() {
      return { ...tx };
    },
    translate(x, y) { record("translate", x, y); },
    scale(x, y) { record("scale", x, y); },
    clearRect(x, y, w, h) { record("clearRect", x, y, w, h); },
    fillRect(x, y, w, h) { record("fillRect", x, y, w, h); },
    strokeRect(x, y, w, h) { record("strokeRect", x, y, w, h); },
    fillText(text, x, y) { record("fillText", String(text), x, y); },
    strokeText(text, x, y) { record("strokeText", String(text), x, y); },
    measureText(text) {
      return { width: String(text ?? "").length * 6 };
    },
    moveTo(x, y) { record("moveTo", x, y); },
    lineTo(x, y) { record("lineTo", x, y); },
    stroke() { record("stroke"); },
    fill() { record("fill"); },
    closePath() { record("closePath"); },
    setLineDash(segments) { record("setLineDash", [...(segments ?? [])]); },
    drawImage() {},
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4) };
    },
    getImageData(_x, _y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4) };
    },
    putImageData() {},
    isContextLost() {
      return false;
    },
  };
}

function makeFreshContextRecordingCanvas(width = 640, height = 480) {
  const contexts = [];
  const canvas = {
    width,
    height,
    contexts,
    getContext(kind) {
      if (kind !== "2d") return null;
      const logTarget = { ops: [], transforms: [] };
      const ctx = makeRecording2dContext(canvas, logTarget);
      contexts.push(ctx);
      return ctx;
    },
  };
  return canvas;
}

function makeBars(count = 40) {
  const bars = [];
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.45) * 14 + Math.cos(i * 0.2) * 6;
    const open = 100 + wave;
    const close = open + ((i % 3 === 0 ? -1 : 1) * (2 + (i % 4)));
    const high = Math.max(open, close) + 4 + (i % 3);
    const low = Math.min(open, close) - 3 - (i % 2);
    bars.push({
      startTime: BASE_TIME + i * INTERVAL_MS,
      open,
      high,
      low,
      close,
      volume: 100 + i * 5,
      delta: (i % 2 === 0 ? 1 : -1) * (10 + i),
      count: 20 + i,
      cells: new Map(),
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
    });
  }
  return bars;
}

async function mountMainChartRuntimeForTest(t, bars, width = 640, height = 480) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }
  t.after(() => configureChartHost(prevHost));
  useFakeChartDataSource(t, { history: () => bars });

  let registeredRuntime = null;
  configureChartHost({
    registerRuntime(_id, rt) { registeredRuntime = rt; },
    unregisterRuntime(_id, rt) { if (registeredRuntime === rt) registeredRuntime = null; },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => false,
  });

  const rafQueue = new Map();
  let nextRafId = 1;
  const FakeResizeObserver = class {
    observe() {}
    disconnect() {}
  };

  const docListeners = new Map();
  const canvasLogs = new Map();
  let doc;
  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const captured = new Set();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      dataset: {},
      className: "",
      tabIndex: -1,
      textContent: "",
      width: 0,
      height: 0,
      get ownerDocument() { return doc; },
      parentNode: null,
      parentElement: null,
      children,
      style: { cssText: "", width: "", height: "", cursor: "" },
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      appendChild(child) {
        child.parentNode = el;
        child.parentElement = el;
        children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) el.appendChild(n); },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children[idx] = next;
        next.parentNode = el.parentNode;
        next.parentElement = el.parentElement;
        el.parentNode = null;
        el.parentElement = null;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
        el.parentElement = null;
      },
      contains(target) { return target === el || children.some((c) => c === target || c.contains?.(target)); },
      getContext(kind) {
        if (kind !== "2d") return null;
        let logTarget = canvasLogs.get(el);
        if (!logTarget) {
          logTarget = { ops: [], transforms: [] };
          canvasLogs.set(el, logTarget);
        }
        return makeRecording2dContext(el, logTarget);
      },
      getBoundingClientRect() { return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0 }; },
      setPointerCapture(id) { captured.add(id); },
      releasePointerCapture(id) { captured.delete(id); },
      hasPointerCapture(id) { return captured.has(id); },
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatchEvent(ev) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
        return true;
      },
    };
    return el;
  };

  doc = {
    visibilityState: "visible",
    defaultView: null,
    head: null,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => doc.head.children.find((n) => n.id === id) ?? null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };
  doc.head = makeNode("head");
  const win = {
    devicePixelRatio: 1,
    location: { search: "?gpu=canvas2d" },
    performance: { now: () => Date.now() },
    document: doc,
    ResizeObserver: FakeResizeObserver,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  const panelRoot = makeNode("div");
  const services = {
    subscribeToTrades: () => () => {},
    fetchPriceStep: async () => 1,
    fetchPriceStepResult: async () => ({ step: 1, resolved: true }),
    fetchPricePrecision: async () => 2,
    getAnalysisContext: () => ({
      market: MARKET,
      profileSettings: { enabled: false },
      previousWeekStrategySettings: { enabled: false },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: false },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
      drawings: new DrawingManager(() => {}),
    }),
    notify() {},
    getAnalysisRevisionSnapshot: () => ({
      market: MARKET,
      revision: 1,
      canonical: { status: "complete", market: MARKET, runKey: `${MARKET}|1`, generation: 1, revision: 1, failedPeriods: [] },
    }),
    subscribeAnalysis: () => () => {},
    subscribeAnalysisRevision: () => () => {},
    updateAnalysisFromSeries() {},
    fetchNpocSnapshot: () => Promise.resolve({ levels: [] }),
    notifyActiveMarket() {},
    notifyInteractiveCandlesReady() {},
    notifyInteractiveHistorySettled() {},
    triggerAutoSync() {},
    isFootprintSyncBusy: () => false,
    notifyBarClose() {},
  };

  const surface = {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };

  const handle = mountChartRuntime(
    panelRoot,
    {
      type: "chart",
      market: MARKET,
      timeframe: "1m",
      scaleMode: "linear",
      chartType: "footprint",
      candles: true,
    },
    services,
    "main-book-profile",
    surface,
    () => {},
  );

  for (let i = 0; i < 40 && (surface.status === "loading" || !registeredRuntime || registeredRuntime.pipeline.series.length < bars.length); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(surface.status, "ready");
  assert.ok(registeredRuntime);
  assert.equal(registeredRuntime.pipeline.series.length, bars.length);

  const flushRafs = () => {
    for (let step = 0; step < 12 && rafQueue.size > 0; step++) {
      const [id, cb] = rafQueue.entries().next().value;
      rafQueue.delete(id);
      cb(0);
    }
  };
  flushRafs();

  const interactionCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "interaction");
  const annotationCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "annotation");
  assert.ok(interactionCanvas);
  assert.ok(annotationCanvas);

  return {
    handle,
    runtime: registeredRuntime,
    flushRafs,
    interactionCanvas,
    interactionLog: canvasLogs.get(interactionCanvas),
    annotationLog: canvasLogs.get(annotationCanvas),
  };
}

async function mountWorkerRuntimeForTest(bars, width = 640, height = 480) {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const canvases = [];

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "worker-book-profile",
    marketId: MARKET,
    timeframe: "1m",
    intervalMs: INTERVAL_MS,
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    createScratchCanvas: () => {
      const c = makeFreshContextRecordingCanvas(width, height);
      canvases.push(c);
      return c;
    },
  });
  runtime.attachPorts({
    mainPort: mainPorts.portB,
    historyPort: historyPorts.portB,
  });

  const bridge = new WorkerChartHostBridge({
    panelId: "worker-book-profile",
    marketId: MARKET,
  });
  bridge.attachPorts({ mainPort: mainPorts.portA });

  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width, height, dpr: 1 },
      { role: "annotation", zIndex: 1, width, height, dpr: 1 },
      { role: "interaction", zIndex: 2, width, height, dpr: 1 },
    ],
    { width, height, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();

  bridge.sendStateUpdate({
    priceStep: 1,
    pricePrecision: 2,
  });
  await new Promise((r) => setTimeout(r, 0));

  historyPorts.portA.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId: "worker-book-profile",
    marketId: MARKET,
    generation: 0,
    seq: 1,
    revision: 1,
    payload: {
      timeframe: "1m",
      hasMore: false,
      chunkIndex: 0,
      bars: bars.map((bar) => ({
        time: bar.startTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        delta: bar.delta,
        count: bar.count,
      })),
    },
  });

  assert.equal(canvases.length, 3, "worker must create gpu-scene, annotation, and interaction canvases");
  const annotationCanvas = canvases[1];
  const interactionCanvas = canvases[2];
  return {
    runtime,
    bridge,
    annotationCanvas,
    interactionCanvas,
  };
}


function makeSnapshot(overrides = {}) {
  return {
    // Prices around the bars of makeBars (roughly 80..125); step 1 groups 99.2 and 99.7 together.
    bids: [[99.7, 2], [99.2, 1], [98.4, 4], [97.9, 1.5], [60, 50]],
    asks: [[100.3, 1], [100.8, 3], [101.5, 2], [140, 70]],
    ts: 1_700_000_000_000,
    unit: "base",
    ...overrides,
  };
}

function linearViewport(priceTop, pricePerPx, area = { left: 0, top: 0, width: 600, height: 300 }) {
  return {
    area,
    priceTop,
    pricePerPx,
    pixelRatio: 1,
    isLogScale: () => false,
    yOfPrice: (price) => area.top + (priceTop - price) / pricePerPx,
  };
}

/** Heatmap off with no fixed bucket step, so the profile groups by the series price step. */
function useHeatmapOff(t) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "off", unit: "usd", bucketStep: 0,
      single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 },
    }),
    onChange: () => () => {},
  });
  t.after(() => {
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  });
}

function withTelemetry(t) {
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  t.after(() => {
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: false });
  });
  return (name) => snapshotPerformanceTelemetry().counters[name] ?? 0;
}

test("CE#537: settings default to off and clamp to their ranges", () => {
  assert.equal(DEFAULT_BOOK_PROFILE_SETTINGS.enabled, false);
  assert.deepEqual(normalizeBookProfileSettings(undefined), { ...DEFAULT_BOOK_PROFILE_SETTINGS });
  const clamped = normalizeBookProfileSettings({ enabled: true, width: 5000, opacity: -1, labelTopN: 99, unit: "x", position: "y" });
  assert.equal(clamped.enabled, true);
  assert.equal(clamped.width, 400);
  assert.equal(clamped.opacity, 0.05);
  assert.equal(clamped.labelTopN, 20);
  assert.equal(clamped.unit, "usd");
  assert.equal(clamped.position, "price-axis");
});

test("CE#537: levels group into the heatmap bucket step, best price first on each side", () => {
  assert.equal(bookProfileBucketPrice(99.7, 1), 99);
  assert.equal(bookProfileBucketPrice(100, 0.1), 100);
  assert.equal(bookProfileBucketPrice(0.3, 0.1), 0.3);
  const grouped = groupBookLevels(makeSnapshot(), 1, "base", false);
  assert.deepEqual(grouped.bids, [
    { price: 99, value: 3 },
    { price: 98, value: 4 },
    { price: 97, value: 1.5 },
    { price: 60, value: 50 },
  ]);
  assert.deepEqual(grouped.asks, [
    { price: 100, value: 4 },
    { price: 101, value: 2 },
    { price: 140, value: 70 },
  ]);
  assert.deepEqual(groupBookLevels(makeSnapshot(), 0, "base", false), { bids: [], asks: [] });
});

test("CE#537: unit converts between base and USD per level, and cumulative keeps a running total", () => {
  const usd = groupBookLevels(makeSnapshot({ bids: [[100, 2], [100.5, 1]], asks: [] }), 1, "usd", false);
  assert.deepEqual(usd.bids, [{ price: 100, value: 300.5 }]);
  const base = groupBookLevels(makeSnapshot({ bids: [[50, 100]], asks: [], unit: "usd" }), 1, "base", false);
  assert.deepEqual(base.bids, [{ price: 50, value: 2 }]);
  const cumulative = groupBookLevels(makeSnapshot(), 1, "base", true);
  assert.deepEqual(cumulative.bids.map((b) => b.value), [3, 7, 8.5, 58.5]);
  assert.deepEqual(cumulative.asks.map((b) => b.value), [4, 6, 76]);
});

test("CE#537: layout drops buckets outside the visible range and normalises to the largest visible one", () => {
  const grouped = groupBookLevels(makeSnapshot(), 1, "base", false);
  // Visible 110 (top) .. 80 (bottom): the 60 bid and the 140 ask are off screen.
  const bars = layoutBookProfileBars(grouped, 1, linearViewport(110, 0.1), { width: 120, labelTopN: 2 });
  assert.deepEqual(bars.map((b) => `${b.side}:${b.price}`), ["bid:99", "bid:98", "bid:97", "ask:100", "ask:101"]);
  const longest = Math.max(...bars.map((b) => b.length));
  assert.equal(longest, 120, "the largest visible bucket fills the strip width");
  const bid98 = bars.find((b) => b.price === 98);
  assert.equal(bid98.length, 120);
  assert.equal(bars.find((b) => b.price === 97).length, 120 * 1.5 / 4);
  assert.equal(bid98.height, 10, "one bucket is step / pricePerPx tall");
  assert.deepEqual(bars.filter((b) => b.label).map((b) => b.price).sort(), [100, 98].sort());
  assert.deepEqual(layoutBookProfileBars(grouped, 1, linearViewport(30, 0.1), { width: 120, labelTopN: 2 }), []);
});

test("CE#537: the strip sits at the right edge for price-axis and at the left edge for toolbar", () => {
  const area = { left: 40, top: 0, width: 600, height: 300 };
  assert.deepEqual(bookProfileStrip(area, { position: "price-axis", width: 120 }), { x: 520, width: 120 });
  assert.deepEqual(bookProfileStrip(area, { position: "toolbar", width: 120 }), { x: 40, width: 120 });
  assert.equal(formatBookProfileValue(1_250_000, "usd"), "$1.25M");
  assert.equal(formatBookProfileValue(3, "base"), "3");
});

test("CE#537: redraws reuse the grouping and layout; only a new snapshot or price axis rebuilds them", (t) => {
  const counter = withTelemetry(t);
  const renderer = new BookProfileRenderer();
  renderer.setSettings({ enabled: true, labelTopN: 0, unit: "base" });
  renderer.setSnapshot(makeSnapshot());
  const ops = [];
  const ctx = makeRecording2dContext({ width: 600, height: 300 }, { ops, transforms: [] });
  const view = linearViewport(110, 0.1);

  assert.equal(renderer.draw(ctx, view, 1), true);
  for (let i = 0; i < 30; i++) renderer.draw(ctx, view, 1);
  assert.equal(counter("chart.bookProfile.group"), 1);
  assert.equal(counter("chart.bookProfile.layout"), 1);
  // No scratch canvas in Node: every frame paints the cached bars, nothing is recomputed.
  assert.equal(counter("chart.bookProfile.direct"), 31);

  const panned = linearViewport(111, 0.1);
  renderer.draw(ctx, panned, 1);
  assert.equal(counter("chart.bookProfile.group"), 1, "a price axis change does not regroup");
  assert.equal(counter("chart.bookProfile.layout"), 2);

  renderer.setSnapshot(makeSnapshot({ bids: [[99.5, 9]] }));
  renderer.draw(ctx, panned, 1);
  assert.equal(counter("chart.bookProfile.group"), 2);
  assert.equal(counter("chart.bookProfile.layout"), 3);
  assert.equal(renderer.lastBars().find((b) => b.side === "bid").value, 9);
});

test("CE#537: with a scratch canvas the strip is painted once and copied on later frames", (t) => {
  const counter = withTelemetry(t);
  const scratchOps = [];
  const doc = {
    createElement: () => {
      const canvas = { width: 0, height: 0 };
      canvas.getContext = () => makeRecording2dContext(canvas, { ops: scratchOps, transforms: [] });
      return canvas;
    },
  };
  const targetOps = [];
  const target = makeRecording2dContext({ width: 600, height: 300, ownerDocument: doc }, { ops: targetOps, transforms: [] });
  const renderer = new BookProfileRenderer();
  renderer.setSettings({ enabled: true, labelTopN: 1, opacity: 0.4 });
  renderer.setSnapshot(makeSnapshot());
  const view = linearViewport(110, 0.1);
  for (let i = 0; i < 20; i++) renderer.draw(target, view, 1);
  assert.equal(counter("chart.bookProfile.paint"), 1);
  assert.equal(counter("chart.bookProfile.blit"), 20);
  assert.ok(scratchOps.some((op) => op.op === "rect"), "bars are painted into the raster");
  assert.ok(scratchOps.some((op) => op.op === "fillText"), "top-N labels are painted into the raster");
  assert.equal(targetOps.filter((op) => op.op === "rect").length, 0, "the chart canvas only receives the copy");
});

test("CE#537: price-axis and toolbar strips draw on opposite edges", () => {
  const view = linearViewport(110, 0.1);
  const xs = {};
  for (const position of ["price-axis", "toolbar"]) {
    const ops = [];
    const ctx = makeRecording2dContext({ width: 600, height: 300 }, { ops, transforms: [] });
    const renderer = new BookProfileRenderer();
    renderer.setSettings({ enabled: true, position, width: 100, labelTopN: 0 });
    renderer.setSnapshot(makeSnapshot());
    renderer.draw(ctx, view, 1);
    const rects = ops.filter((op) => op.op === "rect").slice(1); // first rect is the clip
    xs[position] = rects.map((op) => [op.args[0], op.args[0] + op.args[2]]);
  }
  for (const [x0, x1] of xs["price-axis"]) {
    assert.equal(x1, 600, "price-axis bars grow from the right edge");
    assert.ok(x0 >= 500);
  }
  for (const [x0, x1] of xs.toolbar) {
    assert.equal(x0, 0, "toolbar bars grow from the left edge");
    assert.ok(x1 <= 100);
  }
});

test("CE#537: the controller loads the renderer only once the profile is enabled", async () => {
  let loads = 0;
  let invalidations = 0;
  const controller = new BookProfileController({
    invalidate: () => { invalidations += 1; },
    resolveStep: () => 1,
    load: async () => {
      loads += 1;
      return import("../dist/features/orderbook/bookProfile.js");
    },
  });
  for (let i = 0; i < 8; i++) controller.setSnapshot(makeSnapshot({ ts: i }));
  controller.setSettings({ width: 80 });
  await controller.whenReady();
  assert.equal(loads, 0, "snapshots while off load nothing");
  assert.equal(invalidations, 0, "snapshots while off cause no redraw");
  assert.equal(controller.isActive(), false);
  assert.equal(controller.cacheKey(), "");

  controller.setSettings({ enabled: true });
  await controller.whenReady();
  assert.equal(loads, 1);
  assert.equal(controller.isActive(), true);
  const before = invalidations;
  controller.setSnapshot(makeSnapshot({ ts: 99 }));
  assert.equal(invalidations, before + 1);
  assert.notEqual(controller.cacheKey(), "");

  controller.setSettings({ enabled: false });
  assert.equal(controller.isActive(), false);
  controller.dispose();
});

test("CE#537: bucket step follows the heatmap, then its fixed setting, then the price step", () => {
  const series = { config: { priceStep: 0.5 } };
  assert.equal(resolveBookProfileStep(25, 10, series), 25);
  assert.equal(resolveBookProfileStep(0, 10, series), 10);
  assert.equal(resolveBookProfileStep(0, 0, series), 0.5);
  assert.equal(resolveBookProfileStep(0, undefined, series), 0.5);
});

test("CE#537: the layer is an annotation layer drawn above reference levels and retained between frames", () => {
  for (const chartType of ["footprint", "candlestick", "tpo"]) {
    const layers = resolveBuiltInLayerPreset(chartType).annotation;
    const at = layers.indexOf("book-profile");
    assert.ok(at > layers.indexOf("reference-levels"), `${chartType}: book-profile after reference-levels`);
    assert.ok(at < layers.indexOf("drawings"), `${chartType}: book-profile below drawings`);
  }
  const pass = annotationPass("book-profile");
  assert.equal(pass.interests & ChartChange.DataTail, 0, "live ticks do not repaint the profile");
  assert.equal(pass.interests & ChartChange.Interaction, 0, "pointer moves do not repaint the profile");
});

test("CE#537: the renderer module stays out of the static import graph", () => {
  const controllerJs = fs.readFileSync(new URL("../dist/features/orderbook/bookProfileController.js", import.meta.url), "utf8");
  assert.match(controllerJs, /import\("\.\/bookProfile\.js"\)/);
  assert.doesNotMatch(controllerJs, /^import[^;]*["']\.\/bookProfile\.js["']/m);
  for (const file of ["../dist/features/chart/ChartRuntime.js", "../dist/features/chart/worker/chartWorkerRuntime.js"]) {
    const js = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(js, /["']\.\.\/(\.\.\/)?orderbook\/bookProfile\.js["']/, `${file} must not import the renderer statically`);
  }
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.exports["./features/orderbook/bookProfileContracts"], "contracts are exported for the host");
});

test("CE#537: a chart that never enables the profile draws nothing and loads nothing", async (t) => {
  overrideOptionalModuleLoaderForTest("book-profile", null); // forget a load by an earlier test file
  const counter = withTelemetry(t);
  useHeatmapOff(t);
  const bars = makeBars(40);
  const main = await mountMainChartRuntimeForTest(t, bars, 640, 480);
  try {
    for (let i = 0; i < 4; i++) main.runtime.setBookProfile(makeSnapshot({ ts: i }));
    main.flushRafs();
    // CE #574: the controller itself now loads on first enable, so a chart that never enables
    // the profile has no controller (and so no renderer) at all.
    assert.equal(main.runtime.bookProfile, null, "controller module not loaded");
    assert.equal(optionalModuleStates()["book-profile"].loaded, false);
    assert.equal(optionalModuleStates()["book-profile"].loading, false);
    assert.equal(counter("chart.bookProfile.layout"), 0);
    assert.equal(counter("chart.bookProfile.group"), 0);
  } finally {
    main.handle.dispose();
  }
});

test("CE#537: main-thread and worker runtimes lay out the same profile", async (t) => {
  withTelemetry(t);
  useHeatmapOff(t);
  const bars = makeBars(40);
  const main = await mountMainChartRuntimeForTest(t, bars, 640, 480);
  const worker = await mountWorkerRuntimeForTest(bars, 640, 480);
  try {
    worker.runtime.view.colWidth = main.runtime.view.colWidth;
    worker.runtime.view.offsetX = main.runtime.view.offsetX;
    worker.runtime.view.priceTop = main.runtime.view.priceTop;
    worker.runtime.view.pricePerPx = main.runtime.view.pricePerPx;

    for (const settings of [
      { enabled: true, position: "price-axis", width: 140, unit: "usd", cumulative: false, labelTopN: 2 },
      { enabled: true, position: "toolbar", width: 90, unit: "base", cumulative: true, labelTopN: 0 },
      // CE #834: the flow column and the wall highlight travel through the worker messages too.
      { enabled: true, position: "price-axis", width: 100, unit: "usd", cumulative: false, labelTopN: 0, showFlow: true, highlightWalls: true },
    ]) {
      const snapshot = makeSnapshot({
        ts: settings.width,
        ...(settings.showFlow ? {
          bids: Array.from({ length: 10 }, (_, i) => [99.5 - i, i === 4 ? 60 : 2]),
          flow: { bids: [[99.5, 3, 1], [96.5, 0, 4]], asks: [[101.5, 2, 0]] },
        } : {}),
      });
      main.runtime.setBookProfileSettings(settings);
      main.runtime.setBookProfile(snapshot);
      worker.bridge.sendBookProfileSettings(settings);
      worker.bridge.sendBookProfile(snapshot);
      // CE #574: the controller loads on first enable; wait for it and its renderer.
      await main.runtime.whenBookProfileReady();
      await worker.runtime.whenBookProfileReady();
      main.runtime.invalidate(ChartChange.Style);
      main.flushRafs();
      assert.equal(worker.runtime.renderNow(), true);

      const mainBars = main.runtime.bookProfile.renderer.lastBars();
      const workerBars = worker.runtime.bookProfile.renderer.lastBars();
      assert.ok(mainBars.length > 0, "main draws the profile");
      assert.deepEqual(workerBars, mainBars, `same bars for ${settings.position}`);
      const mainFlow = main.runtime.bookProfile.renderer.lastFlowBars();
      assert.deepEqual(worker.runtime.bookProfile.renderer.lastFlowBars(), mainFlow);
      assert.equal(mainFlow.length, settings.showFlow ? 3 : 0);
      assert.equal(mainBars.filter((bar) => bar.wall).length, settings.highlightWalls ? 1 : 0);
      assert.deepEqual(worker.runtime.getBookProfileSettings(), main.runtime.getBookProfileSettings());
    }
  } finally {
    worker.runtime.dispose();
    worker.bridge.dispose();
    main.handle.dispose();
  }
});
