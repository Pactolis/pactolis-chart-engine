import test from "node:test";
import assert from "node:assert/strict";
import { DrawingManager, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const at = (prices) => prices.map((price, index) => ({ time: 10 + index * 10, price }));
const drawing = (type, points, extra = {}) => ({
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
});
const codes = (result) => result.warnings.map((item) => item.code);

test("CE#817: placement status exposes X and 0 before the first click", () => {
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);

  manager.setTool("harmonic-xabcd");
  assert.deepEqual(manager.getPlacementStatus(), {
    state: "placing",
    remainingAnchors: 4,
    requiredAnchors: 4,
    placedAnchors: 0,
    nextLabel: "X",
    resumed: false,
  });

  manager.setTool("elliott-impulse");
  assert.deepEqual(manager.getPlacementStatus(), {
    state: "placing",
    remainingAnchors: 2,
    requiredAnchors: 2,
    placedAnchors: 0,
    nextLabel: "0",
    resumed: false,
  });
});

test("CE#817: harmonic-xabcd structured validation flags unmatched auto, b-past-x, c-past-a, time-not-monotonic, cd-bc-outside-range, d-past-invalidation", async () => {
  const pattern = await loadExtendedDrawingTools();
  // Unmatched auto mode with B past X (AB/XA = 1.529)
  const bPastX = drawing("harmonic-xabcd", at([100, 200, 47.1, 180, 121.4]));
  const resB = pattern.patternValidation(bPastX);
  assert.equal(resB.unmatched, true);
  assert.ok(codes(resB).includes("b-past-x"));
  assert.ok(codes(resB).includes("harmonic-unmatched"));
  assert.equal(resB.warnings.find((w) => w.code === "b-past-x").category, "price");

  // C past A on explicit retracement pattern (gartley)
  const cPastA = drawing("harmonic-xabcd", at([100, 200, 138.2, 220, 121.4]), { harmonicPattern: "gartley" });
  const resC = pattern.patternValidation(cPastA);
  assert.ok(codes(resC).includes("c-past-a"));
  assert.equal(resC.warnings.find((w) => w.code === "c-past-a").category, "price");

  // Time not monotonic
  const backwards = at([100, 200, 138.2, 177.4, 121.4]);
  backwards[3].time = backwards[2].time - 5;
  const resT = pattern.patternValidation(drawing("harmonic-xabcd", backwards));
  assert.ok(codes(resT).includes("time-not-monotonic"));
  assert.equal(resT.warnings.find((w) => w.code === "time-not-monotonic").category, "time");

  // D past invalidation (X=100 for gartley)
  const dInvalid = drawing("harmonic-xabcd", at([100, 200, 138.2, 177.4, 90]), { harmonicPattern: "gartley" });
  const resD = pattern.patternValidation(dInvalid);
  assert.equal(resD.invalidationPrice, 100);
  assert.ok(codes(resD).includes("d-past-invalidation"));
  assert.ok(codes(resD).includes("cd-bc-outside-range"));

  // Auto-mode matching for existing gartley sample stays intact; CD/BC is warning-only
  const batAsGartley = drawing("harmonic-xabcd", at([100, 200, 155.9, 183.9, 111.4]), { harmonicPattern: "gartley" });
  assert.deepEqual(
    pattern.patternRatioLabels(batAsGartley).map((item) => item.warning),
    [true, false, false, true],
  );
  assert.ok(codes(pattern.patternValidation(batAsGartley)).includes("cd-bc-outside-range"));
});

test("CE#817: in-progress drawings validate only placed points", async () => {
  const pattern = await loadExtendedDrawingTools();
  const placing = drawing("harmonic-xabcd", at([100, 200, 50]), { dataState: "placing" });
  // Third point (index 2, B past X) still follows the pointer and is NOT placed yet
  const res = pattern.patternValidation(placing);
  assert.deepEqual(res.warnings, []);

  // Once placed, it emits b-past-x
  const placed = drawing("harmonic-xabcd", at([100, 200, 50]), { dataState: "ready" });
  assert.ok(codes(pattern.patternValidation(placed)).includes("b-past-x"));
});

test("CE#817: harmonic-abcd validates alternation, monotonic time, BC/AB, CD/BC and exposes timeRatio", async () => {
  const pattern = await loadExtendedDrawingTools();
  const valid = drawing("harmonic-abcd", at([200, 150, 180, 130]));
  const resValid = pattern.patternValidation(valid);
  assert.deepEqual(resValid.warnings, []);
  assert.equal(resValid.timeRatio, 1);

  const bad = drawing("harmonic-abcd", [
    { time: 10, price: 200 },
    { time: 20, price: 150 },
    { time: 15, price: 220 },
    { time: 40, price: 190 },
  ]);
  const badCodes = codes(pattern.patternValidation(bad));
  assert.ok(badCodes.includes("time-not-monotonic"));
  assert.ok(badCodes.includes("bc-ab-outside-range"));
  assert.ok(badCodes.includes("cd-bc-outside-range"));
});

test("CE#817: Elliott impulse & secondary wave checks", async () => {
  const pattern = await loadExtendedDrawingTools();
  const clean = drawing("elliott-impulse", at([100, 200, 150, 350, 250, 400]));
  const resClean = pattern.patternValidation(clean);
  assert.deepEqual(resClean.warnings, []);
  assert.equal(resClean.timeRatio, 1);

  const w3Short = drawing("elliott-impulse", at([100, 200, 150, 195, 160, 250]));
  assert.ok(codes(pattern.patternValidation(w3Short)).includes("wave-3-below-wave-1"));

  const diag = drawing("elliott-impulse", at([100, 200, 150, 250, 140, 300]), { waveDiagonal: true });
  assert.ok(codes(pattern.patternValidation(diag)).includes("diagonal-wave-4-past-wave-2"));
  assert.ok(!codes(pattern.patternValidation(diag)).includes("wave-4-past-wave-1-end"));

  // Triangle expanding leg check
  const expanding = drawing("elliott-triangle", at([100, 200, 150, 280]));
  assert.ok(codes(pattern.patternValidation(expanding)).includes("triangle-leg-expanding"));
});

test("CE#817: Wyckoff accumulation and distribution flag inverted event prices", async () => {
  const pattern = await loadExtendedDrawingTools();
  const badAcc = drawing(
    "wyckoff-accumulation",
    at([200, 220, 190, 195, 250, 180]),
    { pointLabels: ["PS", "SC", "AR", "ST", "Spring", "SOS"] },
  );
  const accCodes = codes(pattern.patternValidation(badAcc));
  assert.ok(accCodes.includes("wyckoff-sc-above-ps"));
  assert.ok(accCodes.includes("wyckoff-ar-not-above-sc"));
  assert.ok(accCodes.includes("wyckoff-spring-not-below-sc"));
  assert.ok(accCodes.includes("wyckoff-sos-not-above-ar"));

  const badDist = drawing(
    "wyckoff-distribution",
    at([300, 280, 310, 290, 250, 320]),
    { pointLabels: ["PSY", "BC", "AR", "ST", "UTAD", "SOW"] },
  );
  const distCodes = codes(pattern.patternValidation(badDist));
  assert.ok(distCodes.includes("wyckoff-bc-below-psy"));
  assert.ok(distCodes.includes("wyckoff-ar-not-below-bc"));
  assert.ok(distCodes.includes("wyckoff-utad-not-above-bc"));
  assert.ok(distCodes.includes("wyckoff-sow-not-below-ar"));
});
