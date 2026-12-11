// CE #540: the heatmap palette is data ({ id, stops }) and the GPU reads it
// from a 1001x1 lookup texture. These tests pin the data, the CPU/GPU 8-bit
// parity of every LUT texel, the validation contract, zero shader work on a
// palette change and the main-thread/worker bridge.
import test from "node:test";
import assert from "node:assert/strict";
import {
  HEATMAP_BUILTIN_PALETTES,
  HEATMAP_PALETTE_LUT_SIZE,
  HEATMAP_PALETTE_MAX_STOPS,
  HEATMAP_PALETTE_MIN_STOPS,
  buildHeatmapPaletteLutTexels,
  getHeatmapColorLut,
  heatmapCellRgba,
  heatmapPaletteKey,
  resolveHeatmapPaletteUpdate,
  validateHeatmapPaletteInput,
} from "../dist/features/orderbook/heatmapModel.js";
import { HeatmapGpuRenderer } from "../dist/features/chart/heatmap/gpu/heatmapGpuRenderer.js";
import { HEATMAP_GPU_FRAG_SRC } from "../dist/features/chart/heatmap/gpu/heatmapGpuShaders.js";
import {
  NATIVE_HEATMAP_WGSL,
  NATIVE_RESIDENT_HEATMAP_WGSL,
  WebGpuNativeHeatmapPipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeHeatmapPipeline.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountChartRuntime } from "../dist/features/chart/ChartRuntime.js";

/** The four built-in palettes exactly as they were compiled into GLSL/WGSL before CE #540. */
const PRE_540_STOPS = {
  pactolis: [[0, 18, 38, 84, 0.22], [0.4, 24, 112, 168, 0.36], [0.75, 34, 211, 238, 0.54], [1, 254, 240, 178, 0.68]],
  viridis: [[0, 72, 33, 115, 0.24], [0.25, 56, 88, 140, 0.34], [0.5, 33, 145, 140, 0.45], [0.75, 94, 201, 98, 0.57], [1, 253, 231, 37, 0.68]],
  cividis: [[0, 0, 46, 111, 0.24], [0.25, 65, 77, 107, 0.34], [0.5, 124, 123, 120, 0.45], [0.75, 188, 175, 111, 0.57], [1, 253, 234, 69, 0.68]],
  inferno: [[0, 40, 11, 83, 0.24], [0.25, 120, 28, 109, 0.34], [0.5, 207, 68, 70, 0.46], [0.75, 251, 155, 6, 0.58], [1, 252, 255, 164, 0.68]],
};

const TWO_STOP = { stops: [[0, 0, 0, 0, 0.1], [1, 255, 128, 7, 0.9]] };
const SIXTEEN_STOP = {
  stops: Array.from({ length: 16 }, (_, i) => [i / 15, (i * 17) % 256, 255 - i * 13, (i * 41) % 256, 0.05 + i * 0.06]),
};

const f32 = Math.fround;

/**
 * The fragment/vertex shader color step on a LUT texel, in float32 like the
 * GPU: unpack RGB from texel.x, take the stored final alpha for the run's
 * alpha scale. Returns the channel values a unorm8 target stores.
 */
function gpuChannels(texels, q, alphaScale) {
  const o = q * 4;
  const packed = Math.trunc(f32(texels[o]));
  const rgb = [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255].map((c) => Math.round(f32(c / 255) * 255));
  const scale = f32(alphaScale);
  const alpha = Math.abs(scale - 1) < 1e-4 ? f32(texels[o + 1]) : Math.abs(scale - f32(0.45)) < 1e-4 ? f32(texels[o + 2]) : NaN;
  return { r: rgb[0], g: rgb[1], b: rgb[2], a1000: Math.round(alpha * 1000), a: Math.round(alpha * 255) };
}

test("#540 built-in palettes are data with the exact pre-#540 stops", () => {
  assert.deepEqual(HEATMAP_BUILTIN_PALETTES.map((p) => p.id), ["pactolis", "viridis", "cividis", "inferno"]);
  for (const palette of HEATMAP_BUILTIN_PALETTES) {
    assert.deepEqual(palette.stops.map((stop) => [...stop]), PRE_540_STOPS[palette.id]);
    assert.equal(heatmapPaletteKey(palette.id), palette.id);
    assert.ok(Object.isFrozen(palette) && Object.isFrozen(palette.stops));
  }
});

test("#540 shaders hold no palette branch and read the LUT with an integer texel fetch", () => {
  for (const source of [HEATMAP_GPU_FRAG_SRC, NATIVE_HEATMAP_WGSL, NATIVE_RESIDENT_HEATMAP_WGSL]) {
    // No stop color of any built-in palette is compiled into a shader.
    for (const stops of Object.values(PRE_540_STOPS)) {
      for (const [, r, g, b] of stops) {
        assert.ok(!source.includes(`${r.toFixed(1)}, ${g.toFixed(1)}, ${b.toFixed(1)}`), `${r},${g},${b} compiled in`);
      }
    }
    assert.ok(!/palette(Index)?\s*==/.test(source));
    assert.ok(source.includes("floor(k * 1000.0 + 0.5)"), "same q = round(k * 1000) index as the CPU LUT");
  }
  assert.ok(HEATMAP_GPU_FRAG_SRC.includes("texelFetch(u_paletteLut, ivec2(q, 0), 0)"));
  assert.ok(NATIVE_HEATMAP_WGSL.includes("textureLoad(u_paletteLut, vec2<i32>(q, 0), 0)"));
  assert.ok(NATIVE_RESIDENT_HEATMAP_WGSL.includes("textureLoad(u_paletteLut, vec2<i32>(q, 0), 0)"));
});

test("#540 every LUT texel equals the CPU LUT at 8 bits (±0) for built-in and custom palettes", () => {
  const custom2 = validateHeatmapPaletteInput(TWO_STOP);
  const custom16 = validateHeatmapPaletteInput(SIXTEEN_STOP);
  assert.ok(custom2.ok && custom16.ok);
  const palettes = [...HEATMAP_BUILTIN_PALETTES.map((p) => p.id), custom2.palette, custom16.palette];
  const alphaScales = [1, 0.45];
  const opacities = [1, 0.85, 0.55, 0.3, 0];
  let compared = 0;
  for (const palette of palettes) {
    for (const opacity of opacities) {
      const texels = buildHeatmapPaletteLutTexels(palette, opacity);
      assert.equal(texels.length, HEATMAP_PALETTE_LUT_SIZE * 4);
      for (const alphaScale of alphaScales) {
        const cssLut = getHeatmapColorLut(alphaScale, opacity, palette);
        for (let q = 0; q <= 1000; q++) {
          const cpu = heatmapCellRgba(q / 1000, alphaScale, opacity, palette);
          const gpu = gpuChannels(texels, q, alphaScale);
          const label = `${heatmapPaletteKey(palette)} q=${q} as=${alphaScale} op=${opacity}`;
          assert.equal(gpu.r, cpu.r, label);
          assert.equal(gpu.g, cpu.g, label);
          assert.equal(gpu.b, cpu.b, label);
          assert.equal(gpu.a1000, Math.round(cpu.a * 1000), label);
          assert.equal(f32(cpu.a), f32(gpu.a1000 / 1000), label);
          assert.equal(cssLut[q], `rgba(${cpu.r}, ${cpu.g}, ${cpu.b}, ${cpu.a.toFixed(3)})`, label);
          compared += 1;
        }
      }
    }
  }
  assert.equal(compared, palettes.length * alphaScales.length * opacities.length * 1001);
});

test("#540 palette validation accepts 2-16 sorted stops and rejects everything else", () => {
  assert.equal(HEATMAP_PALETTE_MIN_STOPS, 2);
  assert.equal(HEATMAP_PALETTE_MAX_STOPS, 16);
  const two = validateHeatmapPaletteInput(TWO_STOP);
  const sixteen = validateHeatmapPaletteInput(SIXTEEN_STOP);
  assert.equal(two.ok, true);
  assert.equal(sixteen.ok, true);
  assert.equal(sixteen.palette.stops.length, 16);
  assert.match(two.palette.id, /^custom:/);
  assert.equal(validateHeatmapPaletteInput(structuredClone(TWO_STOP)).palette.id, two.palette.id, "equal stops share one id");

  const invalid = [
    null,
    "viridis",
    {},
    { stops: [[0, 0, 0, 0, 0.5]] },
    { stops: Array.from({ length: 17 }, (_, i) => [i / 16, 0, 0, 0, 0.5]) },
    { stops: [[0, 0, 0, 0, 0.5], [0.5, 0, 0, 0, 0.5], [0.4, 0, 0, 0, 0.5], [1, 0, 0, 0, 0.5]] },
    { stops: [[0, 0, 0, 0, 0.5], [0.5, 0, 0, 0, 0.5], [0.5, 0, 0, 0, 0.5], [1, 0, 0, 0, 0.5]] },
    { stops: [[0.1, 0, 0, 0, 0.5], [1, 0, 0, 0, 0.5]] },
    { stops: [[0, 0, 0, 0, 0.5], [0.9, 0, 0, 0, 0.5]] },
    { stops: [[0, 256, 0, 0, 0.5], [1, 0, 0, 0, 0.5]] },
    { stops: [[0, -1, 0, 0, 0.5], [1, 0, 0, 0, 0.5]] },
    { stops: [[0, 0, 0, 0, 1.5], [1, 0, 0, 0, 0.5]] },
    { stops: [[0, 0, 0, 0, Number.NaN], [1, 0, 0, 0, 0.5]] },
    { stops: [[0, 0, 0, 0], [1, 0, 0, 0, 0.5]] },
  ];
  for (const input of invalid) {
    assert.equal(validateHeatmapPaletteInput(input).ok, false, JSON.stringify(input));
    assert.equal(resolveHeatmapPaletteUpdate(input).ok, input === null, JSON.stringify(input));
  }
  assert.deepEqual(resolveHeatmapPaletteUpdate(null), { ok: true, palette: null });
});

function makeCountingGl() {
  const counts = { createShader: 0, compileShader: 0, createProgram: 0, linkProgram: 0 };
  const lutUploads = [];
  const noop = () => {};
  const RGBA32F = 0x8814;
  const gl = {
    ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8, FLOAT: 0x1406, TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812f, R32F: 0x822e, R8: 0x8229, RED: 0x1903, RGBA32F, RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401, UNPACK_ALIGNMENT: 0x0cf5, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1, TEXTURE2: 0x84c2,
    CULL_FACE: 0x0b44, DEPTH_TEST: 0x0b71, STENCIL_TEST: 0x0b90, RASTERIZER_DISCARD: 0x8c89, BLEND: 0x0be2,
    SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, ONE: 1, SCISSOR_TEST: 0x0c11, TRIANGLES: 0x0004,
    MAX_TEXTURE_SIZE: 0x0d33, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82, VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30,
    drawingBufferWidth: 400,
    drawingBufferHeight: 300,
    canvas: { ownerDocument: { defaultView: { devicePixelRatio: 1 } } },
    getParameter: (p) => (p === 0x0d33 ? 4096 : 0),
    createShader: () => { counts.createShader += 1; return {}; },
    shaderSource: noop,
    compileShader: () => { counts.compileShader += 1; },
    getShaderParameter: () => true,
    createProgram: () => { counts.createProgram += 1; return {}; },
    attachShader: noop,
    linkProgram: () => { counts.linkProgram += 1; },
    getProgramParameter: () => true,
    deleteShader: noop, deleteProgram: noop,
    getUniformLocation: (_p, name) => ({ name }),
    getAttribLocation: () => 0,
    createVertexArray: () => ({}), deleteVertexArray: noop,
    createBuffer: () => ({}), deleteBuffer: noop,
    bindVertexArray: noop, bindBuffer: noop, bufferData: noop, bufferSubData: noop,
    enableVertexAttribArray: noop, vertexAttribPointer: noop, vertexAttribDivisor: noop,
    createTexture: () => ({}), deleteTexture: noop, bindTexture: noop, texParameteri: noop,
    texImage2D: (_t, _l, internalFormat, width, height, _b, _f, _type, data) => {
      if (internalFormat === RGBA32F) lutUploads.push({ width, height, data: data ? Float32Array.from(data) : null });
    },
    texSubImage2D: noop, pixelStorei: noop, activeTexture: noop, useProgram: noop,
    uniform1f: noop, uniform2f: noop, uniform1i: noop,
    viewport: noop, enable: noop, disable: noop, blendFunc: noop, blendFuncSeparate: noop, scissor: noop,
    drawArrays: noop, getError: () => 0,
  };
  return { gl, counts, lutUploads };
}

function cellFrame(palette, contentRevision) {
  const main = Array.from({ length: 120 }, (_, i) => ({
    x: (i % 12) * 10, yTop: Math.floor(i / 12) * 10, width: 10, height: 10, value: 10 + i,
  }));
  return { main, extension: [], ceiling: 200, threshold: 1, opacity: 0.85, palette, dataKey: "k", contentRevision };
}

test("#540 WebGL2: a palette change compiles 0 shaders and uploads one 1001x1 RGBA32F LUT", () => {
  const { gl, counts, lutUploads } = makeCountingGl();
  const renderer = new HeatmapGpuRenderer();
  const plot = { left: 0, top: 0, width: 400, height: 300, pixelRatio: 1 };
  const custom = validateHeatmapPaletteInput(SIXTEEN_STOP).palette;
  try {
    assert.equal(renderer.renderFrame(gl, cellFrame("pactolis", 1), plot), true);
    const compiled = { ...counts };
    assert.equal(compiled.createProgram, 1);
    assert.equal(lutUploads.length, 1);

    for (const [index, palette] of ["viridis", "inferno", custom, "pactolis"].entries()) {
      assert.equal(renderer.renderFrame(gl, cellFrame(palette, 1), plot), true);
      assert.deepEqual(counts, compiled, "palette change must not create, compile or link any shader");
      assert.equal(lutUploads.length, 2 + index);
      const upload = lutUploads.at(-1);
      assert.equal(upload.width, 1001);
      assert.equal(upload.height, 1);
      assert.deepEqual(Array.from(upload.data), Array.from(buildHeatmapPaletteLutTexels(palette, 0.85)));
    }
    // The same palette again uploads nothing.
    assert.equal(renderer.renderFrame(gl, cellFrame("pactolis", 1), plot), true);
    assert.equal(lutUploads.length, 5);
    // An opacity change rewrites the LUT alpha channels: one upload, no shader work.
    assert.equal(renderer.renderFrame(gl, { ...cellFrame("pactolis", 1), opacity: 0.5 }, plot), true);
    assert.deepEqual(counts, compiled);
    assert.equal(lutUploads.length, 6);
    assert.deepEqual(Array.from(lutUploads.at(-1).data), Array.from(buildHeatmapPaletteLutTexels("pactolis", 0.5)));
    assert.equal(renderer.getUploadStats().paletteUploads, 6);
  } finally {
    renderer.dispose();
  }
});

function makeCountingWebGpuDevice() {
  const counts = { shaderModules: 0, pipelines: 0 };
  const lutWrites = [];
  const textures = [];
  const device = {
    limits: { maxBufferSize: 128 * 1024 * 1024 },
    createShaderModule: () => { counts.shaderModules += 1; return {}; },
    createBindGroupLayout: (desc) => ({ entries: desc.entries }),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => { counts.pipelines += 1; return {}; },
    createBindGroup: (desc) => ({ entries: desc.entries }),
    createBuffer: (desc) => ({ label: desc.label, size: desc.size, destroy() {} }),
    createTexture: (desc) => {
      const texture = { ...desc, destroyed: false, createView: () => ({ texture }), destroy() { this.destroyed = true; } };
      textures.push(texture);
      return texture;
    },
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer() {},
      writeTexture(destination, data, layout, size) {
        lutWrites.push({ texture: destination.texture, data: Float32Array.from(data), layout, size });
      },
      submit() {},
    },
  };
  return { device, counts, lutWrites, textures };
}

test("#540 WebGPU: a palette change creates 0 shader modules or pipelines and writes one LUT texture", () => {
  const { device, counts, lutWrites, textures } = makeCountingWebGpuDevice();
  const pipeline = new WebGpuNativeHeatmapPipeline(device, "rgba8unorm");
  const target = { createView: () => ({}) };
  const plot = { left: 0, top: 0, width: 400, height: 300, pixelRatio: 1 };
  const custom = validateHeatmapPaletteInput(TWO_STOP).palette;
  try {
    assert.equal(pipeline.renderFrame(target, 400, 300, 1, cellFrame("pactolis", 1), plot), true);
    const compiled = { ...counts };
    assert.equal(textures.length, 1);
    assert.equal(textures[0].format, "rgba32float");
    assert.deepEqual(textures[0].size, { width: 1001, height: 1, depthOrArrayLayers: 1 });
    assert.equal(lutWrites.length, 1);

    for (const [index, palette] of ["cividis", custom, "viridis"].entries()) {
      assert.equal(pipeline.renderFrame(target, 400, 300, 1, cellFrame(palette, 1), plot), true);
      assert.deepEqual(counts, compiled, "palette change must not create a shader module or pipeline");
      assert.equal(lutWrites.length, 2 + index);
      const write = lutWrites.at(-1);
      assert.equal(write.texture, textures[0]);
      assert.equal(write.layout.bytesPerRow, 1001 * 16);
      assert.deepEqual(Array.from(write.data), Array.from(buildHeatmapPaletteLutTexels(palette, 0.85)));
    }
    assert.equal(textures.length, 1, "the LUT texture is reused across palettes");
    assert.equal(pipeline.getPaletteUploadCount(), 4);
  } finally {
    pipeline.dispose();
  }
  assert.equal(textures[0].destroyed, true);
});

const MARKET = "BINANCE_FUTURES:btcusdt";

function withSettingsSource(settings, work) {
  let previous = null;
  try {
    previous = orderbookHeatmapSettingsSource();
  } catch {
    // No previous source.
  }
  configureOrderbookHeatmapSettingsSource({ settingsFor: () => settings, onChange: () => () => {} });
  return Promise.resolve(work()).finally(() => {
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  });
}

test("#540 overlay draws a custom palette on every path and falls back to the settings palette", async () => {
  await withSettingsSource({ mode: "single", unit: "usd", bucketStep: 25, palette: "viridis", single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }, () => {
    let invalidations = 0;
    const overlay = new OrderbookHeatmapOverlay({
      fetch: async () => { throw new Error("not used"); },
      invalidate: () => { invalidations += 1; },
      getMarket: () => MARKET,
    });
    try {
      assert.equal(overlay.getActivePaletteSpec(), "viridis");
      const custom = validateHeatmapPaletteInput(SIXTEEN_STOP).palette;
      overlay.setCustomPalette(custom);
      assert.equal(heatmapPaletteKey(overlay.getActivePaletteSpec()), custom.id);
      assert.equal(overlay.getActivePalette(), "viridis", "the saved settings palette is unchanged");
      assert.equal(invalidations, 1);
      overlay.setCustomPalette(validateHeatmapPaletteInput(structuredClone(SIXTEEN_STOP)).palette);
      assert.equal(invalidations, 1, "an equal palette does not redraw");
      overlay.setCustomPalette(null);
      assert.equal(overlay.getActivePaletteSpec(), "viridis");
      assert.equal(invalidations, 2);
    } finally {
      overlay.dispose();
    }
  });
});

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
      return new Proxy({ canvas, measureText: (t) => ({ width: String(t ?? "").length * 6 }) }, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "createImageData" || prop === "getImageData") {
            return (_a, _b, w = 1, h = 1) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
          }
          return () => {};
        },
        set(target, prop, value) { target[prop] = value; return true; },
      });
    },
  };
  return canvas;
}

function withRestoredSettingsSource(work) {
  let previous = null;
  try {
    previous = orderbookHeatmapSettingsSource();
  } catch {
    // No previous source.
  }
  return Promise.resolve(work()).finally(() => {
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  });
}

test("#540 setHeatmapPalette: main-thread handle, bridge and worker apply the same rule", async () => {
  // The worker settings source wraps the current global source, so this test
  // installs none of its own and only restores the global one afterwards.
  await withRestoredSettingsSource(async () => {
    const mainPorts = makePortPair();
    const historyPorts = makePortPair();
    const runtime = new ChartWorkerPanelRuntime({
      panelId: "worker-540",
      marketId: MARKET,
      timeframe: "15m",
      backendPreference: "canvas2d",
      createScratchCanvas: () => makeMockCanvas(),
      fetchOrderbookHeatmap: async (req) => ({
        schemaVersion: 1, generatedAt: Date.now(), base: "BTC", source: req.source, resolution: req.resolution,
        bucketStep: req.bucketStep, from: req.from, to: req.to, bars: [],
      }),
    });
    runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
    const bridge = new WorkerChartHostBridge({ panelId: "worker-540", marketId: MARKET });
    bridge.attachPorts({ mainPort: mainPorts.portA });
    const sent = [];
    const originalSend = bridge.sendStateUpdate.bind(bridge);
    bridge.sendStateUpdate = (patch) => { sent.push(patch); originalSend(patch); };

    // The main-thread mount handle validates with the same rule before the chart is ready.
    const originalError = console.error;
    console.error = () => {};
    const handle = mountChartRuntime({}, { type: "chart", market: MARKET, timeframe: "15m" }, {}, "main-540", { status: "loading" });
    try {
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
      bridge.sendStateUpdate({ orderbookHeatmapMode: "single" });
      await new Promise((r) => setTimeout(r, 10));
      const workerOverlay = () => runtime.orderbookHeatmap;
      assert.ok(workerOverlay(), "worker heatmap overlay is active");
      // The worker keeps its own settings source; the custom palette sits on top of it.
      const settingsPalette = workerOverlay().getActivePaletteSpec();
      assert.equal(typeof settingsPalette, "string");

      const cases = [
        { input: SIXTEEN_STOP, ok: true, expected: validateHeatmapPaletteInput(SIXTEEN_STOP).palette.id },
        { input: { stops: [[0, 0, 0, 0, 0.5]] }, ok: false, expected: validateHeatmapPaletteInput(SIXTEEN_STOP).palette.id },
        { input: TWO_STOP, ok: true, expected: validateHeatmapPaletteInput(TWO_STOP).palette.id },
        { input: { stops: [[0.2, 0, 0, 0, 0.5], [1, 0, 0, 0, 0.5]] }, ok: false, expected: validateHeatmapPaletteInput(TWO_STOP).palette.id },
        { input: null, ok: true, expected: settingsPalette },
      ];
      for (const { input, ok, expected } of cases) {
        const sentBefore = sent.length;
        assert.equal(handle.setHeatmapPalette(input), ok, `main ${JSON.stringify(input)}`);
        assert.equal(bridge.setHeatmapPalette(input), ok, `bridge ${JSON.stringify(input)}`);
        assert.equal(sent.length, sentBefore + (ok ? 1 : 0), "an invalid palette is never posted");
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(heatmapPaletteKey(workerOverlay().getActivePaletteSpec()), expected);
      }

      // The worker re-validates a raw patch and keeps its palette on invalid input.
      bridge.setHeatmapPalette(TWO_STOP);
      await new Promise((r) => setTimeout(r, 0));
      originalSend({ heatmapPalette: { stops: [[0, 0, 0, 0, 0.5]] } });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(heatmapPaletteKey(workerOverlay().getActivePaletteSpec()), validateHeatmapPaletteInput(TWO_STOP).palette.id);
    } finally {
      handle.dispose();
      console.error = originalError;
      runtime.dispose();
      bridge.dispose();
    }
  });
});
