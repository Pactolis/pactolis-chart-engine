import test from "node:test";
import assert from "node:assert/strict";

import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import {
  configureGlobalRenderScheduler,
  getGlobalRenderScheduler,
  getGlobalRenderSchedulerConfig,
  GlobalRenderScheduler,
  resetGlobalRenderSchedulerConfig,
} from "../dist/features/chart/globalRenderScheduler.js";
import {
  DEFAULT_INTERACTION_QUALITY_POLICY,
  InteractionQualityController,
} from "../dist/core/render/interactionQuality.js";
import { mountChartRuntime } from "../dist/features/chart/ChartRuntime.js";
import { chartHost, configureChartHost } from "../dist/features/chart/chartHost.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { createIndicatorPaneHeadersModel } from "../dist/features/indicators/indicatorPaneHeaders.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

const MARKET = "BINANCE_FUTURES:btcusdt";

function hashColor(color) {
  const s = String(color ?? "#000");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return [
    (h >>> 24) & 0xff,
    (h >>> 16) & 0xff,
    (h >>> 8) & 0xff,
    (h & 0xff) || 255,
  ];
}

function makePixelCanvas(width = 640, height = 360, ownerDocument = null) {
  const calls = [];
  const stack = [];
  let tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  let clipRect = null;
  let pendingRect = null;
  let pixels = new Uint8ClampedArray(Math.max(1, width * height * 4));

  const canvas = {
    width,
    height,
    ownerDocument,
    style: { cssText: "", width: "", height: "", cursor: "" },
    dataset: {},
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    getContext(kind) {
      return kind === "2d" ? ctx : null;
    },
  };

  const ensureBuffer = () => {
    const needed = Math.max(1, canvas.width * canvas.height * 4);
    if (pixels.length !== needed) {
      pixels = new Uint8ClampedArray(needed);
    }
  };

  const boundsForRect = (x, y, w, h) => {
    ensureBuffer();
    const x0 = Math.floor(x * tx.a + tx.e);
    const y0 = Math.floor(y * tx.d + tx.f);
    const x1 = Math.ceil((x + w) * tx.a + tx.e);
    const y1 = Math.ceil((y + h) * tx.d + tx.f);
    const cx0 = clipRect ? Math.max(0, clipRect.x, x0) : Math.max(0, x0);
    const cy0 = clipRect ? Math.max(0, clipRect.y, y0) : Math.max(0, y0);
    const cx1 = clipRect ? Math.min(canvas.width, clipRect.x + clipRect.w, x1) : Math.min(canvas.width, x1);
    const cy1 = clipRect ? Math.min(canvas.height, clipRect.y + clipRect.h, y1) : Math.min(canvas.height, y1);
    return { cx0, cy0, cx1, cy1 };
  };

  const paintRect = (x, y, w, h, rgba) => {
    const { cx0, cy0, cx1, cy1 } = boundsForRect(x, y, w, h);
    for (let py = cy0; py < cy1; py++) {
      for (let px = cx0; px < cx1; px++) {
        const idx = (py * canvas.width + px) * 4;
        pixels[idx] = rgba[0];
        pixels[idx + 1] = rgba[1];
        pixels[idx + 2] = rgba[2];
        pixels[idx + 3] = rgba[3];
      }
    }
  };

  const ctx = {
    canvas,
    calls,
    get pixels() {
      ensureBuffer();
      return pixels;
    },
    fillStyle: "#000",
    strokeStyle: "#000",
    font: "12px monospace",
    textAlign: "left",
    textBaseline: "alphabetic",
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
    save() {
      stack.push({
        fillStyle: this.fillStyle,
        strokeStyle: this.strokeStyle,
        font: this.font,
        textAlign: this.textAlign,
        textBaseline: this.textBaseline,
        lineWidth: this.lineWidth,
        globalAlpha: this.globalAlpha,
        tx: { ...tx },
        clipRect: clipRect ? { ...clipRect } : null,
      });
    },
    restore() {
      const prev = stack.pop();
      if (prev) {
        this.fillStyle = prev.fillStyle;
        this.strokeStyle = prev.strokeStyle;
        this.font = prev.font;
        this.textAlign = prev.textAlign;
        this.textBaseline = prev.textBaseline;
        this.lineWidth = prev.lineWidth;
        this.globalAlpha = prev.globalAlpha;
        tx = prev.tx;
        clipRect = prev.clipRect;
      }
    },
    getTransform() {
      return { ...tx };
    },
    setTransform(a, b, c, d, e, f) {
      if (typeof a === "number") {
        tx = { a, b, c, d, e, f };
        calls.push({ op: "setTransform", a, b, c, d, e, f });
      }
    },
    beginPath() {
      pendingRect = null;
      calls.push({ op: "beginPath" });
    },
    closePath() {},
    rect(x, y, w, h) {
      pendingRect = {
        x: Math.floor(x * tx.a + tx.e),
        y: Math.floor(y * tx.d + tx.f),
        w: Math.ceil(w * tx.a),
        h: Math.ceil(h * tx.d),
      };
      calls.push({ op: "rect", x, y, w, h });
    },
    clip() {
      if (pendingRect) {
        clipRect = pendingRect;
      }
      calls.push({ op: "clip" });
    },
    clearRect(x, y, w, h) {
      calls.push({ op: "clearRect", x, y, w, h });
      paintRect(x, y, w, h, [0, 0, 0, 0]);
    },
    fillRect(x, y, w, h) {
      calls.push({ op: "fillRect", x, y, w, h, fillStyle: this.fillStyle });
      paintRect(x, y, w, h, hashColor(this.fillStyle));
    },
    strokeRect(x, y, w, h) {
      calls.push({ op: "strokeRect", x, y, w, h });
      paintRect(x, y, 1, h, hashColor(this.strokeStyle));
    },
    moveTo() {},
    lineTo() {},
    roundRect() {},
    arc() {},
    fill() {},
    stroke() {
      calls.push({ op: "stroke", strokeStyle: this.strokeStyle });
    },
    setLineDash() {},
    fillText(text, x, y) {
      const s = String(text);
      calls.push({ op: "fillText", text: s, x, y });
      ownerDocument?.recordedTexts?.push({ canvas: ctx.canvas, text: s, font: this.font, x, y });
      const rgba = hashColor(`${this.fillStyle}:${s}`);
      paintRect(x, y - 4, Math.max(2, s.length * 4), 8, rgba);
    },
    strokeText() {},
    measureText(text) {
      return { width: String(text ?? "").length * 7 };
    },
    drawImage(img, ...args) {
      calls.push({ op: "drawImage", image: img, args });
      const srcCtx = img?.recordedCtx;
      if (!srcCtx) return;
      const srcPixels = srcCtx.pixels;
      const srcW = img.width;
      const srcH = img.height;
      ensureBuffer();
      if (args.length === 2) {
        const [dx, dy] = args;
        const ox = Math.floor(dx);
        const oy = Math.floor(dy);
        for (let py = 0; py < srcH; py++) {
          const ty = oy + py;
          if (ty < 0 || ty >= canvas.height) continue;
          if (clipRect && (ty < clipRect.y || ty >= clipRect.y + clipRect.h)) continue;
          for (let px = 0; px < srcW; px++) {
            const txp = ox + px;
            if (txp < 0 || txp >= canvas.width) continue;
            if (clipRect && (txp < clipRect.x || txp >= clipRect.x + clipRect.w)) continue;
            const sIdx = (py * srcW + px) * 4;
            const dIdx = (ty * canvas.width + txp) * 4;
            if (srcPixels[sIdx + 3] > 0) {
              pixels[dIdx] = srcPixels[sIdx];
              pixels[dIdx + 1] = srcPixels[sIdx + 1];
              pixels[dIdx + 2] = srcPixels[sIdx + 2];
              pixels[dIdx + 3] = srcPixels[sIdx + 3];
            }
          }
        }
      } else if (args.length === 8) {
        const [sx, sy, sw, sh, dx, dy] = args;
        for (let py = 0; py < sh; py++) {
          const syy = Math.floor(sy + py);
          const dyy = Math.floor(dy + py);
          if (syy < 0 || syy >= srcH || dyy < 0 || dyy >= canvas.height) continue;
          if (clipRect && (dyy < clipRect.y || dyy >= clipRect.y + clipRect.h)) continue;
          for (let px = 0; px < sw; px++) {
            const sxx = Math.floor(sx + px);
            const dxx = Math.floor(dx + px);
            if (sxx < 0 || sxx >= srcW || dxx < 0 || dxx >= canvas.width) continue;
            if (clipRect && (dxx < clipRect.x || dxx >= clipRect.x + clipRect.w)) continue;
            const sIdx = (syy * srcW + sxx) * 4;
            const dIdx = (dyy * canvas.width + dxx) * 4;
            if (srcPixels[sIdx + 3] > 0) {
              pixels[dIdx] = srcPixels[sIdx];
              pixels[dIdx + 1] = srcPixels[sIdx + 1];
              pixels[dIdx + 2] = srcPixels[sIdx + 2];
              pixels[dIdx + 3] = srcPixels[sIdx + 3];
            }
          }
        }
      }
    },
    createImageData(w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    getImageData(_x, _y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData() {},
  };
  canvas.recordedCtx = ctx;
  return { canvas, ctx };
}

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

function makeFakeDomEnv(dpr = 1) {
  let nextRafId = 1;
  let nowMs = 1000;
  const rafs = new Map();
  let doc;

  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    let pixelCtx = null;
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      dataset: {},
      className: "",
      tabIndex: -1,
      textContent: "",
      width: 640,
      height: 360,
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
        if (!pixelCtx) {
          const built = makePixelCanvas(el.width || 640, el.height || 360, doc);
          built.canvas.width = el.width;
          built.canvas.height = el.height;
          pixelCtx = built.ctx;
          Object.defineProperty(pixelCtx, "canvas", { value: el });
          el.recordedCtx = pixelCtx;
        }
        return pixelCtx;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360, x: 0, y: 0 };
      },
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
    recordedTexts: [],
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => doc.head.children.find((n) => n.id === id) ?? null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.head = makeNode("head");

  const win = {
    devicePixelRatio: dpr,
    location: { search: "?gpu=canvas2d" },
    performance: {
      now: () => nowMs,
    },
    document: doc,
    ResizeObserver: FakeResizeObserver,
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
    queuedRafCount: () => rafs.size,
    runNextFrame(ts = nowMs) {
      const entry = rafs.entries().next().value;
      if (!entry) return false;
      const [id, cb] = entry;
      rafs.delete(id);
      cb(ts);
      return true;
    },
    flushAllRafs(maxRounds = 8) {
      let ran = 0;
      for (let i = 0; i < maxRounds && rafs.size > 0; i++) {
        const ids = [...rafs.keys()];
        for (const id of ids) {
          const cb = rafs.get(id);
          if (!cb) continue;
          rafs.delete(id);
          cb(nowMs);
          ran++;
        }
      }
      return ran;
    },
    setNowMs(next) { nowMs = next; },
    advanceNowMs(delta) { nowMs += delta; },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;
  return { doc, win, makeContainer: () => makeNode("div") };
}

function makeFootprintBars(count = 10, basePrice = 50_000) {
  const currentBucket = Math.floor(Date.now() / 60_000) * 60_000;
  const baseTime = currentBucket - (count - 1) * 60_000;
  return Array.from({ length: count }, (_, idx) => {
    const startTime = baseTime + idx * 60_000;
    const cells = new Map([
      [basePrice, { priceBin: basePrice, buyVol: 18 + idx, sellVol: 12 + idx, count: 6 }],
      [basePrice + 10, { priceBin: basePrice + 10, buyVol: 24 + idx, sellVol: 14 + idx, count: 5 }],
    ]);
    return {
      startTime,
      open: basePrice,
      high: basePrice + 20,
      low: basePrice - 10,
      close: basePrice + 10,
      volume: 68 + idx * 4,
      delta: 16,
      count: 11,
      liquidationBuyVol: 0,
      liquidationSellVol: 0,
      cells,
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
    };
  });
}

function makeWorkerHistoryBars(count = 10, basePrice = 50_000) {
  const baseTime = 1_700_000_000_000;
  return Array.from({ length: count }, (_, idx) => ({
    time: baseTime + idx * 60_000,
    open: basePrice,
    high: basePrice + 20,
    low: basePrice - 10,
    close: basePrice + 10,
    volume: 68 + idx * 4,
    delta: 16,
    count: 11,
    cells: [
      [basePrice, 18 + idx, 12 + idx],
      [basePrice + 10, 24 + idx, 14 + idx],
    ],
  }));
}

function makeRuntimeHarness(t, bars) {
  let prevHost = null;
  try { prevHost = chartHost(); } catch { prevHost = null; }
  const disposables = [];
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (let i = disposables.length - 1; i >= 0; i--) {
      disposables[i].dispose();
    }
    configureChartHost(prevHost);
  };
  t.after(cleanup);
  useFakeChartDataSource(t, { history: () => bars, liveOhlc: () => [] });

  const runtimes = new Map();
  configureChartHost({
    registerRuntime(id, rt) { runtimes.set(id, rt); },
    unregisterRuntime(id, rt) { if (runtimes.get(id) === rt) runtimes.delete(id); },
    indicatorsChanged() {},
    setDataDegraded() {},
    isFootprintAutoFillEnabled: () => false,
    getPairChartType: () => undefined,
    setPairChartType() {},
    exposeDebugGlobals: () => false,
  });

  const env = makeFakeDomEnv(1);
  let tradeListener = null;

  const makeServices = () => {
    const drawings = new DrawingManager(() => {});
    return {
      subscribeToTrades(_market, cb) {
        tradeListener = cb;
        return () => {
          if (tradeListener === cb) tradeListener = null;
        };
      },
      fetchPriceStep: async () => 10,
      fetchPriceStepResult: async () => ({ step: 10, resolved: true }),
      fetchPricePrecision: async () => 1,
      getAnalysisContext: () => ({
        market: MARKET,
        profileSettings: { enabled: false },
        previousWeekStrategySettings: { enabled: false },
        previousWeekStrategyLevels: [],
        mondayRangeSettings: { enabled: false },
        mondayRangeLevels: [],
        nakedPocs: [],
        referenceLevels: [],
        drawings,
      }),
      notify() {},
      getAnalysisRevisionSnapshot: () => ({
        market: MARKET,
        revision: 1,
        canonical: { status: "complete", market: MARKET, runKey: `${MARKET}|10`, generation: 1, revision: 1, failedPeriods: [] },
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
  };

  return {
    env,
    runtimes,
    makeServices,
    cleanup,
    track(disposable) {
      disposables.push(disposable);
      return disposable;
    },
    emitTrade(trade) { tradeListener?.(trade); },
  };
}

async function waitUntilReady(surface) {
  for (let i = 0; i < 40 && surface.status === "loading"; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(surface.status, "ready");
}

async function waitForMountedHistory(surface, panelRoot, runtime, win) {
  await waitUntilReady(surface);
  const hook = panelRoot.children.find((el) => el.getAttribute("data-testid") === "chart-hook");
  for (let i = 0; i < 60; i++) {
    win.flushAllRafs();
    if (
      runtime.pipeline.series.length > 0
      && hook?.getAttribute("data-history-loading") === "false"
    ) {
      break;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  win.flushAllRafs();
  assert.ok(runtime.pipeline.series.length > 0, "expected initial history bars to load");
  runtime.invalidate(ChartChange.All);
  win.flushAllRafs();
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(data) {
      for (const fn of [...listenersB]) fn({ data });
    },
    addEventListener(_type, fn) { listenersA.add(fn); },
    removeEventListener(_type, fn) { listenersA.delete(fn); },
    start() {},
    close() {},
  };
  const portB = {
    postMessage(data) {
      for (const fn of [...listenersA]) fn({ data });
    },
    addEventListener(_type, fn) { listenersB.add(fn); },
    removeEventListener(_type, fn) { listenersB.delete(fn); },
    start() {},
    close() {},
  };
  return { portA, portB };
}

function makeWorkerRuntimeEnv({
  panelId = "worker-509",
  partialTailRedrawEnabled,
  interactionQuality,
  bars = makeWorkerHistoryBars(10, 50_000),
  width = 900,
  height = 520,
} = {}) {
  const mainPorts = makePortPair();
  const ingressPorts = makePortPair();
  const historyPorts = makePortPair();
  const docLike = {
    recordedTexts: [],
    createElement: () => makePixelCanvas(width, height, docLike).canvas,
  };
  const canvases = [];
  const createScratchCanvas = () => {
    const built = makePixelCanvas(width, height, docLike);
    canvases.push(built);
    return built.canvas;
  };

  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: MARKET,
    timeframe: "1m",
    intervalMs: 60_000,
    priceStep: 10,
    pricePrecision: 1,
    backendPreference: "canvas2d",
    createScratchCanvas,
  });
  runtime.attachPorts({
    mainPort: mainPorts.portB,
    ingressPort: ingressPorts.portB,
    historyPort: historyPorts.portB,
  });

  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
  bridge.attachPorts({
    mainPort: mainPorts.portA,
    ingressPort: ingressPorts.portA,
    historyPort: historyPorts.portA,
  });

  const surfaces = [
    { role: "gpu-scene", zIndex: 1, width, height, dpr: 1 },
    { role: "annotation", zIndex: 2, width, height, dpr: 1 },
    { role: "interaction", zIndex: 3, width, height, dpr: 1 },
  ];
  bridge.sendInit(surfaces, { width, height, dpr: 1 }, {
    backendPreference: "canvas2d",
    ...(partialTailRedrawEnabled !== undefined ? { partialTailRedrawEnabled } : {}),
    ...(interactionQuality !== undefined ? { interactionQuality } : {}),
  });

  let historySeq = 1;
  let ingressSeq = 1;
  const loadHistory = () => {
    historyPorts.portA.postMessage({
      channel: "history",
      kind: "history:chunk",
      panelId,
      marketId: MARKET,
      generation: 0,
      seq: historySeq++,
      revision: 1,
      payload: {
        timeframe: "1m",
        bars,
        hasMore: false,
        chunkIndex: 0,
      },
    });
  };

  const sendTick = (price, size, timestamp, side = "buy") => {
    ingressPorts.portA.postMessage({
      channel: "ingress",
      kind: "ingress:tick",
      panelId,
      marketId: MARKET,
      generation: 0,
      seq: ingressSeq++,
      revision: ingressSeq,
      payload: { price, size, timestamp, side },
    });
  };

  return {
    runtime,
    bridge,
    canvases,
    width,
    height,
    countAnnotationTexts: (sinceIdx = 0) =>
      docLike.recordedTexts
        .slice(sinceIdx)
        .filter((e) => e.canvas !== canvases[0]?.canvas && e.canvas !== canvases[2]?.canvas)
        .length,
    countFootprintCellTexts: (sinceIdx = 0) =>
      docLike.recordedTexts
        .slice(sinceIdx)
        .filter((e) => e.canvas !== canvases[0]?.canvas && e.canvas !== canvases[2]?.canvas && String(e.font).includes("Menlo"))
        .length,
    getTextCursor: () => docLike.recordedTexts.length,
    getAnnotationCtx: () => canvases[1]?.ctx,
    loadHistory,
    sendTick,
  };
}

function assertRegionPixelsEqual(actualPixels, expectedPixels, width, xStart, xEnd, yStart, yEnd, label) {
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const idx = (y * width + x) * 4;
      if (
        actualPixels[idx] !== expectedPixels[idx]
        || actualPixels[idx + 1] !== expectedPixels[idx + 1]
        || actualPixels[idx + 2] !== expectedPixels[idx + 2]
        || actualPixels[idx + 3] !== expectedPixels[idx + 3]
      ) {
        assert.fail(
          `${label}: pixel mismatch at (${x},${y}) got [${actualPixels[idx]},${actualPixels[idx + 1]},${actualPixels[idx + 2]},${actualPixels[idx + 3]}] expected [${expectedPixels[idx]},${expectedPixels[idx + 1]},${expectedPixels[idx + 2]},${expectedPixels[idx + 3]}]`,
        );
      }
    }
  }
}

test("#509 exports: package exposes globalRenderScheduler and interactionQuality subpath entries; only the scheduler is on by default", async () => {
  const schedulerMod = await import("@pactolis/chart-engine/features/chart/globalRenderScheduler");
  assert.equal(typeof schedulerMod.configureGlobalRenderScheduler, "function");
  assert.equal(typeof schedulerMod.getGlobalRenderSchedulerConfig, "function");
  assert.equal(typeof schedulerMod.resetGlobalRenderSchedulerConfig, "function");
  assert.equal(typeof schedulerMod.getGlobalRenderScheduler, "function");
  assert.equal(typeof schedulerMod.GlobalRenderScheduler, "function");
  assert.equal(schedulerMod.getGlobalRenderSchedulerConfig().enabled, true);

  const qualityMod = await import("@pactolis/chart-engine/core/render/interactionQuality");
  assert.equal(typeof qualityMod.InteractionQualityController, "function");
  assert.equal(qualityMod.DEFAULT_INTERACTION_QUALITY_POLICY.enabled, false);
});

test("#509 default OFF regression: main-thread and worker runtimes preserve baseline draw calls when options are omitted", async (t) => {
  resetGlobalRenderSchedulerConfig();
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  t.after(() => {
    resetGlobalRenderSchedulerConfig();
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: false });
  });

  // 1. Main-thread ChartRuntime default OFF
  const bars = makeFootprintBars(8, 50_000);
  const harness = makeRuntimeHarness(t, bars);
  const panelRoot = harness.env.makeContainer();
  const surface = {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };

  const handle = harness.track(mountChartRuntime(
    panelRoot,
    {
      type: "chart",
      market: MARKET,
      timeframe: "1m",
      scaleMode: "linear",
      chartType: "footprint",
      candles: true,
    },
    harness.makeServices(),
    "panel-default-off",
    surface,
  ));
  await waitUntilReady(surface);

  const runtime = harness.runtimes.get("panel-default-off");
  assert.ok(runtime);
  assert.equal(getGlobalRenderSchedulerConfig().enabled, true);
  assert.equal(runtime.isPartialTailRedrawEnabled(), false);
  assert.equal(runtime.getInteractionQualityController(), null);

  await waitForMountedHistory(surface, panelRoot, runtime, harness.env.win);
  const annotationCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "annotation");
  const interactionCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "interaction");
  const annotationCtx = annotationCanvas.recordedCtx;

  const lastBarTime = bars[bars.length - 1].startTime;
  const baselineCalls = annotationCtx.calls.length;
  harness.emitTrade({ time: lastBarTime + 1000, price: 50_005, qty: 2, isBuyerMaker: false, id: "t-def-1" });
  harness.env.win.flushAllRafs();

  const tailCalls = annotationCtx.calls.slice(baselineCalls);
  const fullClear = tailCalls.find((c) => c.op === "clearRect");
  assert.deepEqual(fullClear, { op: "clearRect", x: 0, y: 0, w: 640, h: 360 });
  const counters = snapshotPerformanceTelemetry().counters;
  assert.equal(counters["chart.annotation.partial.hit"], undefined);
  assert.ok(counters["chart.scheduler.frames"] > 0, "a mounted chart draws through the shared scheduler");

  // Fast pointer drag must NOT reduce footprint text when interactionQuality is default OFF.
  interactionCanvas.dispatchEvent({ type: "pointermove", pointerId: 1, button: 0, clientX: 200, clientY: 150 });
  harness.env.win.flushAllRafs();
  const styleBaseStart = annotationCtx.calls.length;
  runtime.invalidate(ChartChange.Style);
  harness.env.win.flushAllRafs();
  const baselineTexts = annotationCtx.calls.slice(styleBaseStart).filter((c) => c.op === "fillText").length;
  assert.ok(baselineTexts > 0);
  interactionCanvas.dispatchEvent({ type: "pointerdown", pointerId: 1, button: 0, clientX: 200, clientY: 150 });
  for (let i = 1; i <= 4; i++) {
    harness.env.win.advanceNowMs(16);
    const cx = i % 2 === 1 ? 240 : 200;
    interactionCanvas.dispatchEvent({ type: "pointermove", pointerId: 1, button: 0, clientX: cx, clientY: 150 });
  }
  interactionCanvas.dispatchEvent({ type: "pointerup", pointerId: 1, button: 0, clientX: 200, clientY: 150 });
  const dragStart = annotationCtx.calls.length;
  runtime.invalidate(ChartChange.Style);
  harness.env.win.flushAllRafs();
  const dragTexts = annotationCtx.calls.slice(dragStart).filter((c) => c.op === "fillText").length;
  assert.equal(dragTexts, baselineTexts);

  // 2. Worker ChartWorkerPanelRuntime default OFF
  const workerEnv = makeWorkerRuntimeEnv({ panelId: "worker-default-off" });
  t.after(() => workerEnv.runtime.dispose());
  await workerEnv.runtime.waitUntilReady();
  assert.equal(workerEnv.runtime.isPartialTailRedrawEnabled(), false);
  assert.equal(workerEnv.runtime.getInteractionQualityController(), null);

  workerEnv.loadHistory();
  workerEnv.runtime.renderNow();
  const wCtx = workerEnv.getAnnotationCtx();
  const wBaselineLen = wCtx.calls.length;
  workerEnv.sendTick(50_005, 3, bars[bars.length - 1].startTime + 2000, "buy");
  workerEnv.runtime.renderNow();
  const wTailCalls = wCtx.calls.slice(wBaselineLen);
  assert.deepEqual(wTailCalls.find((c) => c.op === "clearRect"), { op: "clearRect", x: 0, y: 0, w: workerEnv.width, h: workerEnv.height });
  workerEnv.bridge.sendInput({ type: "pointermove", x: 200, y: 150, timestamp: 950 });
  workerEnv.runtime.renderNow();
  const wStyleStart = wCtx.calls.length;
  workerEnv.bridge.sendStateUpdate({ chartType: "footprint" });
  workerEnv.runtime.renderNow();
  const wBaselineTexts = wCtx.calls.slice(wStyleStart).filter((c) => c.op === "fillText").length;
  assert.ok(wBaselineTexts > 0);

  workerEnv.bridge.sendInput({ type: "pointerdown", x: 200, y: 150, button: 0, timestamp: 1000 });
  workerEnv.runtime.renderNow();
  for (let i = 1; i <= 4; i++) {
    const px = i % 2 === 1 ? 240 : 200;
    workerEnv.bridge.sendInput({ type: "pointermove", x: px, y: 150, timestamp: 1000 + i * 16 });
    workerEnv.runtime.renderNow();
  }
  const wDragStart = wCtx.calls.length;
  workerEnv.bridge.sendInput({ type: "pointerup", x: 200, y: 150, button: 0, timestamp: 1080 });
  workerEnv.bridge.sendStateUpdate({ chartType: "footprint" });
  workerEnv.runtime.renderNow();
  const wDragTexts = wCtx.calls.slice(wDragStart).filter((c) => c.op === "fillText").length;
  assert.equal(wDragTexts, wBaselineTexts);
});

test("#509 partialTailRedrawEnabled: live tail tick keeps closed bars and price axis pixel-equivalent in main-thread and worker runtimes", async (t) => {
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  t.after(() => {
    resetPerformanceTelemetry();
    configurePerformanceTelemetry({ enabled: false });
  });

  // Main-thread comparison: full render vs partialTailRedrawEnabled: true
  const runMainScenario = async (partialEnabled) => {
    const bars = makeFootprintBars(12, 50_000);
    const harness = makeRuntimeHarness(t, bars);
    try {
      const panelRoot = harness.env.makeContainer();
      const surface = {
        status: "loading",
        historyOverlay: false,
        historyBackground: false,
        indicatorHeaders: createIndicatorPaneHeadersModel(),
      };
      const handle = harness.track(mountChartRuntime(
        panelRoot,
        {
          type: "chart",
          market: MARKET,
          timeframe: "1m",
          scaleMode: "linear",
          chartType: "footprint",
          candles: true,
        },
        harness.makeServices(),
        `panel-partial-${partialEnabled}`,
        surface,
        undefined,
        { partialTailRedrawEnabled: partialEnabled },
      ));
      void handle;
      await waitUntilReady(surface);

      const runtime = harness.runtimes.get(`panel-partial-${partialEnabled}`);
      assert.equal(runtime.isPartialTailRedrawEnabled(), partialEnabled);
      await waitForMountedHistory(surface, panelRoot, runtime, harness.env.win);
      const interactionCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "interaction");
      interactionCanvas.dispatchEvent({ type: "pointermove", pointerId: 1, button: 0, clientX: 100, clientY: 100 });
      harness.env.win.flushAllRafs();
      runtime.invalidate(ChartChange.All);
      harness.env.win.flushAllRafs();

      const annotationCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "annotation");
      const ctx = annotationCanvas.recordedCtx;
      const beforeCalls = ctx.calls.length;
      const beforeHit = snapshotPerformanceTelemetry().counters["chart.annotation.partial.hit"] ?? 0;

      const lastBarTime = bars[bars.length - 1].startTime;
      harness.emitTrade({ time: lastBarTime + 1000, price: 50_005, qty: 4, isBuyerMaker: false, id: "t-tail-1" });
      harness.env.win.flushAllRafs();

      const afterHit = snapshotPerformanceTelemetry().counters["chart.annotation.partial.hit"] ?? 0;
      return {
        view: runtime.view,
        calls: ctx.calls.slice(beforeCalls),
        pixels: new Uint8ClampedArray(ctx.pixels),
        hitDelta: afterHit - beforeHit,
      };
    } finally {
      harness.cleanup();
    }
  };

  const mainFull = await runMainScenario(false);
  const mainPartial = await runMainScenario(true);
  assert.equal(mainFull.hitDelta, 0);
  assert.equal(mainPartial.hitDelta, 1);
  const mainPartialClear = mainPartial.calls.find((c) => c.op === "clearRect");
  assert.ok(mainPartialClear && mainPartialClear.w < 640, "main-thread partial clearRect must be narrower than full canvas");

  const mainClosedMaxX = Math.max(0, Math.floor(mainPartial.view.xOfIndex(11)) - 4);
  assertRegionPixelsEqual(
    mainPartial.pixels,
    mainFull.pixels,
    640,
    0,
    mainClosedMaxX,
    0,
    mainPartial.view.area.height,
    "main-thread closed bars region",
  );
  const mainAxisStartX = Math.floor(mainPartial.view.area.left + mainPartial.view.area.width);
  assertRegionPixelsEqual(
    mainPartial.pixels,
    mainFull.pixels,
    640,
    mainAxisStartX,
    640,
    0,
    mainPartial.view.area.height,
    "main-thread price axis region",
  );

  // Worker comparison: full render vs partialTailRedrawEnabled: true
  const runWorkerScenario = async (partialEnabled) => {
    const bars = makeWorkerHistoryBars(12, 50_000);
    const workerEnv = makeWorkerRuntimeEnv({
      panelId: `worker-partial-${partialEnabled}`,
      partialTailRedrawEnabled: partialEnabled,
      bars,
    });
    t.after(() => workerEnv.runtime.dispose());
    await workerEnv.runtime.waitUntilReady();
    assert.equal(workerEnv.runtime.isPartialTailRedrawEnabled(), partialEnabled);

    workerEnv.loadHistory();
    workerEnv.runtime.renderNow();
    workerEnv.bridge.sendInput({ type: "pointermove", x: 100, y: 100, timestamp: 900 });
    workerEnv.runtime.renderNow();
    workerEnv.bridge.sendStateUpdate({ chartType: "footprint" });
    workerEnv.runtime.renderNow();

    const ctx = workerEnv.getAnnotationCtx();
    const beforeCalls = ctx.calls.length;
    const beforeHit = snapshotPerformanceTelemetry().counters["chart.annotation.partial.hit"] ?? 0;

    workerEnv.sendTick(50_005, 4, bars[bars.length - 1].time + 1000, "buy");
    workerEnv.runtime.renderNow();

    const afterHit = snapshotPerformanceTelemetry().counters["chart.annotation.partial.hit"] ?? 0;
    return {
      view: workerEnv.runtime.view,
      calls: ctx.calls.slice(beforeCalls),
      pixels: new Uint8ClampedArray(ctx.pixels),
      hitDelta: afterHit - beforeHit,
    };
  };

  const workerFull = await runWorkerScenario(false);
  const workerPartial = await runWorkerScenario(true);
  assert.equal(workerFull.hitDelta, 0);
  assert.equal(workerPartial.hitDelta, 1);
  const workerPartialClear = workerPartial.calls.find((c) => c.op === "clearRect");
  assert.ok(workerPartialClear && workerPartialClear.w < 900, "worker partial clearRect must be narrower than full canvas");

  const workerClosedMaxX = Math.max(0, Math.floor(workerPartial.view.xOfIndex(11)) - 4);
  assertRegionPixelsEqual(
    workerPartial.pixels,
    workerFull.pixels,
    900,
    0,
    workerClosedMaxX,
    0,
    workerPartial.view.area.height,
    "worker closed bars region",
  );
  const workerAxisStartX = Math.floor(workerPartial.view.area.left + workerPartial.view.area.width);
  assertRegionPixelsEqual(
    workerPartial.pixels,
    workerFull.pixels,
    900,
    workerAxisStartX,
    900,
    0,
    workerPartial.view.area.height,
    "worker price axis region",
  );
});

test("#509: 100 wheel events schedule no motion timers or notifications with interaction quality off", async (t) => {
  const harness = makeRuntimeHarness(t, makeFootprintBars(8, 50_000));
  const panelRoot = harness.env.makeContainer();
  const surface = {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };
  harness.track(mountChartRuntime(
    panelRoot,
    { type: "chart", market: MARKET, timeframe: "1m", scaleMode: "linear", chartType: "footprint" },
    harness.makeServices(),
    "panel-wheel-quality",
    surface,
  ));
  await waitUntilReady(surface);
  const runtime = harness.runtimes.get("panel-wheel-quality");
  await waitForMountedHistory(surface, panelRoot, runtime, harness.env.win);
  const interactionCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "interaction");
  const notify = t.mock.method(runtime.session, "notifyInteractionMotion");
  const end = t.mock.method(runtime.session, "endInteractionMotion");
  const schedule = t.mock.method(globalThis, "setTimeout");
  const cancel = t.mock.method(globalThis, "clearTimeout");
  let consumed = 0;
  const wheel = {
    type: "wheel", clientX: 200, clientY: 150, deltaX: 0, deltaY: -1, deltaMode: 0,
    preventDefault() { consumed++; },
  };

  for (let i = 0; i < 100; i++) interactionCanvas.dispatchEvent(wheel);
  assert.equal(consumed, 100);
  assert.equal(schedule.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
  assert.equal(end.mock.callCount(), 0);
  schedule.mock.restore();
  cancel.mock.restore();

  t.mock.timers.enable({ apis: ["setTimeout"] });
  runtime.setInteractionQuality(true);
  interactionCanvas.dispatchEvent(wheel);
  assert.equal(notify.mock.callCount(), 1);
  t.mock.timers.tick(48);
  assert.equal(end.mock.callCount(), 1);
  t.mock.timers.reset();
});

test("#509 interactionQualityEnabled: fast pan/zoom enters reduced mode and settles back to full footprint text in main-thread and worker runtimes", async (t) => {
  // 1. Main-thread ChartRuntime
  const bars = makeFootprintBars(8, 50_000);
  const harness = makeRuntimeHarness(t, bars);
  const panelRoot = harness.env.makeContainer();
  const surface = {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };

  const settleDelayMs = 40;
  const handle = harness.track(mountChartRuntime(
    panelRoot,
    {
      type: "chart",
      market: MARKET,
      timeframe: "1m",
      scaleMode: "linear",
      chartType: "footprint",
      candles: true,
    },
    harness.makeServices(),
    "panel-quality-on",
    surface,
    undefined,
    {
      interactionQuality: {
        enabled: true,
        enterVelocityPxPerSec: 400,
        hysteresisFrames: 2,
        settleDelayMs,
      },
    },
  ));
  await waitUntilReady(surface);

  const runtime = harness.runtimes.get("panel-quality-on");
  const controller = runtime.getInteractionQualityController();
  assert.ok(controller instanceof InteractionQualityController);
  assert.equal(controller.getPolicy().enabled, true);

  await waitForMountedHistory(surface, panelRoot, runtime, harness.env.win);
  runtime.view.colWidth = 100;
  runtime.view.offsetX = runtime.view.area.left + runtime.view.area.width - bars.length * 100 - 100;
  const annotationCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "annotation");
  const interactionCanvas = panelRoot.children.find((el) => el.dataset.chartSurface === "interaction");
  const ctx = annotationCanvas.recordedCtx;

  const countMainFootprintTexts = (sinceIdx) =>
    harness.env.doc.recordedTexts
      .slice(sinceIdx)
      .filter((e) => e.canvas.dataset?.chartSurface !== "interaction" && e.canvas.dataset?.chartSurface !== "gpu-scene" && String(e.font).includes("Menlo"))
      .length;

  interactionCanvas.dispatchEvent({ type: "pointermove", pointerId: 1, button: 0, clientX: 200, clientY: 150 });
  harness.env.win.flushAllRafs();
  const baseStart = harness.env.doc.recordedTexts.length;
  runtime.invalidate(ChartChange.Style);
  harness.env.win.flushAllRafs();
  const baselineTextCount = countMainFootprintTexts(baseStart);
  assert.ok(baselineTextCount > 0, `expected footprint cell fillText calls > 0, got ${baselineTextCount}`);

  // Sustained fast pointer pan triggers reduced quality through ChartInputController -> ChartSession -> Overlay
  interactionCanvas.dispatchEvent({ type: "pointerdown", pointerId: 1, button: 0, clientX: 200, clientY: 150 });
  for (let i = 1; i <= 4; i++) {
    harness.env.win.advanceNowMs(16);
    const cx = i % 2 === 1 ? 240 : 200;
    interactionCanvas.dispatchEvent({ type: "pointermove", pointerId: 1, button: 0, clientX: cx, clientY: 150 });
  }
  assert.equal(controller.getSnapshot().qualityLevel, "reduced");
  assert.equal(runtime.overlay.isAdaptiveReducedQualityActive(), true);

  const reducedStart = harness.env.doc.recordedTexts.length;
  harness.env.win.flushAllRafs();
  const reducedTextCount = countMainFootprintTexts(reducedStart);
  assert.equal(reducedTextCount, 0, `expected reduced footprint cell text (0), got ${reducedTextCount}`);

  interactionCanvas.dispatchEvent({ type: "pointerup", pointerId: 1, button: 0, clientX: 200, clientY: 150 });
  await new Promise((resolve) => setTimeout(resolve, settleDelayMs + 40));

  assert.equal(controller.getSnapshot().qualityLevel, "full");
  assert.equal(runtime.overlay.isAdaptiveReducedQualityActive(), false);
  const settledStart = harness.env.doc.recordedTexts.length;
  harness.env.win.flushAllRafs();
  const settledTextCount = countMainFootprintTexts(settledStart);
  assert.equal(settledTextCount, baselineTextCount, "full footprint text quality must restore after settleDelayMs");

  // 2. Worker ChartWorkerPanelRuntime
  const workerEnv = makeWorkerRuntimeEnv({
    panelId: "worker-quality-on",
    interactionQuality: {
      enabled: true,
      enterVelocityPxPerSec: 400,
      hysteresisFrames: 2,
      settleDelayMs,
    },
  });
  t.after(() => workerEnv.runtime.dispose());
  await workerEnv.runtime.waitUntilReady();

  const wController = workerEnv.runtime.getInteractionQualityController();
  assert.ok(wController instanceof InteractionQualityController);
  workerEnv.loadHistory();
  workerEnv.runtime.renderNow();
  workerEnv.runtime.view.colWidth = 100;
  workerEnv.runtime.view.offsetX =
    workerEnv.runtime.view.area.left + workerEnv.runtime.view.area.width - workerEnv.runtime.series.length * 100 - 100;

  workerEnv.bridge.sendInput({ type: "pointermove", x: 200, y: 150, timestamp: 950 });
  workerEnv.runtime.renderNow();
  const wBaseStart = workerEnv.getTextCursor();
  workerEnv.bridge.sendStateUpdate({ chartType: "footprint" });
  workerEnv.runtime.renderNow();
  const wBaselineTextCount = workerEnv.countFootprintCellTexts(wBaseStart);
  assert.ok(wBaselineTextCount > 0, `expected worker footprint cell fillText calls > 0, got ${wBaselineTextCount}`);

  workerEnv.bridge.sendInput({ type: "pointerdown", x: 200, y: 150, button: 0, timestamp: 1000 });
  workerEnv.runtime.renderNow();
  for (let i = 1; i <= 4; i++) {
    const px = i % 2 === 1 ? 240 : 200;
    workerEnv.bridge.sendInput({ type: "pointermove", x: px, y: 150, timestamp: 1000 + i * 16 });
    workerEnv.runtime.renderNow();
  }
  assert.equal(wController.getSnapshot().qualityLevel, "reduced");
  const wReducedStart = workerEnv.getTextCursor();
  workerEnv.bridge.sendInput({ type: "pointermove", x: 240, y: 150, timestamp: 1080 });
  workerEnv.runtime.renderNow();
  const wReducedTextCount = workerEnv.countFootprintCellTexts(wReducedStart);
  assert.equal(wReducedTextCount, 0, `worker reduced footprint cell text (0), got ${wReducedTextCount}`);

  workerEnv.bridge.sendInput({ type: "pointermove", x: 200, y: 150, timestamp: 1096 });
  workerEnv.runtime.renderNow();
  workerEnv.bridge.sendInput({ type: "pointerup", x: 200, y: 150, button: 0, timestamp: 1112 });
  workerEnv.runtime.renderNow();
  const wSettledStart = workerEnv.getTextCursor();
  await new Promise((resolve) => setTimeout(resolve, settleDelayMs + 60));

  assert.equal(wController.getSnapshot().qualityLevel, "full");
  if (workerEnv.getTextCursor() === wSettledStart) {
    workerEnv.runtime.renderNow();
  }
  const wSettledTextCount = workerEnv.countFootprintCellTexts(wSettledStart);
  assert.equal(wSettledTextCount, wBaselineTextCount, "worker full footprint text quality must restore after settleDelayMs");
});

test("#509 GlobalRenderScheduler enabled: enforces priority order, 100ms starvation bound, and ChartRuntime activate/deactivate priority updates", async (t) => {
  resetGlobalRenderSchedulerConfig();
  t.after(() => {
    resetGlobalRenderSchedulerConfig();
  });

  configureGlobalRenderScheduler({ enabled: true, frameBudgetMs: 10, maxStalenessMs: 100 });
  assert.deepEqual(getGlobalRenderSchedulerConfig(), {
    enabled: true,
    frameBudgetMs: 10,
    maxStalenessMs: 100,
  });

  // 1. Priority order urgent > active > visible > hidden + 100ms starvation bound
  let clockMs = 0;
  const orderWin = makeFakeDomEnv(1).win;
  const scheduler = new GlobalRenderScheduler(orderWin, () => clockMs);
  const runOrder = [];
  scheduler.schedule({ id: "h" }, () => runOrder.push("hidden"), { priority: "hidden" });
  scheduler.schedule({ id: "v" }, () => runOrder.push("visible"), { priority: "visible" });
  scheduler.schedule({ id: "a" }, () => runOrder.push("active"), { priority: "active" });
  scheduler.schedule({ id: "u" }, () => runOrder.push("urgent"), { priority: "visible", urgent: true });

  assert.equal(orderWin.queuedRafCount(), 1);
  orderWin.runNextFrame(clockMs);
  assert.deepEqual(runOrder, ["urgent", "active", "visible", "hidden"]);

  // Starvation bound: hidden panel queued at t=0 must outrank urgent flood once age >= 100ms
  let starvedRuns = 0;
  let floodRuns = 0;
  scheduler.schedule({ id: "starved-hidden" }, () => {
    starvedRuns++;
    clockMs += 2;
  }, { priority: "hidden" });
  for (let i = 0; i < 4; i++) {
    const tok = { id: `flood-${i}` };
    const cb = () => {
      floodRuns++;
      clockMs += 6;
      if (floodRuns < 16) scheduler.schedule(tok, cb, { priority: "active", urgent: true });
    };
    scheduler.schedule(tok, cb, { priority: "active", urgent: true });
  }
  orderWin.runNextFrame(0);
  assert.equal(starvedRuns, 0);
  clockMs = 105;
  orderWin.runNextFrame(clockMs);
  assert.equal(starvedRuns, 1);

  // 2. ChartRuntime activate()/deactivate()/setPanelPriority() wiring
  const bars = makeFootprintBars(4, 50_000);
  const harness = makeRuntimeHarness(t, bars);
  const rootA = harness.env.makeContainer();
  const rootB = harness.env.makeContainer();
  const rootC = harness.env.makeContainer();
  const surfaceA = { status: "loading", historyOverlay: false, historyBackground: false, indicatorHeaders: createIndicatorPaneHeadersModel() };
  const surfaceB = { status: "loading", historyOverlay: false, historyBackground: false, indicatorHeaders: createIndicatorPaneHeadersModel() };
  const surfaceC = { status: "loading", historyOverlay: false, historyBackground: false, indicatorHeaders: createIndicatorPaneHeadersModel() };

  const hA = harness.track(mountChartRuntime(rootA, { type: "chart", market: MARKET, timeframe: "1m", scaleMode: "linear", chartType: "footprint", candles: true }, harness.makeServices(), "panel-A", surfaceA));
  const hB = harness.track(mountChartRuntime(rootB, { type: "chart", market: MARKET, timeframe: "1m", scaleMode: "linear", chartType: "footprint", candles: true }, harness.makeServices(), "panel-B", surfaceB));
  const hC = harness.track(mountChartRuntime(rootC, { type: "chart", market: MARKET, timeframe: "1m", scaleMode: "linear", chartType: "footprint", candles: true }, harness.makeServices(), "panel-C", surfaceC));
  await Promise.all([waitUntilReady(surfaceA), waitUntilReady(surfaceB), waitUntilReady(surfaceC)]);

  const rtA = harness.runtimes.get("panel-A");
  const rtB = harness.runtimes.get("panel-B");
  const rtC = harness.runtimes.get("panel-C");

  // Flush initial mount frames
  harness.env.win.flushAllRafs();

  rtA.deactivate();
  rtA.activate();
  assert.equal(rtA.getPanelPriority(), "active");
  rtB.deactivate();
  assert.equal(rtB.getPanelPriority(), "visible");
  rtC.setPanelPriority("hidden");
  assert.equal(rtC.getPanelPriority(), "hidden");

  const winScheduler = getGlobalRenderScheduler(harness.env.win);
  assert.ok(winScheduler);
  assert.equal(winScheduler.getPriority(rtA.session), "active");
  assert.equal(winScheduler.getPriority(rtB.session), "visible");
  assert.equal(winScheduler.getPriority(rtC.session), "hidden");

  // Re-activate B so A and B share GlobalRenderScheduler, with A active and C hidden/active
  rtB.activate();
  rtB.setPanelPriority("visible");
  const paintOrder = [];
  const origRenderA = rtA.session.renderer.render;
  const origRenderB = rtB.session.renderer.render;
  const origRenderC = rtC.session.renderer.render;
  rtA.session.renderer.render = (...args) => { paintOrder.push("A"); return origRenderA.apply(rtA.session.renderer, args); };
  rtB.session.renderer.render = (...args) => { paintOrder.push("B"); return origRenderB.apply(rtB.session.renderer, args); };
  rtC.session.renderer.render = (...args) => { paintOrder.push("C"); return origRenderC.apply(rtC.session.renderer, args); };

  // Schedule C (hidden), B (visible), A (active) -> GlobalRenderScheduler flushes A before B before C
  rtC.invalidate(ChartChange.Style);
  rtB.invalidate(ChartChange.Style);
  rtA.invalidate(ChartChange.Style);
  assert.equal(harness.env.win.queuedRafCount(), 1, "all 3 panels share 1 GlobalRenderScheduler RAF");
  for (let i = 0; i < 4 && harness.env.win.queuedRafCount() > 0; i++) {
    harness.env.win.runNextFrame();
  }
  assert.deepEqual(paintOrder, ["A", "B", "C"]);
});
