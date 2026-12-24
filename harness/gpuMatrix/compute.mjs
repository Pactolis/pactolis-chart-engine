// #649: the production WebGPU heatmap against a compute pass that keeps the
// largest value per pixel and a full-screen pass that colours it. Since #750 the
// engine takes the same two steps below 1 px, so there both rows should agree.
import { WebGpuNativeHeatmapPipeline } from "../../src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts";
import { HeatmapGpuRenderer } from "../../src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts";
import { buildHeatmapPaletteLutTexels } from "../../src/core/orderbookHeatmap/heatmapPalette.ts";
import { BARS, CEILING, FLOOR, ORIGIN, STEP, buildCells, residentFrame, viewAt } from "./cells.mjs";
import { measure } from "./measure.mjs";
import { classify } from "./plan.mjs";

const WGSL = `
struct View { size: vec2u, first: u32, count: u32, x0: f32, colWidth: f32, yTop: f32, pricePerPx: f32, dpr: f32, logSpan: f32 }
struct Cell { at: u32, value: f32 }
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> cells: array<Cell>;
@group(0) @binding(2) var<storage, read_write> best: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> peak: array<u32>;
@group(0) @binding(4) var<storage, read> lut: array<vec4f>;
// First pixel whose centre is at or after the edge.
fn px(edge: f32) -> i32 { return i32(ceil(edge * view.dpr - 0.5)); }
@compute @workgroup_size(64) fn reduce(@builtin(global_invocation_id) id: vec3u) {
  let n = id.x + id.y * 65535u * 64u;
  if (n >= view.count) { return; }
  let cell = cells[view.first + n];
  let x = view.x0 + f32(cell.at >> 16u) * view.colWidth;
  let y = view.yTop - f32((cell.at & 0xffffu) + 1u) * ${STEP}.0 / view.pricePerPx;
  let x0 = max(px(x), 0); let x1 = min(px(x + max(1.0, view.colWidth)), i32(view.size.x));
  let y0 = max(px(y), 0); let y1 = min(px(y + max(1.0, ${STEP}.0 / view.pricePerPx)), i32(view.size.y));
  // Finite values >= 0 keep their order as u32; + 1 tells a present zero from an empty pixel.
  let key = bitcast<u32>(cell.value) + 1u;
  for (var j = y0; j < y1; j++) { for (var i = x0; i < x1; i++) { atomicMax(&best[u32(j) * view.size.x + u32(i)], key); } }
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(select(-1.0, 3.0, i == 1u), select(-1.0, 3.0, i == 2u), 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let key = peak[u32(p.y) * view.size.x + u32(p.x)];
  if (key == 0u) { discard; }
  let value = bitcast<f32>(key - 1u);
  let k = clamp(log2(value / ${FLOOR}.0) * 0.3010299956639812 / view.logSpan, 0.0, 1.0);
  let c = lut[u32(clamp(floor(k * 1000.0 + 0.5), 0.0, 1000.0))];
  let rgb = u32(c.r);
  return vec4f(vec3f(f32(rgb >> 16u), f32((rgb >> 8u) & 255u), f32(rgb & 255u)) / 255.0, c.g);
}`;

const BLEND = { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } };

function buffer(device, usage, data, size = data.byteLength) {
  const out = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
  if (data) device.queue.writeBuffer(out, 0, data);
  return out;
}

/** `words` is the size of one cell record; the shader reads the first two. */
export function createReducer(device, columns, width, height, dpr, format, words = 2) {
  const flat = columns.flatMap((column, bar) => column.map(([row, value]) => [bar * 65536 + row, value]));
  const cells = new Uint32Array(flat.length * words), values = new Float32Array(cells.buffer), offsets = [0];
  flat.forEach(([at, value], i) => { cells[i * words] = at; values[i * words + 1] = value; });
  columns.forEach((column, i) => offsets.push(offsets[i] + column.length));
  const { STORAGE, UNIFORM } = GPUBufferUsage;
  const uniform = buffer(device, UNIFORM, null, 48), store = buffer(device, STORAGE, cells);
  const best = buffer(device, STORAGE, null, width * height * 4);
  const lut = buffer(device, STORAGE, buildHeatmapPaletteLutTexels("viridis", 0.85));
  const module = device.createShaderModule({ code: WGSL });
  const compute = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "reduce" } });
  const render = device.createRenderPipeline({ layout: "auto", vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format, blend: BLEND }] } });
  const bind = (pipeline, entries) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
    entries: Object.entries(entries).map(([binding, resource]) => ({ binding: Number(binding), resource: { buffer: resource } })) });
  const reduce = bind(compute, { 0: uniform, 1: store, 2: best }), paint = bind(render, { 0: uniform, 3: best, 4: lut });
  const data = new ArrayBuffer(48), u = new Uint32Array(data), f = new Float32Array(data);
  let count = 0;
  return {
    bytes: cells.byteLength + width * height * 4,
    before(encoder, view, timestampWrites) {
      const a = Math.max(0, Math.floor((-view.offsetX - 1) / view.colWidth));
      const b = Math.min(BARS, Math.floor((width / dpr - view.offsetX) / view.colWidth) + 1);
      count = offsets[b] - offsets[a];
      u.set([width, height, offsets[a], count]);
      f.set([view.offsetX, view.colWidth, (view.priceTop - ORIGIN) / view.pricePerPx, view.pricePerPx, dpr, Math.log10(CEILING / FLOOR)], 4);
      device.queue.writeBuffer(uniform, 0, data);
      encoder.clearBuffer(best);
      const pass = encoder.beginComputePass({ timestampWrites });
      pass.setPipeline(compute);
      pass.setBindGroup(0, reduce);
      const groups = Math.ceil(count / 64);
      pass.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
      pass.end();
    },
    draw(pass) { pass.setPipeline(render); pass.setBindGroup(0, paint); pass.draw(3); },
    dispose() {},
  };
}

function production(device, columns, width, height, dpr, format, plot) {
  const pipeline = new WebGpuNativeHeatmapPipeline(device, format), frame = residentFrame(columns, null);
  return {
    // Below 1 px the engine submits its own compute pass, so the clock starts in a pass submitted before it.
    before(_encoder, _view, timestampWrites) {
      if (!timestampWrites) return;
      const encoder = device.createCommandEncoder();
      encoder.beginComputePass({ timestampWrites }).end();
      device.queue.submit([encoder.finish()]);
    },
    draw(pass, view) {
      const [a, b] = [-view.offsetX / view.colWidth, (plot.width - view.offsetX) / view.colWidth];
      const visibleRange = [Math.max(0, Math.floor(a - 1 / view.colWidth) - 1), Math.min(BARS - 1, Math.ceil(b))];
      if (!pipeline.renderResidentIntoPass(pass, width, height, dpr, { ...frame, view, visibleRange }, plot)) throw Error("Pipeline rejected fixture");
    },
    dispose: () => pipeline.dispose(),
  };
}

/** The WebGL2 scene's pixels for the same frame; unit tests hold it to the exact per-pixel maximum. */
function reference(columns, view, plot) {
  const canvas = document.createElement("canvas");
  canvas.width = plot.width * plot.pixelRatio;
  canvas.height = plot.height * plot.pixelRatio;
  const gl = canvas.getContext("webgl2", { antialias: false }), renderer = new HeatmapGpuRenderer();
  try {
    if (renderer.renderTextureScene(gl, { ...residentFrame(columns, view) }, plot) !== "drawn") throw Error("No reference frame");
    const pixels = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels;
  } finally { renderer.dispose(); }
}

export async function run(row, options) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { status: "unavailable", reason: "webgpu" };
  const info = adapter.info ?? {}, name = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
  const timed = adapter.features.has("timestamp-query");
  const device = await adapter.requestDevice({ requiredFeatures: timed ? ["timestamp-query"] : [] });
  const errors = [];
  device.onuncapturederror = event => errors.push(event.error.message);
  const { dpr } = row, plot = { left: 0, top: 0, width: 1200, height: 700, pixelRatio: dpr };
  const width = plot.width * dpr, height = plot.height * dpr, format = "rgba8unorm";
  const columns = buildCells(row.cells);
  const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const surface = target.createView();
  const scene = (row.reduction ? createReducer : production)(device, columns, width, height, dpr, format, plot);
  const querySet = timed && device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = timed && device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const free = timed ? Array.from({ length: 8 }, () => device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })) : [];
  const gpu = [], pending = new Set();
  function draw(i, record) {
    const start = performance.now(), view = viewAt(row, i, plot.width, plot.height), encoder = device.createCommandEncoder();
    const slot = record ? free.pop() : undefined;
    scene.before(encoder, view, slot && { querySet, beginningOfPassWriteIndex: 0 });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: surface, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
      timestampWrites: slot && { querySet, endOfPassWriteIndex: 1 },
    });
    scene.draw(pass, view);
    pass.end();
    if (slot) {
      encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, slot, 0, 16);
    }
    device.queue.submit([encoder.finish()]);
    const submitMs = performance.now() - start;
    if (slot) {
      const read = slot.mapAsync(GPUMapMode.READ).then(() => {
        const [a, b] = new BigUint64Array(slot.getMappedRange());
        if (b > a && a > 0n) gpu.push(Number(b - a) / 1e6);
        slot.unmap();
        free.push(slot);
      }).finally(() => pending.delete(read));
      pending.add(read);
    }
    return { submitMs };
  }
  try {
    const report = await measure(options, draw, gpu);
    await Promise.all(pending);
    draw(0, false);
    const stride = Math.ceil(width / 64) * 256;
    const copy = device.createBuffer({ size: stride * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: target }, { buffer: copy, bytesPerRow: stride }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    const pixels = new Uint8Array(copy.getMappedRange()), expected = reference(columns, viewAt(row, 0, plot.width, plot.height), plot);
    let painted = 0, wrong = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const a = y * stride + x * 4, b = ((height - 1 - y) * width + x) * 4;
        if (!pixels[a + 3] && !expected[b + 3]) continue;
        painted++;
        // Two steps of 255 allow for rounding between the two APIs.
        for (let c = 0; c < 4; c++) if (Math.abs(pixels[a + c] - expected[b + c]) > 2) { wrong++; break; }
      }
    }
    if (errors.length) throw Error(errors[0]);
    return { status: "measured", adapter: name, device: classify(name, info.isFallbackAdapter ?? adapter.isFallbackAdapter),
      timerAvailable: timed, textureBytes: scene.bytes, wrongPixelPct: 100 * wrong / painted, metrics: report() };
  } finally { scene.dispose(); device.destroy(); }
}
