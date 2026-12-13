import { classify } from "./plan.mjs";
import { measure, pixelHash } from "./measure.mjs";

function resident({ visible, band }) {
  const bars = Array.from({ length: 900 }, (_, i) => {
    const cells = Array.from({ length: band === "sparse" ? 20 : 200 }, (_, j) => ({
      priceStart: 57500 + 25 * j * (band === "sparse" ? 10 : 1),
      value: 100 + (i * 7 + j * 11) % 400, liveEligible: false,
    }));
    return band === "unsorted" ? cells.reverse() : cells;
  });
  return {
    syncGeneration: 1, tailSyncRevision: 1, barCount: bars.length, liveBarIndex: -1,
    priceOrigin: 57500, bucketStep: 25, dataKey: "narrow",
    view: { offsetX: 0, colWidth: 900 / visible, priceTop: band === "wide" ? 62500 : 60500,
      pricePerPx: band === "wide" ? 10 : 1.5 },
    visibleRange: [0, visible - 1], readBarCells: i => bars[i],
    floor: 100, threshold: 100, ceiling: 500, opacity: 0.85, palette: "viridis",
  };
}

function immediate() {
  return {
    main: Array.from({ length: 10000 }, (_, i) => ({
      x: (i % 100) * 9, yTop: Math.floor(i / 100) * 6, width: 9, height: 6, value: 150,
    })),
    extension: [], floor: 100, threshold: 100, ceiling: 500, opacity: 0.85, dataKey: "immediate",
  };
}

function update(frame, pattern, phase) {
  const value = phase ? 500 : 150;
  const cells = frame.main;
  if (pattern === "layout") frame.dataKey = "layout-" + phase;
  if (pattern === "dense" || pattern === "layout") for (const cell of cells) cell.value = value;
  if (pattern === "distant" || pattern === "tail") cells[9999].value = value;
  if (pattern === "distant") cells[0].value = value;
  if (pattern === "adjacent") cells[4999].value = cells[5000].value = value;
  if (pattern === "scatter") for (let i = 0; i < 100; i++) cells[i * 5].value = value;
}

// Timestamp writes bracket the render pass, not the CPU or the preceding queue writes.
// Never wait for a mapped buffer in the measured loop.
function clock(device, samples) {
  if (!device.features.has("timestamp-query")) return null;
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const timestampWrites = { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
  const buffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const free = Array.from({ length: 8 }, () => device.createBuffer({
    size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  }));
  const pending = new Set();
  let dropped = 0;
  return {
    timestampWrites,
    copy(encoder) {
      const dst = free.pop();
      if (!dst) { dropped++; return; }
      encoder.resolveQuerySet(querySet, 0, 2, buffer, 0);
      encoder.copyBufferToBuffer(buffer, 0, dst, 0, 16);
      return dst;
    },
    read(dst) {
      const promise = dst.mapAsync(GPUMapMode.READ).then(() => {
        const [start, end] = new BigUint64Array(dst.getMappedRange());
        if (end >= start && start > 0n) samples.push(Number(end - start) / 1e6);
        else dropped++;
        dst.unmap();
        free.push(dst);
      }, () => { dropped++; }).finally(() => pending.delete(promise));
      pending.add(promise);
    },
    async finish() { await Promise.all(pending); return dropped; },
  };
}

export async function run(row, options) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { status: "unavailable", reason: "webgpu" };
  const info = adapter.info ?? {};
  const name = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
  });
  const errors = [];
  device.onuncapturederror = event => errors.push(event.error.message);
  device.pushErrorScope("validation");
  const { dpr, issue } = row;
  const variant = issue === 602 ? (row.limit === 256 ? "" : row.limit) : (row.strategy === "span" ? "" : row.strategy);
  const path = "/src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts" + (variant ? "?experiment=" + variant : "");
  const { WebGpuNativeHeatmapPipeline } = await import(/* @vite-ignore */ path);
  const format = "rgba8unorm";
  const pipeline = new WebGpuNativeHeatmapPipeline(device, format);
  const width = 900 * dpr, height = 600 * dpr;
  const target = device.createTexture({ size: [width, height], format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const view = target.createView();
  const plot = { left: 0, top: 0, width: 900, height: 600, pixelRatio: dpr };
  const frame = issue === 602 ? resident(row) : immediate();
  const samples = [], timer = clock(device, samples);
  let bytes, writes, draws, instances;
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (dest, offset, data, dataOffset, size) => {
    if (dest.label.endsWith("CellStorage")) { bytes += size; writes++; }
    write(dest, offset, data, dataOffset, size);
  };
  function draw(i, timed) {
    bytes = writes = draws = instances = 0;
    if (issue === 635) update(frame, row.pattern, i % 2);
    const start = performance.now();
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
      timestampWrites: timed ? timer?.timestampWrites : undefined,
    });
    const emit = pass.draw.bind(pass);
    pass.draw = (vertices, count, first, base) => {
      draws++; instances += count;
      emit(vertices, count, first, base);
    };
    const method = issue === 602 ? "renderResidentIntoPass" : "renderIntoPass";
    if (!pipeline[method](pass, width, height, dpr, frame, plot) || !draws) throw Error("Pipeline rejected fixture");
    pass.end();
    const dst = timed && timer?.copy(encoder);
    device.queue.submit([encoder.finish()]);
    const submitMs = performance.now() - start;
    if (dst) timer.read(dst);
    return { submitMs, draws, instances, uploadBytes: bytes, uploadCalls: writes };
  }
  try {
    const report = await measure(options, draw, samples);
    const dropped = await timer?.finish();
    const hashes = [];
    for (const phase of issue === 635 ? [1, 0] : [0]) {
      draw(phase, false);
      const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
      const dst = device.createBuffer({ size: height * bytesPerRow, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: target }, { buffer: dst, bytesPerRow }, [width, height]);
      device.queue.submit([encoder.finish()]);
      await dst.mapAsync(GPUMapMode.READ);
      hashes.push(await pixelHash(new Uint8Array(dst.getMappedRange())));
      dst.unmap();
      dst.destroy();
    }
    const validation = await device.popErrorScope();
    if (validation || errors.length) throw Error(validation?.message ?? errors[0]);
    return { status: "measured", adapter: name, device: classify(name, info.isFallbackAdapter ?? adapter.isFallbackAdapter),
      timerAvailable: Boolean(timer), dropped, metrics: report(), hashes };
  } finally {
    pipeline.dispose();
    device.destroy();
  }
}
