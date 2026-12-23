import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  BENCHMARK_INPUTS,
  benchmarkInputsMatch,
  compareReports,
  comparisonTable,
  parseArgs,
  phaseTimes,
} from "../scripts/pan-regression-check.mjs";

/** A report with the given pan times per condition and a fixed zoom time. */
const report = (...panMs) => ({
  results: [
    ...panMs.map((p50Ms) => ({ chartCount: 1, phase: "pan", frameMs: { p50Ms } })),
    { chartCount: 2, phase: "zoom", frameMs: { p50Ms: 4 } },
  ],
});
const regressed = (base, head) => compareReports(base, head).filter((row) => row.regressed).map((row) => row.phase);

test("CE#679: conditions of one phase become one number", () => {
  assert.deepEqual([...phaseTimes(report(4, 8))], [["1 chart, pan", 6], ["2 charts, zoom", 4]]);
});

test("CE#679: a clear, repeated slowdown fails only its own phase", () => {
  const base = [report(6), report(6.2), report(5.9)];
  assert.deepEqual(regressed(base, [report(9), report(8.8), report(9.3)]), ["1 chart, pan"]);
  assert.match(comparisonTable(compareReports(base, [report(9), report(8.8), report(9.3)])), /1 chart, pan .* SLOWER/);
});

test("CE#679: noise, small changes and speedups pass", () => {
  const base = [report(6), report(6.2), report(5.9)];
  assert.deepEqual(regressed(base, [report(9), report(6.1), report(9.3)]), [], "one run was as fast as the base");
  assert.deepEqual(regressed(base, [report(6.8), report(6.9), report(7)]), [], "below the ratio");
  assert.deepEqual(regressed(base, [report(3), report(3), report(3)]), [], "faster");
  assert.deepEqual(regressed([report(0.3), report(0.3)], [report(0.6), report(0.6)]), [], "a doubling of 0.3 ms");
});

test("CE#679: missing measurements are an error, not a pass", () => {
  assert.throws(() => compareReports([], [report(1)]), /at least one report/);
  assert.throws(() => compareReports([report(1)], [{ results: [] }]), /no measurement for "1 chart, pan"/);
  assert.throws(() => compareReports([report(1)], [report(Number.NaN)]), /no measurement/);
  assert.throws(() => parseArgs([]), /--base/);
  assert.throws(() => parseArgs(["--base", "x", "--runs", "1"]), /--runs/);
});

test("CE#679: versions with a different benchmark are not compared", () => {
  const root = mkdtempSync(join(tmpdir(), "ce-679-"));
  try {
    const write = (side, text) => {
      for (const file of BENCHMARK_INPUTS) {
        mkdirSync(dirname(join(root, side, file)), { recursive: true });
        writeFileSync(join(root, side, file), text);
      }
    };
    write("a", "same");
    write("b", "same");
    write("c", "other");
    assert.equal(benchmarkInputsMatch(join(root, "a"), join(root, "b")), true);
    assert.equal(benchmarkInputsMatch(join(root, "a"), join(root, "c")), false);
    assert.equal(benchmarkInputsMatch(join(root, "missing"), join(root, "a")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
