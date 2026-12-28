import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POSITION_RISK_SETTINGS,
  DrawingManager,
  positionRiskMetrics,
} from "../dist/features/drawings/drawingManager.js";
import {
  applyStylePreset,
  constrainPointEdit,
  drawingStylePresetFromDrawing,
  normalizeDrawing,
  normalizeDrawingTemplateState,
} from "../dist/features/drawings/drawingPrimitives.js";
import { drawingHitTest } from "../dist/features/drawings/drawingHitTest.js";
import { buildChartAnalysisSnapshot } from "../dist/features/chart/analysisSnapshot.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";

const ladderMod = await import("../dist/core/analysis/positionLadder.js").catch(() => null);

const MARKET = "BINANCE_FUTURES:btcusdt";

function makeLongDrawing(ladder, extra = {}) {
  return {
    id: extra.id ?? "pos-long-1",
    type: "long-position",
    points: extra.points ?? [
      { time: 100_000, price: 50_000 },
      { time: 200_000, price: 38_000 },
      { time: 200_000, price: 70_000 },
    ],
    color: "#3fe0a0",
    lineWidth: 1.5,
    locked: false,
    visible: true,
    market: MARKET,
    ...(ladder !== undefined ? { ladder } : {}),
    ...extra,
  };
}

function makeShortDrawing(ladder, extra = {}) {
  return {
    id: extra.id ?? "pos-short-1",
    type: "short-position",
    points: extra.points ?? [
      { time: 100_000, price: 40_000 },
      { time: 200_000, price: 55_000 },
      { time: 200_000, price: 30_000 },
    ],
    color: "#ef5350",
    lineWidth: 1.5,
    locked: false,
    visible: true,
    market: MARKET,
    ...(ladder !== undefined ? { ladder } : {}),
    ...extra,
  };
}

function makeRecording2dContext(width = 800, height = 600) {
  const texts = [];
  const lines = [];
  const rects = [];
  const state = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    font: "12px monospace",
    textAlign: "left",
    textBaseline: "alphabetic",
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
  };
  const stack = [];
  let currentMove = null;
  const ctx = {
    canvas: { width, height },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(v) { state.strokeStyle = v; },
    get font() { return state.font; },
    set font(v) { state.font = v; },
    get textAlign() { return state.textAlign; },
    set textAlign(v) { state.textAlign = v; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(v) { state.textBaseline = v; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(v) { state.lineWidth = v; },
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(v) { state.globalAlpha = v; },
    get globalCompositeOperation() { return state.globalCompositeOperation; },
    set globalCompositeOperation(v) { state.globalCompositeOperation = v; },
    get imageSmoothingEnabled() { return state.imageSmoothingEnabled; },
    set imageSmoothingEnabled(v) { state.imageSmoothingEnabled = v; },
    save() { stack.push({ ...state }); },
    restore() { Object.assign(state, stack.pop() ?? {}); },
    beginPath() { currentMove = null; },
    rect(x, y, w, h) { rects.push({ op: "rect", x, y, w, h }); },
    clip() {},
    setTransform() {},
    clearRect() {},
    fillRect(x, y, w, h) { rects.push({ op: "fillRect", x, y, w, h, fillStyle: state.fillStyle, alpha: state.globalAlpha }); },
    strokeRect(x, y, w, h) { rects.push({ op: "strokeRect", x, y, w, h, strokeStyle: state.strokeStyle, lineWidth: state.lineWidth }); },
    fillText(text, x, y) { texts.push({ text: String(text), x, y, fillStyle: state.fillStyle }); },
    strokeText() {},
    measureText(text) { return { width: String(text ?? "").length * 6 }; },
    moveTo(x, y) { currentMove = { x, y }; },
    lineTo(x, y) {
      if (currentMove) {
        lines.push({
          x1: currentMove.x,
          y1: currentMove.y,
          x2: x,
          y2: y,
          strokeStyle: state.strokeStyle,
          lineWidth: state.lineWidth,
        });
        currentMove = { x, y };
      }
    },
    stroke() {},
    fill() {},
    arc() {},
    closePath() {},
    setLineDash() {},
    drawImage() {},
    createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    getImageData(_x, _y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData() {},
  };
  return { ctx, texts, lines, rects };
}

function makeView(priceTop = 72_000, priceBottom = 36_000, width = 800, height = 600) {
  const pricePerPx = (priceTop - priceBottom) / height;
  return {
    area: { left: 0, top: 0, width, height },
    colWidth: 10,
    offsetX: 0,
    priceTop,
    pricePerPx,
    xOfIndex(index) { return this.area.left + this.offsetX + index * this.colWidth; },
    yOfPrice(price) { return this.area.top + (this.priceTop - price) / this.pricePerPx; },
    priceOfY(y) { return this.priceTop - (y - this.area.top) * this.pricePerPx; },
  };
}

const timeCtx = {
  indexForTime: (time) => Math.round(time / 10_000),
  timeForIndex: (index) => index * 10_000,
};

test("positionLadder: long 50000 -> 40000, N=10, fixed 100 USD uses harmonic average entry", () => {
  assert.ok(ladderMod && typeof ladderMod.calculatePositionEntryLadder === "function", "positionLadder module must be built and exported");
  const drawing = makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "fixed",
    firstOrderUsd: 100,
    stepUsd: 0,
    multiplier: 1,
    sizeBasis: "amount",
  });
  const res = ladderMod.calculatePositionEntryLadder(drawing, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(res.valid, true);
  assert.equal(res.orders.length, 10);
  assert.equal(res.orders[0].price, 50_000);
  assert.ok(Math.abs(res.orders[1].price - 48_888.88888888889) < 1e-9);
  assert.equal(Number(res.orders[1].price.toFixed(2)), 48_888.89);
  assert.equal(res.orders[9].price, 40_000);
  assert.ok(Math.abs(res.totalUsd - 1_000) < 1e-9);

  const expectedQty = res.orders.reduce((acc, o) => acc + 100 / o.price, 0);
  const expectedHarmonicAvg = 1_000 / expectedQty;
  assert.ok(Math.abs(res.totalQty - expectedQty) < 1e-12);
  assert.ok(Math.abs(res.avgEntry - expectedHarmonicAvg) < 1e-9);
  assert.notEqual(Math.round(res.avgEntry), 45_000);
  assert.ok(res.avgEntry < 45_000, "harmonic average entry must be strictly below arithmetic mean 45000");
});

test("positionLadder: long 50000 -> 40000, N=10, step 100 + 10 totals 1450 USD", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  const drawing = makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "step",
    firstOrderUsd: 100,
    stepUsd: 10,
    multiplier: 1,
    sizeBasis: "amount",
  });
  const res = ladderMod.calculatePositionEntryLadder(drawing, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(res.valid, true);
  assert.deepEqual(res.orders.map((o) => Math.round(o.usd)), [100, 110, 120, 130, 140, 150, 160, 170, 180, 190]);
  assert.ok(Math.abs(res.totalUsd - 1_450) < 1e-9);
  const expectedQty = res.orders.reduce((acc, o) => acc + o.usd / o.price, 0);
  assert.ok(Math.abs(res.avgEntry - 1_450 / expectedQty) < 1e-9);
});

test("positionLadder: long 50000 -> 40000, N=10, multiplier 1.1 totals ~1593.74 USD", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  const drawing = makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "multiplier",
    firstOrderUsd: 100,
    stepUsd: 0,
    multiplier: 1.1,
    sizeBasis: "amount",
  });
  const res = ladderMod.calculatePositionEntryLadder(drawing, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(res.valid, true);
  assert.ok(Math.abs(res.orders[0].usd - 100) < 1e-9);
  assert.ok(Math.abs(res.orders[1].usd - 110) < 1e-9);
  assert.ok(Math.abs(res.orders[2].usd - 121) < 1e-9);
  assert.ok(Math.abs(res.totalUsd - 1593.7424601) < 1e-6);
});

test("positionLadder: short mirror scales order sequence upward toward stop", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  const drawing = makeShortDrawing({
    count: 10,
    rangeEnd: 50_000,
    sizeMode: "step",
    firstOrderUsd: 100,
    stepUsd: 10,
    multiplier: 1,
    sizeBasis: "amount",
  });
  const res = ladderMod.calculatePositionEntryLadder(drawing, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(res.valid, true);
  assert.equal(res.side, "short");
  assert.equal(res.orders[0].price, 40_000);
  assert.equal(res.orders[9].price, 50_000);
  assert.ok(res.orders[1].price > res.orders[0].price);
  assert.ok(res.orders[9].usd > res.orders[0].usd);
  assert.ok(Math.abs(res.totalUsd - 1_450) < 1e-9);

  const expectedQty = res.orders.reduce((acc, o) => acc + o.usd / o.price, 0);
  const expectedAvg = 1_450 / expectedQty;
  assert.ok(Math.abs(res.avgEntry - expectedAvg) < 1e-9);
  assert.notEqual(Math.round(res.avgEntry), 45_000);

  const settings = { accountBalance: 10_000, riskPercent: 2, makerFeeRate: 0.0002, takerFeeRate: 0.0005 };
  const resFees = ladderMod.calculatePositionEntryLadder(
    makeShortDrawing({ count: 5, rangeEnd: 48_000, sizeMode: "fixed", firstOrderUsd: 200, stepUsd: 0, multiplier: 1, sizeBasis: "amount" }, { entryOrderType: "limit", stopOrderType: "market", targetOrderType: "limit" }),
    settings,
  );
  assert.equal(resFees.valid, true);
  const manualStopLoss = resFees.orders.reduce(
    (sum, o) => sum + o.qty * (55_000 - o.price) + o.usd * 0.0002 + o.qty * 55_000 * 0.0005,
    0,
  );
  assert.ok(Math.abs(resFees.totalStopLoss - manualStopLoss) < 1e-9);
});

test("positionLadder: sizeBasis='risk' matches exact risk budget including fees across all modes", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  const settings = {
    accountBalance: 25_000,
    riskPercent: 2.5,
    makerFeeRate: 0.0002,
    takerFeeRate: 0.0006,
  };
  const expectedBudget = 25_000 * (2.5 / 100);

  for (const [sizeMode, stepUsd, multiplier] of [
    ["fixed", 0, 1],
    ["step", 25, 1],
    ["multiplier", 0, 1.2],
  ]) {
    const longRes = ladderMod.calculatePositionEntryLadder(
      makeLongDrawing({
        count: 8,
        rangeEnd: 41_000,
        sizeMode,
        firstOrderUsd: 100,
        stepUsd,
        multiplier,
        sizeBasis: "risk",
      }, { entryOrderType: "limit", stopOrderType: "market", targetOrderType: "limit" }),
      settings,
    );
    assert.equal(longRes.valid, true, `long ${sizeMode} must be valid`);
    assert.ok(Math.abs(longRes.totalStopLoss - expectedBudget) < 1e-9, `long ${sizeMode} stop loss ${longRes.totalStopLoss} must equal ${expectedBudget}`);

    if (sizeMode === "step") {
      assert.ok(Math.abs(longRes.orders[1].usd / longRes.orders[0].usd - 125 / 100) < 1e-9);
    } else if (sizeMode === "multiplier") {
      assert.ok(Math.abs(longRes.orders[2].usd / longRes.orders[0].usd - 1.44) < 1e-9);
    } else {
      assert.ok(Math.abs(longRes.orders[3].usd / longRes.orders[0].usd - 1) < 1e-9);
    }

    const shortRes = ladderMod.calculatePositionEntryLadder(
      makeShortDrawing({
        count: 6,
        rangeEnd: 50_000,
        sizeMode,
        firstOrderUsd: 100,
        stepUsd,
        multiplier,
        sizeBasis: "risk",
      }, { entryOrderType: "market", stopOrderType: "market", targetOrderType: "limit" }),
      settings,
    );
    assert.equal(shortRes.valid, true, `short ${sizeMode} must be valid`);
    assert.ok(Math.abs(shortRes.totalStopLoss - expectedBudget) < 1e-9, `short ${sizeMode} stop loss ${shortRes.totalStopLoss} must equal ${expectedBudget}`);
  }
});

test("positionLadder: validation catches invalid stepUsd, rangeEnd, count, and seed sizes", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  // Negative stepUsd causing u_i <= 0 -> invalid
  const badNegStep = ladderMod.calculatePositionEntryLadder(makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "step",
    firstOrderUsd: 100,
    stepUsd: -12,
    multiplier: 1,
    sizeBasis: "amount",
  }), DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(badNegStep.valid, false);

  // Negative stepUsd with all u_i > 0 -> valid
  const okNegStep = ladderMod.calculatePositionEntryLadder(makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "step",
    firstOrderUsd: 100,
    stepUsd: -5,
    multiplier: 1,
    sizeBasis: "amount",
  }), DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(okNegStep.valid, true);
  assert.ok(Math.abs(okNegStep.totalUsd - 775) < 1e-9);

  // rangeEnd equal to stop or beyond stop or >= entry -> invalid
  for (const badRangeEnd of [38_000, 35_000, 50_000, 52_000]) {
    const res = ladderMod.calculatePositionEntryLadder(makeLongDrawing({
      count: 5,
      rangeEnd: badRangeEnd,
      sizeMode: "fixed",
      firstOrderUsd: 100,
      stepUsd: 0,
      multiplier: 1,
      sizeBasis: "amount",
    }), DEFAULT_POSITION_RISK_SETTINGS);
    assert.equal(res.valid, false, `long rangeEnd=${badRangeEnd} must be invalid`);
  }

  // Short invalid rangeEnd
  for (const badRangeEnd of [55_000, 60_000, 40_000, 39_000]) {
    const res = ladderMod.calculatePositionEntryLadder(makeShortDrawing({
      count: 5,
      rangeEnd: badRangeEnd,
      sizeMode: "fixed",
      firstOrderUsd: 100,
      stepUsd: 0,
      multiplier: 1,
      sizeBasis: "amount",
    }), DEFAULT_POSITION_RISK_SETTINGS);
    assert.equal(res.valid, false, `short rangeEnd=${badRangeEnd} must be invalid`);
  }

  // Invalid count
  for (const badCount of [1, 21, 2.5, 0, -3]) {
    const res = ladderMod.calculatePositionEntryLadder(makeLongDrawing({
      count: badCount,
      rangeEnd: 40_000,
      sizeMode: "fixed",
      firstOrderUsd: 100,
      stepUsd: 0,
      multiplier: 1,
      sizeBasis: "amount",
    }), DEFAULT_POSITION_RISK_SETTINGS);
    assert.equal(res.valid, false, `count=${badCount} must be invalid`);
  }
});

test("positionLadder: cumulativeFills k=1..N and formatLadderOrders clipboard formatter", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  const drawing = makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "step",
    firstOrderUsd: 100,
    stepUsd: 10,
    multiplier: 1,
    sizeBasis: "amount",
  });
  const res = ladderMod.calculatePositionEntryLadder(drawing, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(res.valid, true);
  assert.equal(res.cumulativeFills.length, 10);
  assert.equal(res.cumulativeFills[0].filledCount, 1);
  assert.equal(res.cumulativeFills[0].orderPrice, 50_000);
  assert.equal(res.cumulativeFills[0].cumulativeUsd, 100);
  assert.equal(res.cumulativeFills[0].avgEntry, 50_000);

  for (let i = 1; i < res.cumulativeFills.length; i++) {
    assert.equal(res.cumulativeFills[i].filledCount, i + 1);
    assert.ok(res.cumulativeFills[i].cumulativeUsd > res.cumulativeFills[i - 1].cumulativeUsd);
    assert.ok(res.cumulativeFills[i].cumulativeQty > res.cumulativeFills[i - 1].cumulativeQty);
    assert.ok(res.cumulativeFills[i].stopLoss > res.cumulativeFills[i - 1].stopLoss);
  }
  const last = res.cumulativeFills[9];
  assert.ok(Math.abs(last.cumulativeUsd - res.totalUsd) < 1e-9);
  assert.ok(Math.abs(last.cumulativeQty - res.totalQty) < 1e-12);
  assert.ok(Math.abs(last.avgEntry - res.avgEntry) < 1e-9);
  assert.ok(Math.abs(last.stopLoss - res.totalStopLoss) < 1e-9);

  const formatted = ladderMod.formatLadderOrders(res, { priceDecimals: 2, usdDecimals: 2, qtyDecimals: 6 });
  const lines = formatted.split("\n");
  assert.equal(lines.length, 10);
  assert.match(lines[0], /50000\.00/);
  assert.match(lines[0], /100\.00 USD/);
  assert.match(lines[1], /48888\.89/);
  assert.match(lines[9], /40000\.00/);
  assert.match(lines[9], /190\.00 USD/);

  const invalidFormatted = ladderMod.formatLadderOrders(
    ladderMod.calculatePositionEntryLadder(
      makeLongDrawing({ count: 1, rangeEnd: 40_000, sizeMode: "fixed", firstOrderUsd: 100, stepUsd: 0, multiplier: 1, sizeBasis: "amount" }),
      DEFAULT_POSITION_RISK_SETTINGS,
    ),
  );
  assert.equal(invalidFormatted, "");
});

test("legacy position drawings without ladder remain 100% identical in normalization, metrics, hit-test, and rendering", () => {
  const legacy = makeLongDrawing(undefined);
  const normalized = normalizeDrawing(legacy);
  assert.equal("ladder" in normalized, false);
  const metrics = positionRiskMetrics(normalized, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal("ladder" in metrics, false);
  assert.equal(metrics.entry, 50_000);
  assert.equal(metrics.stop, 38_000);
  assert.equal(metrics.target, 70_000);

  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.replace([legacy]);
  const listed = manager.list();
  assert.equal("ladder" in listed[0], false);
  const roundTrip = JSON.parse(JSON.stringify(listed));
  const manager2 = new DrawingManager(() => {});
  manager2.setMarket(MARKET);
  manager2.replace(roundTrip);
  assert.deepEqual(manager2.list(), listed);

  const ladderDrawing = makeLongDrawing({
    count: 4,
    rangeEnd: 41_000,
    sizeMode: "fixed",
    firstOrderUsd: 100,
    stepUsd: 0,
    multiplier: 1,
    sizeBasis: "amount",
  });
  manager.replace([ladderDrawing]);
  const stored = manager.list()[0];
  assert.deepEqual(stored.ladder, ladderDrawing.ladder);
  assert.equal(stored.points.length, 3);

  // 3-point hit-test & constrainDrawingPoint stay unchanged (no 4th draggable point)
  const view = makeView();
  const insideHit = drawingHitTest(
    stored,
    { time: 150_000, price: 45_000 },
    { x: view.xOfIndex(timeCtx.indexForTime(150_000)) + view.colWidth / 2, y: view.yOfPrice(45_000) },
    { view, time: timeCtx, positionRisk: DEFAULT_POSITION_RISK_SETTINGS, touch: false },
  );
  assert.equal(insideHit, true);
  const constrained = constrainPointEdit(stored, 1, { time: 999_999, price: 60_000 });
  assert.equal(constrained.price, 50_000);
  assert.equal(constrained.time, stored.points[1].time);
});

test("renderPositionTool draws ladder rungs, USD/qty labels by zoom, avg entry line, and red warning on invalid ladder", () => {
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);

  const validDrawing = makeLongDrawing({
    count: 10,
    rangeEnd: 40_000,
    sizeMode: "fixed",
    firstOrderUsd: 100,
    stepUsd: 0,
    multiplier: 1,
    sizeBasis: "amount",
  });

  // Moderate height: rung spacing ~14px -> shows "100 USD" labels, avg entry line & ladder summary
  manager.replace([validDrawing]);
  const recModerate = makeRecording2dContext(800, 600);
  const axisPrices = [];
  manager.render(recModerate.ctx, makeView(72_000, 36_000, 800, 600), timeCtx, (price, text, color) => {
    axisPrices.push({ price, text, color });
  });

  const usdLabels = recModerate.texts.filter((item) => item.text.includes("100 USD"));
  assert.equal(usdLabels.length, 10, "all 10 rung labels must show '100 USD' when spaced cleanly");
  const avgLabels = recModerate.texts.filter((item) => item.text.includes("Avg"));
  assert.ok(avgLabels.length >= 1, "prominent Avg entry label must be rendered");
  const summaryLabel = recModerate.texts.find((item) => item.text.includes("1000") && item.text.includes("Qty"));
  assert.ok(summaryLabel, "position summary readout must include total USD and total qty");
  assert.ok(axisPrices.some((item) => item.text.includes("Avg")), "avg entry price axis label must be queued");

  // Zoomed-in view: huge vertical spacing between rungs -> includes qty in rung labels
  const recZoomed = makeRecording2dContext(800, 900);
  manager.render(recZoomed.ctx, makeView(52_000, 38_000, 800, 900), timeCtx);
  const zoomedQtyLabels = recZoomed.texts.filter((item) => item.text.includes("100 USD") && /0\.002\d+/.test(item.text));
  assert.ok(zoomedQtyLabels.length >= 1, "zoomed-in rung labels must include order qty");

  // Invalid rangeEnd -> red localized short warning label on canvas, detailed reason preserved in ladder.errorMessage
  const invalidDrawing = makeLongDrawing({
    count: 10,
    rangeEnd: 38_000, // equal to stop -> invalid
    sizeMode: "fixed",
    firstOrderUsd: 100,
    stepUsd: 0,
    multiplier: 1,
    sizeBasis: "amount",
  });
  const invalidMetrics = positionRiskMetrics(invalidDrawing, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(invalidMetrics.ladder?.valid, false);
  assert.match(invalidMetrics.ladder?.errorMessage ?? "", /stop < rangeEnd < entry/i);

  manager.replace([invalidDrawing]);
  const recInvalid = makeRecording2dContext(800, 600);
  manager.render(recInvalid.ctx, makeView(72_000, 36_000, 800, 600), timeCtx);
  assert.equal(recInvalid.texts.filter((item) => item.text.includes("100 USD")).length, 0);
  assert.equal(recInvalid.texts.filter((item) => item.text.includes("Size ")).length, 0);
  const warningLabel = recInvalid.texts.find((item) => item.text === "Invalid ladder");
  assert.ok(warningLabel, "invalid ladder must draw short 'Invalid ladder' warning label");
  assert.notEqual(warningLabel.fillStyle, "#3fe0a0", "warning label must be rendered in red warning color");

  let prevLocale = null;
  try { prevLocale = chartLocale(); } catch {}
  try {
    configureChartLocale({
      locale: () => "tr-TR",
      timeZone: () => "UTC",
      translate: (key) => key,
      onLocaleChange: () => () => {},
    });
    const recTr = makeRecording2dContext(800, 600);
    manager.render(recTr.ctx, makeView(72_000, 36_000, 800, 600), timeCtx);
    assert.ok(
      recTr.texts.some((item) => item.text === "Merdiven geçersiz"),
      "TR locale must render localized 'Merdiven geçersiz' canvas label",
    );
  } finally {
    if (prevLocale) configureChartLocale(prevLocale);
    else {
      configureChartLocale({
        locale: () => "en-US",
        timeZone: () => "UTC",
        translate: (key) => key,
        onLocaleChange: () => () => {},
      });
    }
  }
});

test("ladder style presets strip absolute rangeEnd and compute midpoint rangeEnd for target positions", () => {
  assert.ok(ladderMod, "positionLadder module must exist");
  const source = makeLongDrawing(
    {
      count: 6,
      rangeEnd: 42_000,
      sizeMode: "step",
      firstOrderUsd: 150,
      stepUsd: 25,
      multiplier: 1,
      sizeBasis: "risk",
    },
    {
      points: [
        { time: 100_000, price: 50_000 },
        { time: 200_000, price: 40_000 },
        { time: 200_000, price: 70_000 },
      ],
    },
  );

  const preset = drawingStylePresetFromDrawing(source);
  assert.ok(preset.ladder, "preset.ladder must be defined");
  assert.equal("rangeEnd" in preset.ladder, false);
  assert.equal(Object.hasOwn(preset.ladder, "rangeEnd"), false);
  assert.deepEqual(preset.ladder, {
    count: 6,
    sizeMode: "step",
    firstOrderUsd: 150,
    stepUsd: 25,
    multiplier: 1,
    sizeBasis: "risk",
  });

  // Legacy template JSON with rangeEnd must be stripped on normalization
  const normalizedTemplates = normalizeDrawingTemplateState({
    defaults: {
      "long-position": {
        ladder: {
          count: 4,
          rangeEnd: 42_000,
          sizeMode: "multiplier",
          firstOrderUsd: 100,
          stepUsd: 0,
          multiplier: 1.5,
          sizeBasis: "amount",
        },
      },
    },
    presets: [
      {
        id: "p-legacy",
        name: "Legacy Ladder",
        type: "short-position",
        createdAt: 1,
        style: {
          ladder: {
            count: 3,
            rangeEnd: 99_999,
            sizeMode: "fixed",
            firstOrderUsd: 200,
            stepUsd: 0,
            multiplier: 1,
            sizeBasis: "amount",
          },
        },
      },
    ],
  });
  const defaultLadder = normalizedTemplates.defaults["long-position"]?.ladder;
  assert.ok(defaultLadder);
  assert.equal(Object.hasOwn(defaultLadder, "rangeEnd"), false);
  const namedLadder = normalizedTemplates.presets[0]?.style.ladder;
  assert.ok(namedLadder);
  assert.equal(Object.hasOwn(namedLadder, "rangeEnd"), false);

  // Target long-position without ladder gets midpoint rangeEnd = (3000 + 2900) / 2 = 2950
  const targetLong = makeLongDrawing(undefined, {
    points: [
      { time: 100_000, price: 3_000 },
      { time: 200_000, price: 2_900 },
      { time: 200_000, price: 3_300 },
    ],
  });
  applyStylePreset(targetLong, preset);
  assert.equal(targetLong.ladder?.rangeEnd, 2_950);
  assert.equal(ladderMod.calculatePositionEntryLadder(targetLong, DEFAULT_POSITION_RISK_SETTINGS).valid, true);

  // Target long-position with valid existing rangeEnd preserves it
  const targetWithValidRange = makeLongDrawing(
    {
      count: 2,
      rangeEnd: 2_925,
      sizeMode: "fixed",
      firstOrderUsd: 50,
      stepUsd: 0,
      multiplier: 1,
      sizeBasis: "amount",
    },
    {
      points: [
        { time: 100_000, price: 3_000 },
        { time: 200_000, price: 2_900 },
        { time: 200_000, price: 3_300 },
      ],
    },
  );
  applyStylePreset(targetWithValidRange, preset);
  assert.equal(targetWithValidRange.ladder?.rangeEnd, 2_925);
  assert.equal(targetWithValidRange.ladder?.count, 6);

  // Target short-position without ladder gets midpoint rangeEnd = (2900 + 3000) / 2 = 2950
  const targetShort = makeShortDrawing(undefined, {
    points: [
      { time: 100_000, price: 2_900 },
      { time: 200_000, price: 3_000 },
      { time: 200_000, price: 2_700 },
    ],
  });
  applyStylePreset(targetShort, preset);
  assert.equal(targetShort.ladder?.rangeEnd, 2_950);
  assert.equal(ladderMod.calculatePositionEntryLadder(targetShort, DEFAULT_POSITION_RISK_SETTINGS).valid, true);

  // Degenerate zero-span points (entry === stop) do not throw
  const zeroSpanDraft = makeLongDrawing(undefined, {
    points: [
      { time: 100_000, price: 3_000 },
      { time: 100_000, price: 3_000 },
    ],
  });
  assert.doesNotThrow(() => applyStylePreset(zeroSpanDraft, preset));
  assert.equal(zeroSpanDraft.ladder?.rangeEnd, 3_000);
});

test("analysisSnapshot and positionRiskMetrics maintain parity under custom PositionRiskSettings", () => {
  const series = new FootprintSeries({ intervalMs: 10_000, priceStep: 1 });
  series.loadBars([
    { startTime: 100_000, open: 49_000, high: 51_000, low: 48_000, close: 50_000, volume: 10, delta: 2, count: 5, cells: new Map(), hasRef: true },
    { startTime: 200_000, open: 50_000, high: 52_000, low: 47_000, close: 48_000, volume: 12, delta: -1, count: 6, cells: new Map(), hasRef: true },
  ]);

  const drawings = new DrawingManager(() => {});
  drawings.setMarket(MARKET);
  drawings.setPositionRiskSettings({
    accountBalance: 5_000,
    riskPercent: 2,
    makerFeeRate: 0.0001,
    takerFeeRate: 0.0005,
  });

  const riskLadderDrawing = makeLongDrawing({
    count: 5,
    rangeEnd: 42_000,
    sizeMode: "step",
    firstOrderUsd: 100,
    stepUsd: 25,
    multiplier: 1,
    sizeBasis: "risk",
  });
  const amountLadderDrawing = makeShortDrawing({
    count: 4,
    rangeEnd: 48_000,
    sizeMode: "multiplier",
    firstOrderUsd: 120,
    stepUsd: 0,
    multiplier: 1.25,
    sizeBasis: "amount",
  });
  drawings.replace([riskLadderDrawing, amountLadderDrawing]);

  const snapshot = buildChartAnalysisSnapshot({
    panelId: "p1",
    market: MARKET,
    timeframe: "1m",
    intervalMs: 10_000,
    selectionGeneration: 1,
    series,
    analysis: {
      market: MARKET,
      drawings,
      profileSettings: { enabled: false },
      previousWeekStrategySettings: { enabled: false },
      previousWeekStrategyLevels: [],
      mondayRangeSettings: { enabled: false },
      mondayRangeLevels: [],
      nakedPocs: [],
      referenceLevels: [],
    },
    analysisRevision: {
      market: MARKET,
      revision: 1,
      canonical: { status: "complete", market: MARKET, runKey: "r1", generation: 1, revision: 1, failedPeriods: [] },
    },
    indicators: [],
    options: { now: 210_000 },
  });

  const userSettings = drawings.getPositionRiskSettings();
  const riskSnap = snapshot.drawings.find((d) => d.id === riskLadderDrawing.id);
  const riskMetrics = positionRiskMetrics(riskLadderDrawing, userSettings);
  assert.ok(riskSnap?.summary);
  assert.equal(riskSnap.summary.ladderValid, true);
  assert.ok(Math.abs(riskSnap.summary.ladderTotalStopLoss - 100) < 1e-9, "5000 * 2% = 100 risk budget");
  assert.ok(Math.abs(riskSnap.summary.ladderTotalStopLoss - riskMetrics.netRisk) < 1e-12);
  assert.ok(Math.abs(riskSnap.summary.ladderTotalUsd - riskMetrics.notional) < 1e-12);
  assert.ok(Math.abs(riskSnap.summary.ladderTotalQty - riskMetrics.positionSize) < 1e-12);
  assert.ok(Math.abs(riskSnap.summary.ladderAvgEntry - riskMetrics.ladder.avgEntry) < 1e-12);
  assert.ok(Math.abs(riskSnap.summary.ladderNetReward - riskMetrics.netReward) < 1e-12);
  assert.ok(Math.abs(riskSnap.summary.ladderRiskReward - riskMetrics.riskReward) < 1e-12);
  assert.ok(Math.abs(riskSnap.summary.ladderNetRiskReward - riskMetrics.netRiskReward) < 1e-12);

  const amountSnap = snapshot.drawings.find((d) => d.id === amountLadderDrawing.id);
  const amountMetrics = positionRiskMetrics(amountLadderDrawing, userSettings);
  assert.ok(amountSnap?.summary);
  assert.equal(amountSnap.summary.ladderValid, true);
  assert.ok(Math.abs(amountSnap.summary.ladderTotalUsd - amountMetrics.notional) < 1e-12);
  assert.ok(Math.abs(amountSnap.summary.ladderTotalQty - amountMetrics.positionSize) < 1e-12);
  assert.ok(Math.abs(amountSnap.summary.ladderAvgEntry - amountMetrics.ladder.avgEntry) < 1e-12);
  assert.ok(Math.abs(amountSnap.summary.ladderTotalStopLoss - amountMetrics.netRisk) < 1e-12);
  assert.ok(Math.abs(amountSnap.summary.ladderNetReward - amountMetrics.netReward) < 1e-12);
  assert.ok(Math.abs(amountSnap.summary.ladderRiskReward - amountMetrics.riskReward) < 1e-12);
  assert.ok(Math.abs(amountSnap.summary.ladderNetRiskReward - amountMetrics.netRiskReward) < 1e-12);
});

test("positionLadder: rejects wrong-side and equal-to-entry targets for long and short positions", () => {
  assert.ok(ladderMod, "positionLadder module must exist");

  for (const badLongTarget of [50_000, 45_000, 38_000]) {
    const res = ladderMod.calculatePositionEntryLadder(
      makeLongDrawing(
        {
          count: 4,
          rangeEnd: 42_000,
          sizeMode: "fixed",
          firstOrderUsd: 100,
          stepUsd: 0,
          multiplier: 1,
          sizeBasis: "amount",
        },
        {
          points: [
            { time: 100_000, price: 50_000 },
            { time: 200_000, price: 38_000 },
            { time: 200_000, price: badLongTarget },
          ],
        },
      ),
      DEFAULT_POSITION_RISK_SETTINGS,
    );
    assert.equal(res.valid, false, `long target=${badLongTarget} must be rejected`);
    assert.equal(res.errorCode, "INVALID_TARGET");
  }

  for (const badShortTarget of [40_000, 45_000, 55_000]) {
    const res = ladderMod.calculatePositionEntryLadder(
      makeShortDrawing(
        {
          count: 4,
          rangeEnd: 48_000,
          sizeMode: "fixed",
          firstOrderUsd: 100,
          stepUsd: 0,
          multiplier: 1,
          sizeBasis: "amount",
        },
        {
          points: [
            { time: 100_000, price: 40_000 },
            { time: 200_000, price: 55_000 },
            { time: 200_000, price: badShortTarget },
          ],
        },
      ),
      DEFAULT_POSITION_RISK_SETTINGS,
    );
    assert.equal(res.valid, false, `short target=${badShortTarget} must be rejected`);
    assert.equal(res.errorCode, "INVALID_TARGET");
  }
});

test("positionLadder: valid target rewards use signed direction distance", () => {
  assert.ok(ladderMod, "positionLadder module must exist");

  const longRes = ladderMod.calculatePositionEntryLadder(
    makeLongDrawing(
      {
        count: 3,
        rangeEnd: 40_000,
        sizeMode: "fixed",
        firstOrderUsd: 100,
        stepUsd: 0,
        multiplier: 1,
        sizeBasis: "amount",
      },
      {
        points: [
          { time: 100_000, price: 50_000 },
          { time: 200_000, price: 38_000 },
          { time: 200_000, price: 70_000 },
        ],
      },
    ),
    DEFAULT_POSITION_RISK_SETTINGS,
  );
  assert.equal(longRes.valid, true);
  assert.ok(Math.abs(longRes.grossReward - longRes.totalQty * (70_000 - longRes.avgEntry)) < 1e-9);
  for (const order of longRes.orders) {
    assert.ok(Math.abs(order.grossReward - order.qty * (70_000 - order.price)) < 1e-9);
  }

  const shortRes = ladderMod.calculatePositionEntryLadder(
    makeShortDrawing(
      {
        count: 3,
        rangeEnd: 50_000,
        sizeMode: "fixed",
        firstOrderUsd: 100,
        stepUsd: 0,
        multiplier: 1,
        sizeBasis: "amount",
      },
      {
        points: [
          { time: 100_000, price: 40_000 },
          { time: 200_000, price: 55_000 },
          { time: 200_000, price: 30_000 },
        ],
      },
    ),
    DEFAULT_POSITION_RISK_SETTINGS,
  );
  assert.equal(shortRes.valid, true);
  assert.ok(Math.abs(shortRes.grossReward - shortRes.totalQty * (shortRes.avgEntry - 30_000)) < 1e-9);
  for (const order of shortRes.orders) {
    assert.ok(Math.abs(order.grossReward - order.qty * (order.price - 30_000)) < 1e-9);
  }
});

test("normalizeDrawing clamps both stop and target on externally loaded position drawings", () => {
  const longInverted = makeLongDrawing(undefined, {
    points: [
      { time: 100_000, price: 50_000 },
      { time: 200_000, price: 60_000 }, // stop wrongly above entry
      { time: 200_000, price: 40_000 }, // target wrongly below entry
    ],
  });
  const normalizedLong = normalizeDrawing(longInverted);
  assert.equal(normalizedLong.points[0].price, 50_000);
  assert.equal(normalizedLong.points[1].price, 50_000);
  assert.equal(normalizedLong.points[2].price, 50_000);

  const shortInverted = makeShortDrawing(undefined, {
    points: [
      { time: 100_000, price: 40_000 },
      { time: 200_000, price: 35_000 }, // stop wrongly below entry
      { time: 200_000, price: 50_000 }, // target wrongly above entry
    ],
  });
  const normalizedShort = normalizeDrawing(shortInverted);
  assert.equal(normalizedShort.points[0].price, 40_000);
  assert.equal(normalizedShort.points[1].price, 40_000);
  assert.equal(normalizedShort.points[2].price, 40_000);
});

test("positionRiskMetrics clamps reversed and non-finite targets for raw ladderless drawings", () => {
  const rawLongReversed = makeLongDrawing(undefined, {
    points: [
      { time: 100_000, price: 50_000 },
      { time: 200_000, price: 45_000 },
      { time: 200_000, price: 40_000 },
    ],
  });
  const longReversedMetrics = positionRiskMetrics(rawLongReversed, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(longReversedMetrics.risk, 5_000);
  assert.equal(longReversedMetrics.reward, 0);
  assert.equal(longReversedMetrics.riskReward, 0);
  assert.equal(longReversedMetrics.rewardPerUnitGross, 0);

  const rawShortReversed = makeShortDrawing(undefined, {
    points: [
      { time: 100_000, price: 40_000 },
      { time: 200_000, price: 45_000 },
      { time: 200_000, price: 50_000 },
    ],
  });
  const shortReversedMetrics = positionRiskMetrics(rawShortReversed, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(shortReversedMetrics.risk, 5_000);
  assert.equal(shortReversedMetrics.reward, 0);
  assert.equal(shortReversedMetrics.riskReward, 0);
  assert.equal(shortReversedMetrics.rewardPerUnitGross, 0);

  const rawLongValid = makeLongDrawing(undefined, {
    points: [
      { time: 100_000, price: 50_000 },
      { time: 200_000, price: 45_000 },
      { time: 200_000, price: 65_000 },
    ],
  });
  const longValidMetrics = positionRiskMetrics(rawLongValid, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(longValidMetrics.reward, 15_000);
  assert.equal(longValidMetrics.riskReward, 3);

  const rawShortValid = makeShortDrawing(undefined, {
    points: [
      { time: 100_000, price: 40_000 },
      { time: 200_000, price: 45_000 },
      { time: 200_000, price: 25_000 },
    ],
  });
  const shortValidMetrics = positionRiskMetrics(rawShortValid, DEFAULT_POSITION_RISK_SETTINGS);
  assert.equal(shortValidMetrics.reward, 15_000);
  assert.equal(shortValidMetrics.riskReward, 3);

  for (const badTarget of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100]) {
    const m = positionRiskMetrics(
      makeLongDrawing(undefined, {
        points: [
          { time: 100_000, price: 50_000 },
          { time: 200_000, price: 45_000 },
          { time: 200_000, price: badTarget },
        ],
      }),
      DEFAULT_POSITION_RISK_SETTINGS,
    );
    assert.equal(m.reward, 0);
    assert.equal(m.riskReward, 0);
    assert.ok(Number.isFinite(m.targetFee) && m.targetFee >= 0);
    assert.ok(Number.isFinite(m.rewardPerUnitNet));
    assert.ok(Number.isFinite(m.netReward));
    assert.ok(Number.isFinite(m.netRiskReward));
  }

  for (const badShortTarget of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100]) {
    const m = positionRiskMetrics(
      makeShortDrawing(undefined, {
        points: [
          { time: 100_000, price: 40_000 },
          { time: 200_000, price: 45_000 },
          { time: 200_000, price: badShortTarget },
        ],
      }),
      DEFAULT_POSITION_RISK_SETTINGS,
    );
    assert.ok(Number.isFinite(m.targetFee) && m.targetFee >= 0);
    assert.ok(Number.isFinite(m.rewardPerUnitNet));
    assert.ok(Number.isFinite(m.netReward));
    assert.ok(Number.isFinite(m.netRiskReward));
  }

  for (const [entryPrice, stopPrice] of [[0, 45_000], [-10, 45_000], [50_000, 0], [50_000, Number.NaN]]) {
    const m = positionRiskMetrics(
      makeLongDrawing(undefined, {
        points: [
          { time: 100_000, price: entryPrice },
          { time: 200_000, price: stopPrice },
          { time: 200_000, price: 60_000 },
        ],
      }),
      DEFAULT_POSITION_RISK_SETTINGS,
    );
    assert.equal(m.risk, 0);
    assert.equal(m.reward, 0);
    assert.equal(m.riskReward, 0);
    assert.equal(m.positionSize, 0);
    assert.equal(m.targetFee, 0);
    assert.equal(m.rewardPerUnitNet, 0);
    assert.equal(m.netRisk, 0);
    assert.equal(m.netReward, 0);
    assert.equal(m.netRiskReward, 0);
  }

  assert.ok(Number.isFinite(longReversedMetrics.targetFee) && longReversedMetrics.targetFee >= 0);
  assert.ok(Number.isFinite(longReversedMetrics.rewardPerUnitNet));
  assert.ok(Number.isFinite(longReversedMetrics.netReward));
  assert.ok(Number.isFinite(longReversedMetrics.netRiskReward));
  assert.ok(Number.isFinite(shortReversedMetrics.targetFee) && shortReversedMetrics.targetFee >= 0);
  assert.ok(Number.isFinite(shortReversedMetrics.rewardPerUnitNet));
  assert.ok(Number.isFinite(shortReversedMetrics.netReward));
  assert.ok(Number.isFinite(shortReversedMetrics.netRiskReward));
});
