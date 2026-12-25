import test from "node:test";
import assert from "node:assert/strict";
import {
  HEATMAP_TEXTURE_ABSENT,
  HEATMAP_TEXTURE_CHUNK_BARS,
  heatmapTextureAtlasRows,
  heatmapTextureChunkGeometry,
  packHeatmapTextureChunk,
  pickHeatmapTextureEvictions,
} from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";
import { heatmapTextureColumnMax, sampleHeatmapTextureMax } from "./support/heatmapTextureSampler.mjs";

// CE #542: the WebGL2 heatmap keeps one R32F data texture per chunk of bars
// and the fragment shader takes the max of the cells a pixel covers.
// sampleHeatmapTextureMax is the shader's sampling written in JS; these tests
// hold it against the old run path's cell rectangles.

const ORIGIN = 50_000;
const STEP = 25;

/** A cell source from a Map of bar index -> [[priceStart, value], ...]. */
function sourceOf(bars) {
  return {
    forEachBarCell(barIndex, visit) {
      for (const [price, value] of bars.get(barIndex) ?? []) visit(price, value);
    },
  };
}

function packOrThrow(bars, startBar, barCount, rowPad = 0) {
  const packed = packHeatmapTextureChunk(sourceOf(bars), startBar, barCount, ORIGIN, STEP, 1 << 20, rowPad);
  assert.equal(typeof packed, "object", `pack result ${packed}`);
  return packed;
}

function sampleChunk(packed, view) {
  const geometry = heatmapTextureChunkGeometry(view, packed.startBar, packed.rowBase, packed.rowCount, ORIGIN, STEP);
  return {
    geometry,
    rowCount: packed.rowCount,
    filledColumns: packed.filledColumns,
    read: (column, row) => (packed.texels ? packed.texels[row * packed.columns + column] : HEATMAP_TEXTURE_ABSENT),
  };
}

/** Old run-path rectangles of every cell, in CSS px (see HeatmapGpuRenderer). */
function cellRects(bars, view) {
  const rects = [];
  for (const [bar, cells] of bars) {
    for (const [price, value] of cells) {
      rects.push({
        x: view.areaLeft + view.offsetX + bar * view.colWidth,
        w: Math.max(1, view.colWidth),
        y: view.areaTop + (view.priceTop - (price + STEP)) / view.pricePerPx,
        h: Math.max(1, STEP / view.pricePerPx),
        value,
      });
    }
  }
  return rects;
}

/** Max over the rectangles that contain the point: the order-free answer. */
function bruteMax(rects, x, y) {
  let best = HEATMAP_TEXTURE_ABSENT;
  for (const r of rects) {
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h && r.value > best) best = Math.fround(r.value);
  }
  return best;
}

/** Last drawn rectangle that contains the point: the old alpha-blended run path's winner. */
function lastDrawn(rects, x, y) {
  let last = HEATMAP_TEXTURE_ABSENT;
  for (const r of rects) if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) last = r.value;
  return last;
}

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test("#542/#532: 1M, 50M and 2M cells on one pixel draw 50M in every order", () => {
  // colWidth 1/3 px: the 1 px wide rectangles of bars 0, 1 and 2 all cover the pixel center x = 0.5.
  const view = { areaLeft: 0, areaTop: 0, offsetX: -0.2, colWidth: 1 / 3, priceTop: ORIGIN + 10 * STEP, pricePerPx: STEP };
  const lastDrawnWinners = new Set();
  for (const order of permutations([1_000_000, 50_000_000, 2_000_000])) {
    const bars = new Map(order.map((value, bar) => [bar, [[ORIGIN, value]]]));
    const packed = packOrThrow(bars, 0, 3);
    const y = 9.5; // row of ORIGIN
    const sampled = sampleHeatmapTextureMax(sampleChunk(packed, view), null, 0.5, y);
    assert.equal(sampled, 50_000_000, `order ${order.join(",")}`);
    assert.equal(bruteMax(cellRects(bars, view), 0.5, y), 50_000_000);
    lastDrawnWinners.add(lastDrawn(cellRects(bars, view), 0.5, y));
  }
  // The old run path's answer depends on the draw order; that is the #532 bug.
  assert.ok(lastDrawnWinners.size > 1, "old path winner depends on order");
});

test("#542/#532: the same holds when the three cells stack on one bar's column", () => {
  // Three buckets per px: the 1 px tall rectangles of three rows of one bar share the pixel center y = 0.5.
  const view = { areaLeft: 0, areaTop: 0, offsetX: 0, colWidth: 8, priceTop: ORIGIN + 3 * STEP - 0.4 * 3 * STEP, pricePerPx: 3 * STEP };
  for (const order of permutations([1_000_000, 50_000_000, 2_000_000])) {
    const bars = new Map([[0, order.map((value, row) => [ORIGIN + row * STEP, value])]]);
    const packed = packOrThrow(bars, 0, 1);
    assert.equal(sampleHeatmapTextureMax(sampleChunk(packed, view), null, 4.5, 0.5), 50_000_000, `order ${order.join(",")}`);
    assert.equal(bruteMax(cellRects(bars, view), 4.5, 0.5), 50_000_000);
  }
});

test("#542: zoom-in sampling is pixel-equal to the run path's rectangles", () => {
  const rand = lcg(542);
  for (let round = 0; round < 40; round++) {
    const bars = new Map();
    const barCount = 6 + Math.floor(rand() * 20);
    for (let bar = 0; bar < barCount; bar++) {
      const cells = [];
      for (let row = 0; row < 12; row++) if (rand() < 0.6) cells.push([ORIGIN + row * STEP, Math.round(rand() * 1e6)]);
      bars.set(bar, cells);
    }
    // Zoomed in: at least one CSS px per bar and per bucket, so every pixel shows one cell.
    const view = {
      areaLeft: 3,
      areaTop: 2,
      offsetX: Math.round(rand() * 40) / 4 - 5,
      colWidth: 1 + Math.floor(rand() * 12),
      priceTop: ORIGIN + 14 * STEP + Math.round(rand() * 20),
      pricePerPx: STEP / (1 + Math.floor(rand() * 6)),
    };
    const packed = packOrThrow(bars, 0, barCount);
    const chunk = sampleChunk(packed, view);
    const rects = cellRects(bars, view);
    for (let px = 0; px < 260; px++) {
      for (let py = 0; py < 120; py += 3) {
        const x = px + 0.5;
        const y = py + 0.5;
        const expected = bruteMax(rects, x, y);
        // Zoom-in: one cell per pixel, so the max is the only cell and equals the last drawn.
        assert.equal(expected, lastDrawn(rects, x, y) === HEATMAP_TEXTURE_ABSENT ? HEATMAP_TEXTURE_ABSENT : Math.fround(lastDrawn(rects, x, y)));
        assert.equal(sampleHeatmapTextureMax(chunk, null, x, y), expected, `round ${round} pixel ${px},${py}`);
      }
    }
  }
});

test("#542: zoom-out sampling is the max of every cell rectangle the pixel covers", () => {
  const rand = lcg(7);
  for (let round = 0; round < 30; round++) {
    const bars = new Map();
    const barCount = 40 + Math.floor(rand() * 200);
    const rows = 5 + Math.floor(rand() * 300);
    for (let bar = 0; bar < barCount; bar++) {
      const cells = [];
      for (let row = 0; row < rows; row++) if (rand() < 0.15) cells.push([ORIGIN + row * STEP, Math.round(rand() * 1e7)]);
      bars.set(bar, cells);
    }
    const view = {
      areaLeft: 0,
      areaTop: 0,
      offsetX: rand() * 3,
      colWidth: 0.05 + rand() * 0.9,
      priceTop: ORIGIN + rows * STEP + rand() * STEP,
      pricePerPx: STEP * (1 + rand() * 40),
    };
    const packed = packOrThrow(bars, 0, barCount);
    const chunk = sampleChunk(packed, view);
    const rects = cellRects(bars, view);
    for (let i = 0; i < 400; i++) {
      const x = Math.floor(rand() * (barCount * view.colWidth + 4)) + 0.5;
      const y = Math.floor(rand() * ((rows * STEP) / view.pricePerPx + 4)) + 0.5;
      assert.equal(sampleHeatmapTextureMax(chunk, null, x, y), bruteMax(rects, x, y), `round ${round} at ${x},${y}`);
    }
  }
});

test("#542: a pixel across a chunk seam reads the previous chunk's bars", () => {
  const bars = new Map();
  bars.set(HEATMAP_TEXTURE_CHUNK_BARS - 1, [[ORIGIN, 9_000_000]]);
  bars.set(HEATMAP_TEXTURE_CHUNK_BARS, [[ORIGIN, 1_000]]);
  const barCount = HEATMAP_TEXTURE_CHUNK_BARS + 1;
  const view = { areaLeft: 0, areaTop: 0, offsetX: 0, colWidth: 0.25, priceTop: ORIGIN + STEP, pricePerPx: STEP };
  const first = packOrThrow(bars, 0, barCount);
  const second = packOrThrow(bars, HEATMAP_TEXTURE_CHUNK_BARS, barCount);
  // The pixel's last covered bar (512) owns it; bar 511 comes from the previous chunk.
  const x = HEATMAP_TEXTURE_CHUNK_BARS * 0.25 + 0.1;
  const sampled = sampleHeatmapTextureMax(sampleChunk(second, view), sampleChunk(first, view), x, 0.5);
  assert.equal(sampled, 9_000_000);
  assert.equal(bruteMax(cellRects(bars, view), x, 0.5), 9_000_000);
});

test("#542: the price pyramid gives the exact max of any row range", () => {
  const rand = lcg(11);
  for (const rowCount of [1, 2, 3, 5, 8, 13, 64, 100, 257]) {
    const column = Array.from({ length: rowCount }, () => (rand() < 0.3 ? HEATMAP_TEXTURE_ABSENT : Math.round(rand() * 1e5)));
    const bars = new Map([[0, column.flatMap((v, row) => (v < 0 ? [] : [[ORIGIN + row * STEP, v]]))]]);
    // Pin the row base at bucket 0 with a cell in the first and last row.
    bars.get(0).push([ORIGIN, 0], [ORIGIN + (rowCount - 1) * STEP, 0]);
    const packed = packOrThrow(bars, 0, 1);
    assert.equal(packed.rowCount, rowCount);
    assert.equal(packed.atlasRows, heatmapTextureAtlasRows(rowCount));
    const read = (c, r) => packed.texels[r * packed.columns + c];
    const level0 = Array.from({ length: rowCount }, (_, r) => read(0, r));
    for (let first = -2; first < rowCount + 1; first++) {
      for (let last = first; last < rowCount + 2; last++) {
        let expected = HEATMAP_TEXTURE_ABSENT;
        for (let r = Math.max(0, first); r <= Math.min(rowCount - 1, last); r++) expected = Math.max(expected, level0[r]);
        assert.equal(heatmapTextureColumnMax(read, 0, rowCount, first, last), expected, `rows ${rowCount} [${first}, ${last}]`);
      }
    }
  }
});

test("#542/#543: a present zero is kept and an absent cell uses the negative sentinel (no R8 validity texture)", () => {
  const bars = new Map([[0, [[ORIGIN, 0], [ORIGIN + 2 * STEP, 5]]]]);
  const packed = packOrThrow(bars, 0, 1);
  const read = (row) => packed.texels[row * packed.columns];
  assert.equal(read(0), 0, "present zero");
  assert.equal(read(1), HEATMAP_TEXTURE_ABSENT, "absent");
  assert.equal(read(2), 5);
  assert.ok(HEATMAP_TEXTURE_ABSENT < 0);
  // Columns past the filled bars are absent too.
  assert.equal(packed.texels[1], HEATMAP_TEXTURE_ABSENT);
  // One float per texel: the chunk carries no second validity plane.
  assert.equal(packed.texels.length, packed.columns * packed.atlasRows);
});

test("#542: duplicate cells of one bucket keep their max", () => {
  const bars = new Map([[0, [[ORIGIN, 3], [ORIGIN, 9], [ORIGIN, 4]]]]);
  const packed = packOrThrow(bars, 0, 1);
  assert.equal(packed.texels[0], 9);
});

test("#542: cells off the bucket grid or too many rows are refused (the run path draws them)", () => {
  const offGrid = new Map([[0, [[ORIGIN + 7, 1]]]]);
  assert.equal(packHeatmapTextureChunk(sourceOf(offGrid), 0, 1, ORIGIN, STEP, 4096), "off-grid");
  const tall = new Map([[0, [[ORIGIN, 1], [ORIGIN + 5_000 * STEP, 1]]]]);
  assert.equal(packHeatmapTextureChunk(sourceOf(tall), 0, 1, ORIGIN, STEP, 4096), "too-tall");
});

test("#542: the texture byte budget evicts the least recently used chunk first", () => {
  const chunks = [
    { key: "a", bytes: 100, lastUsed: 5 },
    { key: "b", bytes: 100, lastUsed: 1 },
    { key: "c", bytes: 100, lastUsed: 3 },
  ];
  assert.deepEqual(pickHeatmapTextureEvictions(chunks, new Set(), 300, 50, 400), []);
  assert.deepEqual(pickHeatmapTextureEvictions(chunks, new Set(), 300, 150, 400), ["b"]);
  assert.deepEqual(pickHeatmapTextureEvictions(chunks, new Set(), 300, 250, 400), ["b", "c"]);
  // A chunk this frame needs is never evicted.
  assert.deepEqual(pickHeatmapTextureEvictions(chunks, new Set(["b"]), 300, 150, 400), ["c"]);
  assert.equal(pickHeatmapTextureEvictions(chunks, new Set(["a", "b", "c"]), 300, 150, 400), null);
});
