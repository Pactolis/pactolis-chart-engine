import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// #547: the mount used to request the price step and precision only after the GPU surface
// (WebGPU adapter, device and qualification) was ready, leaving the network idle meanwhile.

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/features/chart/ChartRuntime.ts");
const source = fs.readFileSync(file, "utf8");
const start = source.indexOf("async function buildChartRuntime(");
const end = source.indexOf("const runtime = new ChartRuntimeImpl(", start);
const mount = source.slice(start, end);

test("price step and precision requests start before the GPU surface is awaited", () => {
  assert.ok(start >= 0 && end > start, "buildChartRuntime and its runtime construction exist");
  const stepRequest = mount.indexOf("services.fetchPriceStepResult(initialState.market)");
  const fallbackStepRequest = mount.indexOf("services.fetchPriceStep(initialState.market)");
  const precisionRequest = mount.indexOf("services.fetchPricePrecision(initialState.market)");
  const gpuAwait = mount.indexOf("await createGpuSurfaceAsync(");
  const syncSurface = mount.indexOf("createGpuSurface(gpuCanvas");
  for (const [name, index] of Object.entries({ stepRequest, fallbackStepRequest, precisionRequest, gpuAwait, syncSurface })) {
    assert.ok(index >= 0, `${name} is in the mount`);
  }
  assert.ok(stepRequest < gpuAwait && stepRequest < syncSurface, "the price step request is made before any surface is created");
  assert.ok(fallbackStepRequest < gpuAwait, "the fallback price step request too");
  assert.ok(precisionRequest < gpuAwait && precisionRequest < syncSurface, "the precision request is made before any surface is created");
});

test("metadata rejections stay handled when the GPU surface setup throws", () => {
  const gpuAwait = mount.indexOf("await createGpuSurfaceAsync(");
  const beforeGpu = mount.slice(0, gpuAwait);
  assert.match(beforeGpu, /void priceStepPromise\.catch\(\(\) => undefined\);/);
  assert.match(beforeGpu, /void pricePrecisionPromise\.catch\(\(\) => undefined\);/);
  // A throwing service still removes the mount's DOM, as a failed surface does.
  assert.match(beforeGpu, /pricePrecisionPromise\.catch\(\(\) => undefined\);\s*\}\s*catch \(err\) \{\s*cleanupMountDom\(\);\s*throw err;\s*\}/);
});

test("the mount still waits for both before building the pipeline", () => {
  const gpuAwait = mount.indexOf("await createGpuSurfaceAsync(");
  const awaitBoth = mount.indexOf("await Promise.all([", gpuAwait);
  const pipeline = mount.indexOf("new ChartDataPipeline(", gpuAwait);
  assert.ok(awaitBoth > gpuAwait, "the metadata is awaited after the surface");
  assert.ok(pipeline > awaitBoth, "the pipeline is built with the resolved metadata");
});
