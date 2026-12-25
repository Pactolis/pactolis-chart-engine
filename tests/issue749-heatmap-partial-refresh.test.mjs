import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { HeatmapGpuTextureScene } from "../dist/features/chart/heatmap/gpu/heatmapGpuTextureScene.js";
import {
  HEATMAP_TEXTURE_ABSENT,
  HEATMAP_TEXTURE_CHUNK_BARS,
} from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { sampleHeatmapTextureMax } from "./support/heatmapTextureSampler.mjs";

// CE #749: a history change rebuilds only the chunks that hold changed bars,
// and missing chunks are built over several frames without an empty heatmap.
// A fake WebGL2 context keeps the texels and draws, so the tests compare the
// picture (value per pixel), not the bookkeeping.

const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;
const T0 = 28_000_000 * MINUTE;
const STEP = 25;
const WIDTH = 240;
const HEIGHT = 80;
const PLOT = { left: 0, top: 0, width: WIDTH, height: HEIGHT, pixelRatio: 1 };

function pictureGl() {
  const uniforms = {};
  const units = new Map();
  const draws = [];
  let unit = 0;
  let id = 1;
  const known = {
    canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
    drawingBufferWidth: WIDTH,
    drawingBufferHeight: HEIGHT,
    TEXTURE0: 0,
    TEXTURE1: 1,
    TEXTURE2: 2,
    getParameter: () => 4096,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program, name) => ({ name }),
    createTexture: () => ({ id: id++ }),
    createVertexArray: () => ({}),
    createProgram: () => ({}),
    createShader: () => ({}),
    activeTexture: (u) => { unit = u; },
    bindTexture: (_target, texture) => { units.set(unit, texture); },
    texImage2D: (...args) => {
      Object.assign(units.get(unit), { width: args[3], height: args[4], data: args[8]?.slice() });
    },
    texSubImage2D: (_target, _level, x, y, w, h, _format, _type, data) => {
      const texture = units.get(unit);
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) texture.data[(y + r) * texture.width + x + c] = data[r * w + c];
      }
    },
    uniform1f: (u, v) => { uniforms[u.name] = v; },
    uniform1i: (u, v) => { uniforms[u.name] = v; },
    uniform4f: (u, ...v) => { uniforms[u.name] = v; },
    drawArrays: () => { draws.push({ ...uniforms, own: units.get(0), previous: units.get(1) }); },
  };
  const gl = new Proxy(known, {
    get: (target, key) => (key in target ? target[key]
      : typeof key === "string" && /^[A-Z0-9_]+$/.test(key) ? 0 : () => ({})),
  });
  return { gl, draws };
}

/** What the shader shows: one value per pixel, HEATMAP_TEXTURE_ABSENT where nothing is drawn. */
function picture(draws) {
  const out = new Float32Array(WIDTH * HEIGHT).fill(HEATMAP_TEXTURE_ABSENT);
  for (const d of draws) {
    const read = (texture) => (column, row) => texture.data[row * texture.width + column];
    const side = (texture, yTopRow, rowCount, filledColumns) => ({
      geometry: { x0: d.u_x0, colWidth: d.u_colWidth, yTopRow, rowsPerPx: d.u_rowsPerPx },
      rowCount,
      filledColumns,
      read: read(texture),
    });
    const own = side(d.own, d.u_yTopRow, d.u_rowCount, d.u_filled);
    const previous = d.u_prevRowCount > 0 ? side(d.previous, d.u_prevYTopRow, d.u_prevRowCount, d.u_prevFilled) : null;
    for (let x = 0; x < WIDTH; x++) {
      if (x + 0.5 < d.u_quad[0] || x + 0.5 >= d.u_quad[2]) continue;
      for (let y = 0; y < HEIGHT; y++) out[y * WIDTH + x] = sampleHeatmapTextureMax(own, previous, x + 0.5, y + 0.5);
    }
  }
  return out;
}

function newScene() {
  let reserved = 0;
  const scene = new HeatmapGpuTextureScene({
    reserve: (bytes) => { reserved += bytes; },
    release: (bytes) => { reserved -= bytes; },
    ensurePaletteLut: () => ({}),
    maxTextureSize: () => 4096,
  });
  const fake = pictureGl();
  return {
    scene,
    reserved: () => reserved,
    draw(frame, maxChunkBuilds) {
      fake.draws.length = 0;
      const result = scene.render(fake.gl, frame, PLOT, maxChunkBuilds);
      return { result, draws: [...fake.draws] };
    },
  };
}

/** Pixels with a cell, per chunk-wide part of a view of 4,000 bars. */
function drawnShare(values) {
  const parts = Array.from({ length: 8 }, () => 0);
  values.forEach((v, i) => {
    if (v >= 0) parts[Math.floor(((i % WIDTH) * 4_000) / WIDTH / HEATMAP_TEXTURE_CHUNK_BARS)] += 1;
  });
  return parts;
}

const fromScratch = (frame) => {
  const fresh = newScene();
  const { result, draws } = fresh.draw(frame);
  assert.equal(result, "drawn");
  return picture(draws);
};

function random(seed) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const port = (own, other) => ({
    postMessage(data) { for (const fn of [...other]) fn({ data }); },
    addEventListener(_type, fn) { own.add(fn); },
    removeEventListener(_type, fn) { own.delete(fn); },
    start() {},
    close() {},
  });
  return { portA: port(listenersA, listenersB), portB: port(listenersB, listenersA) };
}

function makeMockCanvas(width = 640, height = 360) {
  const canvas = {
    width,
    height,
    getContext(kind) {
      if (kind !== "2d") return null;
      return new Proxy({ canvas }, {
        get(target, key) {
          if (key in target) return target[key];
          if (key === "measureText") return (text) => ({ width: String(text ?? "").length * 6 });
          if (key === "createImageData" || key === "getImageData") {
            return (...args) => {
              const w = args.length === 2 ? args[0] : args[2];
              const h = args.length === 2 ? args[1] : args[3];
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            };
          }
          return () => {};
        },
        set(target, key, value) { target[key] = value; return true; },
      });
    },
  };
  return canvas;
}

async function startWorker(panelId, options = {}) {
  const ports = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: MARKET,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeMockCanvas(),
    ...options,
  });
  runtime.attachPorts({ mainPort: ports.portB });
  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
  bridge.attachPorts({ mainPort: ports.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();
  return {
    runtime,
    bridge,
    dispose() { runtime.dispose(); bridge.dispose(); },
  };
}

/** The stored book of one minute; `version` changes it (a correction). */
function bookAt(t, version = 0) {
  const i = (t - T0) / MINUTE;
  const mid = 50_000 + Math.round(20 * Math.sin(i / 300)) * STEP;
  const cells = [];
  for (let k = -12; k <= 12; k += 3) {
    const price = mid + (k + ((i + version) % 3)) * STEP;
    const btc = 12 + ((i * 7 + k * 13 + version * 31) % 90 + 90) % 90;
    cells.push([price, btc * price, 0]);
  }
  return { t, cells };
}

const candle = (startTime) => ({
  startTime, open: 50_000, high: 50_010, low: 49_990, close: 50_000,
  volume: 1, delta: 0, count: 1, cells: new Map(), hasRef: true,
});

/** Real overlay and series over minutes [first, last]; the test decides when each history reply arrives. */
async function withBook({ first, last }, work) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single", unit: "btc", bucketStep: STEP, opacity: 0.85,
      scaleMode: "fixed", fixedCeiling: { usd: 1e8, btc: 200 },
      single: { usd: 1, btc: 10 }, aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
  resetGpuDiagnosticsForTest();
  const clock = { now: T0 + last * MINUTE + 1_000 };
  const versions = new Map();
  const replies = [];
  const overlay = new OrderbookHeatmapOverlay({
    fetch: (req) => new Promise((resolve) => {
      replies.push(() => {
        const bars = [];
        for (let t = Math.ceil(req.from / MINUTE) * MINUTE; t <= Math.min(req.to, clock.now); t += MINUTE) {
          bars.push(bookAt(t, versions.get(t)));
        }
        resolve({
          schemaVersion: 1, generatedAt: clock.now, base: "BTC", source: req.source, resolution: req.resolution,
          bucketStep: req.bucketStep, from: req.from, to: req.to, bars,
        });
      });
    }),
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => clock.now,
  });
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  series.loadBars(Array.from({ length: last - first + 1 }, (_, i) => candle(T0 + (first + i) * MINUTE)));
  const view = new View();
  view.area = { left: 0, top: 0, width: WIDTH, height: HEIGHT };
  // Off the bar and bucket grid: a pixel center on a cell edge would round differently per chunk.
  view.priceTop = 51_203;
  view.pricePerPx = 30;
  view.pixelRatio = 1;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const book = {
    overlay, series, view, versions, replies, clock,
    /** Shows `bars` bars ending at index `end`. */
    show(end, bars) {
      view.colWidth = WIDTH / bars;
      view.offsetX = WIDTH + 0.0137 - end * view.colWidth;
    },
    range() {
      const from = Math.max(0, Math.floor(-view.offsetX / view.colWidth));
      return [Math.min(series.length - 1, from), Math.min(series.length - 1, Math.ceil((WIDTH - view.offsetX) / view.colWidth))];
    },
    frame: () => overlay.prepareHeatmapTextureScene(view, series, book.range()),
    async reply(index = 0) {
      const [send] = replies.splice(index, 1);
      send();
      await settle();
    },
    async loadAll() {
      for (let i = 0; i < 40; i++) {
        book.frame();
        while (replies.length > 0) await book.reply();
      }
    },
  };
  try {
    await work(book);
  } finally {
    overlay.dispose?.();
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  }
}

for (const seed of [1, 2, 3]) {
  test(`#749: partial refresh equals a rebuild from scratch in any arrival order (seed ${seed})`, async () => {
    const rnd = random(seed);
    const int = (n) => Math.floor(rnd() * n);
    let first = 2_600;
    let last = 3_100;
    await withBook({ first, last }, async (book) => {
      const { scene, draw, reserved } = newScene();
      const { series, view } = book;
      book.show(series.length, 400);
      let compared = 0;
      const actions = {
        olderCandles() {
          const count = Math.min(first, 1 + int(700));
          first -= count;
          series.upsertBars(Array.from({ length: count }, (_, i) => candle(T0 + (first + i) * MINUTE)));
          view.offsetX -= count * view.colWidth;
        },
        newCandle() {
          last++;
          book.clock.now += MINUTE;
          series.upsertBars([candle(T0 + last * MINUTE)]);
        },
        correction() {
          const from = first + int(last - first);
          const bars = [];
          for (let i = from; i < Math.min(last + 1, from + [1, 5, 40, 300][int(4)]); i++) {
            const t = T0 + i * MINUTE;
            book.versions.set(t, (book.versions.get(t) ?? 0) + 1);
            bars.push(bookAt(t, book.versions.get(t)));
          }
          book.overlay.applyLiveTailBars(bars, MARKET);
        },
        look() {
          const bars = [60, 240, 900, series.length][int(4)];
          book.show(Math.min(series.length, bars + int(series.length)), bars);
        },
      };
      for (let step = 0; step < 90; step++) {
        const pick = rnd();
        if (book.replies.length > 0 && pick < 0.3) await book.reply(int(book.replies.length));
        else if (pick < 0.45) actions.olderCandles();
        else if (pick < 0.55) actions.newCandle();
        else if (pick < 0.75) actions.correction();
        else actions.look();
        const frame = book.frame();
        // Some frames are never drawn; the scene must still catch up later.
        if (frame === null || rnd() < 0.2) continue;
        const uploads = scene.getStats().chunkUploads;
        assert.equal(draw(frame, 1).result, "drawn");
        assert.ok(scene.getStats().chunkUploads - uploads <= 1, "at most one chunk per frame");
        if (rnd() < 0.5) continue;
        let last = draw(book.frame(), 1);
        for (let i = 0; scene.getStats().pendingChunks > 0; i++) {
          assert.ok(i < 20, "the chunks are finished in a few frames");
          last = draw(book.frame(), 1);
        }
        assert.deepEqual(picture(last.draws), fromScratch(book.frame()), `step ${step}`);
        compared++;
      }
      assert.ok(compared > 15, `${compared} pictures compared`);
      assert.equal(reserved(), scene.getStats().residentBytes);
      scene.dispose();
      assert.equal(reserved(), 0);
    });
  });
}

test("#749: panning through 4,000 bars builds each chunk once, plus the ones a history reply touches", async () => {
  await withBook({ first: 0, last: 3_999 }, async (book) => {
    const { scene, draw } = newScene();
    let touched = 0;
    const chunksOf = (from, to) => Math.floor(to / HEATMAP_TEXTURE_CHUNK_BARS) - Math.floor(from / HEATMAP_TEXTURE_CHUNK_BARS) + 1;
    for (let end = 4_000; end >= WIDTH; end -= 40) {
      book.show(end, WIDTH);
      draw(book.frame(), 1);
      const [from, to] = book.range();
      while (book.replies.length > 0) {
        await book.reply();
        touched += chunksOf(from, to);
      }
      draw(book.frame(), 1);
      draw(book.frame(), 1);
    }
    const uploads = scene.getStats().chunkUploads;
    assert.ok(uploads >= 8 && uploads <= 8 + touched && uploads <= 13, `${uploads} uploads, ${touched} touched`);
    // The way back needs only the chunks the last replies touched off screen.
    for (let end = WIDTH; end <= 4_000; end += 40) {
      book.show(end, WIDTH);
      draw(book.frame(), 1);
    }
    assert.ok(scene.getStats().chunkUploads <= 13, `${scene.getStats().chunkUploads} uploads after the way back`);
  });
});

test("#749: older candles keep the built chunks", async () => {
  await withBook({ first: 1_000, last: 3_999 }, async (book) => {
    const { scene, draw } = newScene();
    book.show(book.series.length, book.series.length);
    await book.loadAll();
    draw(book.frame());
    const uploads = scene.getStats().chunkUploads;
    book.series.upsertBars(Array.from({ length: 300 }, (_, i) => candle(T0 + (700 + i) * MINUTE)));
    book.show(book.series.length, book.series.length);
    const { draws } = draw(book.frame());
    assert.ok(scene.getStats().chunkUploads - uploads <= 1, "only the chunk that got the new bars");
    assert.deepEqual(picture(draws), fromScratch(book.frame()));
  });
});

test("#749: a live bar without its own book follows a wide correction of the bar before it", async () => {
  await withBook({ first: 0, last: 1_199 }, async (book) => {
    const { draw } = newScene();
    book.show(1_200, WIDTH);
    await book.loadAll();
    draw(book.frame());
    book.clock.now += MINUTE;
    book.series.upsertBars([candle(T0 + 1_200 * MINUTE)]);
    book.show(1_201, 60);
    draw(book.frame());
    const corrected = Array.from({ length: 200 }, (_, i) => bookAt(T0 + (1_000 + i) * MINUTE, 1));
    book.overlay.applyLiveTailBars(corrected, MARKET);
    assert.deepEqual(picture(draw(book.frame()).draws), fromScratch(book.frame()));
  });
});

test("#749: bars dropped by the stored bar limit disappear from their chunk", async () => {
  await withBook({ first: 0, last: 12_099 }, async (book) => {
    const { draw } = newScene();
    const bars = (from, to) => Array.from({ length: to - from }, (_, i) => bookAt(T0 + (from + i) * MINUTE));
    book.show(400, WIDTH);
    book.frame();
    book.overlay.ingestWorkerHeatmapChunk({ bars: bars(0, 11_900), resolution: "1m" });
    assert.ok(picture(draw(book.frame()).draws).some((v) => v >= 0));
    book.show(12_100, WIDTH);
    book.frame();
    book.overlay.ingestWorkerHeatmapChunk({ bars: bars(11_900, 12_100), resolution: "1m" });
    draw(book.frame());
    book.show(400, WIDTH);
    const { draws } = draw(book.frame());
    assert.deepEqual(picture(draws), fromScratch(book.frame()));
    assert.ok(picture(draws).every((v) => v < 0), "the dropped bars are gone");
  });
});

test("#749: a zoomed out opening builds one chunk per frame and is never empty", async () => {
  await withBook({ first: 0, last: 3_999 }, async (book) => {
    book.show(4_000, 4_000);
    await book.loadAll();
    const { scene, draw } = newScene();
    const complete = fromScratch(book.frame());
    const wanted = drawnShare(complete);
    let frames = 0;
    let uploads = 0;
    let shown;
    do {
      shown = draw(book.frame(), 1);
      const stats = scene.getStats();
      assert.ok(stats.chunkUploads - uploads <= 1, "at most one chunk per frame");
      uploads = stats.chunkUploads;
      const share = drawnShare(picture(shown.draws));
      share.forEach((count, part) => assert.ok(count > 0.4 * wanted[part], `frame ${frames}, part ${part}: ${count} of ${wanted[part]}`));
      frames++;
    } while (scene.getStats().pendingChunks > 0 && frames < 30);
    assert.equal(frames, 9, "one frame of previews and one per chunk");
    assert.equal(uploads, 8);
    assert.deepEqual(picture(shown.draws), complete);
  });
});

test("#749: chunks drawn before any reply get a preview as soon as their data arrives", async () => {
  await withBook({ first: 0, last: 3_999 }, async (book) => {
    book.show(4_000, 4_000);
    const { scene, draw } = newScene();
    assert.ok(picture(draw(book.frame(), 1).draws).every((v) => v < 0), "nothing has arrived yet");
    while (book.replies.length > 0) {
      while (book.replies.length > 0) await book.reply();
      const now = drawnShare(picture(draw(book.frame(), 1).draws));
      const wanted = drawnShare(fromScratch(book.frame()));
      // Data that joins a chunk with an older picture waits for that chunk's turn.
      now.forEach((count, part) => assert.ok(wanted[part] === 0 || count > 0, `part ${part} is blank`));
    }
    while (scene.getStats().pendingChunks > 0) draw(book.frame(), 1);
    assert.deepEqual(picture(draw(book.frame(), 1).draws), fromScratch(book.frame()));
  });
});

test("#749: evicting history off screen leaves the visible chunks alone", async () => {
  await withBook({ first: 0, last: 14_999 }, async (book) => {
    const { scene, draw } = newScene();
    let evictions = 0;
    for (let end = 15_000; end >= 1_000; end -= 500) {
      book.show(end, 900);
      while (true) {
        const frame = book.frame();
        draw(frame, 1);
        if (book.replies.length === 0 && scene.getStats().pendingChunks === 0) break;
        const before = book.overlay.softEvictions;
        const previews = scene.getStats().previewUploads;
        while (book.replies.length > 0) await book.reply();
        draw(book.frame(), 1);
        if (book.overlay.softEvictions === before) continue;
        evictions++;
        assert.equal(scene.getStats().previewUploads, previews, "no visible chunk goes back to a preview");
      }
      assert.deepEqual(picture(draw(book.frame(), 1).draws), fromScratch(book.frame()));
    }
    assert.ok(evictions > 0, "history was evicted");
  });
});

test("#749: smaller chunks that fit are drawn although the old textures fill the budget", () => {
  const bars = HEATMAP_TEXTURE_CHUNK_BARS * 4;
  // The chunk built first gets taller, the others get shorter.
  let rows = [100, 100, 100, 100];
  let revision = 1;
  const owner = {};
  const frame = () => ({
    syncGeneration: revision, tailSyncRevision: 0, barCount: bars, priceOrigin: 50_000, bucketStep: STEP,
    liveBarIndex: bars - 1, dataKey: "k",
    view: { offsetX: 0, colWidth: WIDTH / bars, priceTop: 53_000, pricePerPx: 40 },
    floor: 1, ceiling: 100, threshold: 0, opacity: 1, visibleRange: [0, bars - 1],
    changes: { owner, revision, prependedBars: 0, since: (seen) => (seen < revision ? [[0, bars - 1]] : []) },
    readBarCells: () => [],
    forEachBarCell(bar, visit) {
      if (bar < 0 || bar >= bars) return 0;
      visit(50_000, 10);
      visit(50_000 + (rows[Math.floor(bar / HEATMAP_TEXTURE_CHUNK_BARS)] - 1) * STEP, 20);
      return 2;
    },
  });
  const { scene, draw } = newScene();
  draw(frame());
  scene.setBudgetBytesForTest(scene.getStats().residentBytes);
  rows = [80, 80, 80, 130];
  revision++;
  assert.equal(draw(frame(), 1).result, "drawn");
  while (scene.getStats().pendingChunks > 0) assert.equal(draw(frame(), 1).result, "drawn");
  assert.deepEqual(picture(draw(frame(), 1).draws), fromScratch(frame()));
});

test("#749: a set over the budget is refused before a chunk is built and leaves no preview behind", async () => {
  await withBook({ first: 0, last: 3_999 }, async (book) => {
    book.show(4_000, 4_000);
    await book.loadAll();
    const full = newScene();
    full.draw(book.frame());
    const bytes = full.scene.getStats().residentBytes;
    const tight = newScene();
    tight.scene.setBudgetBytesForTest(bytes * 0.8);
    assert.equal(tight.draw(book.frame(), 1).result, "skipped");
    assert.equal(tight.scene.getStats().lastSkipReason, "budget");
    assert.equal(tight.scene.getStats().chunkUploads, 0);
    assert.equal(tight.reserved(), 0);
    const exact = newScene();
    exact.scene.setBudgetBytesForTest(bytes);
    do assert.equal(exact.draw(book.frame(), 1).result, "drawn"); while (exact.scene.getStats().pendingChunks > 0);
    assert.equal(exact.scene.getStats().residentBytes, bytes);
  });
});

test("#749: the chart asks for frames until the heatmap is complete; an export gets it at once", async () => {
  await withBook({ first: 0, last: 3_999 }, async (book) => {
    book.show(4_000, 4_000);
    await book.loadAll();
    for (const capturing of [false, true]) {
      let asked = 0;
      let slowEpisodes = 0;
      const { gl, draws } = pictureGl();
      const coordinator = new ChartHeatmapGpuCoordinator({
        backendKind: "webgl2",
        orderbookHeatmap: book.overlay,
        renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
        renderer: { visibleRange: () => book.range() },
        invalidateSession: () => { asked++; },
        isCapturePending: () => capturing,
      });
      coordinator.setResidentHeatmapEnabled(true);
      coordinator.setGl(gl);
      await coordinator.whenHeatmapGpuRendererReady();
      const drawFrame = () => {
        draws.length = 0;
        coordinator.beginFrameAttempt();
        const cells = coordinator.prepareHeatmapGpuCells(book.view, book.series);
        coordinator.renderHeatmapGpuCells(cells, book.view, book.series);
        // A slow device: building frames must not count as a slow heatmap.
        const slow = { renderMs: 80, heatmapGpuMs: 80 };
        slowEpisodes += coordinator.observeRenderedFrame(slow) ? 1 : 0;
      };
      asked = 0;
      let frames = 0;
      let before;
      do {
        before = asked;
        drawFrame();
        frames++;
      } while (asked > before && frames < 30);
      assert.equal(frames, capturing ? 1 : 9);
      assert.equal(slowEpisodes, 0);
      assert.deepEqual(picture(draws), fromScratch(book.frame()));
      coordinator.dispose?.();
    }
  });
});

test("#749: a capture of a worker chart asks for the complete heatmap", async () => {
  const { runtime, dispose } = await startWorker("worker-749");
  try {
    const seen = [];
    const { host } = runtime.heatmapGpuCoordinator;
    const renderNow = runtime.renderNow.bind(runtime);
    runtime.renderNow = (...args) => {
      seen.push(host.isCapturePending());
      return renderNow(...args);
    };
    runtime.renderNow();
    await runtime.handleCapture({ format: "bitmap" });
    assert.deepEqual(seen, [false, true]);
    assert.equal(host.isCapturePending(), false);
  } finally {
    dispose();
  }
});
