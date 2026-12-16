import test from "node:test";
import assert from "node:assert/strict";
import { classify, issues, matrix, summarize, dirtyRanges } from "../harness/gpuMatrix/plan.mjs";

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
      const key = JSON.stringify(row);
      assert.ok(!seen.has(key));
      seen.add(key);
      assert.ok(seen.has(JSON.stringify(baseline)));
    }
  }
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
