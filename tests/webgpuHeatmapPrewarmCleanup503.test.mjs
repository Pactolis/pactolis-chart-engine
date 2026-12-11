import test from "node:test";
import assert from "node:assert/strict";

import {
  getWebGpuHeatmapModuleReservedBytesForTest,
  HEATMAP_WEBGPU_MODULE_BUDGET_BYTES,
  WebGpuNativeHeatmapPipeline,
} from "../dist/core/gpu/webgpu/webgpuNativeHeatmapPipeline.js";

function makeControlledWebGpuDevice({
  failRenderPipelineAsync = null,
  failCreateBuffer = null,
  failCreateBindGroup = null,
} = {}) {
  const buffers = [];
  const asyncCompileLabels = [];

  const device = {
    limits: { maxBufferSize: 268435456 },
    createShaderModule(desc) {
      return { label: desc.label, code: desc.code };
    },
    createBuffer(desc) {
      if (failCreateBuffer && failCreateBuffer(desc, buffers.length)) {
        throw new Error(`createBuffer failed: ${desc.label}`);
      }
      const buf = {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroyCalls: 0,
        destroy() {
          this.destroyed = true;
          this.destroyCalls++;
        },
      };
      buffers.push(buf);
      return buf;
    },
    createBindGroupLayout(desc) {
      return { label: desc.label, entries: desc.entries };
    },
    createBindGroup(desc) {
      if (failCreateBindGroup && failCreateBindGroup(desc)) {
        throw new Error(`createBindGroup failed: ${desc.label}`);
      }
      return { label: desc.label, layout: desc.layout, entries: desc.entries };
    },
    createPipelineLayout(desc) {
      return { label: desc.label, bindGroupLayouts: desc.bindGroupLayouts };
    },
    createRenderPipeline(desc) {
      return { label: desc.label, desc };
    },
    async createRenderPipelineAsync(desc) {
      asyncCompileLabels.push(desc.label);
      if (failRenderPipelineAsync && failRenderPipelineAsync(desc)) {
        throw new Error(`compile rejected: ${desc.label}`);
      }
      return { label: desc.label, desc };
    },
    createCommandEncoder(desc) {
      return {
        label: desc.label,
        beginRenderPass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            setScissorRect() {},
            draw() {},
            end() {},
          };
        },
        finish() {
          return { label: desc.label };
        },
      };
    },
    createTexture(desc) { return { label: desc?.label, format: desc?.format, size: desc?.size, createView() { return {}; }, destroy() {} }; },
    queue: {
      writeTexture() {},
      writeBuffer() {},
      submit() {},
    },
  };

  return { device, buffers, asyncCompileLabels };
}

test("#503: resident compile rejection in createAsync cleans buffers, restores budget, and emits 0 unhandledRejection", async () => {
  const startBytes = getWebGpuHeatmapModuleReservedBytesForTest();
  assert.equal(startBytes, 0);

  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const mock = makeControlledWebGpuDevice({
      failRenderPipelineAsync: (desc) => desc.label === "NativeResidentHeatmapRenderPipeline",
    });

    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        () => WebGpuNativeHeatmapPipeline.createAsync(mock.device, "rgba8unorm"),
        /compile rejected: NativeResidentHeatmapRenderPipeline/,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(unhandled.length, 0, "caught createAsync rejection must not emit unhandledRejection");
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);
    assert.ok(mock.buffers.length > 0, "resident uniform buffer should have been created before compile");
    for (const buf of mock.buffers) {
      assert.equal(buf.destroyed, true, `partial buffer ${buf.label} must be destroyed`);
      assert.ok(buf.destroyCalls >= 1);
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("#503: buffer allocation throws in createAsync, immediate init, and staging/storage restore budget and destroy partials", async () => {
  const startBytes = getWebGpuHeatmapModuleReservedBytesForTest();
  assert.equal(startBytes, 0);

  // 1) Resident cell storage createBuffer throw during createAsync
  {
    const mock = makeControlledWebGpuDevice({
      failCreateBuffer: (desc) => desc.label === "NativeResidentHeatmapCellStorage",
    });
    await assert.rejects(
      () => WebGpuNativeHeatmapPipeline.createAsync(mock.device, "rgba8unorm"),
      /createBuffer failed: NativeResidentHeatmapCellStorage/,
    );
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);
    assert.equal(mock.buffers.length, 1);
    assert.equal(mock.buffers[0].label, "NativeResidentHeatmapUniform");
    assert.equal(mock.buffers[0].destroyed, true);
  }

  // 2) Immediate cell storage createBuffer throw during renderFrame -> partial uniform destroyed & budget restored
  {
    const mock = makeControlledWebGpuDevice({
      failCreateBuffer: (desc) => desc.label === "NativeHeatmapCellStorage",
    });
    const pipeline = new WebGpuNativeHeatmapPipeline(mock.device, "rgba8unorm");
    assert.throws(
      () => pipeline.renderFrame(
        { createView() { return {}; } },
        800,
        600,
        1,
        {
          dataKey: "k1",
          threshold: 0,
          ceiling: 10,
          main: [{ x: 10, yTop: 10, width: 4, height: 4, value: 5 }],
          extension: [],
        },
        { left: 0, top: 0, width: 800, height: 600 },
      ),
      /createBuffer failed: NativeHeatmapCellStorage/,
    );
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);
    assert.equal(mock.buffers.length, 1);
    assert.equal(mock.buffers[0].label, "NativeHeatmapUniform");
    assert.equal(mock.buffers[0].destroyed, true);
    pipeline.dispose();
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);
  }

  // 3) Growth failure in ensureStagingAndStorage preserves/cleans up without leaking reserved bytes
  {
    let storageCalls = 0;
    const mock = makeControlledWebGpuDevice({
      failCreateBuffer: (desc) => {
        if (desc.label === "NativeHeatmapCellStorage") {
          storageCalls++;
          return storageCalls === 2;
        }
        return false;
      },
    });
    const pipeline = new WebGpuNativeHeatmapPipeline(mock.device, "rgba8unorm");
    const targetTexture = { createView() { return {}; } };
    const plot = { left: 0, top: 0, width: 800, height: 600 };

    const ok1 = pipeline.renderFrame(
      targetTexture,
      800,
      600,
      1,
      {
        dataKey: "small",
        threshold: 0,
        ceiling: 10,
        main: [{ x: 10, yTop: 10, width: 4, height: 4, value: 5 }],
        extension: [],
      },
      plot,
    );
    assert.equal(ok1, true);
    assert.ok(getWebGpuHeatmapModuleReservedBytesForTest() > 0);

    const manyMain = [];
    for (let i = 0; i < 400; i++) {
      manyMain.push({ x: i, yTop: 10, width: 2, height: 2, value: 5 });
    }
    // submitFrame catches non-budget OOM errors, disposes pipeline, and returns false
    const ok2 = pipeline.renderFrame(
      targetTexture,
      800,
      600,
      1,
      {
        dataKey: "grow",
        threshold: 0,
        ceiling: 10,
        main: manyMain,
        extension: [],
      },
      plot,
    );
    assert.equal(ok2, false);
    assert.equal(pipeline.isDisposed(), true);
    assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);
    for (const buf of mock.buffers) {
      assert.equal(buf.destroyed, true);
    }
  }
});

test("#503: successful retry after prewarm failure and normal dispose return module budget to 0", async () => {
  const startBytes = getWebGpuHeatmapModuleReservedBytesForTest();
  assert.equal(startBytes, 0);

  let shouldFailResident = true;
  const mock = makeControlledWebGpuDevice({
    failRenderPipelineAsync: (desc) =>
      shouldFailResident && desc.label === "NativeResidentHeatmapRenderPipeline",
  });

  await assert.rejects(
    () => WebGpuNativeHeatmapPipeline.createAsync(mock.device, "rgba8unorm"),
    /compile rejected: NativeResidentHeatmapRenderPipeline/,
  );
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);

  shouldFailResident = false;
  const pipeline = await WebGpuNativeHeatmapPipeline.createAsync(mock.device, "rgba8unorm");
  assert.ok(getWebGpuHeatmapModuleReservedBytesForTest() > startBytes);
  assert.ok(getWebGpuHeatmapModuleReservedBytesForTest() <= HEATMAP_WEBGPU_MODULE_BUDGET_BYTES);

  // Also test standalone prewarmResidentPipelineAsync failure + retry on same instance
  const mock2 = makeControlledWebGpuDevice({
    failRenderPipelineAsync: (desc) =>
      desc.label === "NativeResidentHeatmapRenderPipeline",
  });
  const standalone = new WebGpuNativeHeatmapPipeline(mock2.device, "rgba8unorm");
  await assert.rejects(() => standalone.prewarmResidentPipelineAsync(), /compile rejected/);
  assert.equal(
    mock2.buffers.every((b) => b.destroyed),
    true,
    "standalone prewarm failure must destroy partial residentUniformBuffer",
  );
  // After standalone failure, existing `pipeline` is the only reserved holder; dispose both -> 0
  standalone.dispose();
  pipeline.dispose();
  assert.equal(getWebGpuHeatmapModuleReservedBytesForTest(), startBytes);
  assert.equal(mock.buffers.every((b) => b.destroyed), true);
});
