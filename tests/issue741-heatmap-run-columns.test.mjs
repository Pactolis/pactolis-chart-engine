import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartHeatmapGpuCoordinator } from "../dist/features/chart/ChartHeatmapGpuCoordinator.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";

// CE #741: bars narrower than 1 CSS px share device pixels. The run path must draw the
// largest value of each price bucket there, once, on a linear and on a log axis.

const INTERVAL_MS = 15 * 60_000;
const BASE_TIME = Date.UTC(2026, 0, 1);
const STEP = 25;
const BASE_PRICE = 57_500;
const LEVELS = 24;
const timeOfIndex = (i) => BASE_TIME + i * INTERVAL_MS;

/** `sizes[bar][level]`, 0 for an absent bucket. */
function makeOverlay(sizes) {
  let nowMs = timeOfIndex(sizes.length) - 1;
  const overlay = new OrderbookHeatmapOverlay({
    getMarket: () => "BINANCE_FUTURES:btcusdt",
    now: () => nowMs,
    fetch: () => new Promise(() => {}),
    invalidate() {},
  });
  overlay.ingestWorkerHeatmapChunk({
    resolution: "15m",
    bucketStep: STEP,
    bars: sizes.map((levels, i) => ({
      t: timeOfIndex(i),
      cells: levels.flatMap((size, j) => {
        const price = BASE_PRICE + j * STEP;
        return size > 0 ? [[price, size * (price + STEP / 2), 0]] : [];
      }),
    })),
  });
  return { overlay, advance: (ms) => { nowMs += ms; } };
}

function makeView({ colWidth, offsetX = 0, pixelRatio = 1, log = false, plotHeight = 480 }) {
  const view = new View();
  view.area = { left: 0, top: 0, width: 300, height: plotHeight, pixelRatio };
  view.pixelRatio = pixelRatio;
  view.priceTop = BASE_PRICE + LEVELS * STEP;
  view.pricePerPx = (LEVELS * STEP) / plotHeight;
  if (log) view.setScaleMode("log");
  view.colWidth = colWidth;
  view.offsetX = offsetX;
  return view;
}

function prepare(sizes, options, reserve = () => ({ release() {} })) {
  const { overlay } = makeOverlay(sizes);
  const view = makeView(options);
  const series = { length: sizes.length, config: { intervalMs: INTERVAL_MS, priceStep: STEP }, timeOfIndex };
  const frame = overlay.prepareGpuCells(view, series, [0, sizes.length - 1], reserve, false, view.pixelRatio);
  overlay.dispose();
  return { frame, view };
}

/** Deterministic sizes with gaps, so columns are built from sparse bars too. */
function randomSizes(bars, seed) {
  let state = seed;
  const next = () => (state = (state * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
  return Array.from({ length: bars }, () =>
    Array.from({ length: LEVELS }, () => (next() < 0.3 ? 0 : 10 + Math.floor(next() * 480))));
}

// A suite of its own: the test runner loads every file into one process, so the settings source is put back.
describe("#741 heatmap run columns", () => {
  let previousSource = null;

  before(() => {
    try {
      previousSource = orderbookHeatmapSettingsSource();
    } catch { /* none configured */ }
    configureOrderbookHeatmapSettingsSource({
      settingsFor: () => ({
        mode: "single", unit: "btc", bucketStep: STEP, opacity: 0.85, scaleMode: "fixed",
        fixedCeiling: { usd: 1, btc: 500 }, single: { usd: 1, btc: 5 }, aggregated: { usd: 1, btc: 5 },
      }),
      onChange: () => () => {},
    });
  });

  after(() => {
    if (previousSource) configureOrderbookHeatmapSettingsSource(previousSource);
  });

  test("#741: three bars on one pixel draw the largest size in every order", () => {
    for (const order of [[10, 500, 20], [10, 20, 500], [500, 10, 20], [500, 20, 10], [20, 10, 500], [20, 500, 10]]) {
      const sizes = order.map((size) => Array.from({ length: LEVELS }, (_, j) => (j === 5 ? size : 0)));
      const { frame } = prepare(sizes, { colWidth: 0.25, offsetX: -0.1 });
      assert.equal(frame.main.length, 1, String(order));
      assert.ok(Math.abs(frame.main[0].value - 500) < 1e-6, String(order));
    }
  });

  for (const log of [false, true]) {
    test(`#741: every device pixel shows the largest covering bar once (${log ? "log" : "linear"} axis)`, () => {
      for (const pixelRatio of [1, 1.25, 2, 3]) {
        for (const colWidth of [0.97, 0.7, 0.43, 0.11, 0.05]) {
          for (const bars of [1, 60]) {
            const label = `dpr ${pixelRatio} width ${colWidth} bars ${bars}`;
            const sizes = randomSizes(bars, 7 + bars);
            const { frame, view } = prepare(sizes, { colWidth, offsetX: 3.137, pixelRatio, log });
            const lastPixel = Math.ceil((3.137 + bars * colWidth + 2) * pixelRatio);
            for (let level = 0; level < LEVELS; level++) {
              const price = BASE_PRICE + (level + 0.5) * STEP;
              const y = view.yOfPrice(price);
              for (let pixel = 0; pixel < lastPixel; pixel++) {
                const x = (pixel + 0.5) / pixelRatio;
                let expected = 0;
                for (let bar = 0; bar < bars; bar++) {
                  const left = view.xOfIndex(bar);
                  if (left <= x && x < left + 1) expected = Math.max(expected, sizes[bar][level]);
                }
                const drawn = frame.main.filter((r) => r.x <= x && x < r.x + r.width && r.yTop <= y && y < r.yTop + r.height);
                assert.equal(drawn.length, expected > 0 ? 1 : 0, `${label} level ${level} pixel ${pixel}`);
                if (expected > 0) assert.ok(Math.abs(drawn[0].value - expected) < 1e-6, `${label} level ${level} pixel ${pixel}`);
              }
            }
          }
        }
      }
    });
  }

  test("#741: buckets and bars that are both below 1 px still reduce to the largest value", () => {
    const sizes = Array.from({ length: 12 }, (_, bar) =>
      Array.from({ length: LEVELS }, (_, level) => (bar === 4 && level === 9 ? 500 : 20)));
    const { frame, view } = prepare(sizes, { colWidth: 0.2, plotHeight: 12 });
    const x = Math.ceil(view.xOfIndex(4) - 0.5) + 0.5;
    const y = Math.ceil(view.yOfPrice(BASE_PRICE + 10 * STEP) - 0.5) + 0.5;
    const drawn = frame.main.filter((r) => r.x <= x && x < r.x + r.width && r.yTop <= y && y < r.yTop + r.height);
    assert.equal(drawn.length, 1);
    assert.ok(Math.abs(drawn[0].value - 500) < 1e-6);
  });

  test("#741: bars of 1 px and wider keep one rectangle per cell", () => {
    const sizes = randomSizes(40, 3);
    for (const colWidth of [1, 3.6]) {
      const { frame, view } = prepare(sizes, { colWidth, offsetX: 0.3 });
      const present = sizes.flatMap((levels, bar) => levels.flatMap((size) => (size > 0 ? [{ x: view.xOfIndex(bar), size }] : [])));
      assert.equal(frame.main.length, present.length);
      assert.equal(frame.pixelAlignedColumns, undefined);
      for (const [i, rect] of frame.main.entries()) {
        assert.equal(rect.x, present[i].x);
        assert.equal(rect.width, colWidth);
        assert.ok(Math.abs(rect.value - present[i].size) < 1e-6);
      }
    }
  });

  test("#741: the lease covers the columns when they outnumber the cells", () => {
    const sizes = randomSizes(200, 11).map((levels) => levels.map((size) => size || 15));
    const held = new Set();
    const reserve = (bytes) => {
      const lease = { bytes, release: () => held.delete(lease) };
      held.add(lease);
      return lease;
    };
    const { frame } = prepare(sizes, { colWidth: 0.9, pixelRatio: 2 }, reserve);
    assert.ok(frame.main.length > 200 * LEVELS);
    assert.equal(held.size, 1);
    const cellBytes = [...held][0].bytes / frame.main.length;
    assert.ok(cellBytes >= 284, `lease per rectangle ${cellBytes}`);
    frame.preparedLease.release();
    assert.equal(held.size, 0);

    let calls = 0;
    const refused = prepare(sizes, { colWidth: 0.9, pixelRatio: 2 }, (bytes) => (++calls === 1 ? reserve(bytes) : null));
    assert.equal(refused.frame, null);
    assert.equal(held.size, 0, "a refused second reservation leaks nothing");
  });

  test("#741: a still chart is prepared again after a fractional shift, a whole-pixel shift is reused", async () => {
    const sizes = randomSizes(900, 5);
    const { overlay, advance } = makeOverlay(sizes);
    const series = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 1 });
    series.loadBars(sizes.map((_, i) => ({
      startTime: timeOfIndex(i), open: 57_600, high: 57_700, low: 57_500, close: 57_650,
      volume: 1, delta: 0, count: 1, cells: new Map(), hasRef: true,
    })));
    const gl = new Proxy({
      canvas: {}, drawingBufferWidth: 300, drawingBufferHeight: 480,
      getParameter: () => 4096, getShaderParameter: () => true, getProgramParameter: () => true,
      getShaderInfoLog: () => "", getProgramInfoLog: () => "", getAttribLocation: () => 0,
    }, { get: (target, key) => (key in target ? target[key] : /^[A-Z0-9_]+$/.test(String(key)) ? 0 : () => ({})) });
    const coordinator = new ChartHeatmapGpuCoordinator({
      backendKind: "webgl2",
      orderbookHeatmap: overlay,
      renderCoordinator: { getAnnotationLayerOrder: () => ["orderbook-heatmap"] },
      // A fixed range keeps the exact cache key while the view shifts.
      renderer: { visibleRange: () => [0, 600] },
      invalidateSession() {},
    });
    try {
      coordinator.setHeatmapStorage("runs");
      coordinator.setResidentHeatmapEnabled(true, true);
      coordinator.setGl(gl);
      await coordinator.whenHeatmapGpuRendererReady();
      const view = makeView({ colWidth: 0.5, log: true });
      const prepares = () => {
        const before = overlay.getGpuPrepareStats().fullPrepares;
        coordinator.beginFrameAttempt();
        coordinator.renderHeatmapGpuCells(coordinator.prepareHeatmapGpuCells(view, series), view, series);
        return overlay.getGpuPrepareStats().fullPrepares - before;
      };
      assert.equal(prepares(), 1);
      advance(1_000);
      assert.equal(prepares(), 0, "nothing moved");
      view.offsetX = -3;
      assert.equal(prepares(), 0, "whole pixels");
      advance(1_000);
      view.offsetX = -3.4;
      assert.equal(prepares(), 1, "fraction of a pixel");
      advance(1_000);
      assert.equal(prepares(), 0, "the new frame is exact");
    } finally {
      coordinator.dispose();
      overlay.dispose();
    }
  });
});
