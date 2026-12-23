import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { HeatmapGpuTextureScene } from "../dist/features/chart/heatmap/gpu/heatmapGpuTextureScene.js";
import {
  HEATMAP_TEXTURE_ABSENT,
  HEATMAP_TEXTURE_CHUNK_BARS,
  heatmapTextureAtlasRows,
  packHeatmapTextureChunk,
  writeHeatmapTextureColumn,
} from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";

// CE #743: a frame whose chunks cannot fit the texture budget is refused before
// anything is built, and a narrower view goes back to the texture scene.

const ORIGIN = 50_000;
const STEP = 25;
const ROWS = 40;
const CHUNKS = 4;
const BARS = HEATMAP_TEXTURE_CHUNK_BARS * CHUNKS;
const CHUNK_BYTES = HEATMAP_TEXTURE_CHUNK_BARS * heatmapTextureAtlasRows(ROWS) * 4;
const PLOT = { left: 0, top: 0, width: 800, height: 400, pixelRatio: 1 };

function recordingGl() {
  const calls = { texImage2D: 0, deleteTexture: 0, drawArrays: 0 };
  const known = {
    canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
    drawingBufferWidth: 800,
    drawingBufferHeight: 400,
    getParameter: () => 4096,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: (_program, name) => ({ name }),
    createTexture: () => ({}),
    createVertexArray: () => ({}),
    createProgram: () => ({}),
    createShader: () => ({}),
    texImage2D: () => { calls.texImage2D++; },
    deleteTexture: () => { calls.deleteTexture++; },
    drawArrays: () => { calls.drawArrays++; },
  };
  const gl = new Proxy(known, {
    get: (target, key) => (key in target ? target[key]
      : typeof key === "string" && /^[A-Z0-9_]+$/.test(key) ? 0 : () => ({})),
  });
  return { gl, calls };
}

/** Every chunk spans ROWS price rows; the live bar sits past the last chunk so no chunk is padded. */
function frameAt(offsetX, colWidth, overrides = {}) {
  const first = Math.max(0, Math.floor(-offsetX / colWidth));
  const last = Math.min(BARS, Math.ceil((800 - offsetX) / colWidth));
  return {
    syncGeneration: 1,
    tailSyncRevision: 0,
    barCount: BARS + 1,
    priceOrigin: ORIGIN,
    bucketStep: STEP,
    liveBarIndex: BARS,
    dataKey: "k",
    view: { offsetX, colWidth, priceTop: ORIGIN + 50 * STEP, pricePerPx: 5 },
    floor: 1,
    ceiling: 1_000,
    threshold: 0,
    opacity: 1,
    visibleRange: [first, Math.min(last, BARS - 1)],
    readBarCells: () => [],
    forEachBarCell(bar, visit) {
      if (bar >= BARS) return 0;
      visit(ORIGIN, 10 + (bar % 7), false);
      visit(ORIGIN + (ROWS - 1) * STEP, 20, false);
      return 2;
    },
    ...overrides,
  };
}

const ALL_BARS = [0, 800 / BARS];
const FIRST_CHUNK = [0, 4];

function makeScene() {
  let reserved = 0;
  const scene = new HeatmapGpuTextureScene({
    reserve: (bytes) => { reserved += bytes; },
    release: (bytes) => { reserved -= bytes; },
    ensurePaletteLut: () => ({}),
    maxTextureSize: () => 4096,
  });
  return { scene, reserved: () => reserved };
}

test("#743: a set of chunks over the budget builds, uploads and reserves nothing", () => {
  const { scene, reserved } = makeScene();
  const { gl, calls } = recordingGl();
  scene.setBudgetBytesForTest(CHUNK_BYTES * (CHUNKS - 1));
  assert.equal(scene.render(gl, frameAt(...ALL_BARS), PLOT), "skipped");
  const stats = scene.getStats();
  assert.equal(stats.lastSkipReason, "budget");
  assert.deepEqual(
    { uploads: stats.chunkUploads, prepCells: stats.prepCells, resident: stats.residentBytes, reserved: reserved(), gl: calls.texImage2D },
    { uploads: 0, prepCells: 0, resident: 0, reserved: 0, gl: 0 },
  );
  scene.dispose();
});

test("#743: a refused frame keeps the resident chunks for the next narrower view", () => {
  const { scene } = makeScene();
  const { gl, calls } = recordingGl();
  scene.setBudgetBytesForTest(CHUNK_BYTES * (CHUNKS - 1));
  assert.equal(scene.render(gl, frameAt(...FIRST_CHUNK), PLOT), "drawn");
  assert.equal(scene.getStats().residentChunks, 1);
  assert.equal(scene.render(gl, frameAt(...ALL_BARS), PLOT), "skipped");
  assert.equal(calls.deleteTexture, 0);
  assert.equal(scene.getStats().evictions, 0);
  assert.equal(scene.render(gl, frameAt(...FIRST_CHUNK), PLOT), "drawn");
  assert.equal(scene.getStats().chunkUploads, 1, "the resident chunk is drawn again without an upload");
  scene.dispose();
});

test("#743: a set that exactly fills the budget is drawn", () => {
  const { scene } = makeScene();
  const { gl } = recordingGl();
  scene.setBudgetBytesForTest(CHUNK_BYTES * CHUNKS);
  assert.equal(scene.render(gl, frameAt(...ALL_BARS), PLOT), "drawn");
  assert.equal(scene.getStats().residentBytes, CHUNK_BYTES * CHUNKS);
  scene.dispose();
});

test("#743: zooming back in returns to the texture scene, panning inside the refused view does not retry", async () => {
  resetGpuDiagnosticsForTest();
  let frame = null;
  const overlay = { prepareHeatmapTextureScene: () => frame, prepareGpuCells: () => null };
  const { gl } = recordingGl();
  const coordinator = new ChartHeatmapGpuCoordinator({
    backendKind: "webgl2",
    orderbookHeatmap: overlay,
    renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
    renderer: { visibleRange: () => frame.visibleRange },
    invalidateSession: () => {},
  });
  try {
    coordinator.setHeatmapTexturePrototypeEnabled(true);
    await coordinator.whenHeatmapGpuRendererReady();
    coordinator.setGl(gl);
    const renderer = coordinator.heatmapGpuRenderer;
    renderer.setTextureBudgetBytesForTest(CHUNK_BYTES * (CHUNKS - 1));
    let attempts = 0;
    const render = renderer.renderTextureScene.bind(renderer);
    renderer.renderTextureScene = (...args) => { attempts++; return render(...args); };
    const series = { length: BARS + 1, structureRevision: 1 };
    const draw = (offsetX, colWidth, overrides) => {
      frame = frameAt(offsetX, colWidth, overrides);
      const view = new View();
      view.area = { left: 0, top: 0, width: 800, height: 400 };
      Object.assign(view, { offsetX, colWidth, priceTop: frame.view.priceTop, pricePerPx: 5, pixelRatio: 1 });
      coordinator.beginFrameAttempt();
      coordinator.renderHeatmapGpuCells(coordinator.prepareHeatmapGpuCells(view, series), view, series);
      return coordinator.getDiagnostics().fallbackReason;
    };
    assert.equal(draw(...ALL_BARS), "texture-budget");
    assert.equal(attempts, 1);
    draw(ALL_BARS[0] + 1, ALL_BARS[1]);
    assert.equal(attempts, 1, "the same chunks are not measured again");
    draw(...FIRST_CHUNK);
    assert.equal(attempts, 2);
    assert.equal(coordinator.getDiagnostics().webgl2Storage, "texture");

    // Cells off the bucket grid do not depend on the view: no retry when it narrows.
    const offGrid = { syncGeneration: 2, forEachBarCell: (_bar, visit) => { visit(ORIGIN + 1, 5, false); return 1; } };
    assert.equal(draw(...ALL_BARS, offGrid), "texture-offGrid");
    draw(...FIRST_CHUNK, offGrid);
    assert.equal(attempts, 3);
  } finally {
    coordinator.dispose();
    resetGpuDiagnosticsForTest();
  }
});

test("#743: a packed chunk equals its columns written one by one", () => {
  let seed = 743;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (const [rows, pad] of [[1, 0], [2, 0], [37, 16], [300, 0]]) {
    const barCount = 200;
    const bars = Array.from({ length: barCount }, () => {
      const cells = [];
      for (let row = 0; row < rows; row++) if (rand() < 0.2) cells.push([row, rand() * 1e8]);
      // Two cells in one bucket keep the larger value; a present zero stays.
      return [...cells, [0, 0], [0, rand()], [rows - 1, 3]];
    });
    const source = { forEachBarCell: (bar, visit) => { for (const [row, value] of bars[bar]) visit(ORIGIN + row * STEP, value); return bars[bar].length; } };
    const packed = packHeatmapTextureChunk(source, 0, barCount, ORIGIN, STEP, 1 << 20, pad);
    assert.equal(packed.rowBase, 0 - pad);
    assert.equal(packed.rowCount, rows + 2 * pad);
    const column = new Float32Array(packed.atlasRows);
    for (let col = 0; col < packed.columns; col++) {
      if (col < barCount) {
        writeHeatmapTextureColumn(column, packed.rowBase, packed.rowCount, bars[col].map((c) => c[0]), bars[col].map((c) => c[1]));
      } else {
        column.fill(HEATMAP_TEXTURE_ABSENT);
      }
      for (let row = 0; row < packed.atlasRows; row++) {
        assert.equal(packed.texels[row * packed.columns + col], column[row], `rows ${rows} column ${col} row ${row}`);
      }
    }
  }
});
