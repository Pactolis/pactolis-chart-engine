import test from "node:test";
import assert from "node:assert/strict";

import {
  WorkerChartEndpoint,
  WorkerChartHostBridge,
} from "../dist/features/chart/worker/workerRuntimeAdapter.js";

function createTestClock() {
  let nowMs = 1_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    scheduleTimeout: (cb, ms) => {
      const id = nextId++;
      timers.set(id, { cb, fireAt: nowMs + ms });
      return id;
    },
    clearScheduledTimeout: (id) => {
      timers.delete(id);
    },
    advanceBy(ms) {
      nowMs += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.fireAt <= nowMs) {
          timers.delete(id);
          entry.cb();
        }
      }
    },
    activeTimerCount: () => timers.size,
  };
}

function waitTick(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("CE#596: small queue overflow with mixed requests settles every promise once and leaves pendingRequests=0 without dispose", async () => {
  const ch = new MessageChannel();
  const clock = createTestClock();

  const bridge = new WorkerChartHostBridge({
    panelId: "p-596-mix",
    marketId: "BTC-USDT",
    maxQueueSize: 4,
    initialCredits: 2,
    requestTimeoutMs: 5_000,
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    clearScheduledTimeout: clock.clearScheduledTimeout,
    closePortsOnDispose: true,
  });

  const endpoint = new WorkerChartEndpoint({
    panelId: "p-596-mix",
    marketId: "BTC-USDT",
    handlers: {
      onHitTest: ({ x, y }) => ({ hit: true, targetKind: "bar", price: x + y, time: 1 }),
      onTooltip: ({ x, y }) => ({ visible: true, title: "BTC", lines: ["O:1"], x, y }),
      onCapture: () => ({ ok: true, width: 10, height: 10, buffer: new ArrayBuffer(4) }),
      onMemoryDiagnostics: () => ({ estimated: true, totalBytes: 128, peakTotalBytes: 128, resources: [] }),
    },
  });

  // Attach host first without endpoint attached yet, so initial 2 credits send 2 and remaining 18 hit maxQueueSize=4
  bridge.attachPorts({ mainPort: ch.port1 });

  const settleCounts = new Array(20).fill(0);
  const promises = [];
  for (let i = 0; i < 20; i++) {
    const kindIdx = i % 4;
    let p;
    if (kindIdx === 0) p = bridge.requestHitTest(i, i);
    else if (kindIdx === 1) p = bridge.requestTooltip(i, i);
    else if (kindIdx === 2) p = bridge.requestCapture({ format: "bitmap" });
    else p = bridge.requestMemoryDiagnostics();

    promises.push(
      p.then(
        () => {
          settleCounts[i]++;
          return "resolved";
        },
        () => {
          settleCounts[i]++;
          return "rejected";
        },
      ),
    );
  }

  assert.ok(bridge.getStats().queue.droppedOverflow > 0);
  // Connect endpoint and let credit returns drain all surviving queued requests
  endpoint.attachPorts({ mainPort: ch.port2 });
  for (let turn = 0; turn < 10; turn++) {
    await waitTick(10);
  }

  const outcomes = await Promise.all(promises);
  assert.equal(outcomes.length, 20);
  assert.ok(outcomes.includes("resolved"));
  assert.ok(outcomes.includes("rejected"));
  for (let i = 0; i < 20; i++) {
    assert.equal(settleCounts[i], 1, `request ${i} settled ${settleCounts[i]} times`);
  }

  // Must reach 0 WITHOUT calling bridge.dispose()
  assert.equal(bridge.getStats().pendingRequests, 0);
  assert.equal(clock.activeTimerCount(), 0);

  bridge.dispose();
  endpoint.dispose();
  ch.port1.close();
  ch.port2.close();
});

test("CE#596: postMessage throw cleans up pendingRequests and clears timeout handle", async () => {
  const clock = createTestClock();
  const listeners = new Set();
  const throwingPort = {
    postMessage() {
      throw new Error("Simulated DataCloneError");
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
    start() {},
    close() {
      listeners.clear();
    },
  };

  const bridge = new WorkerChartHostBridge({
    panelId: "p-596-throw",
    marketId: "ETH-USDT",
    requestTimeoutMs: 5_000,
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    clearScheduledTimeout: clock.clearScheduledTimeout,
  });
  bridge.attachPorts({ mainPort: throwingPort });

  await assert.rejects(bridge.requestHitTest(1, 2), /Failed to post request/i);
  assert.equal(bridge.getStats().pendingRequests, 0);
  assert.equal(clock.activeTimerCount(), 0);

  await assert.rejects(bridge.requestCapture({ format: "png" }), /Failed to post request/i);
  assert.equal(bridge.getStats().pendingRequests, 0);
  assert.equal(clock.activeTimerCount(), 0);

  bridge.dispose();
});

test("CE#596: test-clock timeout, maxPendingRequests bound, late response, and generation change cleanup", async () => {
  const clock = createTestClock();
  const listeners = new Set();
  const posted = [];
  const silentPort = {
    postMessage(data) {
      posted.push(data);
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
    start() {},
    close() {
      listeners.clear();
    },
  };

  const bridge = new WorkerChartHostBridge({
    panelId: "p-596-clock",
    marketId: "SOL-USDT",
    maxPendingRequests: 3,
    requestTimeoutMs: 1_000,
    now: clock.now,
    scheduleTimeout: clock.scheduleTimeout,
    clearScheduledTimeout: clock.clearScheduledTimeout,
  });
  bridge.attachPorts({ mainPort: silentPort });

  // Exceed maxPendingRequests=3 -> req 1 evicted when req 4 is created
  const r1 = bridge.requestHitTest(1, 1);
  const r2 = bridge.requestTooltip(2, 2);
  const r3 = bridge.requestHitTest(3, 3);
  const r4 = bridge.requestTooltip(4, 4);

  await assert.rejects(r1, /Pending request limit/i);
  assert.equal(bridge.getStats().pendingRequests, 3);
  assert.equal(clock.activeTimerCount(), 3);

  // Advance test clock past 1_000ms -> r2, r3, r4 time out without real waiting
  clock.advanceBy(1_000);
  await assert.rejects(r2, /timed out/i);
  await assert.rejects(r3, /timed out/i);
  await assert.rejects(r4, /timed out/i);
  assert.equal(bridge.getStats().pendingRequests, 0);
  assert.equal(clock.activeTimerCount(), 0);

  // Late response for timed-out request must be ignored safely
  const timedOutReqId = posted.find((m) => m.kind === "main:hit-test-request")?.requestId;
  for (const fn of listeners) {
    fn({
      data: {
        channel: "main",
        kind: "main:hit-test-response",
        panelId: "p-596-clock",
        marketId: "SOL-USDT",
        generation: 0,
        seq: 100,
        revision: 1,
        requestId: timedOutReqId,
        payload: { hit: true },
      },
    });
  }
  assert.equal(bridge.getStats().pendingRequests, 0);

  // Generation bump rejects pending requests and cancels their timeout handles
  const r5 = bridge.requestHitTest(5, 5);
  assert.equal(bridge.getStats().pendingRequests, 1);
  assert.equal(clock.activeTimerCount(), 1);
  bridge.bumpGeneration("market-switch");
  await assert.rejects(r5, /market-switch/i);
  assert.equal(bridge.getStats().pendingRequests, 0);
  assert.equal(clock.activeTimerCount(), 0);

  bridge.dispose();
});
