import test from "node:test";
import assert from "node:assert/strict";
import {
  HEATMAP_CELL_RASTER_BUDGET_BYTES,
  HeatmapCellRasterCache,
  heatmapCellRasterColor,
  heatmapCellRasterLevel,
} from "../dist/features/chart/heatmap/canvas/heatmapCellRasterCache.js";
import {
  HEATMAP_TEXTURE_ABSENT,
  HEATMAP_TEXTURE_CHUNK_BARS,
  HEATMAP_TEXTURE_LIVE_ROW_PAD,
  heatmapTextureChunkGeometry,
  packHeatmapTextureChunk,
} from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";
import { getHeatmapPackedRgbaLut } from "../dist/features/orderbook/heatmapModel.js";
import { sampleHeatmapTextureMax } from "./support/heatmapTextureSampler.mjs";

// CE #545: the Canvas2D heatmap keeps a cell-resolution raster per chunk of
// bars and draws each visible chunk with one drawImage. These tests run the
// cache against canvas doubles: the bitmap double keeps the pixels written by
// putImageData, and `screenColor` reads what a nearest-neighbor drawImage puts
// at a device pixel center. The WebGL2 side is `sampleHeatmapTextureMax`, the
// shader's rule written in JS (CE #542).

const ORIGIN = 50_000;
const STEP = 25;
const FLOOR = 1_000;
const CEILING = 100_000_000;
const OPACITY = 1;
const LUT = getHeatmapPackedRgbaLut(1, OPACITY);

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** Bitmap double: an OffscreenCanvas that keeps its pixels as packed RGBA. */
function makeBitmapWorld() {
  const bitmaps = [];
  const puts = [];
  const factory = (width, height) => {
    const bitmap = { width, height, pixels: new Uint32Array(width * height) };
    const ctx = {
      createImageData(w, h) {
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      },
      putImageData(image, dx, dy) {
        const src = new Uint32Array(image.data.buffer);
        for (let y = 0; y < image.height; y++) {
          for (let x = 0; x < image.width; x++) bitmap.pixels[(dy + y) * width + dx + x] = src[y * image.width + x];
        }
        puts.push({ bitmap, dx, dy, w: image.width, h: image.height });
      },
    };
    bitmap.getContext = (kind) => (kind === "2d" ? ctx : null);
    bitmaps.push(bitmap);
    return bitmap;
  };
  return { bitmaps, puts, factory };
}

/** Screen context double: records each drawImage with the clip and smoothing in force. */
function makeTarget() {
  const target = {
    calls: [],
    imageSmoothingEnabled: true,
    pendingRect: null,
    clipRect: null,
    save() {},
    restore() {
      this.clipRect = null;
      this.imageSmoothingEnabled = true;
    },
    beginPath() {},
    rect(x, y, w, h) {
      this.pendingRect = { x, y, w, h };
    },
    clip() {
      this.clipRect = this.pendingRect;
    },
    drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh) {
      this.calls.push({ image, sx, sy, sw, sh, dx, dy, dw, dh, clip: this.clipRect, smoothing: this.imageSmoothingEnabled });
    },
  };
  return target;
}

/** Packed color a nearest-neighbor drawImage leaves at CSS point (x, y); 0 = nothing drawn. */
function screenColor(calls, x, y) {
  let color = 0;
  for (const c of calls) {
    if (c.clip && (x < c.clip.x || x >= c.clip.x + c.clip.w || y < c.clip.y || y >= c.clip.y + c.clip.h)) continue;
    if (x < c.dx || x >= c.dx + c.dw || y < c.dy || y >= c.dy + c.dh) continue;
    const u = Math.floor(c.sx + ((x - c.dx) * c.sw) / c.dw);
    const v = Math.floor(c.sy + ((y - c.dy) * c.sh) / c.dh);
    const px = c.image.pixels[v * c.image.width + u];
    if (px !== 0) color = px;
  }
  return color;
}

function colorOf(value) {
  return heatmapCellRasterColor(value, LUT, FLOOR, CEILING, 0);
}

/** Scene frame as heatmapOverlay builds it, from a Map of bar -> [[priceStart, value], ...]. */
function makeFrame(bars, barCount, view, extra = {}) {
  return {
    syncGeneration: 1,
    tailSyncRevision: 0,
    barCount,
    priceOrigin: ORIGIN,
    bucketStep: STEP,
    liveBarIndex: barCount - 1,
    dataKey: "k",
    view,
    floor: FLOOR,
    ceiling: CEILING,
    threshold: 0,
    opacity: OPACITY,
    visibleRange: [0, Math.max(0, barCount - 1)],
    readBarCells: () => [],
    forEachBarCell(barIndex, visit) {
      let n = 0;
      for (const [price, value] of bars.get(barIndex) ?? []) {
        visit(price, value, barIndex === barCount - 1);
        n++;
      }
      return n;
    },
    ...extra,
  };
}

/** The WebGL2 rule for the same data: max of the covered cells (CE #542 sampler). */
function gpuValue(bars, barCount, view, plot, x, y) {
  return gpuSampler(bars, barCount, view, plot)(x, y);
}

/**
 * The WebGL2 sampler for one frame. Packed chunks depend only on the frame, so they are
 * packed once per start bar instead of once per sampled pixel (that made the zoom-in
 * sweep below cost ~40-60 s of CI time while sampling the same texels).
 */
function gpuSampler(bars, barCount, view, plot) {
  const source = { forEachBarCell: (b, visit) => { for (const [p, v] of bars.get(b) ?? []) visit(p, v); } };
  const chunks = new Map();
  const chunkOf = (startBar) => {
    const cached = chunks.get(startBar);
    if (cached) return cached;
    const chunk = packChunk(startBar);
    chunks.set(startBar, chunk);
    return chunk;
  };
  const packChunk = (startBar) => {
    const packed = packHeatmapTextureChunk(source, startBar, barCount, ORIGIN, STEP, 1 << 20, 0);
    assert.equal(typeof packed, "object");
    const geometryView = { areaLeft: plot.left, areaTop: plot.top, ...view };
    return {
      geometry: heatmapTextureChunkGeometry(geometryView, packed.startBar, packed.rowBase, packed.rowCount, ORIGIN, STEP),
      rowCount: packed.rowCount,
      filledColumns: packed.filledColumns,
      read: (c, r) => (packed.texels ? packed.texels[r * packed.columns + c] : HEATMAP_TEXTURE_ABSENT),
    };
  };
  return (x, y) => {
    const bar = Math.floor((x - plot.left - view.offsetX) / view.colWidth);
    const chunk = Math.max(0, Math.floor(bar / HEATMAP_TEXTURE_CHUNK_BARS));
    return sampleHeatmapTextureMax(chunkOf(chunk * HEATMAP_TEXTURE_CHUNK_BARS), chunk > 0 ? chunkOf((chunk - 1) * HEATMAP_TEXTURE_CHUNK_BARS) : null, x, y);
  };
}

const PLOT = { left: 0, top: 0, width: 400, height: 200 };

test("#545: pyramid level is the smallest one whose texel is at least 1 CSS px", () => {
  assert.equal(heatmapCellRasterLevel(4, 9), 0);
  assert.equal(heatmapCellRasterLevel(1, 9), 0);
  assert.equal(heatmapCellRasterLevel(0.99, 9), 1);
  assert.equal(heatmapCellRasterLevel(1 / 3, 9), 2);
  assert.equal(heatmapCellRasterLevel(0.05, 9), 5);
  assert.equal(heatmapCellRasterLevel(1 / 1024, 9), -1);
});

test("#545/#532: 1M, 50M and 2M cells on one pixel draw 50M on Canvas2D in every order", () => {
  for (const order of permutations([1_000_000, 50_000_000, 2_000_000])) {
    // Three bars on one pixel (colWidth 1/3).
    const bars = new Map(order.map((value, bar) => [bar, [[ORIGIN, value]]]));
    const view = { offsetX: 0, colWidth: 1 / 3, priceTop: ORIGIN + 10 * STEP, pricePerPx: STEP };
    const world = makeBitmapWorld();
    const cache = new HeatmapCellRasterCache(world.factory);
    const target = makeTarget();
    assert.equal(cache.draw(target, makeFrame(bars, 3, view), PLOT), "drawn");
    for (const dpr of [1, 2]) {
      const x = 0.5 / dpr;
      const y = 9 + 0.5 / dpr;
      assert.equal(screenColor(target.calls, x, y), colorOf(50_000_000), `bars, order ${order.join(",")}, dpr ${dpr}`);
    }
    // Three buckets on one pixel row (3 buckets per CSS px).
    const stacked = new Map([[0, order.map((value, row) => [ORIGIN + row * STEP, value])]]);
    const tall = { offsetX: 0, colWidth: 8, priceTop: ORIGIN + 3 * STEP, pricePerPx: 3 * STEP };
    const target2 = makeTarget();
    const cache2 = new HeatmapCellRasterCache(makeBitmapWorld().factory);
    assert.equal(cache2.draw(target2, makeFrame(stacked, 1, tall), PLOT), "drawn");
    assert.equal(screenColor(target2.calls, 4.5, 0.5), colorOf(50_000_000), `rows, order ${order.join(",")}`);
    // The WebGL2 rule gives the same value on both layouts (x 0.75: a DPR 2
    // pixel center inside all three bars' 1 px minimum rectangles).
    assert.equal(gpuValue(bars, 3, view, PLOT, 0.75, 9.5), 50_000_000);
    assert.equal(gpuValue(stacked, 1, tall, PLOT, 4.5, 0.75), 50_000_000);
  }
});

test("#545: zoom-in Canvas2D pixels equal the WebGL2 sampler at DPR 1 and 2", () => {
  const rand = lcg(545);
  for (let round = 0; round < 30; round++) {
    const bars = new Map();
    const barCount = 6 + Math.floor(rand() * 30);
    for (let bar = 0; bar < barCount; bar++) {
      const cells = [];
      for (let row = 0; row < 14; row++) if (rand() < 0.6) cells.push([ORIGIN + row * STEP, Math.round(rand() * 5e7)]);
      bars.set(bar, cells);
    }
    const view = {
      offsetX: Math.round(rand() * 40) / 4 - 5,
      colWidth: 1 + Math.floor(rand() * 10),
      priceTop: ORIGIN + 16 * STEP + Math.round(rand() * 20),
      pricePerPx: STEP / (1 + Math.floor(rand() * 6)),
    };
    const plot = { left: 3, top: 2, width: 260, height: 150 };
    const cache = new HeatmapCellRasterCache(makeBitmapWorld().factory);
    const target = makeTarget();
    assert.equal(cache.draw(target, makeFrame(bars, barCount, view), plot), "drawn");
    assert.deepEqual(cache.getStats().lastLevel, [0, 0]);
    for (const c of target.calls) assert.equal(c.smoothing, false, "image smoothing off");
    const sample = gpuSampler(bars, barCount, view, plot);
    for (const dpr of [1, 2]) {
      for (let px = Math.ceil(plot.left * dpr); px < (plot.left + plot.width) * dpr; px += 1) {
        for (let py = Math.ceil(plot.top * dpr); py < (plot.top + plot.height) * dpr; py += 3) {
          const x = (px + 0.5) / dpr;
          const y = (py + 0.5) / dpr;
          const value = sample(x, y);
          const expected = value === HEATMAP_TEXTURE_ABSENT ? 0 : colorOf(value);
          assert.equal(screenColor(target.calls, x, y), expected, `round ${round} dpr ${dpr} at ${x},${y}`);
        }
      }
    }
  }
});

test("#545: zoom-out texels hold the max of their block and a wall is never lost", () => {
  const rand = lcg(77);
  for (let round = 0; round < 25; round++) {
    const bars = new Map();
    const barCount = 60 + Math.floor(rand() * 400);
    const rows = 20 + Math.floor(rand() * 300);
    for (let bar = 0; bar < barCount; bar++) {
      const cells = [];
      for (let row = 0; row < rows; row++) if (rand() < 0.2) cells.push([ORIGIN + row * STEP, 1_000 + Math.round(rand() * 2e6)]);
      bars.set(bar, cells);
    }
    const wallBar = Math.floor(rand() * barCount);
    const wallRow = Math.floor(rand() * rows);
    bars.get(wallBar).push([ORIGIN + wallRow * STEP, 90_000_000]);
    const view = {
      offsetX: rand() * 3,
      colWidth: 0.05 + rand() * 0.9,
      priceTop: ORIGIN + rows * STEP + rand() * STEP,
      pricePerPx: STEP * (1.1 + rand() * 20),
    };
    const plot = { left: 0, top: 0, width: barCount * view.colWidth + 10, height: (rows * STEP) / view.pricePerPx + 10 };
    const cache = new HeatmapCellRasterCache(makeBitmapWorld().factory);
    const target = makeTarget();
    assert.equal(cache.draw(target, makeFrame(bars, barCount, view), plot), "drawn");
    const [lx, ly] = cache.getStats().lastLevel;
    const bw = 2 ** lx;
    assert.ok((STEP / view.pricePerPx) * 2 ** ly >= 1, "texel height at least 1 CSS px");
    assert.ok(view.colWidth * bw >= 1 && view.colWidth * bw < 2, "texel width in [1, 2) CSS px");
    // Every drawn texel shows the max of its block of cells.
    // One chunk, the one that holds the live tail: its rows are padded below the lowest bucket.
    const rowBase = Math.min(...[...bars.values()].flat().map(([p]) => Math.round((p - ORIGIN) / STEP))) - HEATMAP_TEXTURE_LIVE_ROW_PAD;
    let sawWall = false;
    for (const c of target.calls) {
      const texW = c.dw / c.sw;
      const texH = c.dh / c.sh;
      const height = c.image.height;
      // A short chunk clamps its row level, so read the block size off the draw.
      const bh = Math.round(texH / (STEP / view.pricePerPx));
      assert.equal(Math.round(texW / view.colWidth), bw);
      for (let i = c.sx; i < c.sx + c.sw; i++) {
        for (let j = c.sy; j < c.sy + c.sh; j++) {
          const x = c.dx + (i - c.sx + 0.5) * texW;
          const y = c.dy + (j - c.sy + 0.5) * texH;
          const rowGroup = height - 1 - j;
          let best = HEATMAP_TEXTURE_ABSENT;
          for (let bar = i * bw; bar < Math.min(barCount, (i + 1) * bw); bar++) {
            for (const [p, v] of bars.get(bar) ?? []) {
              const row = Math.round((p - ORIGIN) / STEP) - rowBase;
              if (row >= rowGroup * bh && row < (rowGroup + 1) * bh && v > best) best = Math.fround(v);
            }
          }
          if (x < plot.left || y < plot.top || x >= plot.left + plot.width || y >= plot.top + plot.height) continue;
          assert.equal(screenColor(target.calls, x, y), best < 0 ? 0 : colorOf(best), `round ${round} texel ${i},${j}`);
          if (best === 90_000_000) sawWall = true;
        }
      }
    }
    assert.ok(sawWall, `round ${round}: the wall is on screen`);
  }
});

test("#545: pan and zoom move one drawImage per chunk; no cell is re-read and no pixel re-written", () => {
  const bars = new Map();
  const barCount = 1200;
  for (let bar = 0; bar < barCount; bar++) bars.set(bar, [[ORIGIN + (bar % 40) * STEP, 1_000 + bar * 100], [ORIGIN + 41 * STEP, 5_000]]);
  const world = makeBitmapWorld();
  const cache = new HeatmapCellRasterCache(world.factory);
  const plot = { left: 0, top: 0, width: 800, height: 400 };
  const view = { offsetX: -200, colWidth: 2, priceTop: ORIGIN + 45 * STEP, pricePerPx: STEP / 4 };
  const zooms = [2, 1.5, 0.7, 0.3, 0.12, 1, 3];
  const run = () => {
    for (const colWidth of zooms) {
      for (let step = 0; step < 5; step++) {
        const target = makeTarget();
        // Scroll in bars so every zoom keeps bars on screen.
        const frameView = { ...view, colWidth, offsetX: -(300 + step * 37.25) * colWidth };
        assert.equal(cache.draw(target, makeFrame(bars, barCount, frameView), plot), "drawn");
        const firstBar = Math.max(0, Math.floor((plot.left - frameView.offsetX) / colWidth));
        const lastBar = Math.min(barCount - 1, Math.floor((plot.left + plot.width - frameView.offsetX) / colWidth));
        const chunks = Math.floor(lastBar / HEATMAP_TEXTURE_CHUNK_BARS) - Math.floor(firstBar / HEATMAP_TEXTURE_CHUNK_BARS) + 1;
        assert.ok(target.calls.length <= chunks + 1 && target.calls.length >= 1, `one drawImage per visible chunk (${target.calls.length} for ${chunks})`);
      }
    }
  };
  run();
  const warm = cache.getStats();
  const putsAfterWarm = world.puts.length;
  run();
  const after = cache.getStats();
  assert.equal(after.prepCells, warm.prepCells, "no cell read on the second pass");
  assert.equal(after.chunkBuilds, warm.chunkBuilds);
  assert.equal(after.levelBuilds, warm.levelBuilds, "every zoom level reuses its bitmap");
  assert.equal(after.recolors, 0);
  assert.equal(world.puts.length, putsAfterWarm, "no putImageData while the view moves");
  assert.equal(after.frames, warm.frames + zooms.length * 5);
});

test("#545: a live update rewrites one 1 px column per built level; a new bar rewrites two", () => {
  const bars = new Map();
  const barCount = 300;
  for (let bar = 0; bar < barCount; bar++) bars.set(bar, [[ORIGIN + (bar % 10) * STEP, 10_000 + bar]]);
  const world = makeBitmapWorld();
  const cache = new HeatmapCellRasterCache(world.factory);
  const view = { offsetX: -300, colWidth: 2, priceTop: ORIGIN + 20 * STEP, pricePerPx: STEP / 4 };
  const zoomed = { ...view, colWidth: 0.4, offsetX: -20 };
  let frame = makeFrame(bars, barCount, view);
  cache.draw(makeTarget(), frame, PLOT);
  cache.draw(makeTarget(), makeFrame(bars, barCount, zoomed), PLOT);
  assert.equal(cache.getStats().levelBuilds, 2);

  // Live bar 299 changes.
  bars.set(barCount - 1, [[ORIGIN + 3 * STEP, 70_000_000], [ORIGIN + 4 * STEP, 1_000]]);
  const before = world.puts.length;
  const prepBefore = cache.getStats().prepCells;
  frame = makeFrame(bars, barCount, view, { tailSyncRevision: 1 });
  const target = makeTarget();
  cache.draw(target, frame, PLOT);
  const puts = world.puts.slice(before);
  assert.equal(puts.length, 2, "one column per built level");
  for (const p of puts) assert.equal(p.w, 1, "1 px wide");
  assert.equal(cache.getStats().prepCells - prepBefore, 2, "only the live bar's cells are read");
  assert.equal(screenColor(target.calls, -300 + 299 * 2 + 1, 20 * 4 - 3 * 4 - 2), colorOf(70_000_000));

  // A new bar: the closed bar and the new bar are painted as one ranged write per built level (CE #600).
  bars.set(barCount, [[ORIGIN + 5 * STEP, 2_000]]);
  const before2 = world.puts.length;
  cache.draw(makeTarget(), makeFrame(bars, barCount + 1, view, { tailSyncRevision: 2 }), PLOT);
  const puts2 = world.puts.slice(before2);
  assert.equal(puts2.length, 2, `one ranged write per built level (${puts2.length})`);
  assert.ok(puts2.every((p) => p.w >= 1 && p.w <= 2));
  const totalCols2 = puts2.reduce((sum, p) => sum + p.w, 0);
  assert.ok(totalCols2 >= 2 && totalCols2 <= 4, `closed + new bar columns per level (${totalCols2})`);
  assert.equal(cache.getStats().chunkBuilds, 1, "no chunk repacked");
});

test("#545: a color scale change recolors the cached cells without reading them again", () => {
  const bars = new Map([[0, [[ORIGIN, 5_000]]], [1, [[ORIGIN + STEP, 50_000]]]]);
  const world = makeBitmapWorld();
  const cache = new HeatmapCellRasterCache(world.factory);
  const view = { offsetX: 0, colWidth: 10, priceTop: ORIGIN + 4 * STEP, pricePerPx: STEP / 10 };
  cache.draw(makeTarget(), makeFrame(bars, 2, view), PLOT);
  const prep = cache.getStats().prepCells;
  const target = makeTarget();
  cache.draw(target, makeFrame(bars, 2, view, { floor: 10_000 }), PLOT);
  assert.equal(cache.getStats().recolors, 1);
  assert.equal(cache.getStats().prepCells, prep);
  assert.equal(screenColor(target.calls, 15, 25), heatmapCellRasterColor(50_000, LUT, 10_000, CEILING, 0));
  // Threshold applies at color time: the 5k cell disappears, nothing is re-read.
  const t2 = makeTarget();
  cache.draw(t2, makeFrame(bars, 2, view, { threshold: 10_000 }), PLOT);
  assert.equal(screenColor(t2.calls, 5, 35), 0);
  assert.equal(cache.getStats().prepCells, prep);
});

test("#545: chunks stay under the byte budget, dropping the one drawn longest ago", () => {
  const bars = new Map();
  const barCount = HEATMAP_TEXTURE_CHUNK_BARS * 4 + 1;
  for (let bar = 0; bar < barCount; bar++) bars.set(bar, [[ORIGIN + (bar % 8) * STEP, 10_000]]);
  const cache = new HeatmapCellRasterCache(makeBitmapWorld().factory);
  const view = { offsetX: 0, colWidth: 1, priceTop: ORIGIN + 10 * STEP, pricePerPx: STEP / 4 };
  const plot = { left: 0, top: 0, width: 400, height: 200 };
  // One chunk: values 512*8*4 + level bitmap and values 512*8*8.
  const perChunk = HEATMAP_TEXTURE_CHUNK_BARS * 8 * 4 + HEATMAP_TEXTURE_CHUNK_BARS * 8 * 8;
  cache.setBudgetBytesForTest(perChunk * 2);
  assert.equal(cache.draw(makeTarget(), makeFrame(bars, barCount, { ...view, offsetX: 0 }), plot), "drawn");
  assert.equal(cache.draw(makeTarget(), makeFrame(bars, barCount, { ...view, offsetX: -1025 }), plot), "drawn");
  assert.equal(cache.getStats().residentChunks, 2);
  assert.equal(cache.draw(makeTarget(), makeFrame(bars, barCount, { ...view, offsetX: -1586 }), plot), "drawn");
  const stats = cache.getStats();
  assert.ok(stats.residentBytes <= perChunk * 2, `resident ${stats.residentBytes}`);
  assert.ok(stats.evictions >= 1, "the oldest chunk was dropped");
  // Over budget for one visible chunk: skipped, the device-pixel raster draws it.
  cache.setBudgetBytesForTest(100);
  cache.release();
  assert.equal(cache.draw(makeTarget(), makeFrame(bars, barCount, view), plot), "skipped");
  assert.equal(cache.getStats().lastSkipReason, "budget");
  // The refused chunk is not packed again just to be refused again (CE #678).
  const packed = cache.getStats().prepCells;
  assert.equal(cache.draw(makeTarget(), makeFrame(bars, barCount, view), plot), "skipped");
  assert.equal(cache.getStats().lastSkipReason, "budget");
  assert.equal(cache.getStats().prepCells, packed);
  assert.equal(HEATMAP_CELL_RASTER_BUDGET_BYTES, 64 * 1024 * 1024);
});

test("#545: off-grid cells and views past the deepest level are skipped", () => {
  const offGrid = new Map([[0, [[ORIGIN + 3, 10_000]]]]);
  const cache = new HeatmapCellRasterCache(makeBitmapWorld().factory);
  const view = { offsetX: 0, colWidth: 4, priceTop: ORIGIN + 10 * STEP, pricePerPx: STEP };
  assert.equal(cache.draw(makeTarget(), makeFrame(offGrid, 1, view), PLOT), "skipped");
  assert.equal(cache.getStats().lastSkipReason, "offGrid");
  const bars = new Map([[0, [[ORIGIN, 10_000]]]]);
  assert.equal(cache.draw(makeTarget(), makeFrame(bars, 1, { ...view, colWidth: 1 / 2048 }), PLOT), "skipped");
  assert.equal(cache.getStats().lastSkipReason, "barsPerPixel");
  const noCanvas = new HeatmapCellRasterCache(() => null);
  assert.equal(noCanvas.draw(makeTarget(), makeFrame(bars, 1, view), PLOT), "skipped");
  assert.equal(noCanvas.getStats().lastSkipReason, "canvas");
});

// ---- Overlay integration -------------------------------------------------

import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

async function withSettings(work) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ mode: "single", unit: "usd", bucketStep: 50, single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }),
    onChange: () => () => {},
  });
  try {
    return await work();
  } finally {
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  }
}

/** Overlay with two acknowledged cells on bar 0, a linear view and a canvas double that counts each path. */
async function overlayFixture() {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  series.loadBars([
    { startTime: 0, open: 100, high: 150, low: 50, close: 120, volume: 10, delta: 0, count: 0, cells: new Map(), hasRef: true },
  ]);
  const overlay = new OrderbookHeatmapOverlay({
    fetch: async (req) => ({
      schemaVersion: 1, generatedAt: 60_000, base: "BTC", source: req.source,
      resolution: req.resolution, bucketStep: req.bucketStep, from: req.from, to: req.to,
      bars: [{ t: 0, cells: [[100, 1000, 1000], [150, 2000, 2000]] }],
    }),
    invalidate: () => {},
    getMarket: () => "BINANCE_FUTURES:btcusdt",
    now: () => 60_000,
  });
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 400 };
  view.colWidth = 10;
  view.priceTop = 250;
  view.pricePerPx = 1;
  view.pixelRatio = 2;
  const world = makeBitmapWorld();
  const counts = { created: 0, fillRect: 0, cellDraws: [], otherDraws: 0 };
  const ctx = {
    canvas: {
      width: 1600,
      height: 800,
      ownerDocument: {
        createElement(tag) {
          assert.equal(tag, "canvas");
          counts.created++;
          // A canvas whose size is set after creation, as the browser's is.
          let bitmap = null;
          const canvas = {
            width: 0,
            height: 0,
            getContext(kind) {
              if (kind !== "2d") return null;
              bitmap ??= world.factory(canvas.width || 1, canvas.height || 1);
              const inner = bitmap.getContext("2d");
              return { ...inner, save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {}, rect() {}, clip() {} };
            },
            get pixels() { return bitmap?.pixels; },
          };
          return canvas;
        },
      },
    },
    fillStyle: "",
    imageSmoothingEnabled: true,
    save() {},
    restore() { this.imageSmoothingEnabled = true; },
    beginPath() {},
    rect() {},
    clip() {},
    getTransform() { return { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }; },
    setTransform() {},
    drawImage(...args) {
      if (args.length === 9) counts.cellDraws.push({ args, smoothing: this.imageSmoothingEnabled });
      else counts.otherDraws++;
    },
    fillRect() { counts.fillRect++; },
  };
  // The first draw starts the fetch; the second has the cells.
  overlay.draw(ctx, view, series, [0, 0]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { overlay, view, series, ctx, counts };
}

test("#545: the overlay draws a linear Canvas2D view from the cell raster and keeps it through pan and zoom", async () => {
  await withSettings(async () => {
    const { overlay, view, series, ctx, counts } = await overlayFixture();
    try {
      // The fetch-starting draw may already have run the cell raster over no cells.
      const base = overlay.getCellRasterStats()?.frames ?? 0;
      counts.cellDraws.length = 0;
      overlay.draw(ctx, view, series, [0, 0]);
      const first = overlay.getCellRasterStats();
      assert.ok(first && first.frames === base + 1, "one cell raster frame");
      assert.equal(counts.cellDraws.length, 1, "one drawImage for the one chunk");
      assert.equal(counts.cellDraws[0].smoothing, false, "image smoothing off");
      assert.equal(counts.fillRect, 0, "no cell is painted with fillRect");
      assert.equal(overlay.reservedRasterBytes(), 0, "no device-pixel raster is held");
      assert.ok(overlay.reservedCellRasterBytes() > 0);
      const prep = first.prepCells;
      for (const [offsetX, colWidth] of [[16, 10], [40, 4], [-3, 0.5], [0, 10]]) {
        view.offsetX = offsetX;
        view.colWidth = colWidth;
        overlay.draw(ctx, view, series, [0, 0]);
      }
      const after = overlay.getCellRasterStats();
      assert.equal(after.frames, base + 5);
      assert.equal(after.prepCells, prep, "pan and zoom read no cells");
      assert.equal(after.chunkBuilds, first.chunkBuilds, "no chunk is rebuilt");
      assert.equal(counts.fillRect, 0);
      overlay.releaseRasterCache();
      assert.equal(overlay.reservedCellRasterBytes(), 0, "releasing the raster cache frees the cell raster");
    } finally {
      overlay.dispose();
    }
  });
});

test("#545: a log axis and the test seam keep the device-pixel raster", async () => {
  await withSettings(async () => {
    const { overlay, view, series, ctx } = await overlayFixture();
    try {
      const base = overlay.getCellRasterStats()?.frames ?? 0;
      overlay.setCellRasterDisabledForTest(true);
      overlay.draw(ctx, view, series, [0, 0]);
      assert.equal(overlay.getCellRasterStats()?.frames ?? 0, base);
      assert.ok(overlay.reservedRasterBytes() > 0, "the device-pixel raster drew the frame");
      overlay.setCellRasterDisabledForTest(false);
      view.setScaleMode("log");
      overlay.draw(ctx, view, series, [0, 0]);
      assert.equal(overlay.getCellRasterStats()?.frames ?? 0, base, "log axis: no cell raster frame");
    } finally {
      overlay.dispose();
    }
  });
});
