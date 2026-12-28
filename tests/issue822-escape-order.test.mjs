import test from "node:test";
import assert from "node:assert/strict";
import { ChartInputController } from "../dist/features/chart/ChartInputController.js";
import { DrawingManager } from "../dist/features/drawings/drawingManager.js";
import { CHART_PANEL_MAXIMIZE_EVENT } from "../dist/features/chart/chartPanelFocus.js";
import { View } from "../dist/core/engine/view.js";

// Polyfill minimal DOM globals only if missing so ChartInputController listeners run in plain Node.
function makeEmitter() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const set = listeners.get(event.type);
      if (set) for (const fn of [...set]) fn(event);
      return !event.defaultPrevented;
    },
  };
}

test("CE#822: Escape performs strictly one action per press (active tool -> selection -> maximize exit)", () => {
  const prevHTMLElement = globalThis.HTMLElement;
  const prevElement = globalThis.Element;
  const prevNode = globalThis.Node;
  class FakeNode {}
  class FakeElement extends FakeNode {
    closest() { return null; }
  }
  class FakeHTMLElement extends FakeElement {
    constructor() { super(); this.isContentEditable = false; this.tagName = "DIV"; }
  }
  globalThis.Node = FakeNode;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeHTMLElement;

  try {
    const ownerWindow = {
      ...makeEmitter(),
      document: { ...makeEmitter(), visibilityState: "visible" },
      performance: { now: () => 0 },
    };
    const canvas = Object.assign(makeEmitter(), {
      style: { cursor: "default" },
      parentElement: { contains: () => true },
      ownerDocument: { defaultView: ownerWindow },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      setPointerCapture: () => {},
      releasePointerCapture: () => {},
    });

    let maximized = true;
    const actions = [];
    const origDispatch = canvas.dispatchEvent.bind(canvas);
    canvas.dispatchEvent = (event) => {
      if (event.type === CHART_PANEL_MAXIMIZE_EVENT) {
        event.detail.available = true;
        if (event.detail.action === "query") event.detail.maximized = maximized;
        if (event.detail.action === "exit") {
          maximized = false;
          actions.push("exit-maximize");
        }
        return true;
      }
      return origDispatch(event);
    };
    // Match CustomEvent fallback inside chartPanelFocus
    const prevCustomEvent = globalThis.CustomEvent;
    globalThis.CustomEvent = class FakeCustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = init.bubbles ?? false;
        this.cancelable = init.cancelable ?? false;
        this.detail = init.detail;
        this.defaultPrevented = false;
      }
      preventDefault() { this.defaultPrevented = true; }
    };

    try {
      const drawings = new DrawingManager(() => {});
      drawings.setMarket("BINANCE_FUTURES:btcusdt");
      drawings.replace([
        {
          id: "d1",
          type: "trend",
          points: [{ time: 1, price: 100 }, { time: 2, price: 110 }],
          color: "#fff",
          lineWidth: 1,
          locked: false,
          visible: true,
          market: "BINANCE_FUTURES:btcusdt",
        },
      ]);
      drawings.select("d1");
      drawings.setTool("trend");

      let invalidations = 0;
      const view = new View();
      view.area = { left: 0, top: 0, width: 800, height: 600 };
      const controller = new ChartInputController(canvas, { x: 0, y: 0, visible: false }, {
        view,
        session: { invalidate: () => { invalidations++; }, noteUserInput: () => {} },
        pipeline: { series: { length: 0, indexOfTime: () => 0, timeOfIndex: () => 0 } },
        overlay: {
          getIndicatorAxisPaneAt: () => null,
          getIndicatorPaneAt: () => null,
          getIndicatorScaleControlAt: () => null,
          getPriceScaleControlAt: () => null,
          getMenuButtonAt: () => false,
          getMenuButtonRect: () => null,
          getTpoProfileAt: () => null,
        },
        timeViewport: {},
        state: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", scaleMode: "linear" },
        panelId: "p1",
        applyingExternal: false,
        svc: { getAnalysisContext: () => ({ drawings }) },
        getReplaySnapshot: () => null,
        screenToDrawingPoint: () => ({ time: 0, price: 0 }),
        indexToTime: () => 0,
        resolveScreenCrosshair: () => ({ time: null, price: null }),
        setPriceAutoScaleFromControl: () => {},
        togglePriceScaleModeFromControl: () => "linear",
        scaleIndicatorPane: () => false,
        autoFit: () => {},
        emitVisibleRange: () => {},
        notifyCrosshair: () => {},
        isReplaySelecting: () => false,
        previewReplayStart: () => {},
        selectReplayStart: () => {},
        togglePaneMaximizeAt: () => false,
        isChartPaneMaximized: () => false,
        hasIndicatorPanes: () => false,
      });

      const pressEscape = () => {
        const event = {
          type: "keydown",
          key: "Escape",
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: canvas,
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
        };
        ownerWindow.dispatchEvent(event);
        return event;
      };

      // Press 1: cancels active tool ONLY; selection and maximized state untouched
      const e1 = pressEscape();
      assert.equal(e1.defaultPrevented, true);
      assert.equal(drawings.activeTool, null);
      assert.deepEqual(drawings.getSelectedIds(), ["d1"]);
      assert.equal(maximized, true);
      assert.deepEqual(actions, []);

      // Press 2: clears drawing selection ONLY; maximized state untouched
      const e2 = pressEscape();
      assert.equal(e2.defaultPrevented, true);
      assert.deepEqual(drawings.getSelectedIds(), []);
      assert.equal(maximized, true);
      assert.deepEqual(actions, []);

      // Press 3: exits maximized panel
      const e3 = pressEscape();
      assert.equal(e3.defaultPrevented, true);
      assert.equal(maximized, false);
      assert.deepEqual(actions, ["exit-maximize"]);
      assert.equal(invalidations, 2);

      controller.dispose();
    } finally {
      globalThis.CustomEvent = prevCustomEvent;
    }
  } finally {
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.Element = prevElement;
    globalThis.Node = prevNode;
  }
});
