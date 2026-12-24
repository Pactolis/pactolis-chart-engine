// #750 follow-up: where the GPU time of the bars below 1 px goes. Each row splits a frame into clearing
// the pixel buffer, the compute pass, the wait until the render pass and the render pass itself.
// `code` picks the engine or the #649 prototype, `submits` one or several queue submissions,
// `shader` one change to that code's shader.
import { WebGpuNativeHeatmapPipeline } from "../../src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts";
import { BARS, buildCells, residentFrame, viewAt } from "./cells.mjs";
import { createReducer } from "./compute.mjs";
import { measure } from "./measure.mjs";
import { classify } from "./plan.mjs";

const swap = (from, to) => (code) => {
  if (code.split(from).length !== 2) throw Error("Shader changed: " + from);
  return code.replace(from, to);
};
const EDITS = {
  // Reads only the three fields in use, the value first.
  "engine/fields": code => [
    swap("let cell = residentCells[cellIndex];", "let value = residentCells[cellIndex].value;"),
    swap("if (!(cell.value > 0.0) || (u_resident.threshold > 0.0 && cell.value < u_resident.threshold))",
      "if (!(value > 0.0) || (u_resident.threshold > 0.0 && value < u_resident.threshold))"),
    swap("f32(cell.barIndex) * u_resident.colWidth", "f32(residentCells[cellIndex].barIndex) * u_resident.colWidth"),
    swap("(cell.priceBinRel + u_resident.bucketStep)", "(residentCells[cellIndex].priceBinRel + u_resident.bucketStep)"),
    swap("bitcast<u32>(cell.value)", "bitcast<u32>(value)"),
  ].reduce((out, edit) => edit(out), code),
  "engine/no-length": swap(" || cellIndex >= arrayLength(&residentCells)", ""),
  // The engine's 16-byte records in the prototype.
  "prototype/cells16": swap("struct Cell { at: u32, value: f32 }", "struct Cell { at: u32, value: f32, a: u32, b: u32 }"),
};
const TIMES = 5; // start, compute begin, compute end, render begin, render end

export async function run(row, options) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { status: "unavailable", reason: "webgpu" };
  const info = adapter.info ?? {}, name = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
  if (!adapter.features.has("timestamp-query")) return { status: "unavailable", reason: "timestamp-query" };
  const device = await adapter.requestDevice({ requiredFeatures: ["timestamp-query"] });
  const errors = [];
  device.onuncapturederror = event => errors.push(event.error.message);
  const plot = { left: 0, top: 0, width: 1200, height: 700, pixelRatio: 1 }, { width, height } = plot, format = "rgba8unorm";
  const columns = buildCells(row.cells);
  const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const surface = target.createView();
  const querySet = device.createQuerySet({ type: "timestamp", count: TIMES });
  const resolve = device.createBuffer({ size: TIMES * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const free = Array.from({ length: 8 }, () => device.createBuffer({ size: TIMES * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));

  let timed = false, held = [];
  const joined = row.submits === "joined", edit = EDITS[row.code + "/" + row.shader];
  if (row.shader !== "today" && !edit) throw Error("Unknown shader");
  const bound = (object, own) => new Proxy(object, {
    get(from, key) {
      if (key in own) return own[key];
      const value = from[key];
      return typeof value === "function" ? value.bind(from) : value;
    },
  });
  /** Stamps the clear and the compute pass of whoever encodes them. */
  const tapEncoder = encoder => bound(encoder, {
    clearBuffer(...args) {
      if (timed) encoder.beginComputePass({ timestampWrites: { querySet, beginningOfPassWriteIndex: 0 } }).end();
      encoder.clearBuffer(...args);
    },
    beginComputePass: () => encoder.beginComputePass(timed
      ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 1, endOfPassWriteIndex: 2 } } : {}),
  });
  const tapped = bound(device, {
    createShaderModule: desc => device.createShaderModule(edit && /@compute/.test(desc.code) ? { ...desc, code: edit(desc.code) } : desc),
    createCommandEncoder: desc => tapEncoder(device.createCommandEncoder(desc)),
    queue: bound(device.queue, { submit: buffers => { if (joined) held.push(...buffers); else device.queue.submit(buffers); } }),
  });

  const engine = row.code === "engine";
  const pipeline = engine && new WebGpuNativeHeatmapPipeline(tapped, format), frame = engine && residentFrame(columns, null);
  const reducer = !engine && createReducer(tapped, columns, width, height, 1, format, row.shader === "cells16" ? 4 : 2);
  const gpu = { gpuMs: [], clearMs: [], computeMs: [], waitMs: [], paintMs: [] }, pending = new Set();

  function draw(i, record) {
    const start = performance.now(), view = viewAt(row, i, width, height);
    const slot = record ? free.pop() : undefined;
    timed = Boolean(slot);
    held = [];
    const encoder = device.createCommandEncoder();
    if (reducer) {
      const own = joined ? encoder : device.createCommandEncoder();
      reducer.before(tapEncoder(own), view);
      if (!joined) device.queue.submit([own.finish()]);
    }
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: surface, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
      timestampWrites: slot && { querySet, beginningOfPassWriteIndex: 3, endOfPassWriteIndex: 4 },
    });
    if (engine) {
      const visibleRange = [Math.max(0, Math.floor((-view.offsetX - 1) / view.colWidth) - 1), Math.min(BARS - 1, Math.ceil((width - view.offsetX) / view.colWidth))];
      if (!pipeline.renderResidentIntoPass(pass, width, height, 1, { ...frame, view, visibleRange }, plot)) throw Error("Pipeline rejected fixture");
    } else reducer.draw(pass);
    pass.end();
    if (slot) {
      encoder.resolveQuerySet(querySet, 0, TIMES, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, slot, 0, TIMES * 8);
    }
    device.queue.submit([...held, encoder.finish()]);
    const submitMs = performance.now() - start;
    if (slot) {
      const read = slot.mapAsync(GPUMapMode.READ).then(() => {
        const t = Array.from(new BigUint64Array(slot.getMappedRange()));
        const ms = (a, b) => Number(t[b] - t[a]) / 1e6;
        if (t.every((value, k) => value > 0n && (!k || value >= t[k - 1]))) {
          gpu.gpuMs.push(ms(0, 4));
          gpu.clearMs.push(ms(0, 1));
          gpu.computeMs.push(ms(1, 2));
          gpu.waitMs.push(ms(2, 3));
          gpu.paintMs.push(ms(3, 4));
        }
        slot.unmap();
        free.push(slot);
      }).finally(() => pending.delete(read));
      pending.add(read);
    }
    return { submitMs };
  }

  try {
    const report = await measure(options, draw, gpu.gpuMs);
    await Promise.all(pending);
    if (errors.length) throw Error(errors[0]);
    // Browsers round timestamps, so the averages of short parts say more than their medians.
    const mean = Object.fromEntries(Object.entries(gpu).map(([key, all]) =>
      [key, Math.round(all.reduce((sum, value) => sum + value, 0) / all.length * 1000) / 1000]));
    draw(0, false);
    const stride = Math.ceil(width / 64) * 256;
    const copy = device.createBuffer({ size: stride * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: target }, { buffer: copy, bytesPerRow: stride }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    const digest = await crypto.subtle.digest("SHA-256", copy.getMappedRange());
    return { status: "measured", adapter: name, device: classify(name, info.isFallbackAdapter ?? adapter.isFallbackAdapter),
      timerAvailable: true, samples: gpu.gpuMs.length, mean, pixels: Array.from(new Uint8Array(digest).slice(0, 6), n => n.toString(16).padStart(2, "0")).join(""), metrics: report() };
  } finally { pipeline?.dispose?.(); device.destroy(); }
}
