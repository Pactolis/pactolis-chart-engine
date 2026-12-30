#!/usr/bin/env node
// @ts-check
// CE #842: the same charts on the page and in engine workers, 1, 4 and 8 at a time, with live
// trades and real mouse input. One command, no test runner; writes results.json and summary.md.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { BENCHMARK_EXIT, benchmarkExitCode } from "./benchmarkExit.mjs";

const HELP = `Usage: npm run benchmark:engine-worker -- [options]

Compares charts on the main thread with the same charts in engine workers.

Options:
  --charts LIST     Chart counts, e.g. 1,4,8 (default: 1,4,8)
  --repeats N       Repeats of every combination, at least 3 for a verdict (default: 3)
  --seconds N       Length of one measurement (default: 10)
  --gpu NAME        webgl2 | webgpu | canvas2d (default: webgl2)
  --trades N        Live trades per second and chart (default: 100)
  --channel NAME    Installed browser to use, e.g. chrome or msedge (default: the Chromium Playwright installs)
  --output PATH     Folder for results.json and summary.md (default: benchmark-results/engine-worker)
  --headed          Show the browser window
  --software        Allow drawing without a graphics card; checks the command, measures nothing
  --help            Show this help`;

/** @typedef {"page" | "shared" | "each"} Mode */
/**
 * @typedef {object} Run
 * @property {number} charts
 * @property {Mode} mode
 * @property {number} repeat
 * @property {string} backend what the charts drew with
 * @property {number} blockingMs what long tasks on the page's thread took beyond 50 ms each
 * @property {number} longestTaskMs
 * @property {number} pageFrameP95 time between frames of the page's thread
 * @property {number} chartFrameP95 time between frames of the slowest thread that draws charts
 * @property {number} inputToPaintP95
 * @property {number} inputs
 * @property {number | null} memoryMb page and workers together
 */

const MODES = /** @type {const} */ ({ page: "main thread", shared: "up to 3 charts per worker", each: "a worker per chart" });
const METRICS = /** @type {const} */ ([
  ["blockingMs", "Main thread blocked (ms)", 0],
  ["longestTaskMs", "Longest task (ms)", 0],
  ["pageFrameP95", "Page frame interval p95 (ms)", 1],
  ["chartFrameP95", "Chart frame interval p95 (ms)", 1],
  ["inputToPaintP95", "Input to paint p95 (ms)", 1],
  ["memoryMb", "Memory (MB)", 0],
]);

const VIEWPORT = { width: 1920, height: 1080 };
const MARKETS = ["btcusdt", "ethusdt", "solusdt", "avaxusdt", "xauusdt", "xagusdt", "clusdt", "bnbusdt"].map((name) => `BINANCE_FUTURES:${name}`);

/** @param {string[]} argv */
export function parseOptions(argv) {
  const { values } = parseArgs({ args: argv, options: {
    charts: { type: "string", default: "1,4,8" }, repeats: { type: "string", default: "3" }, seconds: { type: "string", default: "10" },
    gpu: { type: "string", default: "webgl2" }, trades: { type: "string", default: "100" }, channel: { type: "string" },
    output: { type: "string", default: "benchmark-results/engine-worker" },
    headed: { type: "boolean", default: false }, software: { type: "boolean", default: false }, help: { type: "boolean", default: false },
  } });
  const number = (/** @type {string} */ name, /** @type {string} */ text, /** @type {number} */ min, /** @type {number} */ max) => {
    const value = Number(text);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} takes a whole number from ${min} to ${max}`);
    return value;
  };
  if (!["webgl2", "webgpu", "canvas2d"].includes(values.gpu)) throw new Error("--gpu takes webgl2, webgpu or canvas2d");
  return {
    ...values,
    charts: [...new Set(values.charts.split(",").map((text) => number("charts", text, 1, MARKETS.length)))],
    repeats: number("repeats", values.repeats, 1, 20),
    seconds: number("seconds", values.seconds, 1, 120),
    trades: number("trades", values.trades, 0, 5000),
  };
}

/**
 * Every combination once per repeat. The order turns around each time, so that a machine warming
 * up does not favour the same mode every time.
 * @param {readonly number[]} charts @param {number} repeats
 */
export function planRuns(charts, repeats) {
  const combinations = charts.flatMap((count) => /** @type {Mode[]} */ (count === 1 ? ["page", "each"] : ["page", "shared", "each"])
    .map((mode) => ({ charts: count, mode })));
  return Array.from({ length: repeats }, (_, i) => (i % 2 ? combinations.toReversed() : combinations)
    .map((combination) => ({ ...combination, repeat: i + 1 }))).flat();
}

/** @param {readonly number[]} values @param {number} share */
export function percentile(values, share) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)] ?? 0;
}

/** @param {readonly (number | null)[]} values */
export function median(values) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? /** @type {number} */ (sorted[middle]) : (/** @type {number} */ (sorted[middle - 1]) + /** @type {number} */ (sorted[middle])) / 2;
}

/** Why the numbers say nothing about speed; empty when they do. @param {{ renderer: string, backends: readonly string[], gpu: string, repeats: number }} facts */
export function invalidReasons({ renderer, backends, gpu, repeats }) {
  const reasons = [];
  if (/swiftshader|llvmpipe|softpipe|basic render|software/i.test(renderer)) reasons.push(`the browser draws in software (${renderer})`);
  if (!renderer) reasons.push("the browser does not name its graphics card");
  const others = [...new Set(backends)].filter((backend) => backend !== gpu);
  if (others.length > 0) reasons.push(`charts drew with ${others.join(", ")} instead of ${gpu}`);
  if (repeats < 3) reasons.push("fewer than 3 repeats");
  return reasons;
}

/** @param {{ meta: Record<string, any>, runs: readonly Run[], invalid: readonly string[] }} report */
export function formatSummary({ meta, runs, invalid }) {
  const lines = [
    "# Charts on the main thread and in engine workers",
    "",
    invalid.length > 0 ? `**Not evidence of speed:** ${invalid.join("; ")}.` : "Measured on a graphics card.",
    "",
    `- Graphics card: ${meta.renderer || "unknown"}`,
    `- Processor: ${meta.cpu}`,
    `- Browser: ${meta.browser} on ${meta.platform}`,
    `- Commit: ${meta.commit}`,
    `- Load: ${meta.seconds} s per run, ${meta.trades} trades per second and chart, ${meta.gpu}, viewport ${meta.viewport}`,
    `- Repeats: ${meta.repeats}; each cell is the median, with the lowest and highest run in brackets`,
  ];
  for (const count of [...new Set(runs.map((run) => run.charts))]) {
    const modes = /** @type {Mode[]} */ (Object.keys(MODES)).filter((mode) => runs.some((run) => run.charts === count && run.mode === mode));
    lines.push("", `## ${count} ${count === 1 ? "chart" : "charts"}`, "", `| Metric | ${modes.map((mode) => MODES[mode]).join(" | ")} |`, `| --- |${" ---: |".repeat(modes.length)}`);
    for (const [metric, label, digits] of METRICS) {
      const cells = modes.map((mode) => {
        const values = runs.filter((run) => run.charts === count && run.mode === mode).map((run) => run[metric]);
        const known = values.filter((value) => value !== null);
        const middle = median(values);
        if (middle === null) return "not available";
        return `${middle.toFixed(digits)} (${Math.min(...known).toFixed(digits)} to ${Math.max(...known).toFixed(digits)})`;
      });
      lines.push(`| ${label} | ${cells.join(" | ")} |`);
    }
  }
  lines.push(
    "",
    "Input to paint runs from the event to the end of the frame that drew it; the time the graphics card and the",
    "screen take after that is in neither mode. Moves the browser or the page merged count from the oldest one.",
  );
  return `${lines.join("\n")}\n`;
}

/** Drags, zooms and hovers over every chart in turn until the time is up. @param {import("@playwright/test").Page} page @param {number} charts @param {number} seconds */
async function useCharts(page, charts, seconds) {
  const boxes = await page.evaluate((count) => Array.from({ length: count }, (_, i) => {
    const { left, top, width, height } = /** @type {HTMLElement} */ (document.getElementById(`chart-${i}`)).getBoundingClientRect();
    return { left, top, width, height };
  }), charts);
  const end = Date.now() + seconds * 1000;
  for (let turn = 0; Date.now() < end; turn++) {
    const box = /** @type {(typeof boxes)[number]} */ (boxes[turn % boxes.length]);
    const at = (/** @type {number} */ x, /** @type {number} */ y) => /** @type {const} */ ([box.left + box.width * x, box.top + box.height * y]);
    await page.mouse.move(...at(0.3, 0.4));
    await page.mouse.down();
    await page.mouse.move(...at(0.6, 0.45), { steps: 30 });
    await page.mouse.move(...at(0.3, 0.4), { steps: 30 });
    await page.mouse.up();
    for (const delta of [-60, -60, 60, 60]) await page.mouse.wheel(0, delta);
    await page.mouse.move(...at(0.7, 0.6), { steps: 20 });
  }
}

/**
 * @param {import("@playwright/test").Browser} browser @param {string} base
 * @param {ReturnType<typeof parseOptions>} options @param {{ charts: number, mode: Mode, repeat: number }} plan
 */
async function measure(browser, base, options, plan) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const { buildHeatmapPanBars } = await import("../harness/heatmapPanBenchmark.mjs");
    const { bars } = buildHeatmapPanBars({ barsCount: 1000, levelsPerBar: 24, basePrice: 59600 });
    await page.route(/\/history\?/, (route) => route.fulfill({ json: { ok: true, data: { bars } } }));
    await page.goto(`${base}harness/?gpu=${options.gpu}`);
    const backends = await page.evaluate(async ({ mode, markets }) => {
      const { openCharts } = await import(/** @type {any} */ ("/harness/engineCharts.ts"));
      const charts = openCharts({ mode, states: markets.map((market) => ({ market, chartType: "footprint" })) });
      /** @type {any} */ (window).__charts = charts;
      const ready = () => charts.every((/** @type {any} */ chart) => chart.surface.status === "ready"
        && chart.root.querySelector("[data-testid=chart-hook]").getAttribute("data-history-loading") === "false");
      const deadline = performance.now() + 60_000;
      while (!ready()) {
        const failed = charts.flatMap((/** @type {any} */ chart) => chart.problems);
        if (failed.length > 0) throw new Error(failed.join("\n"));
        if (performance.now() > deadline) throw new Error("the charts did not open");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const chart of charts) await chart.probe("settled");
      return charts.map((/** @type {any} */ chart) => chart.root.querySelector("[data-testid=chart-hook]").getAttribute("data-gpu-backend"));
    }, { mode: plan.mode, markets: MARKETS.slice(0, plan.charts) });

    await page.evaluate(async ({ perSecond, price }) => {
      const { measurePage } = await import(/** @type {any} */ ("/harness/engineCharts.ts"));
      const charts = /** @type {any} */ (window).__charts;
      // One chart answers for its whole thread: the page, the shared worker, or its own worker.
      const threads = new Map(charts.map((/** @type {any} */ chart) => [chart.worker(), chart]));
      const marketsOn = (/** @type {unknown} */ thread) =>
        charts.filter((/** @type {any} */ chart) => chart.worker() === thread).map((/** @type {any} */ chart) => chart.market);
      /** @type {any} */ (window).__measured = { page: measurePage(), threads: [...threads.values()] };
      for (const [thread, chart] of threads) {
        await chart.probe("startMeasure");
        if (perSecond > 0) await chart.probe("startTrades", { markets: marketsOn(thread), perSecond, price });
      }
    }, { perSecond: options.trades, price: /** @type {{ c: number }} */ (bars.at(-1)).c });
    await useCharts(page, plan.charts, options.seconds);
    const measured = await page.evaluate(async () => {
      const { page: watch, threads } = /** @type {any} */ (window).__measured;
      const own = watch.stop();
      const chartThreads = [];
      for (const chart of threads) chartThreads.push(await chart.probe("stopMeasure"));
      const measureMemory = /** @type {any} */ (performance).measureUserAgentSpecificMemory;
      const memory = typeof measureMemory === "function"
        ? await Promise.race([measureMemory.call(performance).then((/** @type {any} */ result) => result.bytes, () => null), new Promise((resolve) => setTimeout(resolve, 30_000, null))])
        : null;
      return { own, chartThreads, memory, problems: /** @type {any} */ (window).__charts.flatMap((/** @type {any} */ chart) => chart.problems) };
    });
    if (errors.length + measured.problems.length > 0) throw new Error([...errors, ...measured.problems].join("\n"));
    const delays = measured.chartThreads.flatMap(({ inputToPaint }) => inputToPaint);
    if (delays.length === 0) throw new Error("no input reached the charts");
    /** @type {Run} */
    const run = {
      ...plan,
      backend: [...new Set(backends)].join(", "),
      blockingMs: measured.own.blockingMs,
      longestTaskMs: measured.own.longestTaskMs,
      pageFrameP95: percentile(measured.own.frameIntervals, 0.95),
      chartFrameP95: Math.max(...measured.chartThreads.map(({ frameIntervals }) => percentile(frameIntervals, 0.95))),
      inputToPaintP95: percentile(delays, 0.95),
      inputs: delays.length,
      memoryMb: measured.memory === null ? null : measured.memory / 1024 / 1024,
    };
    return run;
  } finally {
    await page.close();
  }
}

/** The graphics card WebGL draws with. @param {import("@playwright/test").Browser} browser @param {string} base */
async function readRenderer(browser, base) {
  const page = await browser.newPage();
  try {
    await page.goto(`${base}harness/blank.html`);
    return await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
    });
  } finally {
    await page.close();
  }
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  const { chromium } = await import("@playwright/test");
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: false,
    cacheDir: "node_modules/.vite-harness",
    logLevel: "error",
    // The memory reading, which counts workers too, needs an isolated page; that also gives a finer clock.
    server: { host: "127.0.0.1", port: 0, headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } },
  });
  await server.listen();
  let browser = null;
  try {
    const base = /** @type {string} */ (server.resolvedUrls?.local[0]);
    browser = await chromium.launch({
      headless: !options.headed,
      // The full browser, headless or not: Playwright's separate headless shell cannot read the memory of a page and its workers.
      ...(process.env.CHROMIUM_PATH && !options.channel ? { executablePath: process.env.CHROMIUM_PATH } : { channel: options.channel ?? "chromium" }),
      args: [
        ...(options.software
          ? ["--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader", "--use-vulkan=swiftshader"]
          : ["--use-gl=angle", "--use-angle=default", "--ignore-gpu-blocklist"]),
        "--enable-unsafe-webgpu",
        "--enable-blink-features=ForceEagerMeasureMemory",
      ],
    });
    const renderer = await readRenderer(browser, base);
    const software = invalidReasons({ renderer, backends: [], gpu: options.gpu, repeats: 3 });
    if (software.length > 0 && !options.software) {
      console.error(`Nothing was measured: ${software.join("; ")}. Pass --software to run anyway.`);
      process.exitCode = benchmarkExitCode({ hardwareValid: false });
      return;
    }
    const plan = planRuns(options.charts, options.repeats);
    /** @type {Run[]} */
    const runs = [];
    for (const [index, step] of plan.entries()) {
      const run = await measure(browser, base, options, step);
      runs.push(run);
      console.log(`${index + 1}/${plan.length} ${step.charts} charts, ${MODES[step.mode]}: `
        + `input to paint ${run.inputToPaintP95.toFixed(1)} ms, main thread blocked ${run.blockingMs.toFixed(0)} ms, ${run.backend}`);
    }
    const meta = {
      createdAt: new Date().toISOString(),
      commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      renderer, cpu: `${cpus()[0]?.model.trim() ?? "unknown"}, ${cpus().length} threads`,
      browser: browser.version(), platform: process.platform, viewport: `${VIEWPORT.width}x${VIEWPORT.height}`,
      gpu: options.gpu, seconds: options.seconds, trades: options.trades, repeats: options.repeats,
    };
    const invalid = invalidReasons({ renderer, backends: runs.map((run) => run.backend), gpu: options.gpu, repeats: options.repeats });
    const report = { meta, valid: invalid.length === 0, invalid, runs };
    const folder = resolve(options.output);
    await mkdir(folder, { recursive: true });
    await writeFile(resolve(folder, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(resolve(folder, "summary.md"), formatSummary(report));
    console.log(`\nresults: ${resolve(folder, "results.json")}\nsummary: ${resolve(folder, "summary.md")}`);
    // With --software only the command itself is on trial.
    process.exitCode = benchmarkExitCode({ hardwareValid: report.valid || options.software });
  } finally {
    await browser?.close();
    await server.close();
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = BENCHMARK_EXIT.failed;
  });
}
