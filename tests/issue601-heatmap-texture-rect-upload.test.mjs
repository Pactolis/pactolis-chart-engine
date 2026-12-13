import test from "node:test";
import assert from "node:assert/strict";
import { HeatmapGpuTextureScene } from "../dist/features/chart/heatmap/gpu/heatmapGpuTextureScene.js";
import { HEATMAP_TEXTURE_CHUNK_BARS } from "../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";

const ORIGIN = 50_000;
const STEP = 25;
const PLOT = { left: 0, top: 0, width: 900, height: 600, pixelRatio: 1 };

function makePixelRecordingGl() {
  let nextId = 1;
  let boundTexture = null;
  const textures = new Map();
  const calls = {
    texImage2D: [],
    texSubImage2D: [],
  };

  const gl = new Proxy(
    {
      canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
      drawingBufferWidth: 900,
      drawingBufferHeight: 600,
      getParameter: () => 4096,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      getShaderInfoLog: () => "",
      getProgramInfoLog: () => "",
      getAttribLocation: (_p, name) => ["a_rect", "a_run"].indexOf(name),
      getUniformLocation: (_p, name) => ({ name }),
      createTexture: () => ({ id: nextId++ }),
      createVertexArray: () => ({ id: nextId++ }),
      createProgram: () => ({ id: nextId++ }),
      createShader: () => ({ id: nextId++ }),
      bindTexture: (_target, tex) => {
        boundTexture = tex;
      },
      deleteTexture: (tex) => {
        if (tex) textures.delete(tex.id);
      },
      texImage2D: (_target, _level, _internal, width, height, _border, _fmt, _type, pixels) => {
        const copy = pixels ? new Float32Array(pixels) : new Float32Array(width * height);
        if (boundTexture) {
          textures.set(boundTexture.id, { width, height, data: copy });
        }
        calls.texImage2D.push({ id: boundTexture?.id ?? 0, width, height });
      },
      texSubImage2D: (_target, _level, xoffset, yoffset, width, height, _fmt, _type, pixels) => {
        if (boundTexture && textures.has(boundTexture.id)) {
          const tex = textures.get(boundTexture.id);
          for (let r = 0; r < height; r++) {
            for (let c = 0; c < width; c++) {
              tex.data[(yoffset + r) * tex.width + (xoffset + c)] = pixels[r * width + c];
            }
          }
        }
        calls.texSubImage2D.push({ id: boundTexture?.id ?? 0, xoffset, yoffset, width, height });
      },
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key !== "string") return undefined;
        return /^[A-Z0-9_]+$/.test(key) ? 0 : () => ({});
      },
    },
  );

  const resetCalls = () => {
    calls.texImage2D.length = 0;
    calls.texSubImage2D.length = 0;
  };

  const chunkTextures = () =>
    [...textures.entries()]
      .filter(([, tex]) => tex.width === HEATMAP_TEXTURE_CHUNK_BARS)
      .map(([id, tex]) => ({ id, ...tex }));

  return { gl, calls, resetCalls, chunkTextures };
}

function makeScenePair() {
  let reserved = 0;
  const { gl, calls, resetCalls, chunkTextures } = makePixelRecordingGl();
  const lutTex = { id: 99999 };
  const host = {
    reserve: (bytes) => {
      reserved += bytes;
    },
    release: (bytes) => {
      reserved -= bytes;
    },
    ensurePaletteLut: () => lutTex,
    maxTextureSize: () => 4096,
  };
  const scene = new HeatmapGpuTextureScene(host);
  return { scene, gl, calls, resetCalls, chunkTextures, getReserved: () => reserved };
}

function populateBars(barCount, rows = 200) {
  const bars = new Map();
  for (let b = 0; b < barCount; b++) {
    const cells = new Array(rows);
    for (let r = 0; r < rows; r++) {
      cells[r] = [ORIGIN + r * STEP, 100 + ((b * 13 + r * 29) % 450)];
    }
    bars.set(b, cells);
  }
  return bars;
}

function makeFrame(bars, barCount, view, extra = {}) {
  return {
    syncGeneration: 1,
    tailSyncRevision: 0,
    barCount,
    priceOrigin: ORIGIN,
    bucketStep: STEP,
    liveBarIndex: barCount - 1,
    dataKey: "sol-tex",
    view,
    floor: 100,
    ceiling: 500,
    threshold: 100,
    opacity: 0.85,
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

function assertChunkTexturesEqual(incChunks, freshChunks, label) {
  assert.equal(incChunks.length, freshChunks.length, `${label}: chunk texture count mismatch`);
  for (let i = 0; i < incChunks.length; i++) {
    assert.equal(incChunks[i].height, freshChunks[i].height, `${label}[${i}] height mismatch`);
    assert.deepEqual(incChunks[i].data, freshChunks[i].data, `${label}[${i}] Float32Array data mismatch`);
  }
}

test("CE#601 keeps 1-column upload path with zero rect scratch and batches 2- and 9-bar repairs into 1 texSubImage2D", () => {
  const barCount = 900;
  const bars = populateBars(barCount, 200);
  const view = { offsetX: -514, colWidth: 1, priceTop: ORIGIN + 200 * STEP, pricePerPx: STEP };
  const inc = makeScenePair();

  assert.equal(inc.scene.render(inc.gl, makeFrame(bars, barCount, view), PLOT), "drawn");
  assert.equal(inc.chunkTextures().length, 1, "only chunk 1 should be resident when firstBar >= 512");
  inc.resetCalls();

  // 1-bar update: keeps existing 1-column path without allocating rectScratch.
  bars.set(899, Array.from({ length: 200 }, (_, r) => [ORIGIN + r * STEP, 450]));
  const sBefore1 = inc.scene.getStats();
  assert.equal(
    inc.scene.render(inc.gl, makeFrame(bars, barCount, view, { tailSyncRevision: 1, dirtyFromBarIndex: 899 }), PLOT),
    "drawn",
  );
  const sAfter1 = inc.scene.getStats();
  assert.equal(inc.calls.texSubImage2D.length, 1);
  assert.equal(inc.calls.texSubImage2D[0].width, 1);
  assert.equal(sAfter1.rectScratchBytes, 0, "1-column path must not allocate rectScratch");
  assert.equal((sAfter1.uploadCalls ?? 0) - (sBefore1.uploadCalls ?? 0), 1);
  assert.equal(sAfter1.columnUploads - sBefore1.columnUploads, 1);

  const atlasRows = inc.chunkTextures()[0].height;
  assert.equal((sAfter1.uploadBytes ?? 0) - (sBefore1.uploadBytes ?? 0), atlasRows * 4);

  // 2-bar repair: 1 rectangular texSubImage2D of width 2.
  inc.resetCalls();
  for (let b = 898; b < 900; b++) {
    bars.set(b, Array.from({ length: 200 }, (_, r) => [ORIGIN + r * STEP, 120 + ((b + r) % 300)]));
  }
  assert.equal(
    inc.scene.render(inc.gl, makeFrame(bars, barCount, view, { tailSyncRevision: 2, dirtyFromBarIndex: 898 }), PLOT),
    "drawn",
  );
  assert.equal(inc.calls.texSubImage2D.length, 1);
  assert.equal(inc.calls.texSubImage2D[0].width, 2);

  // 9-bar repair: 1 rectangular texSubImage2D of width 9, bit-exact with fresh chunk pack.
  inc.resetCalls();
  for (let b = 891; b < 900; b++) {
    bars.set(b, Array.from({ length: 200 }, (_, r) => [ORIGIN + r * STEP, 150 + ((b * 7 + r) % 340)]));
  }
  const sBefore9 = inc.scene.getStats();
  assert.equal(
    inc.scene.render(inc.gl, makeFrame(bars, barCount, view, { tailSyncRevision: 3, dirtyFromBarIndex: 891 }), PLOT),
    "drawn",
  );
  const sAfter9 = inc.scene.getStats();
  assert.equal(inc.calls.texSubImage2D.length, 1);
  assert.equal(inc.calls.texSubImage2D[0].width, 9);
  assert.equal((sAfter9.uploadCalls ?? 0) - (sBefore9.uploadCalls ?? 0), 1);
  assert.equal(sAfter9.columnUploads - sBefore9.columnUploads, 9);
  assert.equal((sAfter9.uploadBytes ?? 0) - (sBefore9.uploadBytes ?? 0), 9 * atlasRows * 4);
  assert.equal(inc.getReserved(), sAfter9.residentBytes, "budget ledger must track resident textures only");

  const fresh = makeScenePair();
  assert.equal(fresh.scene.render(fresh.gl, makeFrame(bars, barCount, view), PLOT), "drawn");
  assertChunkTexturesEqual(inc.chunkTextures(), fresh.chunkTextures(), "9-bar-rect");

  inc.scene.dispose();
  assert.equal(inc.scene.getStats().rectScratchBytes, 0);
  assert.equal(inc.getReserved(), 0);
});

test("CE#601 splits 511/512 chunk boundary, handles zeros/deletes/decreasing max, and repacks out-of-row edits", () => {
  const barCount = 525; // chunk 0: 0..511, chunk 1: 512..524 (517..524 anchor full row bounds)
  const bars = populateBars(barCount, 24);
  const view = { offsetX: 0, colWidth: 2, priceTop: ORIGIN + 24 * STEP, pricePerPx: STEP };
  const inc = makeScenePair();

  // Render full range so both chunk 0 and chunk 1 become resident (525 * 1.7 = 892.5 <= 900).
  view.colWidth = 1.7;
  assert.equal(inc.scene.render(inc.gl, makeFrame(bars, barCount, view), PLOT), "drawn");
  assert.equal(inc.chunkTextures().length, 2);

  // Repair crossing 511/512: bars 508..516 updated while dirtyFromBarIndex=508 covers chunk 0 [508..511] (w=4)
  // and chunk 1 [512..524] (w=13). Include zero (0), missing/deleted ([]), and decreased max inside pyramid pairs.
  inc.resetCalls();
  for (let b = 508; b <= 516; b++) {
    if (b === 513) {
      bars.set(b, []);
    } else if (b === 510) {
      bars.set(b, [[ORIGIN, 0], [ORIGIN + 1 * STEP, 50]]);
    } else {
      bars.set(b, [[ORIGIN, 180], [ORIGIN + 2 * STEP, 320]]);
    }
  }
  assert.equal(
    inc.scene.render(inc.gl, makeFrame(bars, barCount, view, { tailSyncRevision: 1, dirtyFromBarIndex: 508 }), PLOT),
    "drawn",
  );
  assert.deepEqual(
    inc.calls.texSubImage2D.map((c) => ({ xoffset: c.xoffset, width: c.width })).sort((a, b) => a.xoffset - b.xoffset),
    [
      { xoffset: 0, width: 13 },
      { xoffset: 508, width: 4 },
    ],
  );

  const fresh = makeScenePair();
  assert.equal(fresh.scene.render(fresh.gl, makeFrame(bars, barCount, view), PLOT), "drawn");
  assertChunkTexturesEqual(inc.chunkTextures(), fresh.chunkTextures(), "511-512-split");

  // Out-of-row-range cell forces deleteChunk + full chunk texImage2D repack without partial texSubImage2D.
  inc.resetCalls();
  bars.set(514, [[ORIGIN + 100 * STEP, 500]]);
  bars.set(515, [[ORIGIN + 100 * STEP, 600]]);
  assert.equal(
    inc.scene.render(inc.gl, makeFrame(bars, barCount, view, { tailSyncRevision: 2, dirtyFromBarIndex: 514 }), PLOT),
    "drawn",
  );
  assert.equal(inc.calls.texSubImage2D.length, 0, "out-of-range cell must abort rectangular upload before texSubImage2D");
  assert.ok(
    inc.calls.texImage2D.some((c) => c.width === HEATMAP_TEXTURE_CHUNK_BARS),
    "chunk must be repacked via texImage2D after out-of-range row",
  );
});
