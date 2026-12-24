import { mountChart, getChartRuntime, updateOrderbookHeatmapSettings, setOrderbookHeatmapModeFor } from "../chart.ts";
import { createHarnessServices } from "../services.ts";
import { classify, summarize } from "./plan.mjs";
import { tick, measure } from "./measure.mjs";
import { timer } from "./webgl.mjs";

const market = "BINANCE_FUTURES:btcusdt";
const wall = 65175;
const color = [251, 11, 203, 255];

async function waitFor(check) {
  const deadline = performance.now() + 15000;
  while (!check()) {
    if (performance.now() > deadline) throw Error("Chart fixture timed out");
    await tick();
  }
}

async function capture(r, mode, dpr) {
  updateOrderbookHeatmapSettings({
    unit: "btc", bucketStep: 25, single: { usd: 0, btc: 5 },
    scaleMode: "fixed", fixedCeiling: { usd: 0, btc: 1000 }, opacity: 1,
  });
  setOrderbookHeatmapModeFor(market, "single");
  r.setHeatmapPalette({ stops: [[0, 4, 20, 160, 1], [1, 251, 11, 203, 1]] });
  r.setHeatmapStorage(mode === "texture" ? "auto" : "runs");
  r.setResidentHeatmapEnabled(mode !== "canvas", mode !== "canvas");
  await r.whenOrderbookHeatmapReady();
  if (mode !== "canvas") await r.whenHeatmapGpuRendererReady();
  const series = r.pipeline.series;
  r.setVisibleTimeRange({ from: series.timeOfIndex(0), to: series.timeOfIndex(series.length - 1) });
  r.view.fitPriceRange(35000, 105000, 0);
  await waitFor(() => { r.invalidate(); return r.orderbookHeatmap?.bars.size >= 40; });
  r.invalidate();
  const { blob } = await r.session.captureCompositePng();
  const image = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  image.close();
  const x = Math.floor((r.view.xOfIndex(15) + r.view.colWidth / 2) * dpr);
  const y = Math.ceil(r.view.yOfPrice(wall + 25) * dpr - 0.5);
  const pixel = Array.from(ctx.getImageData(x, y, 1, 1).data);
  const { webgl2Storage: storage, effectiveBackend } = r.getHeatmapGpuDiagnostics();
  const match = pixel.every((c, i) => c === color[i]) && (mode === "canvas" ? effectiveBackend === "cpu" : storage === (mode === "log" ? "runs" : mode));
  return { status: match ? "verified" : "mismatch", storage, effectiveBackend, pixel, expected: color, x, y, png: canvas.toDataURL() };
}

/** #649: every panel draws the heatmap through the requested WebGL2 path, or none does. */
async function showHeatmap(charts, heatmap, view) {
  if (heatmap !== "off") {
    updateOrderbookHeatmapSettings({
      unit: "btc", bucketStep: 25, single: { usd: 0, btc: 100 },
      scaleMode: "fixed", fixedCeiling: { usd: 0, btc: 1000 }, opacity: 0.85,
    });
  }
  setOrderbookHeatmapModeFor(market, heatmap === "off" ? "off" : "single");
  for (const r of charts) {
    r.setHeatmapStorage(heatmap === "texture" ? "auto" : "runs");
    r.setResidentHeatmapEnabled(heatmap !== "off", heatmap !== "off");
    if (heatmap !== "off") {
      await r.whenOrderbookHeatmapReady();
      await r.whenHeatmapGpuRendererReady();
    }
    if (view === "all") {
      const { series } = r.pipeline;
      r.setVisibleTimeRange({ from: series.timeOfIndex(0), to: series.timeOfIndex(series.length - 1) });
    }
    // The control row draws the same price range, so only the heatmap differs.
    r.view.fitPriceRange(50000, 70000, 0);
  }
  if (heatmap === "off") return;
  await waitFor(() => charts.every(r => {
    r.invalidate();
    return r.orderbookHeatmap?.bars.size >= 900 && r.getHeatmapGpuDiagnostics().webgl2Storage === heatmap;
  }));
}

/**
 * Times each panel's own draw, which the display rate hides from `frameMs`. The shared scheduler
 * may leave panels for the next frame, so the number of panels drawn per frame is counted too.
 */
function watchDraws(charts) {
  const chartMs = [], gpuMs = [], clocks = [];
  let recording = false, drawn = 0;
  for (const { session, currentGpuSurface } of charts) {
    const clock = timer(currentGpuSurface.getGlContext(), gpuMs), draw = session.renderDirtySurfaces;
    clocks.push(clock);
    session.renderDirtySurfaces = function () {
      if (!recording) return draw.call(this);
      const timed = clock.start(), start = performance.now();
      try { draw.call(this); } finally {
        chartMs.push(performance.now() - start);
        if (timed) clock.end();
        drawn++;
      }
    };
  }
  return {
    gpuMs,
    record() { recording = true; },
    take() { const count = drawn; drawn = 0; return count; },
    async finish() {
      recording = false;
      const drained = await Promise.all(clocks.map(clock => clock.drain()));
      return { chartMs: summarize(chartMs), timerAvailable: drained.every(d => d.timerAvailable), dropped: drained.reduce((sum, d) => sum + d.dropped, 0) };
    },
  };
}

export async function run(row, options) {
  const { panels = 1, enabled = row.study === "panels", mode } = row;
  const cols = Math.ceil(Math.sqrt(panels)), rows = Math.ceil(panels / cols);
  const mounts = [];
  try {
    for (let i = 0; i < panels; i++) {
      const root = document.createElement("div");
      root.className = "harness-chart";
      root.style.cssText = `position:fixed;overflow:hidden;left:${i % cols * 100 / cols}%;top:${Math.floor(i / cols) * 100 / rows}%;width:${100 / cols}%;height:${100 / rows}%`;
      document.body.appendChild(root);
      mounts.push(mountChart(root, {
        type: "chart", market, timeframe: "15m", scaleMode: mode === "log" ? "log" : "linear",
        chartType: "candlestick", candles: true,
      }, createHarnessServices({ priceStep: 25, priceStepResolved: false }), "matrix-" + i, undefined, undefined, {
        useGlobalScheduler: enabled, interactionQuality: enabled && !row.study,
        panelPriority: i === 0 ? "active" : "visible",
      }));
    }
    const chart = i => getChartRuntime("matrix-" + i);
    await waitFor(() => mounts.every((_, i) => chart(i)?.pipeline.series.length >= 40));
    const charts = mounts.map((_, i) => chart(i));
    const identity = () => {
      const gl = charts[0].currentGpuSurface?.getGlContext?.();
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      const adapter = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
      return { adapter, device: classify(adapter) };
    };
    if (row.issue === 532) return { ...await capture(charts[0], mode, row.dpr), ...identity() };
    if (row.study) await showHeatmap(charts, row.heatmap, row.view);
    else if (charts.some(r => Boolean(r.getInteractionQualityController()) !== enabled)) {
      throw Error("Chart opt-ins did not reach every panel");
    }
    const offsets = charts.map(r => r.view.offsetX);
    const watch = row.study ? watchDraws(charts) : null;
    const report = await measure(options, (i, record) => {
      if (record && i === 0) watch?.record();
      const chartsDrawn = watch?.take();
      const start = performance.now();
      charts.forEach((r, j) => {
        r.view.offsetX = offsets[j] + Math.sin(i / 10) * 30;
        r.invalidate();
      });
      return { invalidateMs: performance.now() - start, ...(watch && i > 0 && record ? { chartsDrawn } : {}) };
    }, watch?.gpuMs);
    const timed = await watch?.finish();
    const drawn = charts.map(r => r.getHeatmapGpuDiagnostics().webgl2Storage);
    if (row.study && row.heatmap !== "off" && drawn.some(path => path !== row.heatmap)) throw Error("Heatmap left the requested path: " + drawn);
    const { chartMs, ...clock } = timed ?? {};
    return { status: "measured", metrics: { ...report(), ...(timed && { chartMs }) }, ...clock, ...identity(), workload: "shared-market-pan" };
  } finally { mounts.forEach(handle => handle.dispose()); }
}
