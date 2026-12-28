import test from "node:test";
import assert from "node:assert/strict";

import {
  WorkerChartEndpoint,
  WorkerChartHostBridge,
} from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { ChartWorkerHostPool } from "../dist/features/chart/worker/chartWorkerRuntime.js";

function createMockPort() {
  const listeners = new Set();
  let peer = null;
  let closed = false;
  const port = {
    connect(other) {
      peer = other;
    },
    get closed() {
      return closed;
    },
    get listenerCount() {
      return listeners.size;
    },
    postMessage(message, transfer) {
      if (closed || !peer || peer.closed) return;
      const ports = Array.isArray(transfer)
        ? transfer.filter((item) => item && typeof item.addEventListener === "function")
        : [];
      peer.deliver(message, ports);
    },
    deliver(data, ports = []) {
      if (closed) return;
      for (const listener of [...listeners]) {
        listener({ data, ports });
      }
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "message") listeners.delete(listener);
    },
    start() {},
    close() {
      closed = true;
    },
  };
  return port;
}

function createMockPortPair() {
  const a = createMockPort();
  const b = createMockPort();
  a.connect(b);
  b.connect(a);
  return [a, b];
}

test("CE#808: transferDirectPorts flushes queued main:init before main:attach-ports and worker binds transferred ports", () => {
  const [hostMain, workerMain] = createMockPortPair();
  const [hostIngress, workerIngress] = createMockPortPair();
  const [hostHistory, workerHistory] = createMockPortPair();

  const receivedOrder = [];
  const receivedTicks = [];
  const receivedHistory = [];

  const endpoint = new WorkerChartEndpoint({
    panelId: "p-808-ports",
    marketId: "BTC-USDT",
    handlers: {
      onInit: () => receivedOrder.push("main:init"),
      onTick: (tick) => receivedTicks.push(tick),
      onHistoryChunk: (chunk) => receivedHistory.push(chunk),
    },
  });
  endpoint.attachPorts({ mainPort: workerMain });

  const bridge = new WorkerChartHostBridge({
    panelId: "p-808-ports",
    marketId: "BTC-USDT",
  });

  // Queue main:init before attaching ports so transferDirectPorts must not overtake it.
  bridge.sendInit(
    [{ role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 }],
    { width: 640, height: 360, dpr: 1 },
  );
  bridge.attachPorts({
    mainPort: hostMain,
    ingressPort: workerIngress,
    historyPort: workerHistory,
    transferDirectPorts: true,
  });

  assert.deepEqual(receivedOrder, ["main:init"]);
  assert.equal(endpoint.getStats().droppedOutOfOrder, 0);

  // Messages posted on the host ends of the transferred channels must arrive on the worker endpoint.
  hostIngress.postMessage({
    channel: "ingress",
    kind: "ingress:tick",
    panelId: "p-808-ports",
    marketId: "BTC-USDT",
    generation: 0,
    seq: 1,
    revision: 1,
    payload: { price: 50000, size: 1.25, timestamp: 1000, tradeId: "t-808" },
  });
  hostHistory.postMessage({
    channel: "history",
    kind: "history:chunk",
    panelId: "p-808-ports",
    marketId: "BTC-USDT",
    generation: 0,
    seq: 1,
    revision: 1,
    payload: { timeframe: "1m", bars: [], hasMore: false, chunkIndex: 0 },
  });

  assert.equal(receivedTicks.length, 1);
  assert.equal(receivedTicks[0].price, 50000);
  assert.equal(receivedHistory.length, 1);

  bridge.dispose();
  endpoint.dispose();
});

test("CE#808: abortPending delivers action:'abort' to worker onLifecycle without dropping as droppedAborted", async () => {
  // Use a real MessageChannel so the hit-test request remains in-flight when abortPending() runs.
  const mainChannel = new MessageChannel();
  const lifecycleEvents = [];
  let resolveAbort;
  const abortDelivered = new Promise((resolve) => {
    resolveAbort = resolve;
  });

  const endpoint = new WorkerChartEndpoint({
    panelId: "p-808-abort",
    marketId: "ETH-USDT",
    handlers: {
      onLifecycle: (payload) => {
        lifecycleEvents.push(payload);
        if (payload.action === "abort") resolveAbort();
      },
    },
  });
  endpoint.attachPorts({ mainPort: mainChannel.port2 });

  const bridge = new WorkerChartHostBridge({
    panelId: "p-808-abort",
    marketId: "ETH-USDT",
  });
  bridge.attachPorts({ mainPort: mainChannel.port1 });

  try {
    const pending = bridge.requestHitTest(10, 20);
    bridge.abortPending("user-cancelled");

    await assert.rejects(pending, /user-cancelled/);
    await abortDelivered;

    assert.equal(lifecycleEvents.length, 1);
    assert.equal(lifecycleEvents[0].action, "abort");
    assert.equal(lifecycleEvents[0].reason, "user-cancelled");
    assert.equal(endpoint.getStats().droppedAborted, 0);

    // Regular aborted data envelopes must still be discarded as droppedAborted.
    endpoint.handleEnvelope({
      channel: "ingress",
      kind: "ingress:tick",
      panelId: "p-808-abort",
      marketId: "ETH-USDT",
      generation: 0,
      seq: 1,
      revision: 1,
      abort: true,
      payload: { price: 1, size: 1, timestamp: 1 },
    });
    assert.equal(endpoint.getStats().droppedAborted, 1);
  } finally {
    bridge.dispose();
    endpoint.dispose();
  }
});

test("CE#808: panel dispose clears FootprintSeries, removes panel from ChartWorkerHostPool, and closes host and worker MessagePorts", () => {
  const [hostMain, workerMain] = createMockPortPair();
  const [hostIngress, workerIngress] = createMockPortPair();
  const [hostHistory, workerHistory] = createMockPortPair();

  const pool = new ChartWorkerHostPool();
  const panel = pool.createPanel({
    panelId: "p-808-dispose",
    marketId: "BTC-USDT",
    timeframe: "1m",
    intervalMs: 60_000,
    priceStep: 1,
  });

  panel.attachPorts({
    mainPort: workerMain,
    ingressPort: workerIngress,
    historyPort: workerHistory,
  });

  const bridge = new WorkerChartHostBridge({
    panelId: "p-808-dispose",
    marketId: "BTC-USDT",
  });
  bridge.attachPorts({
    mainPort: hostMain,
    ingressPort: hostIngress,
    historyPort: hostHistory,
  });

  panel.series.upsertBar({
    startTime: 60_000,
    open: 100,
    high: 105,
    low: 95,
    close: 102,
    volume: 10,
    delta: 2,
    count: 3,
    liquidationBuyVol: 0,
    liquidationSellVol: 0,
    cells: new Map(),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
    updatedAt: 60_000,
  });
  assert.equal(panel.series.length, 1);
  assert.equal(pool.getPanel("p-808-dispose"), panel);

  bridge.sendLifecycle("dispose", "panel-closed");
  assert.equal(panel.series.length, 0);
  assert.equal(pool.getPanel("p-808-dispose"), undefined);
  assert.deepEqual(pool.listPanelIds(), []);
  assert.equal(workerMain.closed, true);
  assert.equal(workerIngress.closed, true);
  assert.equal(workerHistory.closed, true);

  bridge.dispose();
  assert.equal(hostMain.closed, true);
  assert.equal(hostIngress.closed, true);
  assert.equal(hostHistory.closed, true);
});

test("CE#808: main:attach-ports does not advance lastSeqByChannel and drop queued messages beyond initial credits", async () => {
  const [hostMain, workerMain] = createMockPortPair();
  const [hostIngress, workerIngress] = createMockPortPair();
  const totalResizes = 69;
  let initCount = 0;
  let resizeCount = 0;
  let resolveAllResizes;
  const allResizesReceived = new Promise((resolve) => {
    resolveAllResizes = resolve;
  });

  const endpoint = new WorkerChartEndpoint({
    panelId: "p-808-credit-seq",
    marketId: "BTC-USDT",
    handlers: {
      onInit: () => {
        initCount++;
      },
      onResize: () => {
        resizeCount++;
        if (resizeCount === totalResizes) resolveAllResizes();
      },
    },
  });
  endpoint.attachPorts({ mainPort: workerMain });

  const bridge = new WorkerChartHostBridge({
    panelId: "p-808-credit-seq",
    marketId: "BTC-USDT",
  });

  try {
    // Queue 70 ordered messages (> default 64 credits): seq 1..64 flush immediately, seq 65..70 wait for credits.
    bridge.sendInit(
      [{ role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 }],
      { width: 640, height: 360, dpr: 1 },
    );
    for (let i = 0; i < totalResizes; i++) {
      bridge.sendResize(640 + i, 360, 1);
    }

    bridge.attachPorts({
      mainPort: hostMain,
      ingressPort: hostIngress,
      transferDirectPorts: true,
    });

    await allResizesReceived;
    assert.equal(initCount, 1);
    assert.equal(resizeCount, totalResizes);
    assert.equal(endpoint.getStats().droppedOutOfOrder, 0);
  } finally {
    bridge.dispose();
    endpoint.dispose();
    workerIngress.close();
  }
});
