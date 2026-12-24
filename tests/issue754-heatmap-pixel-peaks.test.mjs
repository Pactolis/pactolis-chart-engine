import test from "node:test";
import assert from "node:assert/strict";
import { HeatmapPixelPeaks } from "../dist/features/orderbook/heatmapPixelPeaks.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { View } from "../dist/core/engine/view.js";
import { OrderbookHeatmapOverlay } from "../dist/features/orderbook/heatmapOverlay.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";

test("#754: every device pixel gets the largest value covering it, whatever the overlap", () => {
  let seed = 754;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const [width, top, bottom] = [60, 3, 40];
  const peaks = new HeatmapPixelPeaks();
  for (let round = 0; round < 200; round++) {
    const columns = 1 + Math.floor(rand() * 4);
    const expected = new Map();
    const actual = new Map();
    peaks.begin(top, bottom, columns, (px, start, end, value) => {
      for (let py = start; py < end; py++) {
        assert.ok(!actual.has(`${px}/${py}`), "a pixel is emitted once");
        actual.set(`${px}/${py}`, value);
      }
    });
    for (let px = Math.floor(rand() * 5); px < width; px += Math.floor(rand() * (columns + 2))) {
      const end = px + 1 + Math.floor(rand() * columns);
      for (let cell = 0; cell < 3; cell++) {
        const start = Math.floor(rand() * 45) - 2;
        const stop = start + Math.floor(rand() * 9);
        const value = cell === 0 ? 0 : Math.floor(rand() * 5);
        peaks.add(px, end, start, stop, value);
        for (let x = px; x < end; x++) {
          for (let y = Math.max(top, start); y < Math.min(bottom, stop); y++) {
            expected.set(`${x}/${y}`, Math.max(expected.get(`${x}/${y}`) ?? 0, value));
          }
        }
      }
      if (rand() < 0.05) px += 1;
    }
    peaks.finish();
    assert.deepEqual([...actual].sort(), [...expected].sort());
  }
});

const MINUTE = 60_000;
const BARS = 200;

function makeCanvas(width, height) {
  let image = null;
  const canvas = { width, height, getContext: () => ctx };
  const ctx = {
    canvas, fillStyle: "",
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, setTransform() {}, clearRect() {}, drawImage() {},
    fillRect() { assert.fail("the raster writes pixels"); },
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData(data, _x, _y, left = 0, top = 0, w = data.width, h = data.height) {
      image ??= new Uint8ClampedArray(data.data.length);
      for (let y = top; y < top + h; y++) {
        const from = (y * data.width + left) * 4;
        image.set(data.data.subarray(from, from + w * 4), from);
      }
    },
  };
  return { canvas, ctx, pixels: () => image.slice() };
}

test("#754: a live update keeps the walls of the bars that share the newest pixel", async () => {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch {}
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "single", unit: "usd", bucketStep: 25, opacity: 0.85, scaleMode: "fixed",
      fixedCeiling: { usd: 1_000_000, btc: 10 }, single: { usd: 1_000, btc: 1 }, aggregated: { usd: 1_000, btc: 1 },
    }),
    onChange: () => () => {},
  });
  const series = new FootprintSeries({ intervalMs: MINUTE, priceStep: 25 });
  series.loadBars(Array.from({ length: BARS }, (_, i) => ({
    startTime: i * MINUTE, open: 50_000, high: 50_100, low: 49_900, close: 50_000,
    volume: 1, delta: 0, count: 1, cells: new Map(), hasRef: true,
  })));
  const view = new View();
  view.area = { left: 0, top: 0, width: 80, height: 40 };
  view.pixelRatio = 1;
  view.setScaleMode("log");
  view.fitPriceRange(49_900, 50_100, 0);
  view.colWidth = 0.1;
  view.offsetX = 0;
  // The wall stands five bars before the live bar: 0.5 px away, in the same pixel.
  const book = (live) => Array.from({ length: BARS }, (_, i) => ({
    t: i * MINUTE, cells: [[50_000, i === BARS - 6 ? 900_000 : i === BARS - 1 ? live : 2_000, 0]],
  }));
  const paint = async (patch) => {
    const off = makeCanvas(80, 40);
    const main = makeCanvas(80, 40);
    main.canvas.ownerDocument = { createElement: () => off.canvas };
    let now = BARS * MINUTE - 1;
    let bars = book(patch ? 2_000 : 5_000);
    const overlay = new OrderbookHeatmapOverlay({
      fetch: async (req) => ({ schemaVersion: 1, generatedAt: now, base: "BTC", source: req.source,
        resolution: req.resolution, bucketStep: req.bucketStep, from: req.from, to: req.to, bars }),
      invalidate() {}, getMarket: () => "BINANCE_FUTURES:btcusdt", now: () => now,
    });
    try {
      const draw = () => overlay.draw(main.ctx, view, series, [0, BARS - 1]);
      draw();
      await new Promise((resolve) => setTimeout(resolve, 5));
      draw();
      if (patch) {
        bars = book(5_000);
        now += 21_000; // Past the live chunk refresh.
        draw();
        await new Promise((resolve) => setTimeout(resolve, 5));
        draw();
      }
      return { pixels: off.pixels(), patches: overlay.getRasterDiagnostics().tailPatches };
    } finally {
      overlay.dispose();
    }
  };
  try {
    const full = await paint(false);
    const patched = await paint(true);
    assert.ok(patched.patches >= 1, "the live update takes the tail patch");
    assert.deepEqual(patched.pixels, full.pixels);
  } finally {
    if (previous) configureOrderbookHeatmapSettingsSource(previous);
  }
});
