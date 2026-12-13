import test from "node:test";
import assert from "node:assert/strict";

import {
  WorkerChartEndpoint,
  WorkerChartHostBridge,
} from "../dist/features/chart/worker/workerRuntimeAdapter.js";

function waitTick(ms = 5) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("CE#593: 1000+ inputs, pointerup, resize, pause/resume, and request/response progress without stalling at 64 credits", async () => {
  const ch = new MessageChannel();
  const events = [];
  const maxSeenCredits = { value: 0 };

  const bridge = new WorkerChartHostBridge({
    panelId: "p-593",
    marketId: "BTC-USDT",
    closePortsOnDispose: true,
  });

  const endpoint = new WorkerChartEndpoint({
    panelId: "p-593",
    marketId: "BTC-USDT",
    handlers: {
      onInput: (ev) => {
        events.push(`input:${ev.type}:${ev.timestamp}`);
      },
      onResize: (p) => {
        events.push(`resize:${p.width}x${p.height}`);
      },
      onLifecycle: (p) => {
        events.push(`lifecycle:${p.action}`);
      },
      onHitTest: ({ x, y }) => {
        events.push(`hit-test:${x},${y}`);
        return { hit: true, targetKind: "bar", price: x + y, time: 1000 };
      },
    },
  });

  bridge.attachPorts({ mainPort: ch.port1 });
  endpoint.attachPorts({ mainPort: ch.port2 });

  const recordCredits = () => {
    const c = bridge.getStats().queue.availableCredits;
    if (c > maxSeenCredits.value) maxSeenCredits.value = c;
  };

  try {
    // 1.000+ inputs interleaved with barriers on default 64-credit channel
    bridge.sendInput({ type: "pointerdown", x: 10, y: 10, button: 0, timestamp: 1 });
    for (let i = 0; i < 1000; i++) {
      bridge.sendInput({ type: "pointermove", x: 10 + i, y: 20, timestamp: 2 + i });
      if (i === 350) {
        bridge.sendResize(900, 500, 1);
      }
      if (i % 100 === 0) {
        await waitTick(2);
        endpoint.flushInputs();
        recordCredits();
      }
    }
    bridge.sendInput({ type: "pointerup", x: 1010, y: 20, button: 0, timestamp: 2000 });

    await waitTick(10);
    endpoint.flushInputs();
    recordCredits();

    // Pause, send 80 barrier inputs while paused (> 64 credits), then resume + hit-test
    bridge.sendLifecycle("pause", "hidden");
    await waitTick(5);
    for (let i = 0; i < 80; i++) {
      bridge.sendInput({
        type: i % 2 === 0 ? "pointerdown" : "pointerup",
        x: i,
        y: i,
        button: 0,
        timestamp: 3000 + i,
      });
      if (i % 25 === 0) {
        await waitTick(2);
        recordCredits();
      }
    }
    bridge.sendLifecycle("resume", "visible");
    const hitPromise = bridge.requestHitTest(42, 84);

    for (let turn = 0; turn < 10; turn++) {
      await waitTick(5);
      endpoint.flushInputs();
      recordCredits();
    }

    const hitRes = await hitPromise;
    assert.equal(hitRes.hit, true);
    assert.equal(hitRes.price, 126);

    const stats = bridge.getStats();
    assert.equal(stats.queue.queued, 0);
    assert.ok(stats.queue.availableCredits <= 64, `credits ${stats.queue.availableCredits} exceeded 64`);
    assert.ok(maxSeenCredits.value <= 64, `peak credits ${maxSeenCredits.value} exceeded 64`);

    const downIdx = events.indexOf("input:pointerdown:1");
    const resizeIdx = events.indexOf("resize:900x500");
    const upIdx = events.indexOf("input:pointerup:2000");
    const pauseIdx = events.indexOf("lifecycle:pause");
    const resumeIdx = events.indexOf("lifecycle:resume");
    const hitIdx = events.indexOf("hit-test:42,84");

    assert.ok(downIdx >= 0);
    assert.ok(resizeIdx > downIdx);
    assert.ok(upIdx > resizeIdx);
    assert.ok(pauseIdx > upIdx);
    assert.ok(resumeIdx > pauseIdx);
    assert.ok(hitIdx > resumeIdx);

    // Pause followed by dispose must not deadlock either
    bridge.sendLifecycle("pause", "tab-close");
    bridge.sendLifecycle("dispose", "teardown");
    await waitTick(10);
    assert.ok(events.includes("lifecycle:dispose"));
    assert.equal(bridge.getStats().queue.queued, 0);
  } finally {
    bridge.dispose();
    endpoint.dispose();
    ch.port1.close();
    ch.port2.close();
  }
});

test("CE#593: single grantHostCredits counts once, legacy dual-field credits count once, and stale generation credits are ignored", async () => {
  const ch = new MessageChannel();
  const bridge = new WorkerChartHostBridge({
    panelId: "p-593-single",
    marketId: "ETH-USDT",
    initialCredits: 4,
    closePortsOnDispose: true,
  });

  let receivedResize = 0;
  const endpoint = new WorkerChartEndpoint({
    panelId: "p-593-single",
    marketId: "ETH-USDT",
    handlers: {
      onResize: () => {
        receivedResize++;
      },
    },
  });

  bridge.attachPorts({ mainPort: ch.port1 });
  // Exhaust all 4 credits before connecting endpoint so host queue is at 0 credits
  bridge.sendResize(100, 100, 1);
  bridge.sendResize(200, 200, 1);
  bridge.sendResize(300, 300, 1);
  bridge.sendResize(400, 400, 1);
  assert.equal(bridge.getStats().queue.availableCredits, 0);

  endpoint.attachPorts({ mainPort: ch.port2 });
  await waitTick(15);
  assert.equal(receivedResize, 4);
  // 4 resizes processed -> 4 credits returned, capped at initialCredits=4
  assert.equal(bridge.getStats().queue.availableCredits, 4);

  try {
    // Test manual grantHostCredits(3) on a fresh bridge with spare headroom
    const ch2 = new MessageChannel();
    const bridge2 = new WorkerChartHostBridge({
      panelId: "p-593-dup",
      marketId: "ETH-USDT",
      initialCredits: 10,
      closePortsOnDispose: true,
    });
    const endpoint2 = new WorkerChartEndpoint({
      panelId: "p-593-dup",
      marketId: "ETH-USDT",
    });

    bridge2.attachPorts({ mainPort: ch2.port1 });
    // Consume 6 credits without endpoint attached yet
    for (let i = 0; i < 6; i++) {
      bridge2.sendInput({ type: "pointerdown", x: i, y: 0, button: 0, timestamp: i });
    }
    assert.equal(bridge2.getStats().queue.availableCredits, 4);

    endpoint2.attachPorts({ mainPort: ch2.port2 });
    await waitTick(10);
    // Drain 6 inputs -> returns 6 credits -> back to 10; test direct legacy dual-field credit in gen 0
    bridge2.bumpGeneration("reset-window");
    await waitTick(10);
    // Drain 5 credits so availableCredits === 5
    for (let i = 0; i < 5; i++) {
      bridge2.sendInput({ type: "pointerdown", x: i, y: 1, button: 0, timestamp: 100 + i });
    }
    assert.equal(bridge2.getStats().queue.availableCredits, 5);

    // Send legacy dual-field main:credit (both credit=2 and payload.granted=2) -> must add 2, not 4
    ch2.port2.postMessage({
      channel: "main",
      kind: "main:credit",
      panelId: "p-593-dup",
      marketId: "ETH-USDT",
      generation: 1,
      seq: 900,
      revision: 1,
      credit: 2,
      payload: { granted: 2 },
    });
    await waitTick(10);
    assert.equal(bridge2.getStats().queue.availableCredits, 7);

    // Stale generation=0 credit/ack returns must NOT increase generation=1 credit window
    ch2.port2.postMessage({
      channel: "main",
      kind: "main:credit",
      panelId: "p-593-dup",
      marketId: "ETH-USDT",
      generation: 0,
      seq: 901,
      revision: 1,
      credit: 3,
      payload: { granted: 3 },
    });
    ch2.port2.postMessage({
      channel: "main",
      kind: "main:ack",
      panelId: "p-593-dup",
      marketId: "ETH-USDT",
      generation: 0,
      seq: 902,
      revision: 1,
      payload: { ackedSeq: 1 },
    });
    await waitTick(10);
    assert.equal(bridge2.getStats().queue.availableCredits, 7);

    // Single endpoint.grantHostCredits(2) adds exactly 2 (7 -> 9)
    endpoint2.grantHostCredits(2);
    await waitTick(10);
    assert.equal(bridge2.getStats().queue.availableCredits, 9);

    bridge2.dispose();
    endpoint2.dispose();
    ch2.port1.close();
    ch2.port2.close();
  } finally {
    bridge.dispose();
    endpoint.dispose();
    ch.port1.close();
    ch.port2.close();
  }
});

test("CE#593: coalesced and evicted inputs do not leak credits", async () => {
  const ch = new MessageChannel();
  const bridge = new WorkerChartHostBridge({
    panelId: "p-593-coalesce",
    marketId: "SOL-USDT",
    initialCredits: 4,
    closePortsOnDispose: true,
  });
  const endpoint = new WorkerChartEndpoint({
    panelId: "p-593-coalesce",
    marketId: "SOL-USDT",
  });

  bridge.attachPorts({ mainPort: ch.port1 });
  endpoint.attachPorts({ mainPort: ch.port2 });

  try {
    for (let i = 0; i < 50; i++) {
      bridge.sendInput({ type: "pointermove", x: i, y: i, timestamp: i });
      if (i % 7 === 0) {
        await waitTick(2);
      }
    }
    bridge.sendResize(1280, 720, 2);
    await waitTick(15);
    endpoint.flushInputs();
    await waitTick(15);

    assert.equal(bridge.getStats().queue.queued, 0);
    assert.equal(bridge.getStats().queue.availableCredits, 4);
  } finally {
    bridge.dispose();
    endpoint.dispose();
    ch.port1.close();
    ch.port2.close();
  }
});

test("CE#593 rework: crash recovery with generation-0 endpoint advances endpoint generation and returns credits across 200 messages", async () => {
  const ch1 = new MessageChannel();
  const ch2 = new MessageChannel();
  const bridge = new WorkerChartHostBridge({
    panelId: "p-593-crash",
    marketId: "BTC-USDT",
    initialCredits: 8,
    maxCredits: 8,
    closePortsOnDispose: true,
  });
  const ep1 = new WorkerChartEndpoint({ panelId: "p-593-crash", marketId: "BTC-USDT" });
  bridge.attachPorts({ mainPort: ch1.port1 });
  ep1.attachPorts({ mainPort: ch1.port2 });

  let ep2Processed = 0;
  const ep2 = new WorkerChartEndpoint({
    panelId: "p-593-crash",
    marketId: "BTC-USDT",
    // Explicitly no initialGeneration -> starts at 0 after worker restart
    handlers: {
      onInput() {
        ep2Processed++;
      },
    },
  });

  try {
    assert.equal(bridge.handleWorkerCrash("simulated-crash", { mainPort: ch2.port1 }), true);
    assert.equal(bridge.currentGeneration, 1);
    ep2.attachPorts({ mainPort: ch2.port2 });

    for (let i = 0; i < 200; i++) {
      bridge.sendInput({ type: "pointerdown", x: i, y: 1, button: 0, timestamp: 1000 + i });
      if (i % 6 === 5) {
        await waitTick(2);
        ep2.flushInputs();
        await waitTick(2);
      }
    }
    await waitTick(10);
    ep2.flushInputs();
    await waitTick(10);

    assert.equal(ep2Processed, 200);
    assert.equal(ep2.getStats().generation, 1);
    assert.equal(bridge.getStats().queue.queued, 0);
    assert.equal(bridge.getStats().queue.availableCredits, 8);
  } finally {
    bridge.dispose();
    ep1.dispose();
    ep2.dispose();
    ch1.port1.close();
    ch1.port2.close();
    ch2.port1.close();
    ch2.port2.close();
  }
});

test("CE#593 rework: initialCredits=0 accepts credit grants up to maxCredits without locking at zero", async () => {
  const ch = new MessageChannel();
  const received = [];
  const bridge = new WorkerChartHostBridge({
    panelId: "p-593-zero-init",
    marketId: "ETH-USDT",
    initialCredits: 0,
    maxCredits: 16,
    closePortsOnDispose: true,
  });
  const endpoint = new WorkerChartEndpoint({
    panelId: "p-593-zero-init",
    marketId: "ETH-USDT",
    handlers: {
      onInput(input) {
        received.push(input.x);
      },
    },
  });
  bridge.attachPorts({ mainPort: ch.port1 });
  endpoint.attachPorts({ mainPort: ch.port2 });

  try {
    bridge.sendInput({ type: "pointerdown", x: 1, y: 1, button: 0, timestamp: 1 });
    bridge.sendInput({ type: "pointerdown", x: 2, y: 1, button: 0, timestamp: 2 });
    assert.equal(bridge.getStats().queue.queued, 2);
    assert.equal(bridge.getStats().queue.availableCredits, 0);

    endpoint.grantHostCredits(4);
    await waitTick(10);
    endpoint.flushInputs();
    await waitTick(10);

    assert.deepEqual(received, [1, 2]);
    assert.ok(bridge.getStats().queue.availableCredits > 0);
    assert.ok(bridge.getStats().queue.availableCredits <= 16);
  } finally {
    bridge.dispose();
    endpoint.dispose();
    ch.port1.close();
    ch.port2.close();
  }
});

test("CE#593 rework: postMessage throw restores credits and isolates non-request failure from sibling requests in same drain", async () => {
  const delivered = [];
  let failNextNonRequest = true;
  let failNextRequest = true;
  const hostErrors = [];
  const listenersOnPort1 = new Set();

  const port1 = {
    postMessage(msg) {
      if (!msg.requestId && failNextNonRequest) {
        failNextNonRequest = false;
        throw new Error("transient non-request clone failure");
      }
      if (msg.requestId && failNextRequest) {
        failNextRequest = false;
        throw new Error("transient request clone failure");
      }
      delivered.push(msg);
      if (msg.requestId) {
        queueMicrotask(() => {
          for (const fn of [...listenersOnPort1]) {
            fn({
              data: {
                channel: "main",
                kind: "main:hit-test-response",
                panelId: msg.panelId,
                marketId: msg.marketId,
                generation: msg.generation,
                seq: 1,
                revision: 1,
                requestId: msg.requestId,
                payload: { hit: true, targetKind: "bar" },
              },
            });
          }
        });
      }
    },
    addEventListener(_t, fn) { listenersOnPort1.add(fn); },
    removeEventListener(_t, fn) { listenersOnPort1.delete(fn); },
    start() {},
    close() { listenersOnPort1.clear(); },
  };

  // Start paused with 0 credits so we queue multiple messages and flush them in one drain batch
  const bridge = new WorkerChartHostBridge({
    panelId: "p-593-throw",
    marketId: "BTC-USDT",
    initialCredits: 0,
    maxCredits: 8,
    onError: (err) => hostErrors.push(err),
  });
  bridge.attachPorts({ mainPort: port1 });

  // 1) Request postMessage fails -> promise rejects AND credit is restored
  const failedReq = bridge.requestHitTest(1, 2);
  port1.postMessage; // keep reference
  listenersOnPort1;
  bridge.outboundQueue.grantCredits(1);
  bridge.flushOutbound();
  await assert.rejects(failedReq, /Failed to post request/);
  assert.equal(bridge.getStats().queue.availableCredits, 1, "credit must be restored when request postMessage throws");

  // 2) Non-request + sibling request queued in same batch: non-request throws, sibling still sends & resolves
  bridge.outboundQueue.resetCredits(0);
  bridge.sendInput({ type: "pointerdown", x: 10, y: 20, button: 0, timestamp: 1 });
  const siblingReq = bridge.requestHitTest(3, 4);
  bridge.outboundQueue.grantCredits(2);
  bridge.flushOutbound();

  const siblingResult = await siblingReq;
  assert.equal(siblingResult.hit, true);
  assert.equal(hostErrors.length, 1);
  assert.equal(bridge.getStats().queue.availableCredits, 1, "failed non-request credit must be restored while sibling used 1");

  // 3) Timed-out request is removed from outboundQueue so worker never executes stale work
  const timerCbs = [];
  const timedBridge = new WorkerChartHostBridge({
    panelId: "p-593-timeout-dequeue",
    marketId: "BTC-USDT",
    initialCredits: 0,
    maxCredits: 4,
    requestTimeoutMs: 50,
    now: () => 1000,
    scheduleTimeout: (cb) => {
      timerCbs.push(cb);
      return timerCbs.length;
    },
    clearScheduledTimeout: () => {},
  });
  timedBridge.attachPorts({ mainPort: port1 });
  const timedOutReq = timedBridge.requestHitTest(5, 6);
  assert.equal(timedBridge.getStats().queue.queued, 1);
  timerCbs[0]();
  await assert.rejects(timedOutReq, /timed out/);
  assert.equal(timedBridge.getStats().queue.queued, 0, "timed-out queued request must be removed from outboundQueue");

  bridge.dispose();
  timedBridge.dispose();
});
