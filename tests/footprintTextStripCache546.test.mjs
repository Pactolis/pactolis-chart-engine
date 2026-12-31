// #546 (option a): per-bar footprint text strip cache for the WebGL2 annotation path.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { drawCells } from "../dist/core/render/overlay/annotationRenderer.js";
import {
  FootprintTextStripCache,
  FOOTPRINT_TEXT_STRIP_DEFAULT_BUDGET_BYTES,
} from "../dist/core/render/overlay/footprintTextStripCache.js";
import { Overlay } from "../dist/core/render/overlay.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { View } from "../dist/core/engine/view.js";
import { settings } from "../dist/core/settings.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";

const STEP = 10;
const CHAR_W = 6;

function makeSeries({ bars = 60, cellsPerBar = 40, base = 60_000, withRevision = true } = {}) {
  const intervalMs = 60_000;
  const t0 = 1_700_000_040_000;
  const series = new FootprintSeries({ intervalMs, priceStep: STEP });
  const list = [];
  for (let b = 0; b < bars; b++) {
    const low = base + (b % 7) * STEP;
    const cells = new Map();
    for (let c = 0; c < cellsPerBar; c++) {
      const bin = low + c * STEP;
      const buyVol = 1 + ((b * 31 + c * 17) % 900) / 7;
      const sellVol = 1 + ((b * 13 + c * 29) % 700) / 5;
      cells.set(bin, { priceBin: bin, buyVol, sellVol, count: 3 + ((b + c) % 40) });
    }
    const high = low + (cellsPerBar - 1) * STEP;
    list.push({
      startTime: t0 + b * intervalMs,
      open: low,
      high,
      low,
      close: high,
      volume: 100,
      delta: 0,
      buyVolume: 50,
      sellVolume: 50,
      count: 10,
      updatedAt: t0 + b * intervalMs + 1000,
      cells,
      ...(withRevision ? { cellRevision: b + 1 } : {}),
    });
  }
  series.loadBars(list);
  return series;
}

function makeView({ colWidth = 96, pricePerPx = STEP / 14, priceTop = 60_300.37, offsetX = -0.37, scaleMode = "linear", height = 520 } = {}) {
  const view = new View();
  view.pixelRatio = 1;
  view.area = { left: 0, top: 24, width: 1200, height };
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  view.setScaleMode(scaleMode);
  view.setPriceAutoScale(false);
  view.pricePerPx = pricePerPx;
  view.priceTop = priceTop;
  return view;
}

/** Main annotation context mock: records fillText (CSS coords) and drawImage (device coords). */
function makeMainCtx(dpr = 1) {
  const fillTextCalls = [];
  const drawImageCalls = [];
  let transform = { a: dpr, b: 0, c: 0, d: dpr, e: 0, f: 0 };
  const stack = [];
  const ctx = {
    canvas: { width: 1200 * dpr, height: 600 * dpr, ownerDocument: null },
    font: "",
    fillStyle: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    imageSmoothingEnabled: true,
    getTransform() { return { ...transform }; },
    setTransform(a, b, c, d, e, f) { transform = { a, b, c, d, e, f }; },
    save() { stack.push({ transform: { ...transform }, imageSmoothingEnabled: this.imageSmoothingEnabled }); },
    restore() {
      const s = stack.pop();
      if (s) { transform = s.transform; this.imageSmoothingEnabled = s.imageSmoothingEnabled; }
    },
    measureText(text) { return { width: String(text).length * CHAR_W }; },
    fillText(text, x, y) {
      fillTextCalls.push({ text: String(text), x, y, color: this.fillStyle, align: this.textAlign, font: this.font, transform: { ...transform } });
    },
    drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh) {
      drawImageCalls.push({ image, sx, sy, sw, sh, dx, dy, dw, dh, transform: { ...transform }, smoothing: this.imageSmoothingEnabled });
    },
  };
  return { ctx, fillTextCalls, drawImageCalls };
}

/** Strip canvas factory: each strip records its own fillText ops in device pixels. */
function makeStripFactory() {
  const created = [];
  const factory = (width, height) => {
    const ops = [];
    const sctx = {
      font: "",
      fillStyle: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      setTransform() {},
      clearRect() { ops.length = 0; },
      measureText(text) { return { width: String(text).length * CHAR_W * (Number.parseFloat(this.font) / 10) }; },
      fillText(text, x, y) { ops.push({ text: String(text), x, y, color: this.fillStyle, align: this.textAlign, font: this.font }); },
    };
    const surface = { width, height, ops, getContext: () => sctx };
    created.push(surface);
    return surface;
  };
  return { factory, created };
}

function makeHost(ctx, { strip = null, mode = "bidask", showNotional = false } = {}) {
  return {
    ctx,
    showNotional,
    chartConfig: { ...settings, chartType: "footprint", clusterCellData: mode, cellNumbers: true },
    profileCache: null,
    cellTextCache: new WeakMap(),
    footprintTextStripCache: strip,
    lineLabels: [],
    pushIndicatorAxisRect() {},
    pushIndicatorScaleControlRects() {},
    queueLineObject() {},
    queuePriceMarker() {},
  };
}

function visibleRange(view, series) {
  const from = Math.max(0, Math.floor(view.indexOfX(view.area.left)) - 1);
  const to = Math.min(series.length, Math.ceil(view.indexOfX(view.area.left + view.area.width)) + 1);
  return [from, to];
}

/** Glyph anchors the strip blits put on screen, in device px. */
function stripScreenOps(drawImageCalls) {
  const out = [];
  for (const call of drawImageCalls) {
    assert.deepEqual(
      [call.transform.a, call.transform.b, call.transform.c, call.transform.d, call.transform.e, call.transform.f],
      [1, 0, 0, 1, 0, 0],
      "strips blit in device space",
    );
    assert.equal(call.smoothing, false, "strip blits do not resample");
    assert.equal(call.sw, call.dw);
    assert.equal(call.sh, call.dh);
    assert.ok(Number.isInteger(call.dx) && Number.isInteger(call.dy), "strip lands on whole device pixels");
    for (const op of call.image.ops) {
      if (op.y < call.sy || op.y >= call.sy + call.sh) continue;
      out.push({ ...op, x: call.dx + (op.x - call.sx), y: call.dy + (op.y - call.sy) });
    }
  }
  return out;
}

function directScreenOps(fillTextCalls) {
  return fillTextCalls.map((c) => ({ ...c, x: c.x * c.transform.a + c.transform.e, y: c.y * c.transform.d + c.transform.f }));
}

function assertSameText(directOps, stripOps, label, tolerancePx = 1) {
  assert.equal(stripOps.length, directOps.length, `${label}: same number of labels`);
  const remaining = stripOps.slice();
  for (const d of directOps) {
    const idx = remaining.findIndex((s) =>
      s.text === d.text && s.align === d.align && s.color === d.color
      && Math.abs(s.x - d.x) <= tolerancePx && Math.abs(s.y - d.y) <= tolerancePx);
    assert.ok(idx >= 0, `${label}: "${d.text}" ${d.align} at ${d.x.toFixed(2)},${d.y.toFixed(2)} has a strip label within ${tolerancePx}px`);
    remaining.splice(idx, 1);
  }
}

function withFootprintSettings(fn) {
  const prev = { ...settings };
  try {
    settings.chartType = "footprint";
    settings.cellNumbers = true;
    return fn();
  } finally {
    Object.assign(settings, prev);
  }
}

test("#546 strip path matches the direct path text, colour, alignment and position within 1 px", () => {
  withFootprintSettings(() => {
    for (const dpr of [1, 1.5, 2]) {
      for (const [mode, colWidth] of [["bidask", 96], ["bidask", 64], ["delta", 96], ["volume", 64]]) {
        for (const showNotional of [false, true]) {
          const series = makeSeries({ bars: 20, cellsPerBar: 48 });
          const view = makeView({ colWidth, offsetX: -0.37 + dpr / 7, priceTop: 60_300.37 + dpr });
          const range = visibleRange(view, series);

          const direct = makeMainCtx(dpr);
          drawCells(makeHost(direct.ctx, { mode, showNotional }), view, series, range);
          assert.ok(direct.fillTextCalls.length > 0);

          const { factory } = makeStripFactory();
          const strip = new FootprintTextStripCache({ createCanvas: factory });
          strip.beginFrame();
          const cached = makeMainCtx(dpr);
          drawCells(makeHost(cached.ctx, { strip, mode, showNotional }), view, series, range);
          assert.equal(cached.fillTextCalls.length, 0, "no direct fillText when every bar has a strip");
          assertSameText(directScreenOps(direct.fillTextCalls), stripScreenOps(cached.drawImageCalls), `${mode}/${colWidth}/dpr${dpr}/notional=${showNotional}`);
          // Strip glyphs are rasterised at device size with the direct path's font family.
          const fonts = new Set(cached.drawImageCalls.flatMap((c) => c.image.ops.map((op) => op.font)));
          assert.deepEqual([...fonts], [`${Math.min(12, 14 - 2) * dpr}px ui-monospace, Menlo, monospace`]);
        }
      }
    }
  });
});

test("#546 horizontal pan: fillText per frame drops to the bar order, drawImage = one per bar", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 120, cellsPerBar: 40 });
    const frames = 30;
    const run = (useStrip) => {
      const view = makeView({ colWidth: 96, offsetX: -0.5 });
      const { factory } = makeStripFactory();
      const strip = useStrip ? new FootprintTextStripCache({ createCanvas: factory }) : null;
      const host = makeHost(null, { strip });
      const perFrame = [];
      for (let f = 0; f < frames; f++) {
        const main = makeMainCtx(1);
        host.ctx = main.ctx;
        strip?.beginFrame();
        const before = strip?.stats().stripFillText ?? 0;
        drawCells(host, view, series, visibleRange(view, series));
        const stripFills = (strip?.stats().stripFillText ?? 0) - before;
        perFrame.push({ fillText: main.fillTextCalls.length + stripFills, drawImage: main.drawImageCalls.length, bars: visibleRange(view, series)[1] - visibleRange(view, series)[0] });
        view.panX(-7.3);
      }
      return { perFrame, stats: strip?.stats() ?? null };
    };
    const before = run(false);
    const after = run(true);
    const steady = (rows) => rows.slice(1);
    const maxOld = Math.max(...steady(before.perFrame).map((r) => r.fillText));
    const meanNew = steady(after.perFrame).reduce((s, r) => s + r.fillText, 0) / (frames - 1);
    const maxBars = Math.max(...after.perFrame.map((r) => r.bars));
    // Direct path: every visible cell label every frame.
    assert.ok(maxOld > 500, `direct path fillText/frame ${maxOld}`);
    // Strip path: only bars entering the view are rasterised; average per frame is in the order of the bar count.
    assert.ok(meanNew <= maxBars * 2, `strip path mean fillText/frame ${meanNew.toFixed(1)} vs bars ${maxBars}`);
    for (const row of after.perFrame) assert.ok(row.drawImage <= row.bars, `drawImage ${row.drawImage} <= bars ${row.bars}`);
    assert.equal(after.stats.builds, after.stats.entries + after.stats.evictions, "each visible bar built once");
    console.log(`#546 pan fillText/frame: direct max=${maxOld} mean=${(steady(before.perFrame).reduce((s, r) => s + r.fillText, 0) / (frames - 1)).toFixed(1)} | strip mean=${meanNew.toFixed(1)} max=${Math.max(...steady(after.perFrame).map((r) => r.fillText))} | drawImage/frame max=${Math.max(...after.perFrame.map((r) => r.drawImage))} | bars<=${maxBars}`);
  });
});

test("#546 vertical pan reuses strips inside the covered band; vertical zoom rebuilds", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 10, cellsPerBar: 120 });
    const view = makeView({ colWidth: 96 });
    const { factory } = makeStripFactory();
    const strip = new FootprintTextStripCache({ createCanvas: factory });
    const host = makeHost(null, { strip });
    const frame = () => {
      const main = makeMainCtx(1);
      host.ctx = main.ctx;
      strip.beginFrame();
      drawCells(host, view, series, visibleRange(view, series));
      return main;
    };
    frame();
    const built = strip.stats().builds;
    assert.ok(built > 0);
    view.panY(20); // < 25% of the plot height
    const reused = frame();
    assert.equal(strip.stats().builds, built, "small vertical pan reuses every strip");
    assert.equal(reused.fillTextCalls.length, 0);
    view.panY(400); // beyond the covered band
    frame();
    assert.ok(strip.stats().builds > built, "large vertical pan rebuilds");

    const afterPan = strip.stats().builds;
    view.pricePerPx *= 1.0000001; // auto-scale drift well under half a device pixel
    frame();
    assert.equal(strip.stats().builds, afterPan, "sub-pixel row spacing drift reuses strips");
    view.pricePerPx *= 1.2; // vertical zoom
    frame();
    assert.ok(strip.stats().builds > afterPan, "vertical zoom rebuilds");
  });
});

test("#851 a row spacing that changes frame after frame draws directly instead of rebuilding strips", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 10, cellsPerBar: 120 });
    const view = makeView({ colWidth: 96 });
    const strip = new FootprintTextStripCache({ createCanvas: makeStripFactory().factory });
    const host = makeHost(null, { strip });
    const frame = () => {
      const before = strip.stats().builds;
      const main = makeMainCtx(1);
      host.ctx = main.ctx;
      strip.beginFrame();
      drawCells(host, view, series, visibleRange(view, series));
      return { builds: strip.stats().builds - before, direct: main.fillTextCalls, blits: main.drawImageCalls };
    };
    const strips = frame().builds;
    assert.ok(strips > 0);
    view.pricePerPx *= 1.03;
    assert.equal(frame().builds, strips, "a single change rebuilds, as before");
    for (let i = 0; i < 5; i++) {
      view.pricePerPx *= 1.03;
      const moving = frame();
      assert.equal(moving.builds, 0, `frame ${i}: nothing is built for one frame`);
      assert.ok(moving.direct.length > 0, `frame ${i}: the labels are drawn`);
      const plain = makeHost(null, {});
      const main = makeMainCtx(1);
      plain.ctx = main.ctx;
      drawCells(plain, view, series, visibleRange(view, series));
      assertSameText(directScreenOps(main.fillTextCalls), directScreenOps(moving.direct), `frame ${i}`);
    }
    const still = frame();
    assert.equal(still.builds, strips, "the first frame with the spacing at rest builds the strips again");
    assert.equal(still.direct.length, 0);
    assert.equal(frame().builds, 0);
  });
});

test("#546 live bar strip is rebuilt on every cell update, closed bars are reused", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 12, cellsPerBar: 30 });
    const view = makeView({ colWidth: 96, offsetX: 0 });
    const { factory } = makeStripFactory();
    const strip = new FootprintTextStripCache({ createCanvas: factory });
    const host = makeHost(null, { strip });
    const frame = () => {
      const main = makeMainCtx(1);
      host.ctx = main.ctx;
      strip.beginFrame();
      drawCells(host, view, series, [0, series.length]);
      return main;
    };
    frame();
    const built = strip.stats().builds;
    const live = series.at(series.length - 1);
    const firstCell = [...live.cells.values()].find((cell) => view.yOfPrice(cell.priceBin + STEP / 2) > view.area.top + 20);
    for (let update = 1; update <= 3; update++) {
      firstCell.buyVol += 1000 * update;
      live.cellRevision += 1;
      const main = frame();
      assert.equal(strip.stats().builds, built + update, `update ${update} rebuilds only the live bar`);
      const shown = stripScreenOps(main.drawImageCalls).map((op) => op.text);
      const direct = makeMainCtx(1);
      drawCells(makeHost(direct.ctx), view, series, [series.length - 1, series.length]);
      for (const call of direct.fillTextCalls) assert.ok(shown.includes(call.text), `live label "${call.text}" is current`);
    }
  });
});

test("#546 history bars without cellRevision use strips; a live trade rebuilds only that bar", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 12, cellsPerBar: 30, withRevision: false });
    for (let i = 0; i < series.length; i++) assert.equal(series.at(i).cellRevision, undefined, "history bar has no cellRevision");
    const view = makeView({ colWidth: 96, offsetX: 0 });
    const { factory } = makeStripFactory();
    const strip = new FootprintTextStripCache({ createCanvas: factory });
    const host = makeHost(null, { strip });
    const frame = () => {
      const main = makeMainCtx(1);
      host.ctx = main.ctx;
      strip.beginFrame();
      drawCells(host, view, series, [0, series.length]);
      return main;
    };
    const first = frame();
    assert.equal(first.fillTextCalls.length, 0, "history bars are drawn from strips");
    assert.ok(first.drawImageCalls.length > 0);
    assert.equal(strip.stats().fallbacks, 0, "no fallback for history bars");
    const built = strip.stats().builds;
    const again = frame();
    assert.equal(strip.stats().builds, built, "unchanged history bars are reused");
    assert.equal(again.fillTextCalls.length, 0);

    const live = series.at(series.length - 1);
    const cell = [...live.cells.values()].find((c) => view.yOfPrice(c.priceBin + STEP / 2) > view.area.top + 20);
    series.addTrade({ price: cell.priceBin, qty: 777, isBuy: true, time: live.startTime + 30_000 });
    assert.equal(series.at(series.length - 1), live, "trade lands in the live bar");
    assert.equal(live.cellRevision, 1, "series bumps the revision from undefined");
    const main = frame();
    assert.equal(strip.stats().builds, built + 1, "only the live bar is rebuilt");
    const shown = stripScreenOps(main.drawImageCalls).map((op) => op.text);
    const direct = makeMainCtx(1);
    drawCells(makeHost(direct.ctx), view, series, [series.length - 1, series.length]);
    for (const call of direct.fillTextCalls) assert.ok(shown.includes(call.text), `live label "${call.text}" is current`);
  });
});

test("#546 strip memory stays within the byte budget; bars that do not fit use the direct path", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 40, cellsPerBar: 60 });
    const view = makeView({ colWidth: 64, offsetX: 0 });
    const range = visibleRange(view, series);
    const direct = makeMainCtx(2);
    drawCells(makeHost(direct.ctx), view, series, range);

    const { factory } = makeStripFactory();
    const probe = new FootprintTextStripCache({ createCanvas: factory });
    probe.beginFrame();
    drawCells(makeHost(makeMainCtx(2).ctx, { strip: probe }), view, series, range);
    const full = probe.stats().bytes;
    const budget = Math.floor(full / 3);

    const strip = new FootprintTextStripCache({ createCanvas: makeStripFactory().factory, budgetBytes: budget });
    const host = makeHost(null, { strip });
    for (let f = 0; f < 6; f++) {
      const main = makeMainCtx(2);
      host.ctx = main.ctx;
      strip.beginFrame();
      drawCells(host, view, series, range);
      const stats = strip.stats();
      assert.ok(stats.bytes <= budget && stats.peakBytes <= budget, `frame ${f}: ${stats.bytes} <= ${budget}`);
      assert.ok(main.fillTextCalls.length > 0, "over-budget bars fall back to fillText");
      // Strip + direct output together is the full label set.
      assertSameText(directScreenOps(direct.fillTextCalls), [...stripScreenOps(main.drawImageCalls), ...directScreenOps(main.fillTextCalls)], `budget frame ${f}`);
      view.panX(-3);
      view.panX(3);
    }
    assert.ok(strip.stats().fallbacks > 0);

    // A budget change evicts down to the new limit.
    strip.setBudgetBytes(0);
    assert.equal(strip.stats().bytes, 0);
    assert.equal(strip.stats().entries, 0);
    assert.equal(new FootprintTextStripCache().stats().budgetBytes, FOOTPRINT_TEXT_STRIP_DEFAULT_BUDGET_BYTES);
  });
});

test("#546 log price axis keeps the direct path", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 8, cellsPerBar: 30 });
    const view = makeView({ colWidth: 96, offsetX: 0, scaleMode: "log" });
    const range = [0, series.length];
    const direct = makeMainCtx(1);
    drawCells(makeHost(direct.ctx), view, series, range);
    const { factory, created } = makeStripFactory();
    const strip = new FootprintTextStripCache({ createCanvas: factory });
    strip.beginFrame();
    const cached = makeMainCtx(1);
    drawCells(makeHost(cached.ctx, { strip }), view, series, range);
    assert.equal(created.length, 0);
    assert.equal(cached.drawImageCalls.length, 0);
    assert.deepEqual(cached.fillTextCalls.map((c) => [c.text, c.x, c.y]), direct.fillTextCalls.map((c) => [c.text, c.x, c.y]));
  });
});

test("#546 fillText telemetry counter counts direct and strip rasterisation", () => {
  withFootprintSettings(() => {
    configurePerformanceTelemetry({ enabled: true });
    resetPerformanceTelemetry();
    try {
      const series = makeSeries({ bars: 6, cellsPerBar: 20 });
      const view = makeView({ colWidth: 96, offsetX: 0 });
      const direct = makeMainCtx(1);
      drawCells(makeHost(direct.ctx), view, series, [0, series.length]);
      assert.equal(snapshotPerformanceTelemetry().counters["chart.annotation.footprint-text.fillText"], direct.fillTextCalls.length);
      resetPerformanceTelemetry();
      const strip = new FootprintTextStripCache({ createCanvas: makeStripFactory().factory });
      const host = makeHost(null, { strip });
      for (let f = 0; f < 3; f++) {
        host.ctx = makeMainCtx(1).ctx;
        strip.beginFrame();
        drawCells(host, view, series, [0, series.length]);
      }
      const counters = snapshotPerformanceTelemetry().counters;
      assert.equal(counters["chart.annotation.footprint-text.fillText"] ?? 0, 0);
      assert.equal(counters["chart.annotation.footprint-text.strip.fillText"], direct.fillTextCalls.length, "strips rasterise each label once");
      assert.equal(counters["chart.annotation.footprint-text.strip.build"], 6);
      assert.equal(counters["chart.annotation.footprint-text.strip.draw"], 18);
    } finally {
      resetPerformanceTelemetry();
      configurePerformanceTelemetry({ enabled: false });
    }
  });
});

test("#546 strips group fill style and alignment changes", () => {
  withFootprintSettings(() => {
    const series = makeSeries({ bars: 4, cellsPerBar: 60 });
    const view = makeView({ colWidth: 96, offsetX: 0, height: 900 });
    const strip = new FootprintTextStripCache({ createCanvas: makeStripFactory().factory });
    strip.beginFrame();
    drawCells(makeHost(makeMainCtx(1).ctx, { strip }), view, series, [0, series.length]);
    const stats = strip.stats();
    // Direct path assigns fillStyle + textAlign once per fillText.
    assert.ok(stats.stripStateChanges * 5 < stats.stripFillText * 2, `${stats.stripStateChanges} state changes for ${stats.stripFillText} labels`);
  });
});

test("#546 overlay strip cache is off by default; runtimes enable it for WebGL2 only", () => {
  const ctx = makeMainCtx(1).ctx;
  const overlay = new Overlay(ctx);
  assert.equal(overlay.isFootprintTextStripCacheEnabled(), false);
  assert.equal(overlay.getFootprintTextStripCacheStats(), null);
  assert.equal(overlay.setFootprintTextStripCacheEnabled(true, { createCanvas: makeStripFactory().factory }), true);
  assert.equal(overlay.isFootprintTextStripCacheEnabled(), true);
  assert.equal(overlay.getFootprintTextStripCacheStats().bytes, 0);
  assert.equal(overlay.setFootprintTextStripCacheEnabled(false), false);
  assert.equal(overlay.isFootprintTextStripCacheEnabled(), false);

  const main = readFileSync(new URL("../src/features/chart/ChartRuntime.ts", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../src/features/chart/worker/chartWorkerRuntime.ts", import.meta.url), "utf8");
  assert.match(main, /setFootprintTextStripCacheEnabled\(\s*\(this\.currentGpuSurface\?\.kind \?\? \(gl \? "webgl2" : "canvas2d"\)\) === "webgl2",?\s*\)/);
  assert.match(main, /setFootprintTextStripCacheEnabled\(nextSurface\.kind === "webgl2"\)/);
  assert.match(worker, /setFootprintTextStripCacheEnabled\(nextSurface\.kind === "webgl2"\)/);
});
