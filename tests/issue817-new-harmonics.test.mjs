import test from "node:test";
import assert from "node:assert/strict";
import { PriceRange } from "../dist/core/model/priceRange.js";
import { DrawingManager, HARMONIC_PATTERN_IDS, loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";
import { normalizeDrawing, vertexLimits } from "../dist/features/drawings/drawingPrimitives.js";
import { getDrawingTool } from "../dist/features/drawings/toolRegistry.js";

const MARKET = "BINANCE_FUTURES:btcusdt";
const view = {
  area: { left: 0, top: 0, width: 800, height: 600 },
  colWidth: 8,
  xOfIndex: (index) => index * 8,
  indexOfX: (x) => x / 8,
  yOfPrice: (price) => 600 - price,
  priceRange() { return new PriceRange(0, 600); },
};
const timeCtx = { indexForTime: (t) => t, timeForIndex: (i) => i };
const screenOf = (p) => ({ x: 8 * p.time + 4, y: 600 - p.price });
const at = (prices) => prices.map((price, index) => ({ time: 10 + index * 10, price }));
const mirrored = (prices) => prices.map((price) => 300 - price);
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

// Pure geometric pattern samples derived directly from Fibonacci ratios.
const NEN_STAR = [100, 200, 150, 280, 51.04]; // AB/XA=0.5, XC/XA=1.8, CD/XC=1.272
const FIVE_ZERO = [150, 100, 161.8, 61.8, 111.8]; // AB/XA=1.236 (B past X), BC/AB=1.618, CD/BC=0.5
const THREE_DRIVES = [100, 200, 138.2, 216.8, 168.2, 230.0]; // A/1=0.618, 2/A=1.272, B/2=0.618, 3/B=1.272

test("CE#817: only nen-star and 5-0 are added to HARMONIC_PATTERN_IDS (no anti-* patterns)", async () => {
  const pattern = await loadExtendedDrawingTools();
  assert.deepEqual(
    [...HARMONIC_PATTERN_IDS],
    ["gartley", "bat", "alt-bat", "butterfly", "crab", "deep-crab", "shark", "cypher", "nen-star", "5-0"],
  );
  assert.equal(HARMONIC_PATTERN_IDS.some((id) => id.startsWith("anti-")), false);
  assert.deepEqual(pattern.HARMONIC_PATTERNS.map((p) => p.id), HARMONIC_PATTERN_IDS);
});

test("CE#817: nen-star matches rising and falling, respects boundary tolerance, auto checks base 8 first", async () => {
  const pattern = await loadExtendedDrawingTools();
  assert.equal(pattern.matchHarmonicPattern(at(NEN_STAR)), "nen-star");
  assert.equal(pattern.matchHarmonicPattern(at(mirrored(NEN_STAR))), "nen-star");

  // Boundary: D = 1.272 * 1.05 = 1.3356 matches; 1.272 * 1.052 does not
  const onLimit = [100, 200, 150, 280, 280 - 1.272 * 1.05 * 180];
  const pastLimit = [100, 200, 150, 280, 280 - 1.272 * 1.052 * 180];
  assert.equal(pattern.matchHarmonicPattern(at(onLimit), 0.05), "nen-star");
  assert.equal(pattern.matchHarmonicPattern(at(pastLimit), 0.05), null);

  // D past outer PRZ bound triggers d-past-invalidation
  const invalidated = pattern.patternValidation(drawing("harmonic-xabcd", at(pastLimit), { harmonicPattern: "nen-star" }));
  assert.ok(invalidated.warnings.some((w) => w.code === "d-past-invalidation"));
});

test("CE#817: 5-0 allows B past X without rejecting shape or emitting b-past-x", async () => {
  const pattern = await loadExtendedDrawingTools();
  assert.equal(pattern.matchHarmonicPattern(at(FIVE_ZERO)), "5-0");
  assert.equal(pattern.matchHarmonicPattern(at(mirrored(FIVE_ZERO))), "5-0");

  const valid = pattern.patternValidation(drawing("harmonic-xabcd", at(FIVE_ZERO)));
  assert.equal(valid.warnings.some((w) => w.code === "b-past-x"), false);
  assert.equal(valid.warnings.some((w) => w.code === "c-past-a"), false);
  assert.equal(valid.warnings.some((w) => w.code === "d-past-invalidation"), false);
  assert.equal(valid.invalidationPrice, 61.8);

  // Explicit 5-0 while D is beyond C flags d-past-invalidation
  const brokenD = pattern.patternValidation(
    drawing("harmonic-xabcd", at([150, 100, 161.8, 61.8, 50]), { harmonicPattern: "5-0" }),
  );
  assert.ok(brokenD.warnings.some((w) => w.code === "d-past-invalidation"));

  // D target zone uses CD/BC = 0.5
  const [zone] = pattern.harmonicTargets(at(FIVE_ZERO).slice(0, 4), 0.05, "5-0");
  assert.ok(zone);
  assert.equal(zone.pattern, "5-0");
  assert.ok(FIVE_ZERO[4] >= zone.low && FIVE_ZERO[4] <= zone.high);
});

test("CE#817: three-drives supports placement, handles, selection, duplicate, undo/redo, serialize and snapshot", async () => {
  const pattern = await loadExtendedDrawingTools();
  assert.equal(getDrawingTool("three-drives").group, "patterns");
  assert.deepEqual(vertexLimits("three-drives"), { min: 4, max: 6 });

  const points = at(THREE_DRIVES);
  const manager = new DrawingManager(() => {});
  manager.setMarket(MARKET);
  manager.setHitTestContext(view, timeCtx);
  manager.setTool("three-drives");

  for (const point of points) {
    manager.pointerDown(point, screenOf(point));
    manager.pointerUp();
  }
  assert.equal(manager.hasDraft(), false);
  const [saved] = manager.list();
  assert.equal(saved.type, "three-drives");
  assert.deepEqual(saved.points, points);

  // Snapshot & validation
  const snap = pattern.patternSnapshot(saved);
  assert.deepEqual(snap.points.map((p) => p.label), ["0", "1", "A", "2", "B", "3"]);
  assert.deepEqual(snap.ratios.map((r) => r.name), ["A/1", "2/A", "B/2", "3/B"]);
  assert.deepEqual(snap.validation.warnings, []);
  assert.equal(snap.validation.timeRatio, 1);

  // Selection, duplicate, undo/redo, serialize/restore
  assert.equal(manager.hitTestAt(points[1], screenOf(points[1]))?.id, saved.id);
  manager.select(saved.id);
  manager.duplicateSelected();
  assert.equal(manager.list().length, 2);
  manager.undo();
  assert.equal(manager.list().length, 1);
  manager.redo();
  assert.equal(manager.list().length, 2);

  const original = manager.list();
  const json = JSON.stringify(original);
  const restored = new DrawingManager(() => {});
  restored.replace(JSON.parse(json).map(normalizeDrawing));
  const restoredList = restored.list();
  assert.deepEqual(
    JSON.parse(JSON.stringify(restoredList)),
    JSON.parse(JSON.stringify(original.map(normalizeDrawing))),
  );
  assert.deepEqual(
    restoredList.map(({ id, type, points }) => ({ id, type, points })),
    original.map(({ id, type, points }) => ({ id, type, points })),
  );
  const restoredJson = JSON.stringify(restoredList);
  const restoredAgain = new DrawingManager(() => {});
  restoredAgain.replace(JSON.parse(restoredJson).map(normalizeDrawing));
  assert.equal(JSON.stringify(restoredAgain.list()), restoredJson);
});
