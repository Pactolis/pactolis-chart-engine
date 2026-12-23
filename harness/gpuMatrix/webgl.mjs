import { View } from "../../src/core/engine/view.ts";
import { OrderbookHeatmapOverlay } from "../../src/features/orderbook/heatmapOverlay.ts";
import { configureOrderbookHeatmapSettingsSource } from "../../src/features/orderbook/heatmapSettingsSource.ts";
import { HeatmapGpuRenderer } from "../../src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts";
import { classify } from "./plan.mjs";
import { measure, pixelHash, tick } from "./measure.mjs";

export function timer(gl, results) {
  const ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  const pending = [];
  let dropped = 0;
  function poll() {
    if (!ext) return;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      dropped += pending.length;
      for (const q of pending.splice(0)) gl.deleteQuery(q);
    }
    while (pending.length && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = pending.shift();
      results.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(q);
    }
  }
  return {
    start() {
      if (!ext) return false;
      poll();
      if (pending.length >= 8) { dropped++; return false; }
      const q = gl.createQuery();
      if (!q) return false;
      pending.push(q);
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      return true;
    },
    end() { gl.endQuery(ext.TIME_ELAPSED_EXT); },
    async drain() {
      for (let i = 0; pending.length && i < 30; i++) { await tick(); poll(); }
      dropped += pending.length;
      for (const q of pending) gl.deleteQuery(q);
      return { timerAvailable: Boolean(ext), dropped };
    },
  };
}

// Candidate for #604. Only combine identical pixel footprints. The last live
// column and its extensions keep their source references and paint order.
function group(frame, dpr) {
  const main = [], indices = new Map(), live = new Set(frame.extension.map(r => r.sourceMainIndex));
  const remap = new Map();
  for (let i = 0; i < frame.main.length; i++) {
    const r = frame.main[i];
    if (live.has(i)) { remap.set(i, main.length); main.push(r); continue; }
    const x0 = Math.ceil(r.x * dpr - 0.5), x1 = Math.ceil((r.x + r.width) * dpr - 0.5);
    const key = [x0, x1, r.yTop, r.height].join("/");
    const previous = indices.get(key);
    if (previous === undefined) { indices.set(key, main.length); main.push(r); }
    else if (r.value > main[previous].value) main[previous] = r;
  }
  return { ...frame, main, extension: frame.extension.map(r => ({ ...r, sourceMainIndex: remap.get(r.sourceMainIndex) })) };
}

export async function run(row, options) {
  const { bars, levels, dpr, tail } = row;
  const canvas = document.createElement("canvas");
  canvas.width = 900 * dpr;
  canvas.height = 600 * dpr;
  const gl = canvas.getContext("webgl2", { antialias: false });
  if (!gl) return { status: "unavailable", reason: "webgl2" };
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
  const identity = { adapter, device: classify(adapter) };
  const gpu = [], query = timer(gl, gpu), renderer = new HeatmapGpuRenderer();
  const market = "BINANCE_FUTURES:btcusdt";
  const intervalMs = 900000;
  const timeOfIndex = i => Date.UTC(2026, 0, 1) + i * intervalMs;
  const series = { length: bars, config: { intervalMs, priceStep: 25 }, timeOfIndex };
  const range = [0, bars - 1];
  const view = new View();
  const plot = { left: 0, top: 0, width: 900, height: 600, pixelRatio: dpr };
  view.area = plot;
  view.priceTop = 57500 + 25 * levels;
  view.pricePerPx = 25 * levels / 600;
  if (row.scale === "log") view.setScaleMode("log");
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single", unit: "btc", bucketStep: 25, opacity: 0.85, palette: "viridis",
      scaleMode: "fixed", fixedCeiling: { btc: 500, usd: 1 },
      single: { btc: 100, usd: 1 }, aggregated: { btc: 100, usd: 1 },
    }),
    onChange: () => () => {},
  });
  const overlay = new OrderbookHeatmapOverlay({
    getMarket: () => market, now: () => timeOfIndex(bars) - 1,
    fetch: () => new Promise(() => {}), invalidate() {},
  });
  function bar(i, phase) {
    const cells = Array.from({ length: levels }, (_, j) => {
      const price = 57500 + j * 25;
      const wall = (i === 511 || i === 512 || i === bars - 1) && j === 20;
      const value = wall ? (phase ? 120 : 500) : 110 + (i * 7 + j * 11 + phase) % 260;
      return [price, value * (price + 12.5), 0];
    });
    return { t: timeOfIndex(i), cells };
  }
  const history = Array.from({ length: bars }, (_, i) => bar(i, 0));
  const updates = [history.slice(bars - tail), Array.from({ length: tail }, (_, i) => bar(bars - tail + i, 1))];
  const widths = [...Array.from({ length: 32 }, (_, i) => (40 + i) / 100), 0.99, 1, 1.01];
  const paths = new Set();
  const prepare = bytes => renderer.reservePreparedPayload(bytes);
  function draw(i, timed) {
    view.offsetX = -0.25 - (i % 16) * 0.375;
    view.colWidth = row.width ?? widths[i % widths.length];
    const t0 = performance.now();
    // BTC 15m does not accept raw 1m pushes. Simulate corrected 15m bars
    // through the same chunk ingress as the worker, not an ignored live event.
    if (tail) overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: updates[i % 2] });
    const texture = row.storage === "auto" && renderer.supportsTextureScene(view.colWidth, dpr);
    let frame = texture ? overlay.prepareHeatmapTextureScene(view, series, range)
      : overlay.prepareGpuCells(view, series, range, prepare, false, dpr);
    if (!frame) throw new Error(overlay.getLastGpuPrepareRejectReason() ?? "missing frame");
    try {
      if (row.grouped && view.colWidth < 1) frame = group(frame, dpr);
      const prepareMs = performance.now() - t0;
      const before = texture ? renderer.getTextureSceneStats() : renderer.getUploadStats();
      gl.clear(gl.COLOR_BUFFER_BIT);
      const active = timed && query.start();
      const start = performance.now();
      const result = texture ? renderer.renderTextureScene(gl, frame, plot) : renderer.renderFrame(gl, frame, plot);
      const submitMs = performance.now() - start;
      if (active) query.end();
      const after = texture ? renderer.getTextureSceneStats() : renderer.getUploadStats();
      if (result !== "drawn" && result !== true) throw new Error(after.lastSkipReason ?? "GL rejected frame");
      paths.add(texture ? "texture" : "runs");
      const bytes = stats => stats.uploadBytes ?? stats.uploadedBytes ?? 0;
      return { prepareMs, submitMs, uploadBytes: bytes(after) - bytes(before),
        uploadCalls: after.uploadCalls - before.uploadCalls };
    } finally { frame.preparedLease?.release(); }
  }
  try {
    overlay.ingestWorkerHeatmapChunk({ resolution: "15m", bucketStep: 25, bars: history });
    const report = await measure(options, draw, gpu);
    const timing = await query.drain();
    // Read back fixed frames only outside the measurement window.
    const hashes = [];
    for (const i of row.issue === 604 ? [0, 1, 31, 33] : [0]) {
      draw(i, false);
      const pixels = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      hashes.push(await pixelHash(pixels));
    }
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error("WebGL context or draw error");
    const metrics = report();
    if (tail && !metrics.uploadBytes?.p95) throw Error("Tail updates produced no uploads");
    return { status: "measured", ...identity, paths: [...paths], ...timing, hashes, metrics };
  } catch (error) {
    if (!["cell-cap", "budget-exceeded"].includes(error.message)) throw error;
    return { status: "fallback", ...identity, reason: error.message };
  } finally { overlay.dispose(); renderer.dispose(); }
}
