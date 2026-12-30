import test from "node:test";
import assert from "node:assert/strict";
import { classify, issues, matrix, presets, summarize, dirtyRanges } from "../harness/gpuMatrix/plan.mjs";
import { baselineRow, rowFailure } from "../harness/gpuMatrix/verdict.mjs";
import { buildCells } from "../harness/gpuMatrix/cells.mjs";
import { FOOTPRINT_MIN_COL_WIDTH } from "../dist/core/render/chartLod.js";

test("GPU matrix distinguishes missing samples, software adapters and hardware", () => {
  assert.equal(summarize([]), null);
  assert.deepEqual(summarize([8, 1, 2]), { n: 3, p50: 2, p95: 8, p99: 8 });
  assert.equal(classify("ANGLE (Intel, SwiftShader)"), "software");
  assert.equal(classify("AMD", true), "software");
  assert.equal(classify(""), "unknown");
  assert.equal(classify("AMD Radeon AI PRO R9700"), "hardware");
});

test("GPU matrix includes control rows before every experimental variant", () => {
  for (const full of [false, true]) {
    const plan = matrix(full);
    assert.deepEqual([...new Set(plan.map(r => r.issue))], issues);
    const seen = new Set();
    for (const row of plan) {
      const baseline = { ...row };
      if (row.limit) baseline.limit = 256;
      if (row.strategy) baseline.strategy = "span";
      if (row.grouped) baseline.grouped = false;
      if (row.enabled) baseline.enabled = false;
      if (row.storage === "auto") baseline.storage = "runs";
      if (row.heatmap) baseline.heatmap = "off";
      if (row.layout) baseline.layout = "engine";
      if (row.variant) baseline.variant = "today";
      if (row.reduction) baseline.reduction = false;
      const key = JSON.stringify(row);
      assert.ok(!seen.has(key));
      seen.add(key);
      assert.ok(seen.has(JSON.stringify(baseline)));
    }
  }
});

test("every row a preset runs is compared with a control row of the same preset", () => {
  for (const [name, { keep, seconds, repeats }] of Object.entries(presets)) {
    const rows = matrix(true).filter(keep);
    const keys = new Set(rows.map(row => JSON.stringify(row)));
    for (const row of rows) {
      const baseline = baselineRow(row);
      if (baseline) assert.ok(keys.has(JSON.stringify(baseline)), `${name}: ${JSON.stringify(row)}`);
    }
    // Loading, warm-up and readback take about three seconds on top of the samples.
    assert.ok(rows.length * repeats * (seconds + 3) <= 20 * 60, name);
  }
});

test("#649 storage candidates must match the control pixels, except 16-bit values", () => {
  const verdict = layout => rowFailure({ row: { issue: 649, study: "layouts", layout }, status: "measured", pixelMatch: false });
  assert.equal(verdict("tile64x64"), "pixel difference");
  assert.equal(verdict("sparse"), "pixel difference");
  assert.equal(verdict("half"), null);
});

test("#649 synthetic book is the same on every run and has the asked depth", () => {
  const book = buildCells(60, 200);
  assert.deepEqual(book, buildCells(60, 200));
  assert.equal(book.length, 200);
  const depth = book.reduce((sum, column) => sum + column.length, 0) / book.length;
  assert.ok(depth > 40 && depth < 80, `${depth} cells per bar`);
});

test("#635 range planner copies whole records, merges short gaps and never drops the tail at the call limit", () => {
  const before = new Float32Array(80000);
  const after = before.slice();
  assert.deepEqual(dirtyRanges(before, after, 0), []);
  after[1] = after[79999] = 1;
  assert.deepEqual(dirtyRanges(before, after, 0), [[0, 1], [9999, 10000]]);
  after[8] = after[40] = 1;
  assert.deepEqual(dirtyRanges(before, after, 0), [[0, 2], [5, 6], [9999, 10000]]);
  assert.deepEqual(dirtyRanges(before, after, 4), [[0, 6], [9999, 10000]]);
  for (let i = 0; i < after.length; i += 64) after[i] = 7;
  const ranges = dirtyRanges(before, after, 0);
  assert.equal(ranges.length, 32);
  for (const [first, end] of ranges) before.set(after.subarray(first * 8, end * 8), first * 8);
  assert.deepEqual(before, after);
});

test("footprint-wide rows keep colWidth >= FOOTPRINT_MIN_COL_WIDTH, drop 1000 bars, and stay under 20 min", () => {
  const { keep, seconds, repeats } = presets["footprint-wide"];
  const rows = matrix(true).filter(keep);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.notEqual(row.visibleBars, 1000, `1000-bar row must be removed: ${JSON.stringify(row)}`);
    assert.ok(
      row.viewportWidth / row.visibleBars >= FOOTPRINT_MIN_COL_WIDTH,
      `colWidth < ${FOOTPRINT_MIN_COL_WIDTH}: ${JSON.stringify(row)}`,
    );
  }
  assert.ok(
    rows.some(row => row.visibleBars === 640 && row.viewportWidth === 3840 && row.viewportHeight === 2160),
    "640x2160 scene must be present to distinguish 16 MiB vs 32 MiB",
  );
  assert.ok(rows.length * repeats * (seconds + 3) <= 20 * 60, "footprint-wide exceeds 20 min budget");
});
