import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { drawingLabelPillBg, uiColor } from "../dist/core/ui/seriesPalette.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const BAR = 60_000;
const T0 = 1_700_000_000_000;

function makeView(width = 800, height = 600, colWidth = 8) {
  return {
    area: { left: 0, top: 0, width, height },
    colWidth,
    xOfIndex(index) { return index * colWidth; },
    indexOfX(x) { return x / colWidth; },
    yOfPrice(price) { return height - price; },
  };
}

function makeTimeCtx(extra = {}) {
  return {
    indexForTime(time) { return (time - T0) / BAR; },
    timeForIndex(index) { return T0 + index * BAR; },
    ...extra,
  };
}

function recordCtx() {
  const texts = [];
  const fillRects = [];
  const strokeRects = [];
  const state = {
    fillStyle: "#ffffff",
    strokeStyle: "#ffffff",
    lineWidth: 1,
    globalAlpha: 1,
    font: "10px monospace",
    textAlign: "left",
    textBaseline: "alphabetic",
  };
  const stack = [];
  const ctx = new Proxy(state, {
    get(target, key) {
      if (key === "save") return () => { stack.push({ ...target }); };
      if (key === "restore") return () => {
        const prev = stack.pop();
        if (prev) Object.assign(target, prev);
      };
      if (key === "fillText") return (text, x, y) => {
        texts.push({ text, x, y, fillStyle: target.fillStyle, font: target.font });
      };
      if (key === "fillRect") return (x, y, w, h) => {
        fillRects.push({ x, y, w, h, fillStyle: target.fillStyle, globalAlpha: target.globalAlpha });
      };
      if (key === "strokeRect") return (x, y, w, h) => {
        strokeRects.push({ x, y, w, h, strokeStyle: target.strokeStyle });
      };
      if (key in target) return target[key];
      return () => undefined;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
  return { ctx, texts, fillRects, strokeRects };
}

function makeDrawing(type, points, extra = {}) {
  return {
    schemaVersion: 2,
    id: extra.id ?? type,
    type,
    points,
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
    ...extra,
  };
}

function atPrices(prices, startBar = 10, stepBars = 10) {
  return prices.map((price, index) => ({ time: T0 + (startBar + index * stepBars) * BAR, price }));
}

function renderOne(drawing, view = makeView()) {
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace([drawing]);
  const rec = recordCtx();
  manager.render(rec.ctx, view, makeTimeCtx(), undefined, undefined, MARKET);
  return rec;
}

test("pattern warning badge: harmonic valid draws no badge, broken draws clamped warn badge", async () => {
  const extended = await loadExtendedDrawingTools();
  // Valid Bat pattern
  const validBat = makeDrawing("harmonic-xabcd", atPrices([100, 200, 155.9, 183.9, 111.4]));
  assert.equal(extended.patternValidation(validBat).warnings.length, 0);
  const validRec = renderOne(validBat);
  assert.equal(validRec.texts.some((t) => t.text.startsWith("!")), false);
  assert.equal(validRec.strokeRects.some((r) => r.strokeStyle === uiColor.warn), false);

  // Broken/unmatched harmonic with B past X placed near the right viewport edge
  const broken = makeDrawing("harmonic-xabcd", atPrices([100, 200, 47.1, 180, 121.4], 55, 10));
  const validation = extended.patternValidation(broken);
  assert.ok(validation.warnings.length > 0);
  const expectedBadge = `! ${validation.warnings.length}`;
  const view = makeView(800, 600, 8);
  const brokenRec = renderOne(broken, view);
  const badgeText = brokenRec.texts.find((t) => t.text === expectedBadge);
  assert.ok(badgeText, `expected badge "${expectedBadge}"`);
  assert.equal(badgeText.fillStyle, uiColor.warn);

  const badgeStroke = brokenRec.strokeRects.find((r) => r.strokeStyle === uiColor.warn);
  assert.ok(badgeStroke, "expected warn-colored badge border");
  assert.ok(badgeStroke.x >= view.area.left && badgeStroke.x + badgeStroke.w <= view.area.left + view.area.width);
  assert.ok(badgeStroke.y >= view.area.top && badgeStroke.y + badgeStroke.h <= view.area.top + view.area.height);

  const badgeFill = brokenRec.fillRects.find(
    (r) => r.x === badgeStroke.x && r.y === badgeStroke.y && r.w === badgeStroke.w && r.h === badgeStroke.h,
  );
  assert.ok(badgeFill, "expected badge pill background");
  assert.equal(badgeFill.fillStyle, drawingLabelPillBg);
});

test("pattern warning badge: PO3 valid draws no badge, invalid manipulation draws badge", async () => {
  await loadExtendedDrawingTools();
  const validPo3 = makeDrawing("power-of-three", atPrices([100, 120, 90, 150]));
  const validRec = renderOne(validPo3);
  assert.equal(validRec.texts.some((t) => t.text.startsWith("!")), false);
  assert.equal(validRec.strokeRects.some((r) => r.strokeStyle === uiColor.warn), false);

  const invalidPo3 = makeDrawing("power-of-three", atPrices([100, 120, 110, 150]));
  const invalidRec = renderOne(invalidPo3);
  const badge = invalidRec.texts.find((t) => t.text === "! 1");
  assert.ok(badge, "expected PO3 warning badge");
  assert.equal(badge.fillStyle, uiColor.warn);
  assert.ok(invalidRec.strokeRects.some((r) => r.strokeStyle === uiColor.warn));
});

test("pattern warning badge: SFP valid draws no badge, invalidated sweep draws badge", async () => {
  await loadExtendedDrawingTools();
  const validSfp = makeDrawing("swing-failure-pattern", atPrices([100, 110, 95]));
  const validRec = renderOne(validSfp);
  assert.equal(validRec.texts.some((t) => t.text.startsWith("!")), false);
  assert.equal(validRec.strokeRects.some((r) => r.strokeStyle === uiColor.warn), false);

  const invalidSfp = makeDrawing("swing-failure-pattern", atPrices([100, 110, 120]));
  const invalidRec = renderOne(invalidSfp);
  const badge = invalidRec.texts.find((t) => t.text === "! 1");
  assert.ok(badge, "expected SFP warning badge");
  assert.equal(badge.fillStyle, uiColor.warn);
  assert.ok(invalidRec.strokeRects.some((r) => r.strokeStyle === uiColor.warn));
});

test("pattern warning badge: clean in-progress placing drawing draws no badge", async () => {
  await loadExtendedDrawingTools();
  const placing = makeDrawing("harmonic-xabcd", atPrices([100, 200, 50]), { dataState: "placing" });
  const rec = renderOne(placing);
  assert.equal(rec.texts.some((t) => t.text.startsWith("!")), false);
  assert.equal(rec.strokeRects.some((r) => r.strokeStyle === uiColor.warn), false);
});

function renderList(drawings, timeExtra = {}, view = makeView()) {
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace(drawings);
  const rec = recordCtx();
  manager.render(rec.ctx, view, makeTimeCtx(timeExtra), undefined, undefined, MARKET);
  return rec;
}

test("time-cluster highlight: disabled by default and draws nothing", async () => {
  await loadExtendedDrawingTools();
  const fibA = makeDrawing("fibonacci-time-zones", [
    { time: T0 + 10 * BAR, price: 100 },
    { time: T0 + 20 * BAR, price: 100 },
  ], { id: "fib-a" });
  const fibB = makeDrawing("fibonacci-time-zones", [
    { time: T0 + 15 * BAR, price: 100 },
    { time: T0 + 20 * BAR, price: 100 },
  ], { id: "fib-b" });
  const snapshot = structuredClone([fibA, fibB]);

  const defaultRec = renderList([fibA, fibB], { intervalMs: BAR });
  assert.equal(defaultRec.fillRects.some((r) => r.h === 600 && r.globalAlpha < 1), false);
  assert.equal(defaultRec.texts.some((t) => /^\d+x$/.test(t.text)), false);

  const offRec = renderList([fibA, fibB], { showTimeClusters: false, intervalMs: BAR });
  assert.equal(offRec.fillRects.some((r) => r.h === 600 && r.globalAlpha < 1), false);
  assert.equal(offRec.texts.some((t) => /^\d+x$/.test(t.text)), false);

  const noIntervalRec = renderList([fibA, fibB], { showTimeClusters: true, intervalMs: undefined });
  assert.equal(noIntervalRec.fillRects.some((r) => r.h === 600 && r.globalAlpha < 1), false);
  assert.equal(noIntervalRec.texts.some((t) => /^\d+x$/.test(t.text)), false);

  assert.deepEqual([fibA, fibB], snapshot);
});

test("time-cluster highlight: draws translucent band and count pill for >= 2 overlapping tools", async () => {
  await loadExtendedDrawingTools();
  const fibA = makeDrawing("fibonacci-time-zones", [
    { time: T0 + 10 * BAR, price: 100 },
    { time: T0 + 20 * BAR, price: 100 },
  ], { id: "fib-a" });
  const fibB = makeDrawing("fibonacci-time-zones", [
    { time: T0 + 15 * BAR, price: 100 },
    { time: T0 + 20 * BAR, price: 100 },
  ], { id: "fib-b" });
  const snapshot = structuredClone([fibA, fibB]);

  const rec = renderList([fibA, fibB], { showTimeClusters: true, intervalMs: BAR });
  const bands = rec.fillRects.filter((r) => r.h === 600 && r.fillStyle === uiColor.warn && r.globalAlpha < 1);
  assert.ok(bands.length >= 1, "expected at least one translucent cluster band");
  const countLabels = rec.texts.filter((t) => t.text === "2x" && t.fillStyle === uiColor.warn);
  assert.ok(countLabels.length >= 1, "expected 2x cluster count label");
  assert.deepEqual([fibA, fibB], snapshot);
});

test("time-cluster highlight: ignores single drawing and cycle-lines shorter than 10 bars", async () => {
  await loadExtendedDrawingTools();
  const trendFib = makeDrawing("trend-fib-time", [
    { time: T0 + 10 * BAR, price: 100 },
    { time: T0 + 20 * BAR, price: 120 },
    { time: T0 + 20 * BAR, price: 100 },
  ], { id: "tf-1" });
  // Projections include ratio 1.0 -> bar 30
  const singleRec = renderList([trendFib], { showTimeClusters: true, intervalMs: BAR });
  assert.equal(singleRec.fillRects.some((r) => r.h === 600 && r.globalAlpha < 1), false);
  assert.equal(singleRec.texts.some((t) => /^\d+x$/.test(t.text)), false);

  const shortCycle = makeDrawing("cycle-lines", [
    { time: T0 + 10 * BAR, price: 100 },
    { time: T0 + 15 * BAR, price: 100 },
  ], { id: "cycle-short" });
  const shortRec = renderList([trendFib, shortCycle], { showTimeClusters: true, intervalMs: BAR });
  assert.equal(shortRec.fillRects.some((r) => r.h === 600 && r.globalAlpha < 1), false);
  assert.equal(shortRec.texts.some((t) => /^\d+x$/.test(t.text)), false);

  const longCycle = makeDrawing("cycle-lines", [
    { time: T0 + 10 * BAR, price: 100 },
    { time: T0 + 20 * BAR, price: 100 },
  ], { id: "cycle-long" });
  const longRec = renderList([trendFib, longCycle], { showTimeClusters: true, intervalMs: BAR });
  assert.ok(longRec.fillRects.some((r) => r.h === 600 && r.fillStyle === uiColor.warn && r.globalAlpha < 1));
  assert.ok(longRec.texts.some((t) => t.text === "2x" && t.fillStyle === uiColor.warn));
});
