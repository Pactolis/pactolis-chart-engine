import test from "node:test";
import assert from "node:assert/strict";
import { formatSummary, invalidReasons, median, parseOptions, percentile, planRuns } from "../scripts/engine-worker-benchmark.mjs";

test("CE #842: the comparison runs 1, 4 and 8 charts three times, each mode in both orders", () => {
  const { charts, repeats, gpu } = parseOptions([]);
  assert.deepEqual([charts, repeats, gpu], [[1, 4, 8], 3, "webgl2"]);
  const plan = planRuns(charts, repeats);
  assert.equal(plan.length, 3 * (2 + 3 + 3));
  assert.deepEqual(plan.slice(0, 2), [{ charts: 1, mode: "page", repeat: 1 }, { charts: 1, mode: "each", repeat: 1 }]);
  assert.deepEqual(plan.slice(8, 10), [{ charts: 8, mode: "each", repeat: 2 }, { charts: 8, mode: "shared", repeat: 2 }]);
  assert.throws(() => parseOptions(["--charts", "0"]), /whole number/);
  assert.throws(() => parseOptions(["--charts", "9"]), /1 to 8/);
  assert.throws(() => parseOptions(["--gpu", "best"]), /webgl2/);
});

test("CE #842: software drawing, another backend or too few repeats is no evidence of speed", () => {
  const valid = { renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)", backends: ["webgl2"], gpu: "webgl2", repeats: 3 };
  assert.deepEqual(invalidReasons(valid), []);
  for (const renderer of ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))", "ANGLE (Microsoft, Microsoft Basic Render Driver)", "llvmpipe (LLVM 15)", ""]) {
    assert.equal(invalidReasons({ ...valid, renderer }).length, 1, renderer);
  }
  assert.match(invalidReasons({ ...valid, backends: ["webgl2", "canvas2d"] })[0], /canvas2d instead of webgl2/);
  assert.match(invalidReasons({ ...valid, repeats: 2 })[0], /3 repeats/);
});

test("CE #842: the summary gives the median and the spread of every metric per chart count", () => {
  assert.deepEqual([percentile([], 0.95), percentile([5, 1, 3], 0.95), median([3, 1, 2]), median([4, 1]), median([null])], [0, 5, 2, 2.5, null]);
  const run = (mode, repeat, blockingMs) => ({
    charts: 4, mode, repeat, blockingMs, longestTaskMs: 60, pageFrameP95: 16.7, chartFrameP95: 16.8, inputToPaintP95: 12.34, inputs: 900, memoryMb: null,
  });
  const runs = [run("page", 1, 300), run("page", 2, 100), run("page", 3, 200), run("shared", 1, 0)];
  const meta = { renderer: "card", cpu: "cpu", browser: "1", platform: "win32", commit: "abc", seconds: 10, trades: 100, gpu: "webgl2", viewport: "1x1", repeats: 3 };
  const summary = formatSummary({ meta, runs, invalid: [] });
  assert.match(summary, /\| Metric \| main thread \| up to 3 charts per worker \|/);
  assert.match(summary, /\| Main thread blocked \(ms\) \| 200 \(100 to 300\) \| 0 \(0 to 0\) \|/);
  assert.match(summary, /\| Input to paint p95 \(ms\) \| 12\.3 \(12\.3 to 12\.3\)/);
  assert.match(summary, /\| Memory \(MB\) \| not available \|/);
  assert.match(summary, /Measured on a graphics card/);
  assert.match(formatSummary({ meta, runs, invalid: ["the browser draws in software"] }), /\*\*Not evidence of speed:\*\* the browser draws in software\./);
});
