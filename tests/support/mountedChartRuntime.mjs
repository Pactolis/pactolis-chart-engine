// A mounted main-thread ChartRuntime with a fake DOM, a fake data source and fake
// services, for tests that need the real runtime (panel state, view config, HUD).
// The DOM fakes are the ones tests/testHookProductionCost510.test.mjs uses.
import assert from "node:assert/strict";
import { mountChartRuntime } from "../../dist/features/chart/ChartRuntime.js";
import { chartHost, configureChartHost } from "../../dist/features/chart/chartHost.js";
import { DrawingManager } from "../../dist/features/drawings/drawingManager.js";
import { createIndicatorPaneHeadersModel } from "../../dist/features/indicators/indicatorPaneHeaders.js";
import { useFakeChartDataSource } from "./fakeChartDataSource.mjs";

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

async function flushMicrotasks(n = 6) {
  for (let i = 0; i < n; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Mount a ChartRuntime on `panelState` with `bars` as its history.
 * `history` replaces the default answer (every read gets `bars`), `tradeBars` answers trade-bar
 * history reads (CE #533), `mountOptions` goes to `mountChartRuntime`, and `services` overrides
 * or adds service methods.
 * @param {import("node:test").TestContext} t
 * @param {{ market: string, priceStep: number, bars: any[], panelState: Record<string, any>, panelId?: string,
 *   history?: (query: Record<string, any>) => any, tradeBars?: (query: Record<string, any>) => any,
 *   mountOptions?: Record<string, any>, services?: Record<string, any> }} options
 */
export async function mountRuntimeForTest(t, {
  market, priceStep, bars, panelState, panelId = "mounted-runtime-test", history, tradeBars, mountOptions, services: serviceOverrides,
}) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }

  const dataSource = useFakeChartDataSource(t, {
    history: history ?? (() => ({
      bars: bars.map((bar) => ({ ...bar, cells: new Map(bar.cells) })),
      meta: { schemaVersion: 2, footprint: { allowed: true, available: true } },
    })),
    tradeBars,
  });

  const env = makeFakeDomEnv();
  let registeredRuntime = null;
  const stateChanges = [];
  configureChartHost({
    registerRuntime(_id, rt) { registeredRuntime = rt; },
    unregisterRuntime(_id, rt) { if (registeredRuntime === rt) registeredRuntime = null; },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => true,
    displayOptions: () => ({}),
  });

  const drawings = new DrawingManager(() => {});
  drawings.setMarket(market);
  const analysisContext = {
    market,
    profileSettings: { enabled: false },
    previousWeekStrategySettings: { enabled: false },
    previousWeekStrategyLevels: [],
    mondayRangeSettings: { enabled: false },
    mondayRangeLevels: [],
    nakedPocs: [],
    referenceLevels: [],
    drawings,
  };

  let tradeCb = null;
  const services = {
    subscribeToTrades(_market, cb) {
      tradeCb = cb;
      return () => { tradeCb = null; };
    },
    fetchPriceStep: async () => priceStep,
    fetchPriceStepResult: async () => ({ step: priceStep, resolved: true }),
    fetchPricePrecision: async () => 1,
    getAnalysisContext: () => analysisContext,
    notify() {},
    getAnalysisRevisionSnapshot: () => ({
      market,
      revision: 1,
      canonical: {
        status: "complete",
        market,
        runKey: `${market}|${priceStep}`,
        generation: 1,
        revision: 1,
        failedPeriods: [],
      },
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

  if (serviceOverrides) Object.assign(services, serviceOverrides);
  const handle = mountChartRuntime(env.panelRoot, { type: "chart", ...panelState }, services, panelId, surface, (next) => stateChanges.push(next), mountOptions);
  // Hooks run in registration order: dispose while the host is still configured, then restore it.
  t.after(() => {
    try {
      handle?.dispose?.();
    } finally {
      configureChartHost(prevHost);
    }
  });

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

  return {
    env,
    hook,
    dataSource,
    drawings,
    runtime: registeredRuntime,
    dataSource,
    handle,
    stateChanges,
    async settle() {
      await flushMicrotasks(4);
      env.win.runAllFrames();
      await flushMicrotasks(2);
    },
    emitTrade(trade) {
      assert.ok(tradeCb, "expected trade subscription callback");
      tradeCb(trade);
    },
  };
}
