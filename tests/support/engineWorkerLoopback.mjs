// A page and an engine worker in one Node process: a small DOM on one side, a worker scope on the
// other, and a message channel that copies what it carries the way a real one does (CE #842).
import { mountChartRuntime } from "../../dist/features/chart/ChartRuntime.js";
import { chartHost, configureChartHost } from "../../dist/features/chart/chartHost.js";
import { ChartEngineWorkerHost } from "../../dist/features/chart/engineWorker/engineWorkerHost.js";
import { startChartEngineWorker } from "../../dist/features/chart/engineWorker/engineWorker.js";
import { installPageRealm } from "../../dist/core/surface/surfaceRealm.js";
import { DEFAULT_ORDERBOOK_HEATMAP_SETTINGS } from "../../dist/core/orderbookHeatmap/settings.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../../dist/features/orderbook/heatmapSettingsSource.js";
import { DrawingManager } from "../../dist/features/drawings/drawingManager.js";
import { createIndicatorPaneHeadersModel } from "../../dist/features/indicators/indicatorPaneHeaders.js";
import { makeFake2dContext } from "./fakeChartDom.mjs";
import { useFakeChartDataSource } from "./fakeChartDataSource.mjs";

/** A 2D context that accepts every call, including ones the shared fake does not list. */
function context2d(canvas) {
  const gradient = { addColorStop() {} };
  const base = { ...makeFake2dContext(canvas), createLinearGradient: () => gradient, createPattern: () => null };
  return new Proxy(base, { get: (target, name) => (name in target ? target[name] : () => {}) });
}

export class FakeOffscreenCanvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.listeners = new Map();
  }
  getContext(kind) { return kind === "2d" ? (this.context ??= context2d(this)) : null; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  removeEventListener(type) { this.listeners.delete(type); }
}

class FakeNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.listeners = new Map();
    this.children = [];
    this.parentElement = null;
  }
  get parentNode() { return this.parentElement; }
  get isConnected() { return this.parentElement !== null; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  /** Runs the listeners here and, for a bubbling event, on every ancestor, the document and the window. */
  dispatchEvent(event) {
    // Node's own Event has a read-only target.
    Object.defineProperty(event, "target", { value: this, configurable: true });
    const { ownerDocument: doc } = this;
    const path = event.bubbles ? [...ancestors(this), doc, doc.defaultView] : [this];
    for (const node of path) for (const listener of [...(node.listeners.get(event.type) ?? [])]) listener(event);
    return !event.defaultPrevented;
  }
}

function ancestors(node) {
  const path = [];
  for (let next = node; next; next = next.parentElement) path.push(next);
  return path;
}

class FakeElement extends FakeNode {
  constructor(doc, tag) {
    super(doc);
    this.tagName = tag.toUpperCase();
    this.dataset = {};
    this.style = { cssText: "", cursor: "", zIndex: "", width: "", height: "" };
    this.attributes = new Map();
    const classes = new Set();
    this.classList = { add: (name) => classes.add(name), contains: (name) => classes.has(name) };
    this.width = 0;
    this.height = 0;
    this.captured = new Set();
    this.focused = 0;
    this.id = "";
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  insertBefore(child, before) {
    child.parentElement = this;
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  remove() {
    const siblings = this.parentElement?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceWith(next) {
    const siblings = this.parentElement.children;
    siblings[siblings.indexOf(this)] = next;
    next.parentElement = this.parentElement;
    this.parentElement = null;
  }
  closest(selector) { return ancestors(this).find((node) => node.classList?.contains(selector.slice(1))) ?? null; }
  querySelectorAll() { return []; }
  matches() { return false; }
  getBoundingClientRect() { return { ...this.ownerDocument.defaultView.box }; }
  getContext(kind) { return kind === "2d" ? (this.context ??= context2d(this)) : null; }
  setPointerCapture(id) { this.captured.add(id); }
  releasePointerCapture(id) { this.captured.delete(id); }
  hasPointerCapture(id) { return this.captured.has(id); }
  focus() { this.focused += 1; }
  transferControlToOffscreen() {
    if (this.offscreen) throw new Error("this canvas was handed over before");
    this.offscreen = new FakeOffscreenCanvas(300, 150);
    return this.offscreen;
  }
}

class Frames {
  constructor() {
    this.callbacks = new Map();
    this.nextId = 1;
  }
  request(callback) {
    this.callbacks.set(this.nextId, callback);
    return this.nextId++;
  }
  run() {
    const due = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of due) callback(performance.now());
  }
}

/** @param {{ search?: string, box?: { left: number, top: number, width: number, height: number } }} [options] */
export function createFakePage({ search = "?gpu=canvas2d", box = { left: 10, top: 20, width: 800, height: 600 } } = {}) {
  const frames = new Frames();
  const doc = new FakeNode(null);
  const win = Object.assign(new FakeNode(null), {
    document: doc,
    box,
    devicePixelRatio: 1,
    location: { search },
    performance,
    CustomEvent,
    MouseEvent: class extends Event { constructor(type, init) { super(type, init); Object.assign(this, { clientX: init.clientX, clientY: init.clientY, button: 0 }); } },
    ratioListeners: new Set(),
    sizeObservers: new Set(),
    viewObservers: new Set(),
    matchMedia: () => ({
      matches: false,
      addEventListener: (_type, listener) => win.ratioListeners.add(listener),
      removeEventListener: (_type, listener) => win.ratioListeners.delete(listener),
    }),
    requestAnimationFrame: (callback) => frames.request(callback),
    cancelAnimationFrame: (id) => frames.callbacks.delete(id),
    ResizeObserver: class {
      constructor(listener) { this.report = () => listener([]); }
      observe() { win.sizeObservers.add(this.report); }
      disconnect() { win.sizeObservers.delete(this.report); }
    },
    IntersectionObserver: class {
      constructor(listener) { this.report = (isIntersecting) => listener([{ isIntersecting }]); }
      observe() { win.viewObservers.add(this.report); }
      disconnect() { win.viewObservers.delete(this.report); }
    },
  });
  Object.assign(doc, {
    ownerDocument: doc,
    defaultView: win,
    visibilityState: "visible",
    createElement: (tag) => new FakeElement(doc, tag),
    getElementById: () => null,
  });
  doc.head = new FakeElement(doc, "head");
  const body = new FakeElement(doc, "body");
  return { doc, win, frames, body, createRoot: () => body.appendChild(new FakeElement(doc, "div")) };
}

/** Copies a message as `postMessage` does: functions cannot travel, and canvases only when transferred. */
export function copyMessage(value, transfer = []) {
  if (typeof value === "function") throw new DOMException("a function cannot be cloned", "DataCloneError");
  if (value instanceof FakeOffscreenCanvas) {
    if (!transfer.includes(value)) throw new DOMException("the canvas was not transferred", "DataCloneError");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => copyMessage(item, transfer));
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyMessage(item, transfer)]));
  }
  return structuredClone(value);
}

/** One worker: what the page holds and what its script sees as its global scope. */
export class FakeWorker {
  constructor(start) {
    this.frames = new Frames();
    this.pageListeners = new Map();
    this.scopeListeners = new Map();
    this.terminated = false;
    /** While true the worker's thread is stuck: nothing it is sent is handled. */
    this.hangs = false;
    this.received = [];
    this.sent = [];
    this.scope = {
      addEventListener: (type, listener) => this.scopeListeners.set(type, listener),
      postMessage: (message) => {
        const data = copyMessage(message);
        this.sent.push(data);
        setImmediate(() => { if (!this.terminated) this.pageListeners.get("message")?.({ data }); });
      },
      requestAnimationFrame: (callback) => this.frames.request(callback),
      cancelAnimationFrame: (id) => this.frames.callbacks.delete(id),
    };
    // The script of a real worker runs later than the constructor returns, too.
    setImmediate(() => start(this.scope));
  }
  addEventListener(type, listener) { this.pageListeners.set(type, listener); }
  postMessage(message, transfer = []) {
    const data = copyMessage(message, transfer);
    this.received.push(data);
    setImmediate(() => { if (!this.terminated && !this.hangs) this.scopeListeners.get("message")?.({ data }); });
  }
  terminate() { this.terminated = true; }
  fail(message) { this.pageListeners.get("error")?.({ message, preventDefault() {} }); }
}

const cleanups = new WeakMap();

/** Runs at the end of the test, last registered first: a chart must go before the host it was mounted with. */
function atEnd(t, cleanup) {
  let list = cleanups.get(t);
  if (!list) {
    cleanups.set(t, list = []);
    t.after(async () => { for (const next of [...list].reverse()) await next(); });
  }
  list.push(cleanup);
}

const wait = () => new Promise((resolve) => setImmediate(resolve));

function setGlobals(t, values) {
  const before = Object.keys(values).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  atEnd(t, () => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
}

export const MARKET = "BINANCE_FUTURES:btcusdt";

/** Services and host as a worker's script would set them up; `runtimes` collects what they mounted. `bars` may be a promise. */
export function useEngineHost(t, bars) {
  const runtimes = new Map();
  const configured = (read) => { try { return read(); } catch { return null; } };
  const previous = configured(chartHost);
  const previousHeatmap = configured(orderbookHeatmapSettingsSource);
  configureOrderbookHeatmapSettingsSource({ settingsFor: () => DEFAULT_ORDERBOOK_HEATMAP_SETTINGS, onChange: () => () => {} });
  useFakeChartDataSource({ after: (cleanup) => atEnd(t, cleanup) }, {
    history: async () => ({
      bars: (await bars).map((bar) => ({ ...bar, cells: new Map(bar.cells) })),
      meta: { schemaVersion: 2, footprint: { allowed: true, available: true } },
    }),
  });
  configureChartHost({
    registerRuntime: (id, runtime) => runtimes.set(id, runtime),
    unregisterRuntime: (id, runtime) => { if (runtimes.get(id) === runtime) runtimes.delete(id); },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => false,
  });
  atEnd(t, () => {
    configureChartHost(previous);
    configureOrderbookHeatmapSettingsSource(previousHeatmap);
  });
  setGlobals(t, { HTMLElement: FakeElement, Element: FakeElement, Node: FakeNode, OffscreenCanvas: FakeOffscreenCanvas });

  const createServices = () => {
    const drawings = new DrawingManager(() => {});
    drawings.setMarket(MARKET);
    const context = {
      market: MARKET,
      profileSettings: { enabled: false },
      previousWeekStrategySettings: { enabled: false },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: false },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
      drawings,
    };
    return {
      subscribeToTrades: () => () => {},
      fetchPriceStep: async () => 10,
      fetchPriceStepResult: async () => ({ step: 10, resolved: true }),
      fetchPricePrecision: async () => 1,
      getAnalysisContext: () => context,
      notify() {},
      getAnalysisRevisionSnapshot: () => ({
        market: MARKET,
        revision: 1,
        canonical: { status: "complete", market: MARKET, runKey: `${MARKET}|10`, generation: 1, revision: 1, failedPeriods: [] },
      }),
      subscribeAnalysis: () => () => {},
      subscribeAnalysisRevision: () => () => {},
      updateAnalysisFromSeries() {},
      fetchNpocSnapshot: async () => ({ levels: [] }),
      notifyActiveMarket() {},
      notifyInteractiveCandlesReady() {},
      notifyInteractiveHistorySettled() {},
      triggerAutoSync() {},
      isFootprintSyncBusy: () => false,
      notifyBarClose() {},
      drawings,
    };
  };
  return { runtimes, createServices };
}

export function createSurfaceModel() {
  return { status: "loading", historyOverlay: false, historyBackground: false, indicatorHeaders: createIndicatorPaneHeadersModel() };
}

export const panelState = (overrides = {}) => ({
  type: "chart", market: MARKET, timeframe: "1h", chartType: "candlestick", priceStep: 10, ...overrides,
});

/**
 * A page whose charts run in fake workers.
 * @param {import("node:test").TestContext} t
 * @param {{ bars: any[] | Promise<any[]>, page?: ReturnType<typeof createFakePage>, host?: Record<string, any>, services?: (panel: any, create: () => any) => any }} options
 */
export function createEngineWorkerPage(t, { bars, page = createFakePage(), host: hostOptions = {}, services }) {
  const engine = useEngineHost(t, bars);
  const workers = [];
  const errors = [];
  /** The services each panel was given, by panel id. */
  const mountedServices = new Map();
  const host = new ChartEngineWorkerHost({
    createWorker() {
      const worker = new FakeWorker((scope) => startChartEngineWorker({
        scope,
        services(panel) {
          const made = services ? services(panel, engine.createServices) : engine.createServices();
          mountedServices.set(panel.panelId, made);
          return made;
        },
      }));
      workers.push(worker);
      return worker;
    },
    onError: (message) => errors.push(message),
    ...hostOptions,
  });
  const handles = [];
  atEnd(t, async () => {
    for (const handle of handles) handle.dispose();
    await settle();
    installPageRealm(null);
  });

  /** Lets messages, promises and frames on both sides run until things are quiet. */
  async function settle(rounds = 12) {
    for (let round = 0; round < rounds; round++) {
      for (let turn = 0; turn < 3; turn++) await wait();
      for (const worker of workers) if (!worker.terminated && !worker.hangs) worker.frames.run();
      page.frames.run();
    }
    for (let turn = 0; turn < 3; turn++) await wait();
  }

  return {
    page,
    host,
    workers,
    errors,
    runtimes: engine.runtimes,
    services: mountedServices,
    settle,
    mount(panelId, { state = panelState(), ...options } = {}) {
      const root = page.createRoot();
      const surface = createSurfaceModel();
      const handle = host.mount(root, state, panelId, surface, options);
      handles.push(handle);
      return { root, surface, handle, canvas: root.children.at(-1), hook: root.children[0] };
    },
  };
}

/** The same chart on the main thread of an equal page. */
export async function mountOnPage(t, { bars, page = createFakePage(), panelId = "main", state = panelState() }) {
  const engine = useEngineHost(t, bars);
  const root = page.createRoot();
  const surface = createSurfaceModel();
  const services = engine.createServices();
  const handle = mountChartRuntime(root, state, services, panelId, surface);
  atEnd(t, () => handle.dispose());
  const settle = async (rounds = 12) => {
    for (let round = 0; round < rounds; round++) {
      for (let turn = 0; turn < 3; turn++) await wait();
      page.frames.run();
    }
  };
  await settle();
  return { page, root, surface, settle, runtime: engine.runtimes.get(panelId), canvas: root.children.at(-1), hook: root.children[0], drawings: services.drawings };
}

/** Dispatches the events a browser fires for one user action. */
export function pointer(canvas, type, x, y, init = {}) {
  const event = new Event(type, { bubbles: type !== "pointerleave" && type !== "pointerenter", cancelable: true });
  const { left, top } = canvas.getBoundingClientRect();
  Object.assign(event, {
    clientX: left + x, clientY: top + y, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, pointerType: "mouse",
    altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 0, deltaMode: 0, ...init,
  });
  canvas.dispatchEvent(event);
  if ((type === "pointerup" || type === "pointercancel") && canvas.captured.delete(event.pointerId)) pointer(canvas, "lostpointercapture", x, y, init);
  return event;
}

export function key(target, name, init = {}, type = "keydown") {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { key: name, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, ...init });
  target.dispatchEvent(event);
  return event;
}
