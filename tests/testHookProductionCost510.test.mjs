import test from "node:test";
import assert from "node:assert/strict";

import { mountChartRuntime } from "../dist/features/chart/ChartRuntime.js";
import { chartHost, configureChartHost } from "../dist/features/chart/chartHost.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { createIndicatorPaneHeadersModel } from "../dist/features/indicators/indicatorPaneHeaders.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL_MS = 15 * 60_000;
const PRICE_STEP = 10;

const EXPENSIVE_DEBUG_ATTRS = new Set([
  "data-series-tail",
  "data-visible-range",
  "data-drawing-count",
  "data-drawing-types",
  "data-selected",
  "data-selected-count",
  "data-active-tool",
  "data-automatic-level-count",
  "data-automatic-price-min",
  "data-automatic-price-max",
  "data-replay-state",
  "data-replay-visible",
  "data-replay-total",
  "data-sync-time",
  "data-analysis-market",
  "data-analysis-revision",
  "data-npoc-visible-count",
  "data-price-auto-scale",
  "data-follow-latest",
  "data-link-group",
  "data-hud",
]);

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

function makeFake2dContext(canvas) {
  let tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const noop = () => {};
  const gradientStub = { addColorStop: noop };
  const base = {
    canvas,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    save: noop,
    restore: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    rect: noop,
    roundRect: noop,
    arc: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    setLineDash: noop,
    fillText: noop,
    strokeText: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    measureText(text) { return { width: String(text).length * 7 }; },
    createLinearGradient: () => gradientStub,
    setTransform(a, b, c, d, e, f) {
      if (typeof a === "number") tx = { a, b, c, d, e, f };
    },
    getTransform() { return { ...tx }; },
    drawImage: noop,
    createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData: noop,
    getImageData(_x, _y, w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return noop;
    },
  });
}

function makeFakeDomEnv() {
  let nextRafId = 1;
  const rafs = new Map();
  const docListeners = new Map();
  const attrWrites = [];
  let doc;

  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      dataset: {},
      className: "",
      tabIndex: -1,
      textContent: "",
      width: tag === "canvas" ? 800 : 0,
      height: tag === "canvas" ? 600 : 0,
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
      setAttribute(name, value) {
        const str = String(value);
        if (attrs.get("data-testid") === "chart-hook" || name === "data-testid") {
          attrWrites.push({ name, value: str });
        }
        attrs.set(name, str);
      },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      appendChild(child) {
        child.parentNode = el;
        child.parentElement = el;
        children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) el.appendChild(n); },
      insertBefore(child, refNode) {
        child.parentNode = el;
        child.parentElement = el;
        const idx = refNode ? children.indexOf(refNode) : -1;
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        return child;
      },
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
      getContext(kind) { return kind === "2d" ? makeFake2dContext(el) : null; },
      getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0 }; },
      setPointerCapture() {},
      releasePointerCapture() {},
      hasPointerCapture() { return false; },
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
    matchMedia() {
      return { addEventListener() {}, removeEventListener() {} };
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
    runAllFrames() {
      const pending = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of pending) cb(Date.now());
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  return {
    doc,
    win,
    panelRoot: makeNode("div"),
    attrWrites,
    clearAttrWrites() {
      attrWrites.length = 0;
    },
  };
}

function makeBars(count) {
  const latestStart = Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS;
  const firstStart = latestStart - (count - 1) * INTERVAL_MS;
  return Array.from({ length: count }, (_, i) => {
    const startTime = firstStart + i * INTERVAL_MS;
    const open = 100 + i;
    const close = open + 2;
    return {
      startTime,
      open,
      high: close + 3,
      low: open - 2,
      close,
      volume: 1000 + i * 10,
      delta: 100,
      count: 20 + i,
      liquidationBuyVol: 0,
      liquidationSellVol: 0,
      cells: new Map([
        [100, {
          priceBin: 100,
          buyVol: 550,
          sellVol: 450,
          count: 20 + i,
          buyCount: 10,
          sellCount: 10,
          liquidationBuyVol: 0,
          liquidationSellVol: 0,
        }],
      ]),
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
      updatedAt: startTime + 1000,
      cellRevision: 0,
    };
  });
}

async function flushMicrotasks(n = 6) {
  for (let i = 0; i < n; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function mountTestChart(t, { exposeDebugGlobals }) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }
  t.after(() => configureChartHost(prevHost));

  const bars = makeBars(10);
  useFakeChartDataSource(t, {
    history: () => ({
      bars,
      meta: {
        schemaVersion: 2,
        footprint: { allowed: true, available: true },
      },
    }),
  });

  const env = makeFakeDomEnv();
  let registeredRuntime = null;
  configureChartHost({
    registerRuntime(_id, rt) { registeredRuntime = rt; },
    unregisterRuntime(_id, rt) { if (registeredRuntime === rt) registeredRuntime = null; },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => exposeDebugGlobals,
    displayOptions: () => ({}),
  });

  const drawings = new DrawingManager(() => {});
  drawings.setMarket(MARKET);
  drawings.replace([
    {
      id: "drawing-1",
      type: "horizontal",
      market: MARKET,
      points: [{ time: bars[0].startTime, price: 105 }],
      visible: true,
      locked: false,
    },
  ]);

  const analysisContext = {
    market: MARKET,
    profileSettings: { enabled: false },
    previousWeekStrategySettings: { enabled: false },
    previousWeekStrategyLevels: [{ price: 101 }],
    mondayRangeSettings: { enabled: false },
    mondayRangeLevels: [{ price: 104 }],
    nakedPocs: [],
    referenceLevels: [{ price: 99 }],
    drawings,
  };

  let tradeCb = null;
  const services = {
    subscribeToTrades(_market, cb) {
      tradeCb = cb;
      return () => { tradeCb = null; };
    },
    fetchPriceStep: async () => PRICE_STEP,
    fetchPriceStepResult: async () => ({ step: PRICE_STEP, resolved: true }),
    fetchPricePrecision: async () => 1,
    getAnalysisContext: () => analysisContext,
    notify() {},
    getAnalysisRevisionSnapshot: () => ({
      market: MARKET,
      revision: 3,
      canonical: {
        status: "complete",
        market: MARKET,
        runKey: `${MARKET}|${PRICE_STEP}`,
        generation: 1,
        revision: 3,
        failedPeriods: [],
      },
    }),
    subscribeAnalysis: () => () => {},
    subscribeAnalysisRevision: () => () => {},
    updateAnalysisFromSeries() {},
    fetchNpocSnapshot: () => Promise.resolve({
      levels: [{ period: "1d", periodStart: bars[0].startTime, pocLower: 103, age: 1 }],
    }),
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
    env.panelRoot,
    {
      type: "chart",
      market: MARKET,
      timeframe: "15m",
      scaleMode: "linear",
      chartType: "footprint",
      candles: true,
    },
    services,
    "ce-510-test",
    surface,
  );

  for (let i = 0; i < 20; i++) {
    await flushMicrotasks(2);
    env.win.runAllFrames();
    if (surface.status === "ready" && registeredRuntime) break;
  }
  await flushMicrotasks(4);
  env.win.runAllFrames();
  await flushMicrotasks(4);

  assert.equal(surface.status, "ready");
  assert.ok(registeredRuntime, "expected runtime to register");
  const hook = env.panelRoot.children.find((el) => el.getAttribute("data-testid") === "chart-hook");
  assert.ok(hook, "expected chart-hook element");

  return {
    env,
    bars,
    hook,
    runtime: registeredRuntime,
    handle,
    emitTrade: (trade) => {
      assert.ok(tradeCb, "expected trade subscription callback");
      tradeCb(trade);
    },
  };
}

test("CE#510: debug hook enabled (exposeDebugGlobals = true) preserves full diagnostic attributes", async (t) => {
  const { env, bars, hook, runtime, handle, emitTrade } = await mountTestChart(t, {
    exposeDebugGlobals: true,
  });

  try {
    assert.equal(hook.getAttribute("data-series-len"), "10");
    assert.equal(hook.getAttribute("data-series-first"), String(bars[0].startTime));
    assert.equal(hook.getAttribute("data-series-last"), String(bars[9].startTime));
    assert.equal(hook.getAttribute("data-series-interval"), String(INTERVAL_MS));
    assert.equal(hook.getAttribute("data-market"), MARKET);
    assert.equal(hook.getAttribute("data-timeframe"), "15m");
    assert.equal(hook.getAttribute("data-drawing-count"), "1");
    assert.equal(hook.getAttribute("data-drawing-types"), "horizontal");
    assert.equal(hook.getAttribute("data-automatic-level-count"), "4");
    assert.equal(hook.getAttribute("data-automatic-price-min"), "99");
    assert.equal(hook.getAttribute("data-automatic-price-max"), "104");
    assert.match(hook.getAttribute("data-visible-range") ?? "", /^\d+:\d+$/);
    assert.equal(hook.getAttribute("data-npoc-count"), "1");
    assert.equal(hook.getAttribute("data-npoc-history-ready"), "true");
    assert.equal(hook.getAttribute("data-npoc-pending"), "0");
    assert.equal(hook.getAttribute("data-gpu-backend"), "canvas2d");
    assert.equal(hook.getAttribute("data-heatmap-path"), "cpu");
    assert.equal(hook.getAttribute("data-heatmap-fallback-reason"), "backend_unsupported");
    assert.equal(hook.getAttribute("data-footprint-available"), "true");

    const tailBefore = JSON.parse(hook.getAttribute("data-series-tail") ?? "[]");
    assert.equal(tailBefore.length, 5);
    assert.equal(tailBefore[0].time, bars[9].startTime);

    emitTrade({
      id: "dbg-tick-1",
      time: bars[9].startTime + 5000,
      price: 111.2,
      qty: 3,
      isBuy: true,
      market: MARKET,
      source: "live",
      receivedAt: bars[9].startTime + 5001,
    });
    await flushMicrotasks(2);
    env.win.runAllFrames();
    await flushMicrotasks(2);

    const tailAfter = JSON.parse(hook.getAttribute("data-series-tail") ?? "[]");
    assert.equal(tailAfter[0].close, 111.2);

    const rangeBefore = hook.getAttribute("data-visible-range");
    runtime.view.offsetX -= runtime.view.colWidth * 3;
    runtime.session.invalidate(ChartChange.Viewport);
    await flushMicrotasks(2);
    env.win.runAllFrames();
    await flushMicrotasks(2);
    assert.notEqual(hook.getAttribute("data-visible-range"), rangeBefore);
  } finally {
    handle.dispose();
  }
});

test("CE#510: debug hook disabled skips JSON.stringify, expensive attrs, and pan DOM writes across 100 live ticks + 60 pan frames", async (t) => {
  const { env, bars, hook, runtime, handle, emitTrade } = await mountTestChart(t, {
    exposeDebugGlobals: false,
  });

  const origStringify = JSON.stringify;
  let hookStringifyCalls = 0;
  JSON.stringify = (value, ...rest) => {
    const stack = new Error().stack ?? "";
    if (stack.includes("ChartRuntime")) {
      hookStringifyCalls += 1;
    }
    return origStringify(value, ...rest);
  };
  t.after(() => {
    JSON.stringify = origStringify;
  });

  try {
    // Production-mandatory attributes remain accurate right after mount.
    assert.equal(hook.getAttribute("data-series-len"), "10");
    assert.equal(hook.getAttribute("data-series-first"), String(bars[0].startTime));
    assert.equal(hook.getAttribute("data-series-last"), String(bars[9].startTime));
    assert.equal(hook.getAttribute("data-series-interval"), String(INTERVAL_MS));
    assert.equal(hook.getAttribute("data-market"), MARKET);
    assert.equal(hook.getAttribute("data-timeframe"), "15m");
    assert.equal(hook.getAttribute("data-npoc-count"), "1");
    assert.equal(hook.getAttribute("data-npoc-history-ready"), "true");
    assert.equal(hook.getAttribute("data-npoc-pending"), "0");
    assert.equal(hook.getAttribute("data-gpu-backend"), "canvas2d");
    assert.equal(hook.getAttribute("data-heatmap-path"), "cpu");
    assert.equal(hook.getAttribute("data-heatmap-fallback-reason"), "backend_unsupported");
    assert.equal(hook.getAttribute("data-footprint-available"), "true");
    assert.equal(hook.getAttribute("data-history-loading"), "false");
    assert.equal(hook.getAttribute("data-history-overlay"), "false");
    assert.equal(hook.getAttribute("data-history-background"), "false");

    // 100 live ticks (DataTail): 95 ticks on bar 9 + 5 ticks on new bar 10.
    hookStringifyCalls = 0;
    env.clearAttrWrites();
    const newBarStart = bars[9].startTime + INTERVAL_MS;
    for (let i = 0; i < 100; i++) {
      const barTime = i < 95 ? bars[9].startTime + 1000 + i : newBarStart + (i - 95);
      emitTrade({
        id: `prod-tick-${i}`,
        time: barTime,
        price: 111 + (i % 3) * 0.1,
        qty: 1,
        isBuy: i % 2 === 0,
        market: MARKET,
        source: "live",
        receivedAt: barTime + 10,
      });
      await flushMicrotasks(2);
      env.win.runAllFrames();
    }
    await flushMicrotasks(4);

    assert.equal(hookStringifyCalls, 0, "ChartRuntime hook JSON.stringify must not run on 100 live ticks in production");
    const expensiveTickWrites = env.attrWrites.filter((w) => EXPENSIVE_DEBUG_ATTRS.has(w.name));
    assert.equal(
      expensiveTickWrites.length,
      0,
      `expected 0 expensive debug setAttribute writes during 100 live ticks, got: ${expensiveTickWrites.map((w) => w.name).join(",")}`,
    );
    assert.equal(hook.getAttribute("data-series-len"), "11");
    assert.equal(hook.getAttribute("data-series-last"), String(newBarStart));

    // 60 pan frames (Viewport): 0 JSON.stringify and 0 total setAttribute mutations.
    hookStringifyCalls = 0;
    env.clearAttrWrites();
    for (let frame = 0; frame < 60; frame++) {
      runtime.view.offsetX -= 5;
      runtime.session.invalidate(ChartChange.Viewport);
      await flushMicrotasks(2);
      env.win.runAllFrames();
    }
    await flushMicrotasks(4);

    assert.equal(hookStringifyCalls, 0, "ChartRuntime hook JSON.stringify must not run on 60 pan frames in production");
    assert.equal(
      env.attrWrites.length,
      0,
      `expected 0 total setAttribute writes during 60 pan frames in production, got: ${env.attrWrites.map((w) => w.name).join(",")}`,
    );
  } finally {
    handle.dispose();
  }
});
