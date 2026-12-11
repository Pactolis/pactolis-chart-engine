import test from "node:test";
import assert from "node:assert/strict";

import { resetSharedWebGpuDevice } from "../dist/core/gpu/webgpu/webgpuDevice.js";
import {
  computeGlyphCellSdf,
  getOrCreateGlyphAtlas,
  GLYPH_ATLAS_HEIGHT,
  GLYPH_ATLAS_WIDTH,
  GLYPH_CELL_SIZE,
  GLYPH_WGSL,
  resetGlyphAtlasForTest,
  WebGpuNativeGlyphPipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeGlyphPipeline.js";
import { getWebGpuHeatmapModuleReservedBytesForTest } from "../dist/core/gpu/webgpu/webgpuNativeHeatmapPipeline.js";
import {
  getWebGpuSharedResourceRefCountForTest,
  getWebGpuSharedResourceReservedBytesForTest,
} from "../dist/core/gpu/webgpu/webgpuSharedResources.js";
import { WebGpuSurface } from "../dist/core/gpu/webgpu/webgpuSurface.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";

function makeSharedTrackingDevice(format = "rgba8unorm") {
  const shaderModules = [];
  const syncRenderPipelines = [];
  const asyncRenderPipelines = [];
  const syncComputePipelines = [];
  const asyncComputePipelines = [];
  // Shared (per-device) textures; the per-pipeline heatmap palette LUT
  // (CE #540) is tracked apart because it is owned by each panel.
  const textures = [];
  const lutTextures = [];
  const samplers = [];
  const writeTextures = [];
  const lutWriteTextures = [];
  const buffers = [];

  let resolveLost;
  const lostPromise = new Promise((resolve) => {
    resolveLost = resolve;
  });

  const device = {
    limits: { maxBufferSize: 268435456, maxTextureDimension2D: 8192 },
    features: new Set(),
    lost: lostPromise,
    _triggerLost(reason = { reason: "destroyed" }) {
      resolveLost(reason);
    },
    addEventListener() {},
    removeEventListener() {},
    createShaderModule(desc) {
      shaderModules.push(desc.label);
      return { label: desc.label, code: desc.code };
    },
    createBuffer(desc) {
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      buffers.push(buf);
      return buf;
    },
    createTexture(desc) {
      const tex = {
        label: desc.label,
        size: desc.size,
        format: desc.format,
        usage: desc.usage,
        destroyed: false,
        createView() {
          return { texture: tex };
        },
        destroy() {
          this.destroyed = true;
        },
      };
      (desc.label === "NativeHeatmapPaletteLut" ? lutTextures : textures).push(tex);
      return tex;
    },
    createSampler(desc) {
      samplers.push(desc.label);
      return { label: desc.label };
    },
    createBindGroupLayout(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    createBindGroup(desc) {
      return { label: desc.label, layout: desc.layout, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { label: desc.label, bindGroupLayouts: desc.bindGroupLayouts };
    },
    createRenderPipeline(desc) {
      syncRenderPipelines.push(desc.label);
      return { label: desc.label, desc };
    },
    async createRenderPipelineAsync(desc) {
      await Promise.resolve();
      asyncRenderPipelines.push(desc.label);
      return { label: desc.label, desc };
    },
    createComputePipeline(desc) {
      syncComputePipelines.push(desc.label);
      return { label: desc.label, desc };
    },
    async createComputePipelineAsync(desc) {
      await Promise.resolve();
      asyncComputePipelines.push(desc.label);
      return { label: desc.label, desc };
    },
    createCommandEncoder(desc) {
      return {
        label: desc.label,
        beginRenderPass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            setVertexBuffer() {},
            setScissorRect() {},
            draw() {},
            end() {},
          };
        },
        beginComputePass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {},
          };
        },
        finish() {
          return { label: desc.label };
        },
      };
    },
    queue: {
      writeBuffer() {},
      writeTexture(dst, data, layout, size) {
        (dst.texture.label === "NativeHeatmapPaletteLut" ? lutWriteTextures : writeTextures).push({
          label: dst.texture.label,
          byteLength: data.byteLength,
          bytesPerRow: layout.bytesPerRow,
          rowsPerImage: layout.rowsPerImage,
          size,
        });
      },
      submit() {},
    },
  };

  function makeSurfaceEnv() {
    const ctx = {
      configure() {},
      unconfigure() {},
      getCurrentTexture() {
        return {
          createView() {
            return {};
          },
        };
      },
    };
    const canvas = {
      width: 800,
      height: 600,
      getContext(kind) {
        return kind === "webgpu" ? ctx : null;
      },
    };
    const handle = {
      adapter: {},
      device,
      format,
      supportsTimestampQuery: false,
      limits: device.limits,
      isLost: () => false,
      onLost: () => () => {},
      dispose: () => {},
    };
    return { canvas, handle };
  }

  return {
    device,
    makeSurfaceEnv,
    shaderModules,
    syncRenderPipelines,
    asyncRenderPipelines,
    syncComputePipelines,
    asyncComputePipelines,
    textures,
    lutTextures,
    samplers,
    writeTextures,
    lutWriteTextures,
    buffers,
  };
}

test("#508: 16 panels on same (GPUDevice, canvasFormat) compile each pipeline once and upload 1 r8unorm 64 KiB glyph atlas", async () => {
  resetGlyphAtlasForTest();
  const tracker = makeSharedTrackingDevice("rgba8unorm");
  const surfaces = [];

  try {
    for (let i = 0; i < 16; i++) {
      const { canvas, handle } = tracker.makeSurfaceEnv();
      const surface = await WebGpuSurface.createAsync(canvas, handle);
      await surface.prewarmAsync({ includeHeatmap: true });
      surfaces.push(surface);
    }

    assert.equal(tracker.syncRenderPipelines.length, 0);
    assert.equal(tracker.syncComputePipelines.length, 0);

    // 11 pipelines total: 1 quad + 3 eager scene + 4 LOD scene + 1 glyph + 2 heatmap
    const allAsync = [
      ...tracker.asyncComputePipelines,
      ...tracker.asyncRenderPipelines,
    ];
    assert.equal(allAsync.length, 11, `expected 11 compiles across 16 panels, got ${allAsync.length}`);
    assert.equal(new Set(allAsync).size, 11);

    // 1 shared r8unorm glyph atlas texture, 1 writeTexture (64 KiB, bytesPerRow=1024), 1 sampler
    assert.equal(tracker.textures.length, 1);
    assert.equal(tracker.textures[0].format, "r8unorm");
    assert.deepEqual(tracker.textures[0].size, [1024, 64, 1]);
    assert.equal(tracker.writeTextures.length, 1);
    assert.equal(tracker.writeTextures[0].byteLength, 1024 * 64);
    assert.equal(tracker.writeTextures[0].bytesPerRow, 1024);
    assert.equal(tracker.samplers.length, 1);
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 1024 * 64);
    assert.equal(getWebGpuSharedResourceRefCountForTest(tracker.device, "glyph-atlas"), 16);
    // CE #540: each panel's heatmap pipeline owns one 1001x1 rgba32float palette
    // LUT (16 KB); prewarm creates it but uploads nothing until a frame draws.
    assert.equal(tracker.lutTextures.length, 16);
    for (const lut of tracker.lutTextures) {
      assert.equal(lut.format, "rgba32float");
      assert.deepEqual(lut.size, { width: 1001, height: 1, depthOrArrayLayers: 1 });
    }
    assert.equal(tracker.lutWriteTextures.length, 0);

    // Closing 15 panels must NOT destroy the shared atlas texture or release its VRAM accounting
    for (let i = 0; i < 15; i++) {
      surfaces[i].dispose();
    }
    assert.equal(tracker.textures[0].destroyed, false);
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 1024 * 64);
    assert.equal(getWebGpuSharedResourceRefCountForTest(tracker.device, "glyph-atlas"), 1);

    // Closing the 16th (last) panel destroys shared atlas texture and returns budget to 0
    surfaces[15].dispose();
    surfaces.length = 0;
    assert.equal(tracker.textures[0].destroyed, true);
    assert.ok(tracker.lutTextures.every((lut) => lut.destroyed), "every panel LUT is destroyed on dispose");
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);
    assert.equal(getWebGpuSharedResourceRefCountForTest(tracker.device, "glyph-atlas"), 0);
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
  } finally {
    for (const s of surfaces) s.dispose();
    resetGlyphAtlasForTest();
  }
});

test("#508: concurrent async prewarm across panels shares 1 in-flight compile promise per pipeline", async () => {
  resetGlyphAtlasForTest();
  const tracker = makeSharedTrackingDevice("bgra8unorm");
  const envs = Array.from({ length: 6 }, () => tracker.makeSurfaceEnv());

  const surfaces = await Promise.all(
    envs.map(({ canvas, handle }) => WebGpuSurface.createAsync(canvas, handle)),
  );
  try {
    await Promise.all(surfaces.map((s) => s.prewarmAsync({ includeHeatmap: true })));

    const allAsync = [
      ...tracker.asyncComputePipelines,
      ...tracker.asyncRenderPipelines,
    ];
    assert.equal(allAsync.length, 11);
    assert.equal(tracker.textures.length, 1);
    assert.equal(tracker.writeTextures.length, 1);
    assert.equal(getWebGpuSharedResourceRefCountForTest(tracker.device, "glyph-atlas"), 6);
  } finally {
    for (const s of surfaces) s.dispose();
    resetGlyphAtlasForTest();
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
  }
});

test("#508: open/close cycles and device.lost evict cached resources and new device rebuilds cleanly", async () => {
  resetGlyphAtlasForTest();
  resetSharedWebGpuDevice();
  const tracker1 = makeSharedTrackingDevice("rgba8unorm");

  // Cycle 1: open -> close -> open -> verify atlas recreated without leak
  {
    const env1 = tracker1.makeSurfaceEnv();
    const s1 = await WebGpuSurface.createAsync(env1.canvas, env1.handle);
    await s1.prewarmAsync({ includeHeatmap: true });
    assert.equal(tracker1.textures.length, 1);
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 1024 * 64);
    s1.dispose();
    assert.equal(tracker1.textures[0].destroyed, true);
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);

    const env2 = tracker1.makeSurfaceEnv();
    const s2 = await WebGpuSurface.createAsync(env2.canvas, env2.handle);
    await s2.prewarmAsync({ includeHeatmap: true });
    // Pipelines stay cached on same device (still 11 compiles total), while atlas texture is freshly created
    assert.equal(
      tracker1.asyncComputePipelines.length + tracker1.asyncRenderPipelines.length,
      11,
    );
    assert.equal(tracker1.textures.length, 2);
    assert.equal(tracker1.textures[1].destroyed, false);
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 1024 * 64);

    // Trigger device.lost on tracker1 while s2 is still alive -> evicts cache, destroys atlas, resets budget
    tracker1.device._triggerLost({ reason: "destroyed" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(tracker1.textures[1].destroyed, true);
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);

    // Subsequent dispose on s2 is a safe no-op for shared budget
    s2.dispose();
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);
  }

  // New device cleanly recompiles & creates fresh r8unorm atlas
  const tracker2 = makeSharedTrackingDevice("rgba8unorm");
  const envNew = tracker2.makeSurfaceEnv();
  const sNew = await WebGpuSurface.createAsync(envNew.canvas, envNew.handle);
  try {
    await sNew.prewarmAsync({ includeHeatmap: true });
    assert.equal(
      tracker2.asyncComputePipelines.length + tracker2.asyncRenderPipelines.length,
      11,
    );
    assert.equal(tracker2.textures.length, 1);
    assert.equal(tracker2.textures[0].format, "r8unorm");
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 1024 * 64);

    // Render native scene (including glyph draw) across a frame to confirm per-panel buffers work with shared resources
    const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
    series.loadBars([
      { startTime: 0, open: 100, high: 105, low: 95, close: 102, volume: 10, delta: 2, count: 1, cells: new Map() },
    ]);
    assert.equal(
      sNew.renderNativeScene({ r: 0, g: 0, b: 0, a: 1 }, 800, 600, {
        series,
        view: { area: { left: 0, top: 0, width: 800, height: 600 }, offsetX: 0, colWidth: 20, priceTop: 110, pricePerPx: 0.5, candleWidth: 10 },
        candleStyle: "strip",
        lodMode: "standard",
        drawGrid: false,
        drawCandles: true,
        drawFootprint: true,
        drawHeat: false,
        drawPoc: false,
      }),
      true,
    );
  } finally {
    sNew.dispose();
    assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), 0);
    resetGlyphAtlasForTest();
  }
});

test("#508: r8unorm glyph atlas matches single-channel SDF output and GLYPH_WGSL samples .r", () => {
  resetGlyphAtlasForTest();
  const atlas = getOrCreateGlyphAtlas();
  assert.equal(atlas.width, GLYPH_ATLAS_WIDTH);
  assert.equal(atlas.height, GLYPH_ATLAS_HEIGHT);
  assert.equal(atlas.pixels.byteLength, 1024 * 64);

  // Verify WGSL samples .r rather than .a for r8unorm
  assert.match(GLYPH_WGSL, /textureSample\(u_atlas,\s*u_sampler,\s*in\.uv\)\.r/);
  assert.doesNotMatch(GLYPH_WGSL, /textureSample\(u_atlas,\s*u_sampler,\s*in\.uv\)\.a/);

  // Verify deterministic SDF values in cell 0 ('0') and space cell (19)
  let nonZeroInCell0 = false;
  for (let y = 0; y < GLYPH_CELL_SIZE; y++) {
    for (let x = 0; x < GLYPH_CELL_SIZE; x++) {
      if (atlas.pixels[y * GLYPH_ATLAS_WIDTH + x] > 127) {
        nonZeroInCell0 = true;
      }
    }
  }
  assert.equal(nonZeroInCell0, true);

  // Space glyph (index 19 -> col 19, row 0) must be all zeros
  const spaceOriginX = 19 * GLYPH_CELL_SIZE;
  for (let y = 0; y < GLYPH_CELL_SIZE; y++) {
    for (let x = 0; x < GLYPH_CELL_SIZE; x++) {
      assert.equal(atlas.pixels[y * GLYPH_ATLAS_WIDTH + spaceOriginX + x], 0);
    }
  }

  // Cross-check computeGlyphCellSdf helper produces valid 0..255 SDF values
  const mask = new Uint8Array(GLYPH_CELL_SIZE * GLYPH_CELL_SIZE);
  mask[24 * GLYPH_CELL_SIZE + 24] = 1;
  const sdf = computeGlyphCellSdf(mask);
  assert.ok(sdf[24 * GLYPH_CELL_SIZE + 24] > 127);
  assert.equal(sdf[0], 0);

  // Also ensure two standalone WebGpuNativeGlyphPipeline instances share 1 texture and 1 upload
  const tracker = makeSharedTrackingDevice("rgba8unorm");
  const gp1 = new WebGpuNativeGlyphPipeline(tracker.device, "rgba8unorm");
  const gp2 = new WebGpuNativeGlyphPipeline(tracker.device, "rgba8unorm");
  assert.equal(gp1.atlasTexture, gp2.atlasTexture);
  assert.equal(tracker.textures.length, 1);
  assert.equal(tracker.writeTextures.length, 1);
  gp1.dispose();
  assert.equal(gp1.atlasTexture.destroyed, false);
  gp2.dispose();
  assert.equal(gp2.atlasTexture.destroyed, true);
  assert.equal(getWebGpuSharedResourceReservedBytesForTest(), 0);
  resetGlyphAtlasForTest();
});
