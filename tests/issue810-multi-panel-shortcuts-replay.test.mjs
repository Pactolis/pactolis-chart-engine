import test from "node:test";
import assert from "node:assert/strict";

import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartInputController } from "../dist/features/chart/ChartInputController.js";
import { ChartReplayCoordinator } from "../dist/features/chart/ChartReplayCoordinator.js";
import { ReplayController } from "../dist/features/replay/replayController.js";

function createFakeWindow(devicePixelRatio = 1) {
  const listeners = new Map();
  return {
    devicePixelRatio,
    document: {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    },
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener(type, fn) {
      const prev = listeners.get(type) ?? [];
      listeners.set(type, prev.filter((item) => item !== fn));
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event);
      }
    },
  };
}

function createPanel(panelId, ownerWindow, getKeyboardTargetChartId) {
  const actions = [];
  const canvas = {
    ownerDocument: { defaultView: ownerWindow },
    parentElement: { contains: () => false },
    style: {},
    addEventListener() {},
    removeEventListener() {},
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture: () => false,
    focus() {},
    dispatchEvent: () => true,
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 }),
  };
  const drawings = {
    activeTool: null,
    deleteSelected: () => actions.push("delete"),
    selectMany: () => actions.push("selectAll"),
    listCurrent: () => [],
    duplicateSelected: () => actions.push("duplicate"),
    copySelected: () => actions.push("copy"),
    pasteClipboard: () => actions.push("paste"),
    undo: () => actions.push("undo"),
    redo: () => actions.push("redo"),
    setTool: () => actions.push("setTool"),
  };
  const view = new View();
  view.area = { left: 0, top: 0, width: 740, height: 360 };
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  const host = {
    panelId,
    view,
    pipeline: { series },
    state: { market: "BTCUSDT", timeframe: "1m" },
    session: { invalidate() {}, invalidateSurface() {} },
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
      applyWheelZoom() {},
      applyWheelPan() {},
    },
    svc: {
      getAnalysisContext: () => ({ drawings }),
      ...(getKeyboardTargetChartId !== undefined ? { getKeyboardTargetChartId } : {}),
    },
    getReplaySnapshot: () => null,
    isReplaySelecting: () => false,
    previewReplayStart() {},
    selectReplayStart() {},
    resolveScreenCrosshair: () => ({ time: null, price: null }),
    screenToDrawingPoint: () => ({ time: 0, price: 0 }),
    indexToTime: () => null,
    notifyCrosshair() {},
    emitVisibleRange() {},
    autoFit() {},
    resetTimeScale() {},
    togglePaneMaximizeAt: () => false,
    isChartPaneMaximized: () => false,
    hasIndicatorPanes: () => false,
  };
  const controller = new ChartInputController(canvas, { x: 0, y: 0, visible: false, touch: false }, host);
  return { controller, actions };
}

function makeKeyEvent(key, { ctrlKey = true, defaultPrevented = false } = {}) {
  const event = {
    key,
    code: `Key${key.toUpperCase()}`,
    ctrlKey,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    target: {},
    defaultPrevented,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  return event;
}

test("CE#810: window keyboard shortcuts run on at most one target panel and respect defaultPrevented", () => {
  const prevNode = globalThis.Node;
  const prevElement = globalThis.Element;
  const prevHTMLElement = globalThis.HTMLElement;
  class FakeNode {}
  class FakeElement extends FakeNode {}
  class FakeHTMLElement extends FakeElement {}
  globalThis.Node = FakeNode;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeHTMLElement;

  const ownerWindow = createFakeWindow(2);
  let activeChartId = "panel-a";
  const panelA = createPanel("panel-a", ownerWindow, () => activeChartId);
  const panelB = createPanel("panel-b", ownerWindow, () => activeChartId);

  try {
    // Only the targeted panel handles Ctrl+Z.
    ownerWindow.dispatch("keydown", makeKeyEvent("z"));
    assert.deepEqual(panelA.actions, ["undo"]);
    assert.deepEqual(panelB.actions, []);

    // When getKeyboardTargetChartId is provided and returns undefined, no panel claims the shortcut.
    activeChartId = undefined;
    ownerWindow.dispatch("keydown", makeKeyEvent("v"));
    assert.deepEqual(panelA.actions, ["undo"]);
    assert.deepEqual(panelB.actions, []);

    // Already prevented events are ignored even on the active panel.
    activeChartId = "panel-b";
    ownerWindow.dispatch("keydown", makeKeyEvent("z", { defaultPrevented: true }));
    assert.deepEqual(panelA.actions, ["undo"]);
    assert.deepEqual(panelB.actions, []);
  } finally {
    panelA.controller.dispose();
    panelB.controller.dispose();
    globalThis.Node = prevNode;
    globalThis.Element = prevElement;
    globalThis.HTMLElement = prevHTMLElement;
  }
});

test("CE#810: exiting replay on a deactivated panel keeps the pipeline paused", () => {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  series.upsertBar({
    startTime: Date.UTC(2026, 0, 1),
    open: 100,
    high: 105,
    low: 95,
    close: 102,
    volume: 10,
    delta: 2,
    count: 1,
    liquidationBuyVol: 0,
    liquidationSellVol: 0,
    cells: new Map(),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    updatedAt: Date.UTC(2026, 0, 1),
  });

  let hostActive = true;
  const pausedHistory = [];
  const coordinator = new ChartReplayCoordinator({
    pipeline: {
      series,
      intervalMs: 60_000,
      setPaused: (paused) => pausedHistory.push(paused),
    },
    session: { invalidate() {} },
    timeViewport: { applyDataUpdate() {}, placeReplayPrefixEnd() {} },
    svc: { updateAnalysisFromSeries() {} },
    isDisposed: () => false,
    isHostActive: () => hostActive,
    getMarket: () => "BTCUSDT",
    autoFit() {},
    updateHook() {},
    loadHistory: async () => {},
  });

  coordinator.start();
  assert.equal(pausedHistory.at(-1), true);

  hostActive = false;
  coordinator.exit({ reloadHistory: false });
  assert.equal(pausedHistory.at(-1), true, "exiting replay while deactivated must keep pipeline paused");

  // Active panel exit resumes the live pipeline.
  hostActive = true;
  coordinator.start();
  coordinator.exit({ reloadHistory: false });
  assert.equal(pausedHistory.at(-1), false, "exiting replay while active must resume pipeline");
  coordinator.dispose();
});

test("CE#810: ReplayController play() and pause() work headlessly without window", () => {
  const hasOwnWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevWindow = globalThis.window;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const cleared = [];
  let scheduled = 0;

  delete globalThis.window;
  globalThis.setInterval = () => {
    scheduled++;
    return 99;
  };
  globalThis.clearInterval = (id) => {
    cleared.push(id);
  };

  try {
    const controller = new ReplayController(() => {}, () => {});
    controller.load(
      [
        { startTime: 0, open: 1, high: 2, low: 1, close: 2, volume: 1, delta: 1, count: 1, cells: new Map() },
        { startTime: 60_000, open: 2, high: 3, low: 1, close: 3, volume: 1, delta: 1, count: 1, cells: new Map() },
      ],
      0,
      60_000,
    );
    controller.play();
    assert.equal(scheduled, 1);
    assert.equal(controller.snapshot().state, "playing");

    controller.pause();
    assert.equal(controller.snapshot().state, "paused");
    assert.deepEqual(cleared, [99]);
    controller.dispose();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    if (hasOwnWindow) {
      globalThis.window = prevWindow;
    } else {
      delete globalThis.window;
    }
  }
});
