import test from "node:test";
import assert from "node:assert/strict";
import { View } from "../dist/core/engine/view.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { resolveChartDisplayOptions } from "../dist/core/model/chartDisplayOptions.js";
import { drawHud } from "../dist/core/render/overlay/hudRenderer.js";
import { settings } from "../dist/core/settings.js";

const FIFTEEN_MIN_MS = 15 * 60_000;

function makeBar(startTime, open, close = open + 1) {
  return {
    startTime,
    open,
    high: Math.max(open, close) + 2,
    low: Math.min(open, close) - 2,
    close,
    volume: 100,
    delta: close >= open ? 25 : -25,
    count: 10,
    cells: new Map(),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
  };
}

function makeCanvasCtx(width = 1200, height = 500) {
  const strokes = [];
  const texts = [];
  let currentPathPoints = [];
  return {
    canvas: { width, height },
    font: "",
    textAlign: "left",
    textBaseline: "top",
    fillStyle: "",
    strokeStyle: "",
    strokes,
    texts,
    clearRect() {},
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {
      currentPathPoints = [];
    },
    moveTo(x, y) {
      currentPathPoints.push({ op: "moveTo", x, y });
    },
    lineTo(x, y) {
      currentPathPoints.push({ op: "lineTo", x, y });
    },
    stroke() {
      strokes.push({ strokeStyle: this.strokeStyle, points: [...currentPathPoints] });
    },
    fillRect() {},
    strokeRect() {},
    roundRect() {},
    fill() {},
    fillText(text, x, y) {
      texts.push({ text: String(text), x, y, color: this.fillStyle });
    },
    measureText(text) {
      return { width: String(text).length * 7 };
    },
  };
}

function makeView(colWidth = 20) {
  const view = new View({ barSpacing: colWidth });
  view.area = { left: 0, top: 0, width: 1000, height: 400 };
  view.offsetX = 40;
  return view;
}


test("hudHoverOnly hides the latest-bar and linked-ghost legend until the pointer is over the chart", () => {
  const series = new FootprintSeries({ intervalMs: FIFTEEN_MIN_MS, priceStep: 1 });
  const first = Date.UTC(2026, 0, 5);
  series.loadBars([makeBar(first, 100), makeBar(first + FIFTEEN_MIN_MS, 110)]);
  const view = makeView();
  const range = [0, series.length];
  const draw = (crosshair, syncTime = null) => {
    const ctx = makeCanvasCtx();
    let hudText = "unset";
    drawHud(ctx, view, series, crosshair, range, {
      showNotional: false,
      displayOptions: resolveChartDisplayOptions(),
      getSyncCrosshairTime: () => syncTime,
      onHudText: (text) => { hudText = text; },
    });
    return { texts: ctx.texts.map((entry) => entry.text).join(" "), hudText };
  };
  const away = { x: 0, y: 0, visible: false };
  const over = { x: view.xOfIndex(0) + view.colWidth / 2, y: 100, visible: true };
  try {
    settings.hudHoverOnly = false;
    assert.match(draw(away).texts, /O 110/, "default: latest bar legend without hover");

    settings.hudHoverOnly = true;
    const hidden = draw(away);
    assert.equal(hidden.texts, "");
    assert.equal(hidden.hudText, null);
    assert.equal(draw(away, first).texts, "", "a linked chart's ghost crosshair does not bring it back");
    assert.match(draw(over).texts, /O 100/, "hovering shows the hovered bar");
  } finally {
    settings.hudHoverOnly = false;
  }
});
