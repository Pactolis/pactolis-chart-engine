import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { WebGpuQuadPipeline, FLOATS_PER_INSTANCE } from "../dist/core/gpu/webgpu/webgpuQuadPipeline.js";
import { WebGpuNativeGlyphPipeline, GLYPH_INSTANCE_WORDS } from "../dist/core/gpu/webgpu/webgpuNativeGlyphPipeline.js";
import { WebGpuNativeScenePipeline } from "../dist/core/gpu/webgpu/webgpuNativeScenePipeline.js";

const FORMAT = "rgba8unorm";

function makeFakeDevice() {
  const buffers = [];
  const writtenBuffers = [];
  let failNextCreateBuffer = null;
  let failNextCreateBindGroup = null;

  const device = {
    format: FORMAT,
    limits: {
      maxBufferSize: 268_435_456,
      maxTextureDimension2D: 8192,
    },
    features: new Set(),
    createShaderModule: (desc) => ({ label: desc.label, code: desc.code }),
    createBindGroupLayout: (desc) => ({ label: desc.label, entries: desc.entries }),
    createPipelineLayout: (desc) => ({ label: desc.label }),
    createComputePipeline: (desc) => ({ label: desc.label }),
    createRenderPipeline: (desc) => ({ label: desc.label }),
    createSampler: (desc) => ({ label: desc.label }),
    createTexture: (desc) => ({
      label: desc.label,
      createView: () => ({ label: `${desc.label}:view` }),
      destroy: () => {},
    }),
    createBuffer(desc) {
      if (failNextCreateBuffer && failNextCreateBuffer(desc)) {
        failNextCreateBuffer = null;
        throw new Error(`Simulated createBuffer failure for ${desc.label}`);
      }
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroyCount: 0,
        destroy() {
          this.destroyCount++;
          assert.equal(this.destroyCount, 1, `buffer ${this.label} must never be destroyed twice`);
          this.destroyed = true;
        },
      };
      buffers.push(buf);
      return buf;
    },
    createBindGroup(desc) {
      if (failNextCreateBindGroup && failNextCreateBindGroup(desc)) {
        failNextCreateBindGroup = null;
        throw new Error(`Simulated createBindGroup failure for ${desc.label}`);
      }
      return { label: desc.label, layout: desc.layout, entries: desc.entries };
    },
    queue: {
      writeTexture: () => {},
      writeBuffer(buffer, dstOffset, _data, _srcOffset, byteLength) {
        assert.ok(buffer, "writeBuffer target must exist");
        assert.equal(buffer.destroyed, false, `must never write to destroyed buffer ${buffer.label}`);
        writtenBuffers.push({ label: buffer.label, buffer, dstOffset, byteLength });
      },
    },
    setFailNextCreateBuffer(pred) {
      failNextCreateBuffer = pred;
    },
    setFailNextCreateBindGroup(pred) {
      failNextCreateBindGroup = pred;
    },
  };

  return { device, buffers, writtenBuffers };
}

function makeSceneSeries(barCount, cellsPerBar = 0) {
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1 });
  const startBase = Date.UTC(2024, 0, 1);
  series.loadBars(
    Array.from({ length: barCount }, (_, i) => {
      const cells = new Map();
      for (let c = 0; c < cellsPerBar; c++) {
        cells.set(100 + c, {
          priceBin: 100 + c,
          buyVol: 5,
          sellVol: 3,
          count: 2,
          buyCount: 1,
          sellCount: 1,
          liquidationBuyVol: 0,
          liquidationSellVol: 0,
        });
      }
      return {
        startTime: startBase + i * 60_000,
        open: 100,
        high: 110,
        low: 95,
        close: 105,
        volume: 8,
        delta: 2,
        count: 2,
        cells,
        hasRef: true,
      };
    }),
  );
  return series;
}

function makeView() {
  const view = new View();
  view.area = { left: 0, top: 0, width: 800, height: 400 };
  view.colWidth = 8;
  view.priceTop = 120;
  view.pricePerPx = 0.25;
  return view;
}

test("CE#623 WebGpuQuadPipeline preserves live buffer across failed growth and handles subsequent small upload, growth, and dispose", () => {
  const { device, buffers, writtenBuffers } = makeFakeDevice();
  const quad = new WebGpuQuadPipeline(device, FORMAT, 1024);
  const initialBuf = buffers.find((b) => b.label === "QuadInstanceBuffer");
  assert.ok(initialBuf);

  // 1. Failed growth -> throws, initial buffer stays alive
  device.setFailNextCreateBuffer((desc) => desc.label === "QuadInstanceBuffer");
  assert.throws(() => {
    quad.uploadInstances(new Float32Array(1025 * FLOATS_PER_INSTANCE), 1025);
  }, /Simulated createBuffer failure/);
  assert.equal(initialBuf.destroyed, false);

  // 2. Small upload fits initial capacity and writes to living initial buffer
  writtenBuffers.length = 0;
  quad.uploadInstances(new Float32Array(5 * FLOATS_PER_INSTANCE), 5);
  assert.equal(writtenBuffers.length, 1);
  assert.equal(writtenBuffers[0].buffer, initialBuf);
  assert.equal(writtenBuffers[0].buffer.destroyed, false);

  // 3. Successful growth destroys old buffer only after replacing it
  quad.uploadInstances(new Float32Array(1025 * FLOATS_PER_INSTANCE), 1025);
  assert.equal(initialBuf.destroyed, true);
  assert.equal(initialBuf.destroyCount, 1);
  const grownBuf = writtenBuffers[writtenBuffers.length - 1].buffer;
  assert.notEqual(grownBuf, initialBuf);
  assert.equal(grownBuf.destroyed, false);

  // 4. Double dispose never double-destroys
  quad.dispose();
  quad.dispose();
  assert.equal(grownBuf.destroyed, true);
  assert.equal(grownBuf.destroyCount, 1);
});

test("CE#623 WebGpuNativeGlyphPipeline preserves live buffer across failed growth, small upload, growth, and dispose", () => {
  const { device, buffers, writtenBuffers } = makeFakeDevice();
  const glyph = new WebGpuNativeGlyphPipeline(device, FORMAT, 256);
  const initialBuf = buffers.find((b) => b.label === "NativeGlyphInstanceBuffer");
  assert.ok(initialBuf);

  device.setFailNextCreateBuffer((desc) => desc.label === "NativeGlyphInstanceBuffer");
  assert.throws(() => {
    glyph.uploadInstances({ count: 300, f32: new Float32Array(300 * GLYPH_INSTANCE_WORDS) });
  }, /Simulated createBuffer failure/);
  assert.equal(initialBuf.destroyed, false);

  writtenBuffers.length = 0;
  glyph.uploadInstances({ count: 4, f32: new Float32Array(4 * GLYPH_INSTANCE_WORDS) });
  assert.equal(writtenBuffers.length, 1);
  assert.equal(writtenBuffers[0].buffer, initialBuf);

  glyph.uploadInstances({ count: 300, f32: new Float32Array(300 * GLYPH_INSTANCE_WORDS) });
  assert.equal(initialBuf.destroyed, true);
  const grownBuf = writtenBuffers[writtenBuffers.length - 1].buffer;
  assert.notEqual(grownBuf, initialBuf);
  assert.equal(grownBuf.destroyed, false);

  glyph.dispose();
  glyph.dispose();
  assert.equal(grownBuf.destroyed, true);
  assert.equal(grownBuf.destroyCount, 1);
});

test("CE#623 WebGpuNativeScenePipeline preserves existing storage buffers/bind groups on buffer or bindGroup failure", () => {
  const { device, buffers, writtenBuffers } = makeFakeDevice();
  const scenePipe = new WebGpuNativeScenePipeline(device, FORMAT, { supportsTimestampQuery: false });
  const initialBarBuf = buffers.find((b) => b.label === "NativeSceneBarStorage");
  const initialCellBuf = buffers.find((b) => b.label === "NativeSceneCellStorage");
  assert.ok(initialBarBuf && initialCellBuf);

  const view = makeView();
  const smallSeries = makeSceneSeries(10, 2);
  const baseInput = (series, drawFootprint = true) => ({
    series,
    view,
    drawCandles: true,
    drawFootprint,
    drawHeat: true,
    drawPoc: false,
    candleStyle: "full",
    lodMode: "standard",
  });

  // Warm small scene
  assert.equal(scenePipe.prepareFrame(baseInput(smallSeries), 800, 400).ok, true);

  // 1. Fail when allocating grown cellBuffer after new barBuffer succeeds -> temp barBuffer must be destroyed, originals stay alive!
  const largeSeries = makeSceneSeries(100, 20); // > 64 bars and > 1024 cells (2000 cells)
  device.setFailNextCreateBuffer((desc) => desc.label === "NativeSceneCellStorage");
  assert.throws(() => {
    scenePipe.prepareFrame(baseInput(largeSeries), 800, 400);
  }, /Simulated createBuffer failure/);
  assert.equal(initialBarBuf.destroyed, false);
  assert.equal(initialCellBuf.destroyed, false);
  const leakedBar = buffers.filter((b) => b.label === "NativeSceneBarStorage" && b !== initialBarBuf);
  assert.equal(leakedBar.length, 1);
  assert.equal(leakedBar[0].destroyed, true, "transient barBuffer must be rolled back when cellBuffer allocation fails");

  // 2. Small upload still succeeds using intact initial buffers
  writtenBuffers.length = 0;
  assert.equal(scenePipe.prepareFrame(baseInput(makeSceneSeries(12, 2)), 800, 400).ok, true);
  assert.ok(writtenBuffers.every((w) => w.buffer.destroyed === false));
  assert.equal(initialBarBuf.destroyed, false);
  assert.equal(initialCellBuf.destroyed, false);

  // 3. Fail bindGroup creation after both new storage buffers succeed -> both new temp buffers cleaned up, originals stay intact
  device.setFailNextCreateBindGroup((desc) => desc.label === "NativeSceneRenderBindGroup");
  assert.throws(() => {
    scenePipe.prepareFrame(baseInput(largeSeries), 800, 400);
  }, /Simulated createBindGroup failure/);
  assert.equal(initialBarBuf.destroyed, false);
  assert.equal(initialCellBuf.destroyed, false);

  // 4. Successful growth swaps cleanly and destroys old initial buffers once
  assert.equal(scenePipe.prepareFrame(baseInput(largeSeries), 800, 400).ok, true);
  assert.equal(initialBarBuf.destroyed, true);
  assert.equal(initialBarBuf.destroyCount, 1);
  assert.equal(initialCellBuf.destroyed, true);
  assert.equal(initialCellBuf.destroyCount, 1);

  scenePipe.dispose();
  scenePipe.dispose();
});
