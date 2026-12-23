import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyPixelParity, rowFailure } from "../harness/gpuMatrix/verdict.mjs";
import { BENCHMARK_EXIT, benchmarkExitCode } from "../scripts/benchmarkExit.mjs";
import { checkDefaultImportGraph, relativeImports } from "../scripts/check-default-import-graph.mjs";
import { exportCoverageProblems } from "../scripts/check-exports.mjs";
import { matchTestFiles } from "../scripts/run-tests.mjs";
import { specClosures, selectTests } from "../scripts/select-ci-tests.mjs";

function withFiles(files, work) {
  const root = mkdtempSync(join(tmpdir(), "ce-g-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const done = () => rmSync(root, { recursive: true, force: true });
  try {
    const result = work(root);
    if (result instanceof Promise) return result.finally(done);
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}

test("CE#697: a pattern that matches no test file fails the run", () => {
  assert.deepEqual(matchTestFiles("tests/ce-g-*.test.mjs"), ["tests/ce-g-ci-gates.test.mjs"]);
  assert.deepEqual(matchTestFiles("./tests/ce-g-ci-gates.test.mjs"), ["tests/ce-g-ci-gates.test.mjs"]);
  assert.deepEqual(matchTestFiles("tests/none-*.test.mjs"), []);
  assert.deepEqual(matchTestFiles("no-such-dir/**/*.test.mjs"), []);
  withFiles({ "tests/a.test.mjs": "", "tests/deep/er/b.test.mjs": "", "tests/c.spec.ts": "" }, (root) => {
    assert.deepEqual(matchTestFiles("tests/**/*.test.mjs", root), ["tests/a.test.mjs", "tests/deep/er/b.test.mjs"]);
  });
  // Every *.test.mjs under tests/ is what `npm test` selects.
  const all = readdirSync("tests", { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".test.mjs"));
  assert.equal(matchTestFiles("tests/**/*.test.mjs").length, all.length);

  const run = spawnSync(process.execPath, ["scripts/run-tests.mjs", "tests/none-*.test.mjs"], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /NO_TEST_FILES_MATCH/);
  withFiles({}, (root) => {
    symlinkSync(resolve("scripts/run-tests.mjs"), join(root, "linked.mjs"));
    const linked = spawnSync(process.execPath, [join(root, "linked.mjs"), "tests/none-*.test.mjs"], { encoding: "utf8" });
    assert.notEqual(linked.status, 0, "a start through a symlink must not exit 0 without tests");
  });
});

test("CE#698 CE#699 CE#703: only a measured, passing benchmark exits 0", () => {
  const code = benchmarkExitCode;
  assert.equal(code({ childStatus: 0, hardwareValid: true }), BENCHMARK_EXIT.ok);
  assert.equal(code({ childStatus: 0, hardwareValid: true, decisions: ["GO", "GO"] }), BENCHMARK_EXIT.ok);
  assert.equal(code({ childStatus: 1, hardwareValid: true, decisions: ["GO"] }), 1);
  assert.equal(code({ childStatus: null, hardwareValid: true }), BENCHMARK_EXIT.failed);
  assert.equal(code({ childStatus: 0, hardwareValid: false }), BENCHMARK_EXIT.notEvaluated);
  assert.equal(code({ hardwareValid: true, decisions: ["NO_GO", "NOT_EVALUATED_INCOMPLETE"] }), BENCHMARK_EXIT.notEvaluated);
  assert.equal(code({ hardwareValid: true, decisions: ["GO", "NO_GO"] }), BENCHMARK_EXIT.noGo);
  for (const name of readdirSync("scripts").filter((file) => /-benchmark\.mjs$/.test(file))) {
    assert.match(readFileSync(`scripts/${name}`, "utf8"), /process\.exitCode = benchmarkExitCode\(/, name);
  }
});

test("CE#699: hardware specs report an invalid GPU as skipped", () => {
  for (const name of readdirSync("tests/browser").filter((file) => file.endsWith(".spec.ts"))) {
    const source = readFileSync(`tests/browser/${name}`, "utf8");
    if (!/CHART_GPU_BENCHMARK_MODE/.test(source)) continue;
    assert.match(source, /test\.skip\([^;]*Hardware mode without a valid GPU/, name);
  }
});

test("CE#709: matrix parity does not depend on run order and every rejection fails the run", () => {
  const row = { issue: 604, dpr: 1, storage: "runs", grouped: true };
  const variant = { row, repeat: 1, status: "measured", device: "software", hashes: ["a"] };
  const control = { row: { ...row, grouped: false }, repeat: 1, status: "measured", device: "software", hashes: ["b"] };
  for (const results of [[control, variant], [variant, control]]) {
    const copy = results.map((result) => ({ ...result }));
    applyPixelParity(copy);
    const rejected = copy.find((result) => result.row.grouped);
    assert.equal(rejected.status, "rejected-pixel-difference");
    assert.equal(rowFailure(rejected), "pixel difference");
    assert.equal(rowFailure(rejected, { expectRejected: [604] }), null);
    assert.equal(rowFailure(rejected, { expectRejected: [602] }), "pixel difference");
  }
  const alone = [{ ...variant }];
  applyPixelParity(alone);
  assert.equal(rowFailure(alone[0]), "pixel parity not measured");
  assert.match(rowFailure(control, { requireHardware: true }), /not hardware/);
  assert.equal(rowFailure({ ...control, device: "hardware" }, { requireHardware: true }), null);
});

test("CE#700 CE#708: the exports map cannot be emptied and new modules need a decision", () => {
  const chart = { default: "./dist/features/chart/ChartRuntime.js" };
  const worker = { default: "./dist/features/chart/worker/chartWorkerRuntime.js" };
  const map = { "./features/chart/ChartRuntime": chart, "./features/chart/worker/chartWorkerRuntime": worker };
  const sources = ["features/chart/ChartRuntime", "features/chart/worker/chartWorkerRuntime"];
  assert.deepEqual(exportCoverageProblems(map, sources, []), []);
  assert.equal(exportCoverageProblems({}, [], []).length, 2);
  assert.match(exportCoverageProblems(map, [...sources, "core/new"], [])[0], /core\/new: add it/);
  assert.deepEqual(exportCoverageProblems(map, [...sources, "core/new"], ["core/new"]), []);
  assert.match(exportCoverageProblems(map, sources, ["core/gone"])[0], /not in src/);
  assert.match(exportCoverageProblems(map, sources, [sources[0]])[0], /exported and listed/);
});

test("CE#701: a changed spec in a subdirectory is selected", () => {
  withFiles({ "tests/browser/v2/new.spec.ts": "", "tests/browser/old.spec.ts": "" }, (root) => {
    const plan = selectTests(["tests/browser/v2/new.spec.ts"], specClosures(root));
    assert.deepEqual(plan.specs, ["tests/browser/v2/new.spec.ts"]);
  });
});

test("CE#702: imports come from syntax, not from text", () => {
  assert.deepEqual(
    relativeImports(`import{a}from"./a.js";export*from"./b.js";import"./c.js";export{d}from'./d.js';import x,{y}from"pkg";
/* import e from "./e.js" */ // export * from "./f.js"
const text = 'import g from "./g.js"'; const later = () => import("./h.js");`),
    { staticSpecifiers: ["./a.js", "./b.js", "./c.js", "./d.js"], dynamicSpecifiers: ["./h.js"] },
  );
});

test("CE#716: a module behind import() may not also be on the default graph", async () => {
  const files = {
    "features/chart/ChartRuntime.js": 'import "./helper.js"; export const load = () => import("./brandNew.js");',
    "features/chart/helper.js": "export {};",
    "features/chart/brandNew.js": "export {};",
    "features/chart/worker/chartWorkerRuntime.js": "export {};",
    "features/indicators/registry.js": "export {};",
  };
  await withFiles(files, async (root) => {
    assert.equal((await checkDefaultImportGraph({ distDir: root, quiet: true })).ok, true);
    writeFileSync(join(root, "features/chart/helper.js"), 'import "./brandNew.js";');
    const result = await checkDefaultImportGraph({ distDir: root, quiet: true });
    assert.equal(result.ok, false);
    assert.deepEqual(result.forbiddenViolations, [{ entry: "features/chart/ChartRuntime.js", module: "features/chart/brandNew.js" }]);
  });
});

test("CE#717: every spec keeps the CHROMIUM_PATH browser", () => {
  for (const name of readdirSync("tests/browser", { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".spec.ts"))) {
    assert.doesNotMatch(readFileSync(`tests/browser/${name}`, "utf8"), /launchOptions: \{/, `${name}: use chromiumLaunchOptions()`);
  }
});
