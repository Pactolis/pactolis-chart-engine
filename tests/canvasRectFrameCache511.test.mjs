import test from "node:test";
import assert from "node:assert/strict";
import { ChartInputController } from "../dist/features/chart/ChartInputController.js";

const MARKET = "BINANCE_FUTURES:btcusdt";

function createControllableHarness(initialRect, { withRaf = true } = {}) {
  const canvasListeners = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const rafQueue = new Map();
  let nextRafId = 1;
  let rafCalls = 0;
  let cancelRafCalls = 0;
  let rect = { ...initialRect };
  let rectCalls = 0;

  const ownerWindow = {
    performance: { now: () => 0 },
    addEventListener(type, fn, opts) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      const capture = Boolean(opts && typeof opts === "object" ? opts.capture : opts);
      winListeners.get(type).add({ fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const set = winListeners.get(type);
      if (!set) return;
      const capture = Boolean(opts && typeof opts === "object" ? opts.capture : opts);
      for (const entry of set) {
        if (entry.fn === fn && entry.capture === capture) set.delete(entry);
      }
    },
    document: {
      visibilityState: "visible",
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    },
  };

  if (withRaf) {
    ownerWindow.requestAnimationFrame = (cb) => {
      rafCalls += 1;
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    };
    ownerWindow.cancelAnimationFrame = (id) => {
      cancelRafCalls += 1;
      rafQueue.delete(id);
    };
  }

  const canvas = {
    ownerDocument: { defaultView: ownerWindow },
    parentElement: null,
    style: { cursor: "" },
    addEventListener(type, fn) {
      if (!canvasListeners.has(type)) canvasListeners.set(type, new Set());
      canvasListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      canvasListeners.get(type)?.delete(fn);
    },
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture() { return false; },
    focus() {},
    dispatchEvent() { return true; },
    getBoundingClientRect() {
      rectCalls += 1;
      return {
        x: rect.left,
        y: rect.top,
        left: rect.left,
        top: rect.top,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        width: rect.width,
        height: rect.height,
        toJSON: () => ({}),
      };
    },
  };

  return {
    canvas,
    canvasListeners,
    winListeners,
    setRect(next) { rect = { ...next }; },
    getRectCalls() { return rectCalls; },
    resetRectCalls() { rectCalls = 0; },
    getRafCalls() { return rafCalls; },
    getCancelRafCalls() { return cancelRafCalls; },
    getPendingRafCount() { return rafQueue.size; },
    flushFrame() {
      const callbacks = [...rafQueue.values()];
      rafQueue.clear();
      for (const cb of callbacks) cb(16);
    },
    emitCanvas(type, init = {}) {
      const event = {
        pointerId: 1,
        button: 0,
        pointerType: "mouse",
        clientX: 0,
        clientY: 0,
        deltaX: 0,
        deltaY: 0,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: canvas,
        preventDefault() {},
        ...init,
      };
      for (const fn of canvasListeners.get(type) ?? []) fn(event);
    },
    emitWin(type) {
      for (const entry of winListeners.get(type) ?? []) entry.fn();
    },
  };
}

function createMockHost() {
  const crosshairEvents = [];
  const drawings = {
    activeTool: null,
    setMarket() {},
    hasDraft: () => false,
    isPointerDragActive: () => false,
    peekAt: () => null,
    hitTestAt: () => null,
    getSelectedIds: () => [],
    pointerDown: () => false,
    pointerMove: () => true,
    pointerUp: () => true,
    cancelDraft() {},
  };

  const view = {
    area: { left: 0, top: 0, width: 350, height: 250 },
    priceAxisW: 50,
    subPanesH: 0,
    chartLayoutOptions: { timeAxisHeight: 50 },
    priceTop: 100,
    pricePerPx: 1,
    isPriceAutoScale: () => false,
    setPriceAutoScale() {},
    indexOfX: (x) => x,
    priceOfY: (y) => 500 - y,
    startPriceAxisScale() {},
    scalePriceAxisTo() {},
    endPriceAxisScale() {},
    zoomY() {},
  };

  const host = {
    svc: { getAnalysisContext: () => ({ drawings }) },
    view,
    session: {
      invalidate() {},
      invalidateSurface() {},
    },
    pipeline: { series: { length: 100 } },
    overlay: {
      getIndicatorAxisPaneAt: () => null,
      getIndicatorPaneAt: () => null,
      getIndicatorScaleControlAt: () => null,
      getPriceScaleControlAt: () => null,
      getMenuButtonAt: () => null,
      getMenuButtonRect: () => null,
      getTpoProfileAt: () => null,
    },
    timeViewport: {
      beginPlotPan() {},
      dragPlotPanTo() {},
      endPlotPan() {},
      beginTimeAxisScale() {},
      dragTimeAxisScaleTo() {},
      endTimeAxisScale() {},
      applyWheelZoom() {},
      applyWheelPan() {},
    },
    state: { market: MARKET, timeframe: "15m" },
    panelId: "rect-frame-cache-511",
    applyingExternal: false,
    isReplaySelecting: () => false,
    previewReplayStart() {},
    screenToDrawingPoint: (cx, cy) => ({ time: cx * 10, price: 500 - cy }),
    indexToTime: (idx) => idx * 10,
    resolveScreenCrosshair: (cx, cy) => ({ time: cx * 10, price: 500 - cy }),
    notifyCrosshair(event) { crosshairEvents.push(event); },
    autoFit() {},
    emitVisibleRange() {},
    clearMagnetSnap() {},
    scaleIndicatorPane: () => false,
    setPriceAutoScaleFromControl() {},
    togglePriceScaleModeFromControl() {},
    resetIndicatorPaneScale() {},
    toggleIndicatorScaleModeFromControl() {},
    hasIndicatorPanes: () => false,
    isChartPaneMaximized: () => false,
  };

  return { host, crosshairEvents };
}

function withMockResizeObserver(fn) {
  const OriginalResizeObserver = globalThis.ResizeObserver;
  const observers = [];
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  try {
    fn(observers);
  } finally {
    globalThis.ResizeObserver = OriginalResizeObserver;
  }
}

test("#511: same animation frame reuses getBoundingClientRect once across N hover pointermove and N wheel events", () => {
  withMockResizeObserver(() => {
    const harness = createControllableHarness({ left: 40, top: 20, width: 400, height: 300 });
    const { host, crosshairEvents } = createMockHost();
    const crosshair = { x: 0, y: 0, visible: false, touch: false };
    const controller = new ChartInputController(harness.canvas, crosshair, host);

    try {
      for (let i = 0; i < 6; i++) {
        harness.emitCanvas("pointermove", { clientX: 100 + i * 5, clientY: 80 + i * 3 });
      }
      for (let i = 0; i < 4; i++) {
        harness.emitCanvas("wheel", { clientX: 120 + i, clientY: 90 + i, deltaY: -120 });
      }

      assert.equal(harness.getRectCalls(), 1, "N pointermove + N wheel in one frame call getBoundingClientRect only once");
      assert.equal(harness.getRafCalls(), 1, "only one frame-reset rAF scheduled per frame");
      assert.equal(harness.getPendingRafCount(), 1, "frame reset rAF is pending until frame end");
      assert.equal(crosshair.x, 85);
      assert.equal(crosshair.y, 75);
      assert.deepEqual(crosshairEvents.at(-1), { time: 850, price: 425 });

      harness.flushFrame();
      assert.equal(harness.getPendingRafCount(), 0);
    } finally {
      controller.dispose();
    }
  });
});

test("#511: same-size canvas shift without ResizeObserver clears on next animation frame and yields exact coordinates", () => {
  withMockResizeObserver(() => {
    const harness = createControllableHarness({ left: 40, top: 20, width: 400, height: 300 });
    const { host } = createMockHost();
    const crosshair = { x: 0, y: 0, visible: false, touch: false };
    const controller = new ChartInputController(harness.canvas, crosshair, host);

    try {
      harness.emitCanvas("pointermove", { clientX: 140, clientY: 90 });
      assert.equal(harness.getRectCalls(), 1);
      assert.equal(crosshair.x, 100);
      assert.equal(crosshair.y, 70);

      // Canvas shifts without resizing (e.g. sidebar opened); ResizeObserver does not fire
      harness.setRect({ left: 180, top: 95, width: 400, height: 300 });

      // Next animation frame resets frame cache
      harness.flushFrame();

      harness.emitCanvas("pointermove", { clientX: 280, clientY: 165 });
      assert.equal(harness.getRectCalls(), 2, "next frame re-measures shifted canvas");
      assert.equal(crosshair.x, 100);
      assert.equal(crosshair.y, 70);
    } finally {
      controller.dispose();
    }
  });
});

test("#511: pointerenter, resize, scroll capture, ResizeObserver, split-pane shifts invalidate immediately and dispose cancels rAF", () => {
  withMockResizeObserver((observers) => {
    const harness = createControllableHarness({ left: 10, top: 10, width: 400, height: 300 });
    const { host } = createMockHost();
    const crosshair = { x: 0, y: 0, visible: false, touch: false };
    const controller = new ChartInputController(harness.canvas, crosshair, host);

    try {
      // Initial hover caches rect for current frame
      harness.emitCanvas("pointermove", { clientX: 60, clientY: 60 });
      assert.equal(harness.getRectCalls(), 1);
      assert.equal(crosshair.x, 50);
      assert.equal(crosshair.y, 50);

      // 1. pointerenter immediately invalidates within the same frame and cancels pending rAF
      harness.setRect({ left: 110, top: 30, width: 400, height: 300 });
      harness.emitCanvas("pointerenter");
      assert.equal(harness.getCancelRafCalls(), 1, "pointerenter cancels pending frame reset rAF");
      assert.equal(harness.getPendingRafCount(), 0);
      harness.emitCanvas("pointermove", { clientX: 160, clientY: 80 });
      assert.equal(harness.getRectCalls(), 2);
      assert.equal(crosshair.x, 50);
      assert.equal(crosshair.y, 50);

      // 2. window resize immediately invalidates within the same frame
      harness.setRect({ left: 20, top: 40, width: 500, height: 300 });
      harness.emitWin("resize");
      assert.equal(harness.getCancelRafCalls(), 2);
      harness.emitCanvas("pointermove", { clientX: 90, clientY: 110 });
      assert.equal(harness.getRectCalls(), 3);
      assert.equal(crosshair.x, 70);
      assert.equal(crosshair.y, 70);

      // 3. window scroll (capture) immediately invalidates within the same frame
      harness.setRect({ left: 20, top: 120, width: 500, height: 300 });
      harness.emitWin("scroll");
      assert.equal(harness.getCancelRafCalls(), 3);
      harness.emitCanvas("pointermove", { clientX: 90, clientY: 190 });
      assert.equal(harness.getRectCalls(), 4);
      assert.equal(crosshair.x, 70);
      assert.equal(crosshair.y, 70);

      // 4. ResizeObserver / split-pane layout shift immediately invalidates within the same frame
      harness.setRect({ left: 220, top: 40, width: 320, height: 300 });
      observers[0].cb();
      assert.equal(harness.getCancelRafCalls(), 4);
      harness.emitCanvas("pointermove", { clientX: 290, clientY: 110 });
      assert.equal(harness.getRectCalls(), 5);
      assert.equal(crosshair.x, 70);
      assert.equal(crosshair.y, 70);
      assert.equal(harness.getPendingRafCount(), 1, "new frame rAF pending before dispose");
    } finally {
      controller.dispose();
    }

    assert.equal(harness.getPendingRafCount(), 0, "dispose cancels pending frame reset rAF");
    assert.equal(harness.canvasListeners.get("pointerenter")?.size ?? 0, 0, "dispose removes pointerenter listener");
    assert.equal(harness.winListeners.get("resize")?.size ?? 0, 0, "dispose removes resize listener");
    assert.equal(harness.winListeners.get("scroll")?.size ?? 0, 0, "dispose removes scroll listener");
    assert.equal(observers[0].disconnected, true, "dispose disconnects ResizeObserver");
  });
});

test("#511: active gesture keeps gesture-scoped cache across frames and clears cleanly when gesture ends", () => {
  withMockResizeObserver(() => {
    const harness = createControllableHarness({ left: 40, top: 20, width: 400, height: 300 });
    const { host } = createMockHost();
    const crosshair = { x: 0, y: 0, visible: false, touch: false };
    const controller = new ChartInputController(harness.canvas, crosshair, host);

    try {
      // Hover first populates frame cache
      harness.emitCanvas("pointermove", { clientX: 100, clientY: 80 });
      assert.equal(harness.getRectCalls(), 1);

      // pointerdown refreshes rect and starts pan gesture
      harness.setRect({ left: 50, top: 30, width: 400, height: 300 });
      harness.emitCanvas("pointerdown", { clientX: 100, clientY: 80 });
      assert.equal(harness.getRectCalls(), 2, "pointerdown refreshes rect");

      // rAF fires mid-gesture: active gesture must keep cachedRect intact
      harness.flushFrame();
      harness.emitCanvas("pointermove", { clientX: 120, clientY: 90 });
      harness.emitCanvas("wheel", { clientX: 120, clientY: 90, deltaY: -120 });
      assert.equal(harness.getRectCalls(), 2, "active gesture keeps cachedRect across frame boundaries");

      // Ending gesture clears cache; shifted canvas is measured on next idle move
      harness.emitCanvas("pointerup", { clientX: 120, clientY: 90 });
      harness.setRect({ left: 200, top: 100, width: 400, height: 300 });
      harness.emitCanvas("pointermove", { clientX: 250, clientY: 160 });
      assert.equal(harness.getRectCalls(), 3, "idle pointermove after pointerup measures updated rect");
      assert.equal(crosshair.x, 50);
      assert.equal(crosshair.y, 60);

      // Zero-width rect is never cached and does not schedule rAF
      harness.flushFrame();
      harness.setRect({ left: 0, top: 0, width: 0, height: 0 });
      harness.emitCanvas("pointermove", { clientX: 10, clientY: 10 });
      assert.equal(harness.getRectCalls(), 4);
      assert.equal(harness.getPendingRafCount(), 0, "zero-width rect does not schedule rAF");
    } finally {
      controller.dispose();
    }
  });
});

test("#511: fallback without requestAnimationFrame preserves synchronous rect reads for back-to-back moves", () => {
  withMockResizeObserver(() => {
    const harness = createControllableHarness({ left: 40, top: 20, width: 400, height: 300 }, { withRaf: false });
    const { host } = createMockHost();
    const crosshair = { x: 0, y: 0, visible: false, touch: false };
    const controller = new ChartInputController(harness.canvas, crosshair, host);

    try {
      harness.emitCanvas("pointermove", { clientX: 160, clientY: 110 });
      assert.equal(harness.getRectCalls(), 1);
      assert.equal(crosshair.x, 120);
      assert.equal(crosshair.y, 90);

      harness.setRect({ left: 140, top: 75, width: 400, height: 300 });
      harness.emitCanvas("pointermove", { clientX: 260, clientY: 165 });
      assert.equal(harness.getRectCalls(), 2, "without rAF, synchronous hover moves re-measure rect");
      assert.equal(crosshair.x, 120);
      assert.equal(crosshair.y, 90);
    } finally {
      controller.dispose();
    }
  });
});
