#!/usr/bin/env node
// @ts-check
// Runs the pan/zoom benchmark on two checkouts of this repository, in turns on the same machine,
// and fails when the second one is clearly slower (CE #679).
//
// Hosted CI has no GPU, so absolute frame times there say nothing about a user's machine. The
// ratio between two versions on one runner does: it covers the main-thread cost of pan, zoom and
// live updates. It does not cover GPU shader cost; that still needs `npm run benchmark:heatmap-pan`
// on a machine with a GPU.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Files that define what is measured. When they differ, the two reports are not comparable. */
export const BENCHMARK_INPUTS = [
  "tests/browser/heatmap-pan-benchmark.spec.ts",
  "harness/heatmapPanBenchmark.mjs",
];

/** A phase fails only when it is this much slower in the median, and in every single pairing of runs. */
export const REGRESSION_RULE = Object.freeze({ medianRatio: 1.3, minimumDeltaMs: 0.5 });

/** A "slower" answer from fewer runs than this is measured again up to it before it counts (CE #845). */
export const CONFIRMATION_RUNS = 3;

/** @param {readonly number[]} values */
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * One number per chart count and phase: the mean of the median frame time over all conditions.
 * Single conditions have few frames, so their own medians are too noisy to gate on.
 * @typedef {{ chartCount: number, phase: string, frameMs: { p50Ms: number } }} PanResult
 * @param {{ results: readonly PanResult[] }} report
 * @returns {Map<string, number>}
 */
export function phaseTimes(report) {
  /** @type {Map<string, number[]>} */
  const groups = new Map();
  for (const { chartCount, phase, frameMs } of report.results) {
    const key = `${chartCount} chart${chartCount > 1 ? "s" : ""}, ${phase}`;
    groups.set(key, [...(groups.get(key) ?? []), frameMs.p50Ms]);
  }
  return new Map([...groups].map(([key, values]) => [key, values.reduce((sum, value) => sum + value, 0) / values.length]));
}

/**
 * @param {readonly { results: readonly PanResult[] }[]} baseReports
 * @param {readonly { results: readonly PanResult[] }[]} headReports
 */
export function compareReports(baseReports, headReports) {
  if (baseReports.length === 0 || headReports.length === 0) throw new Error("both sides need at least one report");
  const base = baseReports.map(phaseTimes);
  const head = headReports.map(phaseTimes);
  return [...base[0].keys()].map((phase) => {
    const read = (/** @type {Map<string, number>} */ times) => {
      const value = times.get(phase);
      if (value === undefined || !(value > 0)) throw new Error(`no measurement for "${phase}"`);
      return value;
    };
    const baseMs = base.map(read);
    const headMs = head.map(read);
    const ratio = median(headMs) / median(baseMs);
    return {
      phase,
      baseMs,
      headMs,
      ratio,
      regressed: ratio >= REGRESSION_RULE.medianRatio
        && median(headMs) - median(baseMs) >= REGRESSION_RULE.minimumDeltaMs
        && Math.min(...headMs) > Math.max(...baseMs),
    };
  });
}

/**
 * Measures both versions in turns. Fewer than `CONFIRMATION_RUNS` turns can only pass a change:
 * when they say "slower", the missing turns run too and the verdict comes from all of them.
 * @param {number} runs
 * @param {(side: "base" | "head", run: number) => { results: readonly PanResult[] }} measure
 */
export function measureAndCompare(runs, measure) {
  /** @type {{ results: readonly PanResult[] }[]} */
  const baseReports = [];
  /** @type {{ results: readonly PanResult[] }[]} */
  const headReports = [];
  const measureUntil = (/** @type {number} */ total) => {
    for (let run = baseReports.length + 1; run <= total; run++) {
      // Taking turns also keeps a checkout from starting its dev server while its previous one still exits.
      baseReports.push(measure("base", run));
      headReports.push(measure("head", run));
    }
    return compareReports(baseReports, headReports);
  };
  let rows = measureUntil(runs);
  if (runs < CONFIRMATION_RUNS && rows.some((row) => row.regressed)) rows = measureUntil(CONFIRMATION_RUNS);
  return { rows, runs: baseReports.length, regressed: rows.some((row) => row.regressed) };
}

/** @param {ReturnType<typeof compareReports>} rows */
export function comparisonTable(rows) {
  const list = (/** @type {readonly number[]} */ values) => values.map((value) => value.toFixed(2)).join(" / ");
  return [
    "| Charts, phase | Base, ms per run | This change, ms per run | Ratio of medians | Result |",
    "|---|---|---|---|---|",
    ...rows.map((row) => `| ${row.phase} | ${list(row.baseMs)} | ${list(row.headMs)} | ${row.ratio.toFixed(2)} | ${row.regressed ? "SLOWER" : "ok"} |`),
  ].join("\n");
}

/**
 * @param {string} baseDir
 * @param {string} headDir
 */
export function benchmarkInputsMatch(baseDir, headDir) {
  return BENCHMARK_INPUTS.every((file) => {
    try {
      return readFileSync(join(baseDir, file), "utf8") === readFileSync(join(headDir, file), "utf8");
    } catch {
      return false;
    }
  });
}

/**
 * @param {string} root
 * @param {string} reportPath
 */
function runBenchmark(root, reportPath) {
  const child = spawnSync(process.execPath, [
    join(root, "node_modules/@playwright/test/cli.js"),
    "test",
    "--project=heatmap-pan-benchmark",
    "--workers=1",
    "--reporter=line",
  ], {
    cwd: root,
    env: { ...process.env, HEATMAP_PAN_BENCHMARK_REPORT_PATH: reportPath },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (child.status !== 0) {
    throw new Error(`the pan benchmark failed in ${root}\n${child.stdout ?? ""}\n${child.stderr ?? ""}`);
  }
  return JSON.parse(readFileSync(reportPath, "utf8"));
}

/** @param {readonly string[]} argv */
export function parseArgs(argv) {
  const options = { base: "", head: ".", runs: 3, output: "benchmark-results/pan-comparison" };
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (value === undefined) throw new Error(`${flag} requires a value`);
    if (flag === "--base") options.base = value;
    else if (flag === "--head") options.head = value;
    else if (flag === "--output-dir") options.output = value;
    else if (flag === "--runs") options.runs = Number(value);
    else throw new Error(`Unknown option: ${flag}`);
  }
  if (!options.base) throw new Error("--base DIR is required");
  if (!Number.isInteger(options.runs) || options.runs < 2) throw new Error("--runs needs a whole number of at least 2");
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const [baseDir, headDir, output] = [options.base, options.head, options.output].map((path) => resolve(path));
  mkdirSync(output, { recursive: true });
  const publish = (/** @type {string} */ text) => {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Pan and zoom benchmark\n\n${text}\n`);
  };

  if (!benchmarkInputsMatch(baseDir, headDir)) {
    runBenchmark(headDir, join(output, "head-1.json"));
    publish("The benchmark itself differs between the two versions, so there is nothing to compare. It ran and passed once.");
    return;
  }

  const { rows, runs, regressed } = measureAndCompare(options.runs, (side, run) =>
    runBenchmark(side === "base" ? baseDir : headDir, join(output, `${side}-${run}.json`)));
  writeFileSync(join(output, "comparison.json"), `${JSON.stringify(rows, null, 2)}\n`);
  publish(comparisonTable(rows) + (runs > options.runs ? `\n\n${options.runs} runs said "slower", so this verdict comes from ${runs}.` : ""));
  if (regressed) process.exitCode = 1;
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
