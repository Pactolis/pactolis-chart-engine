import test from "node:test";
import assert from "node:assert/strict";
import { configDecimals, placeVerticalLabels, priceDecimals } from "../dist/core/axisLabelUtils.js";

test("placeVerticalLabels preserves source price order while resolving collisions", () => {
  const labels = placeVerticalLabels([
    { id: "lower-cluster-a", desiredY: 72, priority: 100, boxH: 14 },
    { id: "lower-cluster-b", desiredY: 72, priority: 90, boxH: 14 },
    { id: "lower-cluster-c", desiredY: 72, priority: 80, boxH: 14 },
    { id: "higher-level", desiredY: 18, priority: 40, boxH: 14 },
  ], 0, 90, 2);

  const higher = labels.find((label) => label.id === "higher-level");
  const lowerLabels = labels.filter((label) => label.id.startsWith("lower-cluster"));
  assert.ok(higher);
  assert.ok(lowerLabels.length >= 1);
  assert.ok(lowerLabels.every((label) => higher.y < label.y));
});

test("placeVerticalLabels keeps displayed labels non-overlapping", () => {
  const boxH = 14;
  const gap = 2;
  const labels = placeVerticalLabels(
    Array.from({ length: 12 }, (_, index) => ({
      id: `label-${index}`,
      desiredY: 40 + index,
      priority: 100 - index,
      boxH,
    })),
    0,
    100,
    gap
  );

  for (let index = 1; index < labels.length; index += 1) {
    assert.ok(
      labels[index].y - labels[index - 1].y >= boxH + gap - 1e-6,
      `labels ${index - 1} and ${index} overlap`
    );
  }
});

test("CE #860: price labels get the fewest decimals that write the price step out in full", () => {
  const steps = [
    [0.25, 2], [0.125, 3], [0.0025, 4], [0.01, 2], [2.5e-5, 6], [4.9999999999999903e-6, 6],
    [1, 0], [5, 0], [50, 0], [2.5, 1], [0.1 + 0.2, 1], [100_000.25 - 100_000, 2], [1e-8, 8],
  ];
  for (const [step, decimals] of steps) assert.equal(priceDecimals(step), decimals, `step ${step}`);
  assert.equal((100.25).toFixed(priceDecimals(0.25)), "100.25");
  assert.equal(configDecimals({ priceStep: 0.25 }), 2);
  assert.equal(configDecimals({ priceStep: 0.25, pricePrecision: 1 }), 1, "a known precision still wins");
});

test("CE #860: a step no decimal count writes out keeps its magnitude, and an unusable one gets none", () => {
  assert.equal(priceDecimals(1 / 3), 1);
  assert.equal(priceDecimals(1 / 300), 3);
  assert.equal(priceDecimals(1e-12), 10);
  for (const step of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(priceDecimals(step), 0);
});
