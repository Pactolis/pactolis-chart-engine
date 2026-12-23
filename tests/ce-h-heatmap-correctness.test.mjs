import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { DEFAULT_ORDERBOOK_HEATMAP_SETTINGS } from "../dist/core/orderbookHeatmap/settings.js";
import { HEATMAP_CPU_RASTER_QUIET_MS, OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

const MINUTE = 60_000;
const MARKET = "BINANCE_FUTURES:btcusdt";
const W = 400;
const H = 200;

const SETTINGS = {
  ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
  mode: "single",
  unit: "usd",
  bucketStep: 1,
  single: { usd: 1, btc: 1 },
  aggregated: { usd: 1, btc: 1 },
  scaleMode: "fixed",
  fixedCeiling: { usd: 1_000, btc: 10 },
};

function withSettings(work, settingsFor = () => SETTINGS) {
  let prevSource = null;
  try {
    prevSource = orderbookHeatmapSettingsSource();
  } catch {
    // No previous settings source configured.
  }
  const listeners = new Set();
  configureOrderbookHeatmapSettingsSource({
    settingsFor,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return Promise.resolve(work()).finally(() => {
    if (prevSource) configureOrderbookHeatmapSettingsSource(prevSource);
  });
}


/** A 2D canvas that keeps the pixels written through putImageData and drawImage. */
function pixelCanvas(doc, ratio = 1) {
  const canvas = { width: W * ratio, height: H * ratio, ownerDocument: doc, pixels: new Uint32Array(W * H * ratio * ratio) };
  let transform = { a: ratio, b: 0, c: 0, d: ratio, e: 0, f: 0 };
  const ctx = new Proxy({
    canvas,
    setTransform(a, b, c, d, e, f) { transform = { a, b, c, d, e, f }; },
    getTransform: () => transform,
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData(image, dx, dy, left = 0, top = 0, width = image.width, height = image.height) {
      const source = new Uint32Array(image.data.buffer);
      for (let y = top; y < top + height; y++) {
        for (let x = left; x < left + width; x++) {
          canvas.pixels[(dy + y) * canvas.width + dx + x] = source[y * image.width + x];
        }
      }
    },
    drawImage(image, ...args) {
      const [sx, sy, w, h] = args.length === 8 ? args : [0, 0, image.width, image.height];
      for (let y = sy; y < sy + h; y++) {
        for (let x = sx; x < sx + w; x++) canvas.pixels[y * canvas.width + x] = image.pixels[y * image.width + x];
      }
    },
    measureText: () => ({ width: 8 }),
  }, { get: (target, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
  canvas.getContext = (kind) => (kind === "2d" ? ctx : null);
  return { canvas, ctx };
}

function pixelDocument(ratio) {
  const doc = { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, createElement: () => pixelCanvas(doc, ratio).canvas };
  return doc;
}

function chartBars(count, start = 1_000) {
  return Array.from({ length: count }, (_, i) => ({
    startTime: (start + i) * MINUTE, open: 100, high: 115, low: 95, close: 105, volume: 10, delta: 0, count: 1,
    cells: new Map(), hasRef: true,
  }));
}

function makeScene(cellsFor, { barCount = 20, colWidth = 20, offsetX = -20, ratio = 1 } = {}) {
  const clock = { now: (1_000 + barCount + 5) * MINUTE };
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 1 });
  const bars = chartBars(barCount);
  series.loadBars(bars);
  const view = new View();
  view.area = { left: 0, top: 0, width: W, height: H };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.fitPriceRange(85, 125);
  const requests = [];
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => {
      requests.push(req);
      return {
        schemaVersion: 1, generatedAt: clock.now, base: "BTC", source: req.source, resolution: req.resolution,
        bucketStep: req.bucketStep, from: req.from, to: req.to,
        bars: bars.filter((bar) => bar.startTime >= req.from && bar.startTime <= req.to)
          .map((bar, i) => ({ t: bar.startTime, cells: cellsFor((bar.startTime / MINUTE) - 1_000, i) })),
      };
    },
    invalidate: () => {},
    getMarket: () => MARKET,
    now: () => clock.now,
  });
  overlay.setCellRasterDisabledForTest(true);
  const screen = pixelCanvas(pixelDocument(ratio), ratio);
  const draw = () => overlay.draw(screen.ctx, view, series, [0, barCount - 1]);
  const load = async () => {
    draw();
    await new Promise((resolve) => setTimeout(resolve, 10));
    clock.now += HEATMAP_CPU_RASTER_QUIET_MS + 100;
  };
  return { clock, series, view, overlay, requests, screen, draw, load };
}

test("CE#710: a live tail refresh keeps the refetch mark of a compacted chunk", async () => {
  await withSettings(async () => {
    const scene = makeScene(() => [[102, 500, 300]]);
    await scene.load();
    const { overlay } = scene;
    const [chunkStart] = overlay.chunks.keys();
    for (const outcome of ["success", "error"]) {
      overlay.markChunksStaleForTimes([1_005 * MINUTE], overlay.currentTier);
      const fetchHeatmap = overlay.fetchHeatmap;
      if (outcome === "error") overlay.fetchHeatmap = async () => { throw new Error("down"); };
      overlay.refreshLiveTailOnly();
      assert.equal(overlay.chunks.get(chunkStart).stale, true, `${outcome}: while loading`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      overlay.fetchHeatmap = fetchHeatmap;
      assert.equal(overlay.chunks.get(chunkStart).status, "ready");
      assert.equal(overlay.chunks.get(chunkStart).stale, true, outcome);
    }
    // The next draw reads the whole chunk again and clears the mark.
    scene.clock.now += 1_000;
    scene.draw();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(scene.requests.at(-1).from, chunkStart);
    assert.equal(overlay.chunks.get(chunkStart).stale, false);
    overlay.dispose();
  });
});

test("CE#711: a tail patch outside the cached cells reaches the screen", async () => {
  await withSettings(async () => {
    const scene = makeScene(() => [[102, 500, 300]]);
    await scene.load();
    scene.draw();
    scene.overlay.ingestWorkerHeatmapTail({ market: MARKET, bars: [{ t: 1_019 * MINUTE, cells: [[102, 500, 300], [120, 900, 700]] }] });
    scene.screen.canvas.pixels.fill(0);
    scene.draw();
    assert.equal(scene.overlay.getRasterDiagnostics().tailPatches, 1);
    const x = Math.floor(scene.view.xOfIndex(19)) + 5;
    const y = Math.floor(scene.view.yOfPrice(120.5));
    assert.notEqual(scene.screen.canvas.pixels[y * W + x], 0);
    scene.overlay.dispose();
  });
});

test("CE#712: overlapping cells of a sub-pixel column keep the highest value on every row", async () => {
  await withSettings(async () => {
    const paint = async (cells, dollars) => {
      const scene = makeScene(() => cells, { barCount: 400, colWidth: 0.4, offsetX: 0, ratio: 2 });
      scene.view.fitPriceRange(500 - dollars / 2, 500 + dollars / 2);
      await scene.load();
      scene.draw();
      const { width, height, pixels } = scene.screen.canvas;
      const x = Math.floor(scene.view.xOfIndex(100) * 2);
      const column = Array.from({ length: height }, (_, y) => pixels[y * width + x]);
      scene.overlay.dispose();
      return column.filter((pixel) => pixel !== 0);
    };
    const wall = [500, 990, 0];
    // On a 2x screen a bucket is at least two device pixels tall, so neighbours share pixel rows.
    for (const dollars of [130, 170, 290, 410, 1_000]) {
      const alone = await paint([wall], dollars);
      assert.ok(alone.length > 0);
      for (let offset = -4; offset <= 4; offset++) {
        if (offset === 0) continue;
        const mixed = await paint([wall, [500 + offset, 400, 0]].sort((a, b) => a[0] - b[0]), dollars);
        const wallColor = alone[0];
        assert.equal(
          mixed.filter((pixel) => pixel === wallColor).length,
          alone.length,
          `bucket at ${offset} hides part of the wall, ${dollars} dollars on screen`,
        );
      }
    }
  });
});

test("CE#713: a non-finite cell is skipped by the immediate and resident paths", async () => {
  await withSettings(async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const scene = makeScene((index) => (index === 3 ? [[101, bad, 0], [102, 500, 300]] : [[102, 500, 300]]));
      await scene.load();
      const immediate = scene.overlay.prepareGpuCells(scene.view, scene.series, [0, 19]);
      assert.ok(immediate);
      assert.equal(immediate.main.length, 20, "the bad cell is dropped, the good ones stay");
      assert.ok(immediate.main.every((cell) => Number.isFinite(cell.value)), "immediate cells");
      assert.ok(Number.isFinite(immediate.ceiling), "immediate ceiling");
      const resident = scene.overlay.prepareResidentGpuScene(scene.view, scene.series, [0, 19]);
      assert.ok(resident);
      assert.ok(Number.isFinite(resident.ceiling), "resident ceiling");
      assert.deepEqual(resident.readBarCells(3).map((cell) => cell.priceStart), [102]);
      assert.equal(resident.forEachBarCell(3, () => {}), 1);
      scene.overlay.dispose();
    }
  }, () => ({ ...SETTINGS, scaleMode: "auto" }));
});

test("CE#714: worker bars load into the tier they were stored with", async () => {
  await withSettings(async () => {
    const create = (extra = {}) => new OrderbookHeatmapOverlay({ fetch: null, invalidate: () => {}, getMarket: () => MARKET, now: () => 2_000 * MINUTE, ...extra });
    for (const resolution of ["1m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"]) {
      const overlay = create();
      overlay.ingestWorkerHeatmapChunk({ resolution, bars: [{ t: 0, cells: [[102, 500, 300]] }] });
      assert.equal(overlay.currentTier.name, resolution);
      overlay.dispose();
    }
    const overlay = create({ getIntervalMs: () => 4 * 60 * MINUTE });
    overlay.currentTier = null;
    overlay.ingestWorkerHeatmapTail({ market: MARKET, bars: [{ t: 0, cells: [[102, 500, 300]] }] });
    assert.equal(overlay.currentTier.name, "4h");
    overlay.dispose();
  });
});

test("CE#715: the set of evicted chunks stays bounded", async () => {
  await withSettings(async () => {
    const scene = makeScene(() => [[102, 500, 300]]);
    await scene.load();
    const { overlay } = scene;
    overlay.hardMaxCachedChunks = 2;
    const ready = { status: "ready", threshold: 1, unit: "usd", fullThreshold: 1, fullUnit: "usd" };
    for (let i = 0; i < 1_000; i++) {
      overlay.chunks.set(-(i + 1) * 1_000 * MINUTE, { ...ready, fetchedAt: i });
      overlay.enforceHardMemoryBudget();
    }
    assert.ok(overlay.hardEvictedChunks.size > 0 && overlay.hardEvictedChunks.size <= 256);
    overlay.dispose();
  });
});
