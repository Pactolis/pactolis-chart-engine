// Page side of the #851 measurement; copied into both versions under harness/.
import * as harness from "./chart.ts";
import { createHarnessServices } from "./services.ts";
import { createIndicatorInstance, preloadIndicatorDefinition } from "../src/features/indicators/registry.ts";
import { ChartSurfaceDirty } from "../src/core/render/scene/chartScene.ts";
import { LIVE_CHART_BARS as BARS, LIVE_CHART_STEP as STEP, buildLiveChartData } from "./liveChartData.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, check) {
  const end = performance.now() + 30000;
  while (!check()) { if (performance.now() > end) throw Error("Timed out: " + what); await sleep(50); }
}

/** Bars at these distances from the end get a long wick, filled with cells like the rest. */
function withWicks(data, everyNth, offset) {
  for (let back = offset; back < BARS - 5; back += everyNth) {
    const bar = data.bars[BARS - 1 - back];
    const top = bar.h + 2600, low = bar.l - 1400;
    for (let row = Math.floor(low / STEP) * STEP; row <= top; row += STEP) if (row > bar.h || row < bar.l) bar.cells.push([row, 1 + (row / STEP) % 7, 2 + (row / STEP) % 5, 0, 0, 20, 10, 10]);
    bar.cells.sort((a, b) => a[0] - b[0]);
    bar.h = top; bar.l = low;
  }
  return data;
}

function serve({ bars, books }) {
  const original = window.fetch;
  const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href), q = url.searchParams;
    if (url.pathname.endsWith("/history")) {
      const a = bars[0].t, b = bars.at(-1).t;
      return Promise.resolve(json({ ok: true, data: { bars }, meta: { schemaVersion: 1, generatedAt: Date.now(),
        footprint: { available: true, allowed: true, priceStep: STEP }, footprintCoverage: { status: "complete", requestedFrom: a, requestedTo: b, coveredFrom: a, coveredThrough: b } } }));
    }
    if (url.pathname.endsWith("/api/orderbook/heatmap")) {
      const from = Number(q.get("from")), to = Number(q.get("to"));
      return Promise.resolve(json({ ok: true, data: { schemaVersion: 1, generatedAt: Date.now(), base: "BTC", source: q.get("source"),
        resolution: q.get("resolution"), bucketStep: STEP, from, to, bars: books.filter((b) => b.t >= from && b.t <= to) } }));
    }
    return original.call(window, input, init);
  };
}

async function mount({ dense, renderer, everyNth, offset, columnPx, backColumns = 0 }) {
  serve(withWicks(buildLiveChartData(), everyNth, offset));
  const market = dense ? "BINANCE_FUTURES:btcusdt" : "FIXTURE:sample";
  const indicators = [];
  if (dense) {
    harness.updateOrderbookHeatmapSettings({ unit: "btc", bucketStep: STEP, single: { usd: 1e6, btc: 10 }, scaleMode: "auto", opacity: 0.85 });
    harness.setOrderbookHeatmapModeFor(market, "single");
    for (const [i, type] of ["volume", "cvd", "rsi", "vwap", "moving-average"].entries()) {
      await preloadIndicatorDefinition(type);
      const ind = Object.assign(createIndicatorInstance(type, i), { id: `${type}-${i}`, paneHeight: 70 });
      if (type === "moving-average") ind.placement = "price-overlay";
      indicators.push(ind);
    }
  }
  const root = document.createElement("div");
  root.style.cssText = "position:fixed;inset:0;overflow:hidden";
  document.body.append(root);
  harness.mountChart(root, { type: "chart", market, timeframe: "1h", scaleMode: "linear", chartType: dense ? "footprint" : "candlestick", candles: true, clusterCellData: "bidask", indicators },
    createHarnessServices({ priceStep: STEP }), "p");
  await waitFor("history", () => harness.getChartRuntime("p")?.pipeline.series.length >= BARS);
  const chart = harness.getChartRuntime("p");
  if (dense) await waitFor("heatmap", () => chart.orderbookHeatmap?.bars.size >= 50 && chart.orderbookHeatmap.inFlight.size === 0);
  const { series } = chart.pipeline, columns = Math.floor(chart.view.area.width / columnPx), end = series.length - backColumns;
  chart.setVisibleTimeRange({ from: series.timeOfIndex(end - columns), to: series.timeOfIndex(end) });
  await sleep(1500);
  if (chart.currentGpuSurface.kind !== renderer) throw Error(`uses ${chart.currentGpuSurface.kind}, not ${renderer}`);
  const canvas = root.querySelector('canvas[data-chart-surface="interaction"]');
  const wheel = (deltaX) => { const r = canvas.getBoundingClientRect(); canvas.dispatchEvent(new WheelEvent("wheel", { deltaX, clientX: r.left + r.width / 2, clientY: r.top + 200, bubbles: true, cancelable: true })); };
  return { root, chart, wheel };
}

const scene = (surfaces) => surfaces & (ChartSurfaceDirty.GpuScene | ChartSurfaceDirty.Annotation);

/** The same sweep every time: 1.2 s, `sweepPx` out and back, an input about every 16 ms. */
export async function pan({ renderer, dense, sweepPx, repeats, idleMs = 0 }) {
  const { chart, wheel } = await mount({ dense, renderer, everyNth: 17, offset: 18, columnPx: dense ? 120 : 12, backColumns: 20 });
  const { session } = chart, { ctx } = chart.overlay;
  const gl = renderer === "webgl2" ? chart.currentGpuSurface.getGlContext() : null;
  const gpuCanvas = session.gpuCanvas, pixel = new Uint8Array(4);
  const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: false });
  const finish = () => {
    if (gl) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); else probe.drawImage(gpuCanvas, 0, 0, 1, 1, 0, 0, 1, 1);
    probe.drawImage(ctx.canvas, 0, 0, 1, 1, 0, 0, 1, 1);
    probe.getImageData(0, 0, 1, 1);
  };
  let draws = null;
  const original = session.renderDirtySurfaces;
  session.renderDirtySurfaces = function () {
    const counted = draws && scene(this.dirtySurfaces);
    const start = performance.now();
    original.call(this);
    if (!counted) return;
    const cpu = performance.now() - start;
    finish();
    const end = performance.now();
    draws.push({ start, cpu, done: end - start, end, top: chart.view.priceTop, perPx: chart.view.pricePerPx });
  };
  const out = [];
  for (let r = 0; r < repeats + 1; r++) {
    draws = [];
    const builds = () => chart.overlay.getFootprintTextStripCacheStats?.()?.builds ?? 0, builds0 = builds();
    let sent = 0, lastInput = 0;
    const from = performance.now();
    const x0 = chart.view.offsetX;
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        const t = Math.min(1, (performance.now() - from) / 1200);
        const wanted = Math.round(sweepPx * Math.sin(Math.PI * t) ** 2);
        if (wanted !== sent || t === 1) { wheel(-(wanted - sent) || 0.001); sent = wanted; lastInput = performance.now(); }
        if (t === 1) { clearInterval(timer); resolve(); }
      }, 16);
    });
    do { await sleep(100); } while (performance.now() - Math.max(lastInput, draws.at(-1)?.end ?? 0) < 700);
    const list = draws; draws = null;
    if (r === 0) continue; // the first sweep fills the caches
    const tops = new Set(list.map((d) => d.top));
    const intervals = list.slice(1).map((d, i) => d.start - list[i].start).filter((ms) => ms < 200);
    out.push({ draws: list.length, after: list.filter((d) => d.end > lastInput).length, settleMs: Math.max(0, list.at(-1).end - lastInput),
      done: list.map((d) => d.done), during: list.filter((d) => d.end <= lastInput).map((d) => d.done), late: list.filter((d) => d.end > lastInput).map((d) => d.done), cpu: list.map((d) => d.cpu), intervals, axisPositions: tops.size,
      biggestJumpPx: Math.max(...list.slice(1).map((d, i) => Math.abs(d.top - list[i].top) / list[i].perPx)), drift: chart.view.offsetX - x0, builds: builds() - builds0 });
  }
  // Idle afterwards: nothing may draw.
  draws = [];
  if (idleMs) await sleep(idleMs);
  return { out, idle: draws.length, backend: chart.currentGpuSurface.kind, gpu: gl ? gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info")?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER) : "" };
}

/** Frames of one wick entering and leaving, as a strip. */
export async function film({ label }) {
  const { chart, wheel } = await mount({ dense: false, renderer: "canvas2d", everyNth: 400, offset: 60, columnPx: 14, backColumns: 0 });
  const { session, view } = chart, W = 360, H = 250;
  let frames = null, t0 = 0;
  const grab = () => {
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const g = c.getContext("2d");
    g.drawImage(session.gpuCanvas, 0, 0, W, H); g.drawImage(chart.overlay.ctx.canvas, 0, 0, W, H);
    return c;
  };
  const original = session.renderDirtySurfaces;
  session.renderDirtySurfaces = function () { const s = scene(this.dirtySurfaces); original.call(this); if (frames && s) frames.push({ t: performance.now() - t0, c: grab() }); };
  const rows = [];
  const series = chart.pipeline.series, wickIndex = series.length - 1 - 60;
  // The wick bar waits just left of the plot; 40 px bring it in.
  chart.setVisibleTimeRange({ from: series.timeOfIndex(wickIndex + 2), to: series.timeOfIndex(wickIndex + 2 + Math.floor(view.area.width / 14)) });
  await sleep(500);
  for (const [name, dx, times] of [["fitil giriyor", -80, [0, 1, 50, 100, 200, 400]], ["fitil çıkıyor", 80, [0, 1, 100, 200, 400, 900]]]) {
    chart.invalidate(); frames = []; t0 = performance.now(); await sleep(60);
    const before = frames.at(-1); frames = []; t0 = performance.now();
    wheel(dx);
    await sleep(1600);
    const got = frames; frames = null;
    const at = (ms) => ms === 1 ? got[0] : got.filter((f) => f.t <= ms + 8).at(-1) ?? before;
    rows.push({ name: `${label}: ${name} (${got.length} kare)`, cells: times.map((ms) => ({ ms, c: ms === 0 ? before.c : at(ms).c, title: ms === 0 ? "hareketten önce" : ms === 1 ? "ilk kare" : `${ms} ms` })) });
  }
  const sheet = document.createElement("canvas");
  sheet.width = 6 * (W + 8) + 8; sheet.height = rows.length * (H + 56);
  const g = sheet.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, sheet.width, sheet.height); g.fillStyle = "#111";
  rows.forEach((row, y) => {
    const top = y * (H + 56);
    g.font = "bold 18px sans-serif"; g.fillText(row.name, 8, top + 22);
    g.font = "14px sans-serif";
    row.cells.forEach((cell, x) => { g.fillText(cell.title, 8 + x * (W + 8), top + 42); g.drawImage(cell.c, 8 + x * (W + 8), top + 48); });
  });
  return sheet.toDataURL("image/png");
}
