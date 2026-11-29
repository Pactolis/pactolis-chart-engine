import test from "node:test";
import assert from "node:assert/strict";

import {
  BoundedWorkerPortQueue,
  INGRESS_TICKS_STRIDE,
} from "../dist/features/chart/worker/workerProtocol.js";
import {
  WorkerChartEndpoint,
  WorkerChartHostBridge,
} from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import {
  defaultTradeFlushScheduler,
  LiveTradeQueueCoordinator,
} from "../dist/features/chart/pipeline/liveTradeQueue.js";

test("#1133 CE-1: defaultTradeFlushScheduler reuses a single visibilitychange listener across consecutive bursts", () => {
  const prevDocument = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  let added = 0;
  let removed = 0;
  const listeners = new Set();
  let nextRafId = 1;
  const rafQueue = new Map();

  globalThis.document = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      if (type === "visibilitychange") {
        added += 1;
        listeners.add(fn);
      }
    },
    removeEventListener(type, fn) {
      if (type === "visibilitychange" && listeners.delete(fn)) {
        removed += 1;
      }
    },
  };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  try {
    const scheduler = defaultTradeFlushScheduler();
    let remaining = 9;
    let completed = 0;

    const tick = () => {
      completed += 1;
      if (remaining > 0) {
        remaining -= 1;
        scheduler.request(tick);
      }
    };
    scheduler.request(tick);

    while (rafQueue.size > 0) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    }

    assert.equal(completed, 10);
    assert.ok(added <= 1, `expected <= 1 visibilitychange listener attachment across 10 burst frames, got ${added}`);
    assert.equal(listeners.size, 0, "idle scheduler must leave zero dangling visibilitychange listeners");
    assert.equal(removed, added);

    // Explicit cancel also detaches cleanly.
    const handle = scheduler.request(() => {});
    assert.equal(listeners.size, 1);
    scheduler.cancel(handle);
    assert.equal(listeners.size, 0);
  } finally {
    globalThis.document = prevDocument;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test("#1133 CE-2: BoundedWorkerPortQueue preserves FIFO order, coalescing, barriers, and compaction across circular wraparound", () => {
  const queue = new BoundedWorkerPortQueue({
    maxSize: 16,
    initialCredits: 10_000,
    initialGeneration: 1,
  });

  // Repeated push/drain cycles to exercise circular wraparound 2,000+ times.
  let nextSeq = 1;
  for (let round = 0; round < 200; round += 1) {
    for (let i = 0; i < 10; i += 1) {
      const status = queue.enqueue({
        channel: "main",
        kind: "main:input",
        panelId: "p-1",
        marketId: "BTCUSDT",
        generation: 1,
        seq: nextSeq++,
        revision: 1,
        payload: { type: "wheel", x: 10, y: 10, deltaX: 0, deltaY: 5, timestamp: nextSeq },
      });
      assert.equal(status, i === 0 ? "enqueued" : "coalesced");
    }
    queue.enqueue({
      channel: "main",
      kind: "main:input",
      panelId: "p-1",
      marketId: "BTCUSDT",
      generation: 1,
      seq: nextSeq++,
      revision: 1,
      payload: { type: "pointerdown", x: 10, y: 10, button: 0, timestamp: nextSeq },
    });
    const drained = queue.drain();
    assert.equal(drained.length, 2);
    assert.equal(drained[0].payload.type, "wheel");
    assert.equal(drained[0].payload.deltaY, 50);
    assert.equal(drained[1].payload.type, "pointerdown");
    assert.equal(queue.size, 0);
  }

  // Test stale generation purge across wrapped ring + overflow eviction.
  for (let i = 0; i < 12; i += 1) {
    queue.enqueue({
      channel: "main",
      kind: "main:input",
      panelId: "p-1",
      marketId: "BTCUSDT",
      generation: i % 2 === 0 ? 1 : 2,
      seq: nextSeq++,
      revision: 1,
      payload: { type: "pointerdown", x: i, y: i, button: 0, timestamp: i },
    });
  }
  const purged = queue.bumpGeneration(2);
  assert.equal(purged, 6);
  assert.equal(queue.size, 6);
  const remaining = queue.drain();
  assert.deepEqual(
    remaining.map((m) => m.payload.x),
    [1, 3, 5, 7, 9, 11],
  );
});

test("#1133 CE-3: ChartWorkerPanelRuntime ingress:ticks batch accumulation recycles buffer with exact OHLCV parity", async () => {
  const mainChannel = new MessageChannel();
  const ingressChannel = new MessageChannel();
  const historyChannel = new MessageChannel();
  const recycled = [];

  const bridge = new WorkerChartHostBridge({
    panelId: "ce-1133",
    marketId: "BINANCE_FUTURES:btcusdt",
    onRecycleBuffer: (buf) => recycled.push(buf),
  });
  bridge.attachPorts({
    mainPort: mainChannel.port1,
    ingressPort: ingressChannel.port1,
  });

  const endpoint = new WorkerChartEndpoint({
    panelId: "ce-1133",
    marketId: "BINANCE_FUTURES:btcusdt",
  });
  endpoint.attachPorts({
    mainPort: mainChannel.port2,
    ingressPort: ingressChannel.port2,
    historyPort: historyChannel.port2,
  });

  const runtime = new ChartWorkerPanelRuntime({
    panelId: "ce-1133",
    marketId: "BINANCE_FUTURES:btcusdt",
    intervalMs: 60_000,
    priceStep: 1,
    pricePrecision: 2,
    backendPreference: "canvas2d",
    endpoint,
  });

  const tickCount = 6;
  const f64 = new Float64Array(tickCount * INGRESS_TICKS_STRIDE);
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let i = 0; i < tickCount; i += 1) {
    const off = i * INGRESS_TICKS_STRIDE;
    f64[off] = baseTs + i * 1000;
    f64[off + 1] = 100 + i;
    f64[off + 2] = 2;
    f64[off + 3] = i % 2 === 0 ? 1 : -1;
  }

  ingressChannel.port1.postMessage(
    {
      channel: "ingress",
      kind: "ingress:ticks",
      panelId: "ce-1133",
      marketId: "BINANCE_FUTURES:btcusdt",
      generation: 0,
      seq: 1,
      revision: 1,
      payload: { buffer: f64.buffer, count: tickCount, firstSeq: 1, schema: 1 },
    },
    [f64.buffer],
  );

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(runtime.series.length, 1);
  const bar = runtime.series.at(0);
  assert.equal(bar.open, 100);
  assert.equal(bar.high, 105);
  assert.equal(bar.low, 100);
  assert.equal(bar.close, 105);
  assert.equal(bar.volume, 12);
  assert.equal(recycled.length, 1);
  assert.equal(recycled[0].byteLength, tickCount * INGRESS_TICKS_STRIDE * 8);

  runtime.dispose();
  bridge.dispose();
  endpoint.dispose();
  historyChannel.port1.close();
  historyChannel.port2.close();
});

test("#1133 CE-4: LiveTradeQueueCoordinator non-dedupe flush applies liquidation and id-less trades without data loss", () => {
  const series = new FootprintSeries({
    intervalMs: 60_000,
    priceStep: 1,
    pricePrecision: 2,
    referenceMarket: "BINANCE_FUTURES:btcusdt",
  });
  let scheduledCb = null;
  let deliverTrade;
  const updates = [];
  const coordinator = new LiveTradeQueueCoordinator(
    {
      services: {
        subscribeToTrades(_m, cb) {
          deliverTrade = cb;
          return () => {};
        },
      },
      notifyDataDegraded() {},
      isDisposed: () => false,
      getMarket: () => "BINANCE_FUTURES:btcusdt",
      getIntervalMs: () => 60_000,
      getGeneration: () => 1,
      isBlockingMaintenance: () => false,
      recordRecentRepairTrade: () => false,
      handleRepairTrade() {},
      getExplicitHistoryReconcile: () => null,
      shouldDeferExplicitHistoryTrade: () => false,
      abortExplicitHistoryOverflow() {},
      cancelRecentFootprintCoverageRepair() {},
      recoverDataLoss() {},
      markTradeAppliedForRepairs() {},
      recordLastAppliedTradeTime() {},
      emitBarClose() {},
      emitUpdateEvent(e) {
        updates.push(e);
      },
      _scheduleFlush() {},
      _cancelFlush() {},
      _flushTrades() {},
    },
    series,
    {
      request(cb) {
        scheduledCb = cb;
        return 1;
      },
      cancel() {
        scheduledCb = null;
      },
    },
  );

  const ts = Date.UTC(2026, 0, 1, 0, 0, 0);
  coordinator.subscribe("BINANCE_FUTURES:btcusdt");
  deliverTrade({ time: ts + 100, price: 500, qty: 3, isBuy: true, market: "BINANCE_FUTURES:btcusdt", source: "live" });
  deliverTrade({
    id: "liq-1",
    liquidation: true,
    time: ts + 200,
    price: 502,
    qty: 4,
    isBuy: false,
    market: "BINANCE_FUTURES:btcusdt",
    source: "live",
  });
  coordinator._flushTrades();

  assert.equal(series.length, 1);
  assert.equal(series.at(0).volume, 7);
  assert.equal(series.at(0).close, 502);
  assert.equal(updates.length, 1);
  void scheduledCb;
  coordinator.unsubscribe();
});
