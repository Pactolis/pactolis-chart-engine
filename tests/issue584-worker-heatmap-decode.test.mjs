import test from "node:test";
import assert from "node:assert/strict";

import { configureChartLocale } from "../dist/core/chartLocale.js";
import { encodeHeatmapBarsToBuffer } from "../dist/features/chart/worker/workerProtocol.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const BASE_TIME = 1_700_000_040_000;

configureChartLocale({
  locale: () => "en-US",
  timeZone: () => "UTC",
  translate: (key) => key,
  onLocaleChange: () => () => {},
});

function makeSyncPortPair() {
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

function makeMock2dContext(canvas) {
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
    setTransform() {},
    getTransform() {
      return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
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
    isContextLost() {
      return false;
    },
  };
}

function makeOffscreenCanvas(width = 640, height = 360) {
  let ctx2d = null;
  const canvas = {
    width,
    height,
    getContext(kind) {
      if (kind === "2d") {
        if (!ctx2d) ctx2d = makeMock2dContext(canvas);
        return ctx2d;
      }
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  return canvas;
}

function createRuntimePair(panelId, fetchSpy) {
  const mainCh = makeSyncPortPair();
  const historyCh = makeSyncPortPair();
  const ingressCh = makeSyncPortPair();
  const recycled = [];

  const bridge = new WorkerChartHostBridge({
    panelId,
    marketId: "BINANCE_FUTURES:btcusdt",
    onRecycleBuffer: (p) => recycled.push(p.buffer.byteLength),
  });
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: "BINANCE_FUTURES:btcusdt",
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeOffscreenCanvas(640, 360),
    fetchOrderbookHeatmap: async (req) => {
      fetchSpy?.(req);
      return {
        schemaVersion: 1,
        generatedAt: BASE_TIME,
        base: "BTC",
        source: req.source,
        resolution: req.resolution,
        bucketStep: req.bucketStep,
        from: req.from,
        to: req.to,
        bars: [],
      };
    },
  });

  bridge.attachPorts({ mainPort: mainCh.portA });
  runtime.attachPorts({
    mainPort: mainCh.portB,
    historyPort: historyCh.portB,
    ingressPort: ingressCh.portB,
  });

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

  return {
    bridge,
    runtime,
    historyPort: historyCh.portA,
    ingressPort: ingressCh.portA,
    recycled,
    cleanup() {
      bridge.dispose();
      runtime.dispose();
      mainCh.portA.close();
      mainCh.portB.close();
      historyCh.portA.close();
      historyCh.portB.close();
      ingressCh.portA.close();
      ingressCh.portB.close();
    },
  };
}

test("CE#584: binary vs object parity, undefined/empty payloads, mutation isolation, append/replace, recycling, and stale generation", async () => {
  const sampleBars = [
    { t: BASE_TIME, cells: [[50_000, 12, 8], [50_025, 4, 15]] },
    { t: BASE_TIME + 60_000, cells: [[50_000, 20, 5]] },
  ];

  let tailFetchCount = 0;
  const objEnv = createRuntimePair("p-584-obj");
  const binEnv = createRuntimePair("p-584-bin", () => {
    tailFetchCount++;
  });

  try {
    await objEnv.runtime.waitUntilReady();
    await binEnv.runtime.waitUntilReady();

    // When orderbookHeatmapMode === "off", binary buffers are still recycled cleanly
    const offBuf = encodeHeatmapBarsToBuffer(sampleBars);
    binEnv.historyPort.postMessage({
      channel: "history",
      kind: "history:heatmap-chunk",
      panelId: "p-584-bin",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: { resolution: "1m", bucketStep: 25, bars: offBuf },
    });
    assert.equal(binEnv.recycled.length, 1);
    assert.equal(binEnv.runtime.orderbookHeatmap, null);

    // Enable heatmap on both runtimes
    objEnv.bridge.sendStateUpdate({ orderbookHeatmapMode: "single" });
    binEnv.bridge.sendStateUpdate({ orderbookHeatmapMode: "single" });
    await objEnv.runtime.ensureOrderbookHeatmap();
    await binEnv.runtime.ensureOrderbookHeatmap();

    // Chunk: object vs binary parity + mutation isolation on shared-reference object input
    const mutableBars = sampleBars.map((b) => ({
      t: b.t,
      cells: b.cells.map(([p, bid, ask]) => [p, bid, ask]),
    }));
    objEnv.historyPort.postMessage({
      channel: "history",
      kind: "history:heatmap-chunk",
      panelId: "p-584-obj",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: { resolution: "1m", bucketStep: 25, bars: mutableBars },
    });
    // Mutate caller arrays immediately after delivery
    mutableBars[0].t = 999;
    mutableBars[0].cells[0][1] = 999_999;
    mutableBars[0].cells.push([99_999, 1, 1]);

    const chunkBuf = encodeHeatmapBarsToBuffer(sampleBars);
    binEnv.historyPort.postMessage({
      channel: "history",
      kind: "history:heatmap-chunk",
      panelId: "p-584-bin",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 2,
      revision: 2,
      payload: { resolution: "1m", bucketStep: 25, bars: chunkBuf },
    });
    assert.equal(binEnv.recycled.length, 2);

    const objBarsMap = objEnv.runtime.orderbookHeatmap.bars;
    const binBarsMap = binEnv.runtime.orderbookHeatmap.bars;
    assert.deepEqual([...objBarsMap.entries()], [...binBarsMap.entries()]);
    assert.equal(objBarsMap.get(BASE_TIME).cells[0][1], 12);

    // Empty array on tail & chunk works without error
    objEnv.ingressPort.postMessage({
      channel: "ingress",
      kind: "ingress:heatmap-tail",
      panelId: "p-584-obj",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: { market: "BINANCE_FUTURES:btcusdt", bars: [] },
    });
    // Undefined bars on tail triggers invalidation path (preserved semantics)
    const receivedTails = [];
    const origIngestTail = binEnv.runtime.orderbookHeatmap.ingestWorkerHeatmapTail.bind(binEnv.runtime.orderbookHeatmap);
    binEnv.runtime.orderbookHeatmap.ingestWorkerHeatmapTail = (payload) => {
      receivedTails.push(payload);
      return origIngestTail(payload);
    };
    assert.equal(binEnv.runtime.orderbookHeatmap.liveDebounceTimer, null);
    binEnv.ingressPort.postMessage({
      channel: "ingress",
      kind: "ingress:heatmap-tail",
      panelId: "p-584-bin",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: { market: "BINANCE_FUTURES:btcusdt", timestamp: BASE_TIME },
    });
    assert.equal(receivedTails.length, 1);
    assert.equal(receivedTails[0].bars, undefined, "undefined bars must stay undefined through worker decode");
    assert.ok(
      binEnv.runtime.orderbookHeatmap.liveDebounceTimer !== null || tailFetchCount >= 1,
      "undefined tail must schedule live-tail invalidation/fetch",
    );

    // Tail: replace existing bar (BASE_TIME + 60_000) and append new bar (BASE_TIME + 120_000)
    const tailBars = [
      { t: BASE_TIME + 60_000, cells: [[50_000, 33, 11]] },
      { t: BASE_TIME + 120_000, cells: [[50_050, 7, 9]] },
    ];
    const mutableTail = tailBars.map((b) => ({
      t: b.t,
      cells: b.cells.map(([p, bid, ask]) => [p, bid, ask]),
    }));
    objEnv.ingressPort.postMessage({
      channel: "ingress",
      kind: "ingress:heatmap-tail",
      panelId: "p-584-obj",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 2,
      revision: 2,
      payload: { market: "BINANCE_FUTURES:btcusdt", bars: mutableTail },
    });
    mutableTail[1].cells[0][2] = 888_888;

    const tailBuf = encodeHeatmapBarsToBuffer(tailBars);
    binEnv.ingressPort.postMessage({
      channel: "ingress",
      kind: "ingress:heatmap-tail",
      panelId: "p-584-bin",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 2,
      revision: 2,
      payload: { market: "BINANCE_FUTURES:btcusdt", bars: tailBuf },
    });
    assert.equal(binEnv.recycled.length, 3);
    assert.deepEqual([...objBarsMap.entries()], [...binBarsMap.entries()]);
    assert.equal(objBarsMap.size, 3);
    assert.deepEqual(objBarsMap.get(BASE_TIME + 60_000).cells, [[50_000, 33, 11]]);
    assert.deepEqual(objBarsMap.get(BASE_TIME + 120_000).cells, [[50_050, 7, 9]]);

    // Stale generation message is dropped and does not overwrite stored heatmap bars
    objEnv.bridge.bumpGeneration("market-switch");
    objEnv.historyPort.postMessage({
      channel: "history",
      kind: "history:heatmap-chunk",
      panelId: "p-584-obj",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 99,
      revision: 99,
      payload: {
        resolution: "1m",
        bucketStep: 25,
        bars: [{ t: BASE_TIME, cells: [[50_000, 1, 1]] }],
      },
    });
    assert.equal(objBarsMap.get(BASE_TIME).cells[0][1], 12);
    assert.ok(objEnv.runtime.getDiagnostics().endpointStats.droppedStale >= 1);
  } finally {
    objEnv.cleanup();
    binEnv.cleanup();
  }
});
