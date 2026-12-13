import test from "node:test";
import assert from "node:assert/strict";

import { configureChartLocale } from "../dist/core/chartLocale.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const BASE_TIME = 1_700_000_040_000;

configureChartLocale({
  locale: () => "en-US",
  timeZone: () => "UTC",
  translate: (key) => key,
  onLocaleChange: () => () => {},
});

function makeMock2dContext(canvas) {
  const tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  return {
    canvas,
    fillStyle: "",
    strokeStyle: "",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    lineWidth: 1,
    globalAlpha: 1,
    save() {},
    restore() {},
    setTransform(a, b, c, d, e, f) {
      tx.a = a;
      tx.b = b;
      tx.c = c;
      tx.d = d;
      tx.e = e;
      tx.f = f;
    },
    getTransform() {
      return { ...tx };
    },
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    rect() {},
    clip() {},
    stroke() {},
    fill() {},
    fillText() {},
    strokeText() {},
    measureText(t) {
      return { width: String(t).length * 7 };
    },
    drawImage() {},
    setLineDash() {},
    closePath() {},
    arc() {},
    roundRect() {},
    translate() {},
    scale() {},
    createImageData(w, h) {
      return {
        width: w,
        height: h,
        data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
      };
    },
    putImageData() {},
    isContextLost() {
      return false;
    },
    getImageData(_x, _y, w, h) {
      const data = new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4);
      data[0] = 42;
      data[3] = 255;
      return { data, width: w, height: h };
    },
  };
}

function makeOffscreenCanvas(width = 640, height = 360) {
  const listeners = new Map();
  let ctx2d = null;
  const canvas = {
    width,
    height,
    convertToBlob: async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" }),
    getContext(kind) {
      if (kind === "2d") {
        if (!ctx2d) ctx2d = makeMock2dContext(canvas);
        return ctx2d;
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  return canvas;
}

class MockOffscreenCanvas {
  constructor(width, height) {
    Object.assign(this, makeOffscreenCanvas(width, height));
  }
}

function waitTick(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("CE#594: idle hover wakes one frame without extra GPU renderLayers, preserves mid-draw updates, and keeps pause/resume/capture", async () => {
  const prevOffscreen = globalThis.OffscreenCanvas;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const rafQueue = [];
  let nextRafId = 1;
  globalThis.OffscreenCanvas = MockOffscreenCanvas;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx !== -1) rafQueue.splice(idx, 1);
  };

  const flushRaf = () => {
    const batch = rafQueue.splice(0);
    for (const item of batch) item.cb();
    return batch.length;
  };

  const mainChannel = new MessageChannel();
  const historyChannel = new MessageChannel();

  const bridge = new WorkerChartHostBridge({
    panelId: "p-594",
    marketId: "BTC-USDT",
    closePortsOnDispose: true,
  });
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "p-594",
    marketId: "BTC-USDT",
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeOffscreenCanvas(640, 360),
  });

  bridge.attachPorts({ mainPort: mainChannel.port1 });
  runtime.attachPorts({
    mainPort: mainChannel.port2,
    historyPort: historyChannel.port2,
  });

  try {
    bridge.sendInit(
      [
        { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
        { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
        { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
      ],
      { width: 640, height: 360, dpr: 1 },
      {
        backendPreference: "canvas2d",
        offscreenCanvases: {
          "gpu-scene": makeOffscreenCanvas(640, 360),
          annotation: makeOffscreenCanvas(640, 360),
          interaction: makeOffscreenCanvas(640, 360),
        },
      },
    );
    historyChannel.port1.postMessage({
      channel: "history",
      kind: "history:chunk",
      panelId: "p-594",
      marketId: "BTC-USDT",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: {
        timeframe: "1m",
        bars: [
          { time: BASE_TIME, open: 100, high: 105, low: 98, close: 103, volume: 50 },
          { time: BASE_TIME + 60_000, open: 103, high: 108, low: 101, close: 107, volume: 75 },
        ],
        hasMore: false,
        chunkIndex: 0,
      },
    });

    await waitTick(15);
    await runtime.waitUntilReady();
    while (rafQueue.length > 0) flushRaf();

    let renderLayersCalls = 0;
    const origRenderLayers = runtime.renderer.renderLayers.bind(runtime.renderer);
    runtime.renderer.renderLayers = (...args) => {
      renderLayersCalls++;
      return origRenderLayers(...args);
    };

    let interactionDrawCalls = 0;
    let injectDuringDraw = false;
    const origRenderInteraction = runtime.overlay.renderInteraction.bind(runtime.overlay);
    runtime.overlay.renderInteraction = (...args) => {
      interactionDrawCalls++;
      const res = origRenderInteraction(...args);
      if (injectDuringDraw) {
        injectDuringDraw = false;
        runtime.invalidate(ChartChange.Data);
      }
      return res;
    };

    // 1. Single pointermove on idle chart wakes exactly 1 frame and triggers 0 renderLayers
    bridge.sendInput({ type: "pointermove", x: 23, y: 12, buttons: 0, timestamp: 100 });
    await waitTick(10);
    assert.equal(rafQueue.length, 1);

    flushRaf();
    assert.equal(runtime.crosshair.visible, true);
    assert.equal(runtime.crosshair.x, 23);
    assert.equal(runtime.crosshair.y, 12);
    assert.equal(interactionDrawCalls, 1);
    assert.equal(renderLayersCalls, 0);
    assert.equal(rafQueue.length, 0);

    // 2. Consecutive pointermove events coalesce onto 1 frame, still 0 renderLayers
    bridge.sendInput({ type: "pointermove", x: 30, y: 18, buttons: 0, timestamp: 101 });
    bridge.sendInput({ type: "pointermove", x: 45, y: 27, buttons: 0, timestamp: 102 });
    await waitTick(10);
    assert.equal(rafQueue.length, 1);

    flushRaf();
    assert.equal(runtime.crosshair.x, 45);
    assert.equal(runtime.crosshair.y, 27);
    assert.equal(interactionDrawCalls, 2);
    assert.equal(renderLayersCalls, 0);
    assert.equal(rafQueue.length, 0);

    // 3. An invalidation emitted mid-draw is preserved and schedules a follow-up frame
    injectDuringDraw = true;
    bridge.sendInput({ type: "pointermove", x: 60, y: 40, buttons: 0, timestamp: 103 });
    await waitTick(10);
    assert.equal(rafQueue.length, 1);
    flushRaf();
    assert.equal(rafQueue.length, 1);
    flushRaf();
    assert.ok(renderLayersCalls >= 1);
    assert.equal(rafQueue.length, 0);

    // 4. Pause ignores frame wake; resume renders full scene; explicit renderNow & capture still work
    const callsBeforePause = renderLayersCalls;
    bridge.sendLifecycle("pause", "hidden");
    await waitTick(10);
    bridge.sendInput({ type: "pointermove", x: 75, y: 50, buttons: 0, timestamp: 104 });
    await waitTick(10);
    assert.equal(rafQueue.length, 0);
    assert.equal(renderLayersCalls, callsBeforePause);

    bridge.sendLifecycle("resume", "visible");
    await waitTick(10);
    assert.equal(rafQueue.length, 1);
    flushRaf();
    assert.ok(renderLayersCalls > callsBeforePause);

    const callsBeforeExplicit = renderLayersCalls;
    assert.equal(runtime.renderNow(), true);
    assert.ok(renderLayersCalls > callsBeforeExplicit);

    const cap = await bridge.requestCapture({ format: "bitmap" });
    assert.equal(cap.ok, true);
    assert.equal(cap.width, 640);
    assert.equal(cap.height, 360);
  } finally {
    bridge.dispose();
    runtime.dispose();
    mainChannel.port1.close();
    mainChannel.port2.close();
    historyChannel.port1.close();
    historyChannel.port2.close();
    globalThis.OffscreenCanvas = prevOffscreen;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});
