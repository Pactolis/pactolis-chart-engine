import test from "node:test";
import assert from "node:assert/strict";
import {
  AnnotationPassCache,
  annotationPass,
} from "../dist/core/render/overlay/annotationPassCache.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { Overlay } from "../dist/core/render/overlay.js";
import { DEFAULT_VOLUME_PROFILE_SETTINGS } from "../dist/core/analysis/volumeProfile.js";

function makeOverlayMockDocument(dpr = 1, width = 900, height = 520) {
  const makeCtx = (w, h, initialTransform) => {
    const calls = [];
    const stack = [];
    let transform = { ...(initialTransform ?? { a: dpr, b: 0, c: 0, d: dpr, e: 0, f: 0 }) };
    const canvas = {
      width: w,
      height: h,
      ownerDocument: null,
    };
    const ctx = {
      canvas,
      calls,
      fillStyle: "#000",
      strokeStyle: "#000",
      font: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      lineWidth: 1,
      globalAlpha: 1,
      save() {
        stack.push({
          fillStyle: this.fillStyle,
          strokeStyle: this.strokeStyle,
          font: this.font,
          textAlign: this.textAlign,
          textBaseline: this.textBaseline,
          lineWidth: this.lineWidth,
          globalAlpha: this.globalAlpha,
          transform: { ...transform },
        });
      },
      restore() {
        const prev = stack.pop();
        if (prev) {
          Object.assign(this, prev);
          transform = prev.transform;
        }
      },
      getTransform() {
        return { ...transform };
      },
      setTransform(a, b, c, d, e, f) {
        transform = { a, b, c, d, e, f };
        calls.push({ op: "setTransform", a, b, c, d, e, f });
      },
      clearRect(x, y, rw, rh) {
        calls.push({ op: "clearRect", x, y, w: rw, h: rh });
      },
      fillRect(x, y, rw, rh) {
        calls.push({ op: "fillRect", x, y, w: rw, h: rh, fillStyle: this.fillStyle });
      },
      strokeRect(x, y, rw, rh) {
        calls.push({ op: "strokeRect", x, y, w: rw, h: rh });
      },
      beginPath() {
        calls.push({ op: "beginPath" });
      },
      rect(x, y, rw, rh) {
        calls.push({ op: "rect", x, y, w: rw, h: rh });
      },
      clip() {
        calls.push({ op: "clip" });
      },
      moveTo(x, y) {
        calls.push({ op: "moveTo", x, y });
      },
      lineTo(x, y) {
        calls.push({ op: "lineTo", x, y });
      },
      roundRect() {},
      fill() {},
      stroke() {
        calls.push({ op: "stroke", strokeStyle: this.strokeStyle });
      },
      setLineDash() {},
      fillText(text, x, y) {
        calls.push({ op: "fillText", text: String(text), x, y });
      },
      measureText(text) {
        return { width: String(text).length * 7 };
      },
      drawImage(image, ...args) {
        calls.push({ op: "drawImage", image, args });
      },
    };
    canvas.getContext = (kind) => (kind === "2d" ? ctx : null);
    canvas.recordedCtx = ctx;
    return ctx;
  };
  const doc = {
    createElement(tag) {
      assert.equal(tag, "canvas");
      const offCtx = makeCtx(0, 0, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
      offCtx.canvas.ownerDocument = doc;
      return offCtx.canvas;
    },
  };
  const mainCtx = makeCtx(width, height, { a: dpr, b: 0, c: 0, d: dpr, e: 0, f: 0 });
  mainCtx.canvas.ownerDocument = doc;
  return { mainCtx };
}

function makeOverlaySeries(count = 20) {
  const baseTime = Date.UTC(2026, 5, 23, 8, 0);
  const series = new FootprintSeries({ intervalMs: 60_000, priceStep: 1, pricePrecision: 1 });
  series.loadBars(
    Array.from({ length: count }, (_, index) => {
      const startTime = baseTime + index * 60_000;
      const basePrice = 62_100 + index * 2;
      return {
        startTime,
        open: basePrice,
        high: basePrice + 10,
        low: basePrice - 5,
        close: basePrice + 4,
        volume: 100 + index,
        delta: 12,
        count: 10,
        liquidationBuyVol: 0,
        liquidationSellVol: 0,
        cells: new Map([
          [
            basePrice,
            {
              priceBin: basePrice,
              buyVol: 60,
              sellVol: 40,
              count: 10,
              buyCount: 6,
              sellCount: 4,
              liquidationBuyVol: 0,
              liquidationSellVol: 0,
            },
          ],
        ]),
        hasRef: true,
        completeness: "complete",
        sources: ["history"],
        updatedAt: startTime,
      };
    }),
  );
  return { series };
}

function makeOverlayView(dpr = 1) {
  const view = new View();
  view.pixelRatio = dpr;
  view.area = { left: 0, top: 0, width: 838, height: 500 };
  view.priceAxisW = view.chartLayoutOptions.priceAxisWidth;
  view.colWidth = 20;
  view.scrollToIndex(19, 2);
  view.fitPriceRange(62_080, 62_220);
  return view;
}

test("the 16 MiB retained cap leaves room for the axis pass", () => {
  const cache = new AnnotationPassCache();
  // 1800 * 1040 * 4 = 7,488,000 bytes (~7.14 MiB). Two layers + axis reserve stays bounded to 16 MiB.
  const { mainCtx } = makeOverlayMockDocument(2, 1800, 1040);
  cache.begin(ChartChange.All, "dpr2");
  assert.equal(cache.render(mainCtx, annotationPass("closed-footprint-text"), "", ChartChange.All, () => {}, () => {}), "miss");
  assert.equal(cache.render(mainCtx, annotationPass("strategy-levels"), "", ChartChange.All, () => {}, () => {}), false);
  assert.equal(cache.render(mainCtx, annotationPass("axis"), "", ChartChange.All, () => {}, () => {}), "miss");
});

test("Overlay.renderAnnotations preserves WebGPU native text skip guard on DataTail frames", () => {
  const { mainCtx } = makeOverlayMockDocument(1, 900, 520);
  const { series } = makeOverlaySeries();
  const view = makeOverlayView(1);
  const crosshair = { x: 0, y: 0, visible: false };
  const overlay = new Overlay(
    mainCtx,
    undefined,
    () => ({ ...DEFAULT_VOLUME_PROFILE_SETTINGS, enabled: false }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => true, // shouldSkipFootprintText
  );
  const layers = ["footprint-text", "axis"];

  overlay.renderAnnotations(view, series, crosshair, [0, 20], layers, ChartChange.All);
  const callsStart = mainCtx.calls.length;
  overlay.renderAnnotations(view, series, crosshair, [0, 20], layers, ChartChange.DataTail);
  // Footprint cell volumes ("60", "40") must NOT be drawn when shouldSkipFootprintText() === true
  const drawnTexts = mainCtx.calls.slice(callsStart).filter((c) => c.op === "fillText").map((c) => c.text);
  assert.equal(drawnTexts.includes("60"), false);
  assert.equal(drawnTexts.includes("40"), false);
});

test("CE#735: a live close moves the last-price line across the whole plot", () => {
  const { mainCtx } = makeOverlayMockDocument(1, 900, 520);
  const { series } = makeOverlaySeries();
  const view = makeOverlayView(1);
  const crosshair = { x: 0, y: 0, visible: false };
  const overlay = new Overlay(
    mainCtx,
    undefined,
    () => ({ ...DEFAULT_VOLUME_PROFILE_SETTINGS, enabled: false }),
  );
  const layers = ["last-price", "axis"];
  overlay.renderAnnotations(view, series, crosshair, [0, 20], layers, ChartChange.All);

  const last = series.at(series.length - 1);
  const close = last.close + 5;
  series.upsertBar({ ...last, close, high: close });
  const start = mainCtx.calls.length;
  overlay.renderAnnotations(view, series, crosshair, [0, 20], layers, ChartChange.DataTail);
  const calls = mainCtx.calls.slice(start);

  assert.deepEqual(calls.find((c) => c.op === "clearRect"), { op: "clearRect", x: 0, y: 0, w: 900, h: 520 });
  assert.equal(calls.some((c) => c.op === "clip"), false, "nothing outside the last bar may be cut off");
  const y = view.yOfPrice(close);
  assert.ok(calls.some((c) => c.op === "moveTo" && c.x === view.area.left && c.y === y));
  assert.ok(calls.some((c) => c.op === "lineTo" && c.x === view.area.left + view.area.width && c.y === y));
});
