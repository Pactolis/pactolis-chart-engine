import test from "node:test";
import assert from "node:assert/strict";
import { BoundedWorkerPortQueue } from "../dist/features/chart/worker/workerProtocol.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";

function env(seq, kind, payload) {
  return {
    v: 1,
    direction: "main",
    panelId: "p1",
    generation: 1,
    seq,
    kind,
    payload,
  };
}

test("CE#674: main:state-update acts as an ordered barrier so coalescing never drops it", () => {
  const queue = new BoundedWorkerPortQueue({ maxSize: 16, initialCredits: 16, initialGeneration: 1 });
  assert.equal(queue.enqueue(env(5, "main:input", { type: "pointermove", x: 1, y: 1, timestamp: 5 })), "enqueued");
  assert.equal(queue.enqueue(env(6, "main:state-update", { timeframe: "5m" })), "enqueued");
  assert.equal(queue.enqueue(env(7, "main:input", { type: "pointermove", x: 2, y: 2, timestamp: 7 })), "enqueued");

  const drained = queue.drain(16, true);
  assert.deepEqual(drained.map((m) => m.seq), [5, 6, 7]);
  assert.equal(drained[1].kind, "main:state-update");
});

test("CE#674: coalescing across another coalescible input keeps queue seq order monotonic", () => {
  const queue = new BoundedWorkerPortQueue({ maxSize: 16, initialCredits: 16, initialGeneration: 1 });
  assert.equal(queue.enqueue(env(5, "main:input", { type: "pointermove", x: 1, y: 1, timestamp: 5 })), "enqueued");
  assert.equal(queue.enqueue(env(6, "main:input", { type: "wheel", x: 1, y: 1, deltaX: 0, deltaY: -10, deltaMode: 0, timestamp: 6 })), "enqueued");
  assert.equal(queue.enqueue(env(7, "main:input", { type: "pointermove", x: 9, y: 9, timestamp: 7 })), "coalesced");

  const drained = queue.drain(16, true);
  assert.deepEqual(drained.map((m) => m.seq), [6, 7]);
  assert.equal(drained[0].payload.type, "wheel");
  assert.equal(drained[1].payload.x, 9);
});

test("CE#668: split and duplicate 1m history chunks targeting one 5m bucket merge identically in any order", () => {
  const bucket = 1_700_000_100_000; // divisible by 300_000
  const bar1 = { time: bucket + 0, open: 100, high: 105, low: 99, close: 104, volume: 10, delta: 2, count: 4, cells: [[100, 6, 4]] };
  const bar2 = { time: bucket + 60_000, open: 104, high: 108, low: 101, close: 106, volume: 20, delta: -4, count: 6, cells: [[104, 8, 12]] };
  const bar3 = { time: bucket + 180_000, open: 106, high: 112, low: 105, close: 110, volume: 15, delta: 5, count: 5, cells: [[100, 10, 5]] };

  const runChunks = (chunks) => {
    const rt = new ChartWorkerPanelRuntime({ panelId: "p-agg", marketId: "BTCUSDT", timeframe: "5m", intervalMs: 300_000, priceStep: 1 });
    try {
      chunks.forEach((bars, chunkIndex) => {
        rt.handleHistoryChunk({ timeframe: "1m", bars, hasMore: chunkIndex < chunks.length - 1, chunkIndex });
      });
      assert.equal(rt.series.length, 1);
      const b = rt.series.at(0);
      const cells = [...b.cells.entries()].sort((a, z) => a[0] - z[0]).map(([p, c]) => [p, c.buyVol, c.sellVol]);
      return { startTime: b.startTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, delta: b.delta, cells };
    } finally {
      rt.dispose();
    }
  };

  const single = runChunks([[bar1, bar2, bar3]]);
  const forward = runChunks([[bar1, bar2], [bar3]]);
  const reversed = runChunks([[bar3], [bar1, bar2]]);
  const duplicated = runChunks([[bar1, bar2], [bar1, bar2], [bar3]]);

  assert.deepEqual(forward, single);
  assert.deepEqual(reversed, single);
  assert.deepEqual(duplicated, single);
  assert.equal(single.volume, 45);
});

test("CE#675: enqueueStateUpdate serializes concurrent patches without overlap or chain breakage", async () => {
  const rt = new ChartWorkerPanelRuntime({ panelId: "p-seq", marketId: "BTCUSDT", timeframe: "5m", intervalMs: 300_000, priceStep: 1 });
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  rt.handleStateUpdate = async (patch) => {
    events.push(`start:${patch.id}`);
    if (patch.id === 1) await firstGate;
    if (patch.id === 2) throw new Error("boom");
    events.push(`end:${patch.id}`);
  };
  try {
    const p1 = rt.enqueueStateUpdate({ id: 1 });
    const p2 = rt.enqueueStateUpdate({ id: 2 }).catch(() => "caught");
    const p3 = rt.enqueueStateUpdate({ id: 3 });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(events, ["start:1"]);

    releaseFirst();
    await p1;
    assert.equal(await p2, "caught");
    await p3;
    assert.deepEqual(events, ["start:1", "end:1", "start:2", "start:3", "end:3"]);
  } finally {
    rt.dispose();
  }
});

test("CE#669: handleCapture composites annotation and interaction overlays only when includeOverlays is true", async () => {
  const drawn = [];
  const gpuCanvas = { id: "gpu", width: 100, height: 50 };
  const annotationCanvas = { id: "annotation", width: 100, height: 50 };
  const interactionCanvas = { id: "interaction", width: 100, height: 50 };
  const rt = new ChartWorkerPanelRuntime({
    panelId: "p-cap",
    marketId: "BTCUSDT",
    timeframe: "5m",
    intervalMs: 300_000,
    priceStep: 1,
    createScratchCanvas: () => ({
      width: 100,
      height: 50,
      getContext: (kind) => kind === "2d" ? {
        drawImage: (layer) => drawn.push(layer.id),
        getImageData: (_x, _y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      } : null,
    }),
  });
  try {
    rt.paused = true;
    rt.gpuSurface = {
      canvas: gpuCanvas,
      requestCapture: async () => ({ width: 100, height: 50, data: new Uint8ClampedArray(100 * 50 * 4) }),
      dispose: () => {},
    };
    rt.annotationCanvas = annotationCanvas;
    rt.interactionCanvas = interactionCanvas;

    const withoutOverlays = await rt.handleCapture({ format: "bitmap", includeOverlays: false });
    assert.equal(withoutOverlays.ok, true);
    assert.deepEqual(drawn, []);

    const withOverlays = await rt.handleCapture({ format: "bitmap", includeOverlays: true });
    assert.equal(withOverlays.ok, true);
    assert.deepEqual(drawn, ["gpu", "annotation", "interaction"]);
  } finally {
    rt.dispose();
  }
});

test("CE#680: without rAF, frame scheduling adapts delay to remaining 16ms frame budget", () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const delays = [];
  let nextId = 1;
  globalThis.requestAnimationFrame = undefined;
  globalThis.setTimeout = (_fn, ms) => { delays.push(ms); return nextId++; };
  globalThis.clearTimeout = () => {};
  const rt = new ChartWorkerPanelRuntime({ panelId: "p-raf", marketId: "BTCUSDT", timeframe: "5m", intervalMs: 300_000, priceStep: 1 });
  try {
    rt.scheduledFrame?.cancel();
    rt.scheduledFrame = null;
    rt.lastRenderDurationMs = 4;
    rt.invalidate(1);
    assert.equal(delays.at(-1), 12);

    rt.scheduledFrame?.cancel();
    rt.scheduledFrame = null;
    rt.lastRenderDurationMs = 25;
    rt.invalidate(1);
    assert.equal(delays.at(-1), 0);
  } finally {
    rt.dispose();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

test("CE#690: autoFit cache skips unchanged range scans and live same-bar ticks inside extrema", () => {
  const bucket = 1_700_000_100_000;
  const rt = new ChartWorkerPanelRuntime({ panelId: "p-fit", marketId: "BTCUSDT", timeframe: "5m", intervalMs: 300_000, priceStep: 1 });
  try {
    rt.handleResize(640, 360, 1);
    rt.handleHistoryChunk({
      timeframe: "5m",
      bars: [
        { time: bucket, open: 100, high: 110, low: 90, close: 105, volume: 10 },
        { time: bucket + 300_000, open: 105, high: 115, low: 95, close: 108, volume: 12 },
      ],
      hasMore: false,
      chunkIndex: 0,
    });
    let scans = 0;
    const origAt = rt.series.at.bind(rt.series);
    rt.series.at = (idx) => { scans++; return origAt(idx); };

    // First auto-fit populates cache & snapshot after invalidating chunk-load fit.
    rt.invalidateAutoFitCache();
    rt.autoFitVisiblePrices();
    assert.ok(scans > 0);
    const afterFirst = scans;

    // Repeated call with identical viewport & revision hits cache.
    rt.view.offsetX += 0.1;
    rt.autoFitVisiblePrices();
    assert.equal(scans, afterFirst);

    // Same-bar live tick inside [90, 115] skips full scan despite revision bump.
    rt.handleTick({ price: 107, size: 1, timestamp: bucket + 310_000, side: "buy" });
    assert.ok(scans <= afterFirst + 1); // only tail bar read in finishTickUpdate

    // Same-bar live tick breaking above 115 triggers a full re-scan.
    const beforeBreak = scans;
    rt.handleTick({ price: 130, size: 1, timestamp: bucket + 320_000, side: "buy" });
    assert.ok(scans > beforeBreak + 1);

    // New-bar rollover tick invalidates same-bar cache and triggers a full re-scan.
    const beforeNewBar = scans;
    rt.handleTick({ price: 110, size: 1, timestamp: bucket + 600_000, side: "buy" });
    assert.ok(scans > beforeNewBar + 1);
  } finally {
    rt.dispose();
  }
});
