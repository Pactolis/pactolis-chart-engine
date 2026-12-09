import test from "node:test";
import assert from "node:assert/strict";

import { configureChartLocale } from "../dist/core/chartLocale.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { configureChartHost, chartHost } from "../dist/features/chart/chartHost.js";
import { mountChartRuntime } from "../dist/features/chart/ChartRuntime.js";
import { ChartIndicatorController } from "../dist/features/chart/ChartIndicatorController.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { createIndicatorPaneHeadersModel } from "../dist/features/indicators/indicatorPaneHeaders.js";
import { IndicatorManager } from "../dist/features/indicators/IndicatorManager.js";
import { dmiIndicatorDefinition } from "../dist/features/indicators/builtins/dmi.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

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

function makeIndicatorInstance(type, id = `${type}-1`) {
  const base = {
    id,
    type,
    visible: true,
    placement: "separate-pane",
    paneHeight: 120,
    collapsed: false,
    order: 0,
  };
  if (type === "rsi") {
    return {
      ...base,
      title: "RSI",
      settings: {
        period: 14,
        overbought: 70,
        oversold: 30,
        color: "#38bdf8",
        lineWidth: 1.5,
        showLastValueLabel: true,
        showReadout: true,
        showAxisTicks: true,
        showPlotLabel: true,
      },
    };
  }
  if (type === "macd") {
    return {
      ...base,
      title: "MACD",
      settings: {
        fast: 12,
        slow: 26,
        signal: 9,
        macdColor: "#38bdf8",
        signalColor: "#f59e0b",
        histogramColor: "#22c55e",
        lineWidth: 1.5,
        showLastValueLabel: true,
        showReadout: true,
        showAxisTicks: true,
        showPlotLabel: true,
      },
    };
  }
  return {
    ...base,
    title: "DMI + ADX",
    settings: {
      period: 14,
      adxPeriod: 14,
      plusColor: "#22c55e",
      minusColor: "#ef4444",
      adxColor: "#f59e0b",
      lineWidth: 1.5,
      showLastValueLabel: true,
      showReadout: true,
      showAxisTicks: true,
      showPlotLabel: true,
    },
  };
}

async function mountMainChartRuntimeForTest(t, bars, indicator, width = 640, height = 480) {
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
      indicators: [indicator],
    },
    services,
    `main-${indicator.type}`,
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

async function mountWorkerRuntimeForTest(bars, indicator, width = 640, height = 480) {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const canvases = [];

  const runtime = new ChartWorkerPanelRuntime({
    panelId: `worker-${indicator.type}`,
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
    panelId: `worker-${indicator.type}`,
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
    indicators: [indicator],
  });
  await new Promise((r) => setTimeout(r, 0));

  historyPorts.portA.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId: `worker-${indicator.type}`,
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

for (const indicatorSpec of [
  { type: "rsi", expectedTokens: ["◆", "RSI"] },
  { type: "macd", expectedTokens: ["◆", "MACD", "Signal", "Hist"] },
  { type: "dmi", expectedTokens: ["◆", "+DI", "-DI", "ADX"] },
]) {
  test(`CE#513: ChartRuntime and ChartWorkerPanelRuntime emit identical sub-pane interaction calls for ${indicatorSpec.type.toUpperCase()}`, async (t) => {
    const bars = makeBars(40);
    const indicator = makeIndicatorInstance(indicatorSpec.type);

    const main = await mountMainChartRuntimeForTest(t, bars, indicator, 640, 480);
    const worker = await mountWorkerRuntimeForTest(bars, indicator, 640, 480);

    try {
      // Align worker viewport geometry with main runtime viewport so bar x and price positions match identically.
      worker.runtime.view.colWidth = main.runtime.view.colWidth;
      worker.runtime.view.offsetX = main.runtime.view.offsetX;
      worker.runtime.view.priceTop = main.runtime.view.priceTop;
      worker.runtime.view.pricePerPx = main.runtime.view.pricePerPx;
      assert.equal(worker.runtime.renderNow(), true);

      const paneTop = main.runtime.view.area.top + main.runtime.view.area.height;
      const paneMidY = paneTop + 60;
      const hoverBarX = main.runtime.view.xOfIndex(35) + main.runtime.view.colWidth / 2;

      // Initial hover transitions crosshair.visible false -> true (HUD updates Annotation once).
      const dispatchMainMove = (x, y) => {
        main.interactionCanvas.dispatchEvent({
          type: "pointermove",
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
          clientX: x,
          clientY: y,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          target: main.interactionCanvas,
          preventDefault() {},
        });
        main.flushRafs();
      };

      dispatchMainMove(hoverBarX - main.runtime.view.colWidth, paneMidY);
      worker.bridge.sendInput({ type: "pointermove", x: hoverBarX - main.runtime.view.colWidth, y: paneMidY, timestamp: 1 });
      assert.equal(worker.runtime.renderNow(), true);

      // Clear recorded draw logs before steady-state cursor move.
      const workerAnnotationCtx = worker.annotationCanvas.contexts[0];
      const workerInteractionCtx = worker.interactionCanvas.contexts[0];
      assert.ok(workerAnnotationCtx);
      assert.ok(workerInteractionCtx);
      main.annotationLog.ops.length = 0;
      main.interactionLog.ops.length = 0;
      workerAnnotationCtx.ops.length = 0;
      workerInteractionCtx.ops.length = 0;

      // Steady-state cursor move: ChartChange.Interaction ONLY.
      dispatchMainMove(hoverBarX, paneMidY);
      worker.bridge.sendInput({ type: "pointermove", x: hoverBarX, y: paneMidY, timestamp: 2 });
      assert.equal(worker.runtime.renderNow(), true);

      assert.equal(workerAnnotationCtx.ops.length, 0, `${indicatorSpec.type}: Annotation surface draw count must be 0 on pointermove`);
      assert.equal(main.annotationLog.ops.length, 0, `${indicatorSpec.type}: main Annotation surface draw count must be 0 on pointermove`);

      const workerTexts = workerInteractionCtx.ops
        .filter((entry) => entry.op === "fillText")
        .map((entry) => entry.args[0]);
      assert.ok(workerInteractionCtx.ops.length > 0, `${indicatorSpec.type}: worker Interaction surface must emit draw calls`);
      for (const token of indicatorSpec.expectedTokens) {
        assert.ok(
          workerTexts.some((text) => text.includes(token)),
          `${indicatorSpec.type}: worker interaction readout must include "${token}", got: ${JSON.stringify(workerTexts)}`,
        );
      }

      const stripEmptyClipSequences = (ops) => {
        const out = [];
        for (let i = 0; i < ops.length; i++) {
          if (
            i + 4 < ops.length
            && ops[i].op === "save"
            && ops[i + 1].op === "beginPath"
            && ops[i + 2].op === "rect"
            && ops[i + 3].op === "clip"
            && ops[i + 4].op === "restore"
          ) {
            i += 4;
            continue;
          }
          out.push(ops[i]);
        }
        return out;
      };

      assert.deepEqual(
        stripEmptyClipSequences(workerInteractionCtx.ops),
        stripEmptyClipSequences(main.interactionLog.ops),
        `${indicatorSpec.type}: worker and main-thread interaction draw calls & geometry must match identically`,
      );
    } finally {
      worker.runtime.dispose();
      worker.bridge.dispose();
      main.handle.dispose();
    }
  });
}

test("CE#513: DMI definition exposes drawInteraction and shared helper resolves identical drawInteraction for both runtimes", () => {
  assert.equal(typeof dmiIndicatorDefinition.drawInteraction, "function", "DMI must define drawInteraction");
  const headers = createIndicatorPaneHeadersModel();
  const dmiInst = makeIndicatorInstance("dmi");
  const manager = new IndicatorManager({
    initial: [dmiInst],
    onChange() {},
    onLayoutChange() {},
    onInvalidate() {},
    headers,
  });
  const controller = new ChartIndicatorController({
    ownerDocument: {
      defaultView: null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => true,
    },
    root: {
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 640, height: 480, top: 0, left: 0, bottom: 480, right: 640 }),
    },
    initial: [dmiInst],
    onChange() {},
    onLayoutChange() {},
    onInvalidate() {},
    getChartContext: () => ({ market: MARKET, timeframe: "1m", intervalMs: INTERVAL_MS }),
    queuePriceLabel: () => {},
    headers: createIndicatorPaneHeadersModel(),
  });

  try {
    assert.equal(
      typeof manager.getPaneRendersWithInteraction,
      "function",
      "IndicatorManager must expose shared getPaneRendersWithInteraction helper",
    );
    assert.equal(
      typeof manager.requiresAnnotationInteractionRedraw,
      "function",
      "IndicatorManager must expose shared requiresAnnotationInteractionRedraw helper",
    );
    const workerPanes = manager.getPaneRendersWithInteraction();
    const mainPanes = controller.getPaneRenders();
    assert.equal(workerPanes.length, 1);
    assert.equal(mainPanes.length, 1);
    assert.equal(typeof workerPanes[0].drawInteraction, "function");
    assert.equal(typeof mainPanes[0].drawInteraction, "function");
    assert.equal(manager.requiresAnnotationInteractionRedraw(), false);
    assert.equal(controller.requiresAnnotationInteractionRedraw(), false);
  } finally {
    manager.dispose();
    controller.dispose();
  }
});

test("CE#513: handleResize transforms stored interactionCtx when canvas.getContext('2d') returns a fresh object per call", async () => {
  const bars = makeBars(40);
  const rsi = makeIndicatorInstance("rsi");
  const worker = await mountWorkerRuntimeForTest(bars, rsi, 640, 480);

  try {
    assert.equal(worker.runtime.renderNow(), true);
    const storedInteractionCtx = worker.interactionCanvas.contexts[0];
    assert.ok(storedInteractionCtx);

    worker.bridge.sendResize(720, 500, 2);
    assert.deepEqual(
      storedInteractionCtx.getTransform(),
      { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
      "stored interactionCtx must receive DPR=2 transform on handleResize",
    );
    assert.equal(worker.runtime.renderNow(), true);
    const paneTop = worker.runtime.view.area.top + worker.runtime.view.area.height;
    const hoverBarX = worker.runtime.view.xOfIndex(35) + worker.runtime.view.colWidth / 2;

    worker.bridge.sendInput({ type: "pointermove", x: hoverBarX - 10, y: paneTop + 50, timestamp: 1 });
    assert.equal(worker.runtime.renderNow(), true);

    const workerAnnotationCtx = worker.annotationCanvas.contexts[0];
    workerAnnotationCtx.ops.length = 0;
    storedInteractionCtx.ops.length = 0;

    worker.bridge.sendInput({ type: "pointermove", x: hoverBarX, y: paneTop + 50, timestamp: 2 });
    assert.equal(worker.runtime.renderNow(), true);

    assert.equal(workerAnnotationCtx.ops.length, 0, "Annotation draw count must stay 0 after resize + steady pointermove");
    const texts = storedInteractionCtx.ops
      .filter((entry) => entry.op === "fillText")
      .map((entry) => entry.args[0]);
    assert.ok(
      texts.some((text) => text.includes("RSI")),
      `Stored interactionCtx must receive RSI interaction draw calls after resize, got: ${JSON.stringify(texts)}`,
    );
  } finally {
    worker.runtime.dispose();
    worker.bridge.dispose();
  }
});
