import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { HeatmapCellRasterCache } from "../dist/features/chart/heatmap/canvas/heatmapCellRasterCache.js";
import { HEATMAP_TEXTURE_CHUNK_BARS } from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";

const ORIGIN = 50_000;
const STEP = 25;
const PLOT = { left: 0, top: 0, width: 900, height: 600 };

function makeCountingBitmapWorld() {
  const bitmaps = [];
  let createImageDataCalls = 0;
  let putImageDataCalls = 0;
  let allocatedImageBytes = 0;

  const factory = (width, height) => {
    const bitmap = { width, height, pixels: new Uint32Array(width * height) };
    const ctx = {
      createImageData(w, h) {
        createImageDataCalls++;
        allocatedImageBytes += w * h * 4;
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      },
      putImageData(image, dx, dy) {
        putImageDataCalls++;
        const src = new Uint32Array(image.data.buffer);
        for (let y = 0; y < image.height; y++) {
          for (let x = 0; x < image.width; x++) {
            bitmap.pixels[(dy + y) * width + dx + x] = src[y * image.width + x];
          }
        }
      },
    };
    bitmap.getContext = (kind) => (kind === "2d" ? ctx : null);
    bitmaps.push(bitmap);
    return bitmap;
  };

  return {
    bitmaps,
    factory,
    snapshotCounters: () => ({ createImageDataCalls, putImageDataCalls, allocatedImageBytes }),
  };
}

function makeTarget() {
  return {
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
      this.calls.push({ image, sx, sy, sw, sh, dx, dy, dw, dh });
    },
  };
}

function makeFrame(bars, barCount, view, extra = {}) {
  return {
    syncGeneration: 1,
    tailSyncRevision: 0,
    barCount,
    priceOrigin: ORIGIN,
    bucketStep: STEP,
    liveBarIndex: barCount - 1,
    dataKey: "sol-linear",
    view,
    floor: 100,
    ceiling: 500,
    threshold: 100,
    opacity: 0.85,
    visibleRange: [0, Math.max(0, barCount - 1)],
    readBarCells: () => [],
    forEachBarCell(barIndex, visit) {
      let count = 0;
      for (const [price, value] of bars.get(barIndex) ?? []) {
        visit(price, value, barIndex === barCount - 1);
        count++;
      }
      return count;
    },
    ...extra,
  };
}

function populateBars(barCount, rows = 200) {
  const bars = new Map();
  for (let b = 0; b < barCount; b++) {
    const cells = new Array(rows);
    for (let r = 0; r < rows; r++) {
      cells[r] = [ORIGIN + r * STEP, 100 + ((b * 17 + r * 31) % 450)];
    }
    bars.set(b, cells);
  }
  return bars;
}

function hashBitmap(pixels) {
  return createHash("sha256")
    .update(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength))
    .digest("hex");
}

function assertAllDrawnBitmapsEqual(incCache, incTarget, freshCache, freshTarget, label) {
  assert.equal(incTarget.calls.length, freshTarget.calls.length, `${label}: drawImage count mismatch`);
  for (let i = 0; i < incTarget.calls.length; i++) {
    const a = incTarget.calls[i];
    const b = freshTarget.calls[i];
    assert.equal(a.sw, b.sw, `${label}[${i}] sw mismatch`);
    assert.equal(a.sh, b.sh, `${label}[${i}] sh mismatch`);
    assert.equal(
      hashBitmap(a.image.pixels),
      hashBitmap(b.image.pixels),
      `${label}[${i}] bitmap SHA-256 mismatch`,
    );
  }
  assert.deepEqual(incCache.getStats().lastLevel, freshCache.getStats().lastLevel);
}

test("CE#600 batches adjacent dirty columns into one ImageData write per built level", () => {
  const barCount = 900;
  const bars = populateBars(barCount, 200);
  const world = makeCountingBitmapWorld();
  const cache = new HeatmapCellRasterCache(world.factory);
  const target = makeTarget();

  // Warm 3 detail levels on chunk 1 (bars 512..899): colWidth 1 (lx=0), 0.4 (lx=2), 0.2 (lx=3).
  const baseView = { offsetX: -512, colWidth: 1, priceTop: ORIGIN + 200 * STEP, pricePerPx: STEP };
  assert.equal(cache.draw(target, makeFrame(bars, barCount, baseView), PLOT), "drawn");
  assert.equal(
    cache.draw(target, makeFrame(bars, barCount, { ...baseView, offsetX: 0, colWidth: 0.4 }), PLOT),
    "drawn",
  );
  assert.equal(
    cache.draw(target, makeFrame(bars, barCount, { ...baseView, offsetX: 0, colWidth: 0.2 }), PLOT),
    "drawn",
  );
  assert.equal(cache.draw(target, makeFrame(bars, barCount, baseView), PLOT), "drawn");

  // Note: chunk 1 has 3 levels built; offsetX=-512 skips chunk 0 during colWidth=1, while 0.4 & 0.2 also built levels on chunk 0.
  // Test dirtyFromBarIndex=891 (last 9 bars, purely inside chunk 1). Chunk 0 stays untouched.
  for (let b = 891; b < 900; b++) {
    bars.set(b, Array.from({ length: 200 }, (_, r) => [ORIGIN + r * STEP, 150 + ((b + r) % 350)]));
  }
  const c0 = world.snapshotCounters();
  const s0 = cache.getStats();
  assert.equal(
    cache.draw(target, makeFrame(bars, barCount, baseView, { tailSyncRevision: 1, dirtyFromBarIndex: 891 }), PLOT),
    "drawn",
  );
  const c1 = world.snapshotCounters();
  const s1 = cache.getStats();

  assert.equal(c1.createImageDataCalls - c0.createImageDataCalls, 3, "9 dirty bars must create 1 ImageData per level (3 total)");
  assert.equal(c1.putImageDataCalls - c0.putImageDataCalls, 3, "9 dirty bars must issue 1 putImageData per level (3 total)");
  assert.equal((s1.columnPaints ?? 0) - (s0.columnPaints ?? 0), 3, "columnPaints tracks paint invocations per level");
  assert.equal(s1.columnUpdates - s0.columnUpdates, 14, "columnUpdates still counts texel columns across lx=0,2,3 (9+3+2=14)");

  // Single live bar update (dirtyFromBarIndex = 899): 3 writes, 3 texel columns.
  bars.set(899, Array.from({ length: 200 }, (_, r) => [ORIGIN + r * STEP, 480]));
  assert.equal(
    cache.draw(target, makeFrame(bars, barCount, baseView, { tailSyncRevision: 2, dirtyFromBarIndex: 899 }), PLOT),
    "drawn",
  );
  const c2 = world.snapshotCounters();
  const s2 = cache.getStats();
  assert.equal(c2.putImageDataCalls - c1.putImageDataCalls, 3);
  assert.equal((s2.columnPaints ?? 0) - (s1.columnPaints ?? 0), 3);
  assert.equal(s2.columnUpdates - s1.columnUpdates, 3);
});

test("CE#600 matches full rebuild RGBA SHA-256 across 1/9 bars, 511/512 boundary, decreasing max, deletions, zeros, and color changes", () => {
  const barCount = 525; // Spans chunk 0 (0..511) and chunk 1 (512..524); 520..524 anchor full row bounds
  const bars = populateBars(barCount, 32);
  const viewZoomOut = { offsetX: 0, colWidth: 0.4, priceTop: ORIGIN + 32 * STEP, pricePerPx: STEP };
  const incWorld = makeCountingBitmapWorld();
  const incCache = new HeatmapCellRasterCache(incWorld.factory);

  // Initial full draw at zoom-out lx=2 (4 bars per texel) and lx=0
  assert.equal(incCache.draw(makeTarget(), makeFrame(bars, barCount, viewZoomOut), PLOT), "drawn");
  assert.equal(incCache.draw(makeTarget(), makeFrame(bars, barCount, { ...viewZoomOut, colWidth: 1 }), PLOT), "drawn");

  const compareAtBothLevels = (tailSyncRevision, dirtyFromBarIndex, frameExtra, label) => {
    for (const [subLabel, v] of [["lx0", { ...viewZoomOut, colWidth: 1 }], ["lx2", viewZoomOut]]) {
      const incTarget = makeTarget();
      assert.equal(
        incCache.draw(incTarget, makeFrame(bars, barCount, v, { tailSyncRevision, dirtyFromBarIndex, ...frameExtra }), PLOT),
        "drawn",
      );
      const freshWorld = makeCountingBitmapWorld();
      const freshCache = new HeatmapCellRasterCache(freshWorld.factory);
      const freshTarget = makeTarget();
      assert.equal(
        freshCache.draw(freshTarget, makeFrame(bars, barCount, v, { tailSyncRevision, dirtyFromBarIndex, ...frameExtra }), PLOT),
        "drawn",
      );
      assertAllDrawnBitmapsEqual(incCache, incTarget, freshCache, freshTarget, `${label}:${subLabel}`);
    }
  };

  // Case 1: 1 bar, decreasing #532 max inside an lx=2 block while neighbor stays higher.
  bars.set(518, [[ORIGIN + 1 * STEP, 500], [ORIGIN + 2 * STEP, 300]]);
  bars.set(519, [[ORIGIN + 1 * STEP, 420], [ORIGIN + 2 * STEP, 100]]);
  compareAtBothLevels(1, 518, {}, "before-decrease");
  bars.set(518, [[ORIGIN + 1 * STEP, 200], [ORIGIN + 2 * STEP, 0]]); // decrease + real zero!
  bars.set(519, []); // deleted cells!
  compareAtBothLevels(2, 518, {}, "decrease-zero-delete");

  // Case 2: 9-bar repair crossing chunk boundary 511/512 (bars 508..516).
  assert.equal(HEATMAP_TEXTURE_CHUNK_BARS, 512);
  for (let b = 508; b <= 516; b++) {
    bars.set(b, [
      [ORIGIN, b % 2 === 0 ? 0 : 250],
      [ORIGIN + 4 * STEP, 380],
    ]);
  }
  compareAtBothLevels(3, 508, {}, "chunk-511-512-cross");

  // Case 3: Real zero with threshold = 0 (positive-zero semantics) and colorKey change on same frame.
  bars.set(517, [[ORIGIN, 0], [ORIGIN + 3 * STEP, 490]]);
  compareAtBothLevels(4, 517, { threshold: 0, ceiling: 600, palette: "inferno" }, "zero-thresh0-recolor");
});
