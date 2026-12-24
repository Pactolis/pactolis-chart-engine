// #643: what a chart frame costs until the GPU has finished it, when most of the frame repeats
// the one before. The variants bound what a cache could save; nothing here ships.
import { mountChart, getChartRuntime, updateOrderbookHeatmapSettings, setOrderbookHeatmapModeFor } from "../chart.ts";
import { createHarnessServices } from "../services.ts";
import { createIndicatorInstance, preloadIndicatorDefinition } from "../../src/features/indicators/registry.ts";
import { configurePerformanceTelemetry, resetPerformanceTelemetry, snapshotPerformanceTelemetry } from "../../src/core/performanceTelemetry.ts";
import { SIZE_BUCKET_COUNT_V1 } from "../../src/core/analysis/calc/ta.ts";
import { ChartChange, ChartSurfaceDirty } from "../../src/core/render/scene/chartScene.ts";
import { configurePolylinePen, polylinePenBackend } from "../../src/core/render/polylinePen.ts";
import { measure } from "./measure.mjs";
import { classify, summarize } from "./plan.mjs";
import { timer } from "./webgl.mjs";

const market = "BINANCE_FUTURES:btcusdt";
const HOUR = 3600000, STEP = 25, BARS = 1000;
const LADDER = ["moving-average", "volume", "rsi", "macd", "vwap", "bollinger-bands", "cvd", "supertrend",
  "delta", "stoch-rsi", "keltner-channels", "atr", "ichimoku", "moving-average", "moving-average", "moving-average"];
const CHARTS = {
  candles: { type: "candlestick", columnPx: 8, indicators: [] },
  indicators8: { type: "candlestick", columnPx: 8, indicators: LADDER.slice(0, 8) },
  indicators16: { type: "candlestick", columnPx: 8, indicators: LADDER },
  footprint: { type: "footprint", columnPx: 120, indicators: [] },
  // A busy live chart: footprint, order book heatmap and five indicators.
  full: { type: "footprint", columnPx: 120, indicators: ["volume", "cvd", "rsi", "vwap", "moving-average"], heatmap: true },
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(what, check) {
  const deadline = performance.now() + 30000;
  while (!check()) {
    if (performance.now() > deadline) throw Error("Timed out waiting for " + what);
    await sleep(50);
  }
}

/** Footprint bars up to the current hour, so that a trade made now updates the last one. */
function buildData() {
  let seed = 7;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const first = Math.floor(Date.now() / HOUR) * HOUR - (BARS - 1) * HOUR;
  const bars = [], books = [];
  let price = 60000;
  for (let i = 0; i < BARS; i++) {
    const t = first + i * HOUR, o = price, c = Math.round(o + (rand() - 0.5) * 500);
    const h = Math.max(o, c) + 100 + Math.round(rand() * 200), l = Math.min(o, c) - 100 - Math.round(rand() * 200);
    const cells = [];
    let v = 0, d = 0;
    for (let row = Math.floor(l / STEP) * STEP; row <= h; row += STEP) {
      const buy = Number((rand() * 40).toFixed(3)), sell = Number((rand() * 40).toFixed(3));
      cells.push([row, buy, sell, 0, 0, 20, 10, 10]);
      v += buy + sell;
      d += buy - sell;
    }
    bars.push({ t, o, h, l, c, v, d, n: cells.length * 20, cells,
      dbs: Array.from({ length: SIZE_BUCKET_COUNT_V1 }, () => d / SIZE_BUCKET_COUNT_V1), completeness: "complete", updatedAt: Date.now() });
    const middle = Math.round(o / STEP) * STEP;
    books.push({ t, cells: Array.from({ length: 120 }, (_, k) => {
      const level = middle + (k - 60) * STEP, usd = Math.round((12 + rand() * 150) * level);
      return k < 60 ? [level, usd, 0] : [level, 0, usd];
    }) });
    price = c + (60000 - c) * 0.01;
  }
  return { bars, books };
}

/** Answers the chart's two data endpoints inside the page; other requests go through. */
function serveData({ bars, books }) {
  const original = window.fetch;
  const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href), q = url.searchParams;
    if (url.pathname.endsWith("/history")) {
      const first = bars[0].t, last = bars.at(-1).t;
      return Promise.resolve(json({ ok: true, data: { bars }, meta: {
        schemaVersion: 1, generatedAt: Date.now(), footprint: { available: true, allowed: true, priceStep: STEP },
        footprintCoverage: { status: "complete", requestedFrom: first, requestedTo: last, coveredFrom: first, coveredThrough: last },
      } }));
    }
    if (url.pathname.endsWith("/api/orderbook/heatmap")) {
      const from = Number(q.get("from")), to = Number(q.get("to"));
      return Promise.resolve(json({ ok: true, data: {
        schemaVersion: 1, generatedAt: Date.now(), base: "BTC", source: q.get("source"), resolution: q.get("resolution"),
        bucketStep: STEP, from, to, bars: books.filter(book => book.t >= from && book.t <= to),
      } }));
    }
    return original.call(window, input, init);
  };
}

/**
 * Gives WebGPU canvases a plain texture to draw to. A software adapter loses its device when a
 * canvas shows a frame; this way the engine still does all its GPU work there.
 */
function presentOffscreen() {
  const original = HTMLCanvasElement.prototype.getContext, contexts = new WeakMap();
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    if (type !== "webgpu") return original.call(this, type, ...args);
    let context = contexts.get(this);
    if (context) return context;
    let config = null, texture = null;
    const release = () => { texture?.destroy(); texture = null; };
    context = {
      configure: next => { release(); config = next; },
      unconfigure: release,
      getCurrentTexture: () => {
        if (texture?.width !== this.width || texture?.height !== this.height) {
          release();
          texture = config.device.createTexture({ size: [this.width, this.height], format: config.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        }
        return texture;
      },
    };
    contexts.set(this, context);
    return context;
  };
}

function copyOf(canvas) {
  const copy = document.createElement("canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext("2d").drawImage(canvas, 0, 0);
  return copy;
}

function blit(ctx, bitmap) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(bitmap, 0, 0);
  ctx.restore();
}

/**
 * Waits until the GPU has drawn both canvases. Reading a pixel of the annotation canvas itself
 * would make Chromium move it to the CPU, so a one-pixel canvas is drawn from it and read instead.
 */
function finisher(gl, canvas) {
  const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: false });
  const pixel = new Uint8Array(4);
  return () => {
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    probe.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
    probe.getImageData(0, 0, 1, 1);
  };
}

export async function run(row, options) {
  const { action, variant, renderer = "webgl2" } = row, spec = CHARTS[row.chart], webgpu = renderer === "webgpu";
  let info = null, webgpuName = "";
  if (webgpu) {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) return { status: "unavailable", reason: "webgpu" };
    info = adapter.info;
    webgpuName = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
    if (classify(webgpuName, info.isFallbackAdapter) === "software") presentOffscreen();
    history.replaceState(null, "", "?gpu=webgpu");
  }
  await configurePolylinePen({ native: variant === "lines-canvas", allowSoftware: !options.hardware });
  serveData(buildData());
  if (spec.heatmap) {
    updateOrderbookHeatmapSettings({ unit: "btc", bucketStep: STEP, single: { usd: 1e6, btc: 10 }, scaleMode: "auto", opacity: 0.85 });
    setOrderbookHeatmapModeFor(market, "single");
  }
  const indicators = [];
  for (const [i, type] of spec.indicators.entries()) {
    await preloadIndicatorDefinition(type);
    const indicator = Object.assign(createIndicatorInstance(type, i), { id: `${type}-${i}`, paneHeight: 70 });
    if (type === "moving-average") indicator.placement = "price-overlay";
    indicators.push(indicator);
  }
  const root = document.createElement("div");
  root.style.cssText = "position:fixed;inset:0;overflow:hidden";
  document.body.appendChild(root);
  const services = createHarnessServices({ priceStep: STEP });
  const mounted = mountChart(root, { type: "chart", market, timeframe: "1h", scaleMode: "linear", chartType: spec.type,
    candles: true, clusterCellData: "bidask", indicators }, services, "redraw");
  try {
    await waitFor("the history", () => getChartRuntime("redraw")?.pipeline.series.length >= BARS);
    const chart = getChartRuntime("redraw"), { session, overlay, view } = chart, { series } = chart.pipeline;
    if (spec.heatmap) await waitFor("the heatmap", () => chart.orderbookHeatmap?.bars.size >= 50 && chart.orderbookHeatmap.inFlight.size === 0);
    const columns = Math.floor(view.area.width / spec.columnPx);
    chart.setVisibleTimeRange({ from: series.timeOfIndex(series.length - columns), to: series.timeOfIndex(series.length + 1) });
    // Pipelines and the glyph atlas load after the first frame.
    await sleep(2000);

    const surface = chart.currentGpuSurface;
    if (surface.kind !== renderer) throw Error(`Chart uses ${surface.kind}, not ${renderer}`);
    const gl = webgpu ? null : surface.getGlContext();
    const device = webgpu ? surface.getDeviceHandle().device : null;
    const { ctx } = overlay, bitmap = copyOf(ctx.canvas);
    if (variant === "indicators-copied") {
      overlay.getIndicatorPanes = () => [];
      overlay.getIndicatorPriceOverlays = () => [{ draw: target => blit(target, bitmap) }];
    }

    const samples = { chartMs: [], doneMs: [], fullCopies: [], uploadBytes: [] }, gpu = [], pending = new Set();
    const clock = gl && timer(gl, gpu), finish = gl && finisher(gl, ctx.canvas);
    let recording = false, copies = 0, glyphBytes = 0;
    const { drawImage } = ctx;
    ctx.drawImage = function (source, ...rest) {
      if (rest.length === 2 && source.width === ctx.canvas.width && source.height === ctx.canvas.height) copies++;
      return drawImage.call(this, source, ...rest);
    };
    if (device) {
      const write = device.queue.writeBuffer, written = new WeakSet();
      device.queue.writeBuffer = function (buffer, ...rest) {
        const glyphs = buffer.label === "NativeGlyphInstanceBuffer";
        const times = !glyphs ? 1 : variant === "glyphs-x16" ? 16 : variant === "glyphs-once" && written.has(buffer) ? 0 : 1;
        if (glyphs) { written.add(buffer); glyphBytes += rest[3] * times; }
        for (let i = 0; i < times; i++) write.call(this, buffer, ...rest);
      };
    }
    const draw = session.renderDirtySurfaces;
    session.renderDirtySurfaces = function () {
      if (!recording || !(this.dirtySurfaces & (ChartSurfaceDirty.GpuScene | ChartSurfaceDirty.Annotation))) {
        draw.call(this);
        return;
      }
      copies = glyphBytes = 0;
      const timed = clock?.start(), start = performance.now();
      try {
        draw.call(this);
        if (variant === "copies-8") for (let i = 0; i < 8; i++) blit(ctx, bitmap);
      } finally { if (timed) clock.end(); }
      samples.chartMs.push(performance.now() - start);
      samples.fullCopies.push(copies);
      if (device) {
        samples.uploadBytes.push(glyphBytes);
        const done = device.queue.onSubmittedWorkDone().then(() => samples.doneMs.push(performance.now() - start)).finally(() => pending.delete(done));
        pending.add(done);
      } else if (row.wait !== false) {
        finish();
        samples.doneMs.push(performance.now() - start);
      }
    };

    const base = series.at(series.length - 1).close;
    let step = 0;
    configurePerformanceTelemetry({ enabled: webgpu });
    const report = await measure(options, (_, record) => {
      if (record && !recording) { recording = true; resetPerformanceTelemetry(); }
      // A frame still on the GPU would make the next one wait in the queue.
      if (pending.size) return {};
      if (action === "tail") {
        services.pushTrade(market, { id: "t" + step, time: Date.now(), price: base + (step % 5 - 2) * 5, qty: 0.05, isBuy: step % 2 === 0 });
      } else {
        view.panX(step % 40 < 20 ? 6 : -6);
        session.invalidate(ChartChange.Viewport);
      }
      step++;
      return {};
    }, gpu);
    recording = false;
    await Promise.all(pending);
    const timing = clock ? await clock.drain() : {};
    const metrics = { ...report(), ...Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, summarize(values)])) };
    if (webgpu) {
      const stamp = snapshotPerformanceTelemetry().metrics["chart.gpu.timestamp.ms"];
      timing.timerAvailable = Boolean(stamp);
      if (stamp) metrics.gpuMs = { n: stamp.count, p50: stamp.p50Ms, p95: stamp.p95Ms, p99: stamp.p99Ms };
      if (variant !== "glyphs-once" && !metrics.uploadBytes?.p50) throw Error("No glyphs were uploaded");
    }
    if (!metrics.chartMs) throw Error("No chart frame was drawn");
    const pen = polylinePenBackend();
    if (spec.indicators.length && pen !== (variant === "lines-canvas" ? "canvas2d" : "webgl2") && variant !== "indicators-copied") throw Error("Indicator lines were drawn with " + pen);
    if (gl && (gl.isContextLost() || gl.getError() !== gl.NO_ERROR)) throw Error("WebGL context or draw error");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    const adapter = webgpu ? webgpuName : ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
    return { status: "measured", adapter, device: classify(adapter, info?.isFallbackAdapter), ...timing, metrics, canvas: [ctx.canvas.width, ctx.canvas.height] };
  } finally { mounted.dispose(); }
}
