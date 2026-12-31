#!/usr/bin/env node
// @ts-check
// CE #842, #848: the same charts on the page and in engine workers, 1, 4 and 8 at a time, under a
// light and a heavy load, with live trades and real mouse input. One command, no test runner; it
// writes results.json and summary.md after every run, so an interrupted one keeps what it has.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildHeatmapPanBars } from "../harness/heatmapPanBenchmark.mjs";
import { LIVE_CHART_STEP, buildLiveChartData } from "../harness/liveChartData.mjs";
import { BENCHMARK_EXIT, benchmarkExitCode } from "./benchmarkExit.mjs";
import {
  DIAGNOSIS, LOADS, MODES, busyTime, formatSummary, histogram, inputSteps, invalidReasons, lateShare, median, missingParts,
  percentile, planDiagnosis, planRuns, screenClock, splitMemory, unequalInputs,
} from "./engineWorkerReport.mjs";

/** @typedef {import("./engineWorkerReport.mjs").Load} Load */
/** @typedef {import("./engineWorkerReport.mjs").Mode} Mode */
/** @typedef {import("./engineWorkerReport.mjs").Measured} Measured */
/** @typedef {import("./engineWorkerReport.mjs").Report} Report */

const HELP = `Usage: npm run benchmark:engine-worker -- [options]

Compares charts on the main thread with the same charts in engine workers.

Options:
  --loads LIST      light (footprint), heavy (footprint, heatmap, five indicators) or both (default: light,heavy)
  --charts LIST     Chart counts, e.g. 1,4,8 (default: 1,4,8)
  --repeats N       Repeats of every combination, at least 3 for a verdict (default: 3)
  --seconds N       Length of one measurement (default: 10)
  --minutes N       Leave out the runs that do not fit into this many minutes (default: 25)
  --rate N          Mouse moves and wheel steps per second (default: 60)
  --no-diagnosis    Leave out the short part about where late frames come from
  --gpu NAME        webgl2 | webgpu | canvas2d (default: webgl2)
  --trades N        Live trades per second and chart (default: 100)
  --channel NAME    Installed browser to use, e.g. chrome or msedge (default: the Chromium Playwright
                    installs; without it, an installed Chrome or Edge)
  --output PATH     Folder for results.json and summary.md (default: benchmark-results/engine-worker)
  --headed          Show the browser window
  --software        Allow drawing without a graphics card; checks the command, measures nothing
  --help            Show this help`;

const VIEWPORT = { width: 1920, height: 1080 };
const SMALL = { width: 480, height: 270 };
const DIAGNOSIS_SECONDS = 4;
/** Tasks and marks; what a worker's canvas and the page hand over; what the display compositor shows. */
export const TRACED = ["disabled-by-default-devtools.timeline", "blink.user_timing", "blink", "disabled-by-default-devtools.timeline.frame", "viz"];
/** Fewer drawings than this found on the screen, and the trace does not say how long they took. */
const SHOWN_SHARE = 0.95;
/** On top of its measurement a run may take this long; a browser that hangs ends the run, not the command. */
const RUN_ALLOWANCE_MS = 90_000;
const MARKETS = ["btcusdt", "ethusdt", "solusdt", "avaxusdt", "xauusdt", "xagusdt", "clusdt", "bnbusdt"].map((name) => `BINANCE_FUTURES:${name}`);

/** @param {string[]} argv */
export function parseOptions(argv) {
  const { values } = parseArgs({ args: argv, allowNegative: true, options: {
    loads: { type: "string", default: "light,heavy" }, charts: { type: "string", default: "1,4,8" },
    repeats: { type: "string", default: "3" }, seconds: { type: "string", default: "10" }, minutes: { type: "string", default: "25" },
    rate: { type: "string", default: "60" }, diagnosis: { type: "boolean", default: true },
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
  const loads = [...new Set(values.loads.split(","))];
  if (loads.some((load) => !(load in LOADS))) throw new Error("--loads takes light, heavy or both with a comma");
  return {
    ...values,
    loads: /** @type {Load[]} */ (loads),
    charts: [...new Set(values.charts.split(",").map((text) => number("charts", text, 1, MARKETS.length)))],
    repeats: number("repeats", values.repeats, 1, 20),
    seconds: number("seconds", values.seconds, 1, 120),
    minutes: number("minutes", values.minutes, 1, 600),
    rate: number("rate", values.rate, 1, 1000),
    trades: number("trades", values.trades, 0, 5000),
  };
}

/** What the page's data endpoints answer. @param {Load} load */
function loadData(load) {
  if (load === "heavy") return { ...buildLiveChartData(), priceStep: LIVE_CHART_STEP };
  return { bars: buildHeatmapPanBars({ barsCount: 1000, levelsPerBar: 24, basePrice: 59600 }).bars, books: [], priceStep: 10 };
}

/** @param {import("@playwright/test").Page} page @param {Load} load @param {ReturnType<typeof loadData>} data */
async function serveData(page, load, { bars, books, priceStep }) {
  const contentType = "application/json";
  const from = bars[0]?.t;
  const to = bars.at(-1)?.t;
  const history = JSON.stringify({ ok: true, data: { bars }, ...(load === "heavy" ? { meta: {
    schemaVersion: 1, generatedAt: Date.now(), footprint: { available: true, allowed: true, priceStep },
    footprintCoverage: { status: "complete", requestedFrom: from, requestedTo: to, coveredFrom: from, coveredThrough: to },
  } } : {}) });
  await page.route(/\/history\?/, (route) => route.fulfill({ contentType, body: history }));
  await page.route(/\/api\/orderbook\/heatmap\?/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const range = { from: Number(query.get("from")), to: Number(query.get("to")) };
    return route.fulfill({ contentType, body: JSON.stringify({ ok: true, data: {
      schemaVersion: 1, generatedAt: Date.now(), base: "BTC", source: query.get("source"), resolution: query.get("resolution"),
      bucketStep: priceStep, ...range, bars: books.filter(({ t }) => t >= range.from && t <= range.to),
    } }) });
  });
}

/**
 * Sends the steps at a fixed rate, whether or not the page keeps up, so that every mode gets the
 * same input. The browser handles them in this order.
 * @param {import("@playwright/test").Page} page @param {ReturnType<typeof inputSteps>} steps @param {number} rate
 */
async function useCharts(page, steps, rate) {
  const cdp = await page.context().newCDPSession(page);
  /** @type {unknown} */
  let failure;
  const answers = [];
  const start = performance.now();
  for (const [index, { type, x, y, pressed, deltaY }] of steps.entries()) {
    const wait = start + (index * 1000) / rate - performance.now();
    if (wait > 0) await sleep(wait);
    if (failure) break;
    const button = pressed || type === "mouseReleased" ? "left" : "none";
    answers.push(cdp.send("Input.dispatchMouseEvent", {
      type, x, y, button, buttons: pressed ? 1 : 0,
      ...(type === "mouseWheel" ? { deltaX: 0, deltaY } : {}),
      ...(type === "mousePressed" || type === "mouseReleased" ? { clickCount: 1 } : {}),
    }).catch((error) => { failure ??= error; }));
  }
  await Promise.all(answers);
  if (failure) throw failure;
  await cdp.detach();
}

/**
 * @typedef {object} MeasureOptions
 * @property {Load} load
 * @property {number} charts
 * @property {Mode} mode
 * @property {string} gpu
 * @property {number} seconds
 * @property {number} rate
 * @property {number} trades
 * @property {number} displayFrameMs
 * @property {boolean} [small] draw one small chart in a corner instead of filling the window
 * @property {boolean} [presentSceneOnly]
 * @property {{ width: number, height: number }} [viewport]
 * @property {ReturnType<typeof loadData>} [data] instead of the load's own
 * @property {{ everyMs: number, forMs: number }} [slowPage] keeps the page's thread busy, for the test that this shows
 */

/**
 * Opens the charts, uses them and says what that cost.
 * @param {import("@playwright/test").Browser} browser @param {string} base @param {MeasureOptions} options
 * @returns {Promise<Measured>}
 */
export async function measure(browser, base, options) {
  const { load, charts, mode, gpu, rate, trades, displayFrameMs, slowPage, small = false, presentSceneOnly = false, data = loadData(load) } = options;
  const page = await browser.newPage({ viewport: options.viewport ?? VIEWPORT });
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await serveData(page, load, data);
    await page.goto(`${base}harness/?gpu=${gpu}`);
    const { backends, boxes } = await page.evaluate(async ({ mode, markets, busy, priceStep, size, presentSceneOnly }) => {
      const { busyChartState, openCharts } = await import(/** @type {any} */ ("/harness/engineCharts.ts"));
      const states = await Promise.all(markets.map((market) => busy ? busyChartState(market) : { market, chartType: "footprint" }));
      const charts = openCharts({ mode, states, priceStep, presentSceneOnly, ...(size ? { size } : {}) });
      /** @type {any} */ (window).__charts = charts;
      const hook = (/** @type {any} */ chart) => chart.root.querySelector("[data-testid=chart-hook]");
      const ready = () => charts.every((/** @type {any} */ chart) => chart.surface.status === "ready" && hook(chart).getAttribute("data-history-loading") === "false");
      const deadline = performance.now() + 60_000;
      while (!ready()) {
        const failed = charts.flatMap((/** @type {any} */ chart) => chart.problems);
        if (failed.length > 0) throw new Error(failed.join("\n"));
        if (performance.now() > deadline) throw new Error("the charts did not open");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (busy) await Promise.all(charts.map((/** @type {any} */ chart) => chart.probe("showHeatmap", priceStep)));
      for (const chart of charts) await chart.probe("settled");
      return {
        backends: charts.map((/** @type {any} */ chart) => hook(chart).getAttribute("data-gpu-backend")),
        boxes: charts.map((/** @type {any} */ chart) => {
          const { left, top, width, height } = chart.root.getBoundingClientRect();
          return { left, top, width, height };
        }),
      };
    }, { mode, markets: MARKETS.slice(0, charts), busy: load === "heavy", priceStep: data.priceStep, size: small ? SMALL : null, presentSceneOnly });

    await browser.startTracing(page, { categories: TRACED });
    const steps = inputSteps(boxes, options.seconds * rate);
    /** @type {any} */
    let measured;
    let trace;
    try {
      await page.evaluate(async ({ perSecond, price, even, slowPage }) => {
        const { measurePage } = await import(/** @type {any} */ ("/harness/engineCharts.ts"));
        const charts = /** @type {any} */ (window).__charts;
        // One chart answers for its whole thread: the page, the shared worker, or its own worker.
        const threads = new Map(charts.map((/** @type {any} */ chart) => [chart.worker(), chart]));
        const marketsOn = (/** @type {unknown} */ thread) =>
          charts.filter((/** @type {any} */ chart) => chart.worker() === thread).map((/** @type {any} */ chart) => chart.market);
        /** @type {any} */ (window).__measured = { page: measurePage(), threads: [...threads.values()] };
        for (const [thread, chart] of threads) {
          await chart.probe("startMeasure");
          if (perSecond > 0) await chart.probe("startTrades", { markets: marketsOn(thread), perSecond, price, even });
        }
        if (slowPage) {
          setInterval(() => {
            const end = performance.now() + slowPage.forMs;
            while (performance.now() < end) { /* busy */ }
          }, slowPage.everyMs);
        }
      }, { perSecond: trades, price: /** @type {{ c: number }} */ (data.bars.at(-1)).c, even: load === "heavy", slowPage });
      await useCharts(page, steps, rate);
      measured = await page.evaluate(async () => {
        const { page: watch, threads } = /** @type {any} */ (window).__measured;
        watch.end();
        const chartThreads = [];
        for (const chart of threads) chartThreads.push(await chart.probe("stopMeasure"));
        return { own: await watch.result(), startedAt: watch.startedAt, chartThreads, problems: /** @type {any} */ (window).__charts.flatMap((/** @type {any} */ chart) => chart.problems) };
      });
    } finally {
      trace = await browser.stopTracing();
    }
    if (errors.length + measured.problems.length > 0) throw new Error([...errors, ...measured.problems].join("\n"));
    const memory = await page.evaluate(async () => {
      const measureMemory = /** @type {any} */ (performance).measureUserAgentSpecificMemory;
      if (typeof measureMemory !== "function") return null;
      return Promise.race([
        measureMemory.call(performance).then((/** @type {any} */ { bytes, breakdown }) => ({ bytes, breakdown }), () => null),
        new Promise((resolve) => setTimeout(resolve, 30_000, null)),
      ]);
    });
    if (load === "heavy") {
      const pixels = await page.evaluate(async () => {
        const answers = [];
        for (const chart of /** @type {any} */ (window).__charts) answers.push(await chart.probe("drawnPixels"));
        return answers;
      });
      const blank = pixels.flatMap((drawn, index) => {
        const missing = missingParts(drawn);
        return missing.length > 0 ? [`chart ${index + 1} did not draw: ${missing.join(", ")} (${JSON.stringify(drawn)})`] : [];
      });
      if (blank.length > 0) throw new Error(blank.join("; "));
    }

    const { traceEvents } = JSON.parse(trace.toString());
    const busy = busyTime(traceEvents, "engine-benchmark-start", "engine-benchmark-end");
    /** @type {{ settledInputs: { time: number, settled: number, drawing: string | null }[], inputs: number, draws: number, frameIntervals: number[] }[]} */
    const chartThreads = measured.chartThreads;
    const delays = chartThreads.flatMap(({ settledInputs }) => settledInputs.map(({ time, settled }) => settled - time));
    if (delays.length === 0) throw new Error("no input reached the charts");
    const onScreen = screenClock(traceEvents, { mark: "engine-benchmark-start", epoch: measured.startedAt });
    const shown = chartThreads.flatMap(({ settledInputs }) => settledInputs.flatMap(({ time, drawing }) => {
      if (drawing === null) return [];
      const at = onScreen(drawing);
      return [at === null ? null : at - time];
    }));
    if (process.env.DBG) { const mk = new Map(traceEvents.filter((e) => e.cat?.includes('blink.user_timing')).map((e) => [e.name, e])); const st = mk.get('engine-benchmark-start'); for (const i of chartThreads[0].settledInputs.slice(60, 75)) { const m = mk.get(i.drawing); console.log('DBG', (i.time - measured.startedAt).toFixed(2), 'settled', (i.settled - measured.startedAt).toFixed(2), i.drawing, 'mark', m && ((m.ts - st.ts) / 1000).toFixed(2), m?.args && JSON.stringify(m.args).slice(0,120), 'screen', (onScreen(i.drawing) - measured.startedAt).toFixed(2)); } }
    const toScreen = shown.filter((delay) => delay !== null);
    const knowsScreen = toScreen.length > 0 && toScreen.length >= shown.length * SHOWN_SHARE;
    const { frameIntervals, ...own } = measured.own;
    const slowest = (/** @type {(intervals: number[]) => number} */ of) => Math.max(...chartThreads.map((thread) => of(thread.frameIntervals)));
    return {
      backend: [...new Set(backends)].join(", "),
      seconds: busy.seconds,
      mainBusy: busy.page,
      workerBusy: Math.max(0, ...busy.workers),
      workersBusy: busy.workers.reduce((sum, worker) => sum + worker, 0),
      ...own,
      pageFrameP50: percentile(frameIntervals, 0.5),
      pageFrameP95: percentile(frameIntervals, 0.95),
      pageFrameLate: lateShare(frameIntervals, displayFrameMs),
      chartFrameP50: slowest((intervals) => percentile(intervals, 0.5)),
      chartFrameP95: slowest((intervals) => percentile(intervals, 0.95)),
      chartFrameLate: slowest((intervals) => lateShare(intervals, displayFrameMs)),
      inputToScreenP50: knowsScreen ? percentile(toScreen, 0.5) : null,
      inputToScreenP95: knowsScreen ? percentile(toScreen, 0.95) : null,
      inputToDrawnP50: percentile(delays, 0.5),
      inputToDrawnP95: percentile(delays, 0.95),
      drawsPerSecond: chartThreads.reduce((sum, { draws }) => sum + draws, 0) / charts / busy.seconds,
      inputsSent: steps.filter(({ type }) => type === "mouseMoved" || type === "mouseWheel").length,
      inputs: chartThreads.reduce((sum, { inputs }) => sum + inputs, 0),
      ...splitMemory(/** @type {any} */ (memory)),
      frames: { page: histogram(frameIntervals), chart: histogram(chartThreads.flatMap((thread) => thread.frameIntervals)) },
    };
  } finally {
    // A page that hangs would keep this waiting; the browser is replaced after a failed run anyway.
    await Promise.race([page.close().catch(() => undefined), sleep(5_000, undefined, { ref: false })]);
  }
}

/** The graphics card WebGL draws with, and how long the display shows a frame. @param {import("@playwright/test").Browser} browser @param {string} base */
async function readDisplay(browser, base) {
  const page = await browser.newPage();
  try {
    await page.goto(`${base}harness/blank.html`);
    return await page.evaluate(async () => {
      const gl = document.createElement("canvas").getContext("webgl2");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      /** @type {number[]} */
      const frames = [];
      while (frames.length < 61) frames.push(await new Promise((resolve) => requestAnimationFrame(resolve)));
      return { renderer: gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "", intervals: frames.slice(1).map((time, i) => time - /** @type {number} */ (frames[i])) };
    });
  } finally {
    await page.close();
  }
}

/** @param {ReturnType<typeof parseOptions>} options */
async function launch({ channel, headed, software }) {
  const { chromium } = await import("@playwright/test");
  const settings = {
    headless: !headed,
    args: [
      ...(software
        ? ["--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader", "--use-vulkan=swiftshader"]
        : ["--use-gl=angle", "--use-angle=default", "--ignore-gpu-blocklist"]),
      "--enable-unsafe-webgpu",
      "--enable-blink-features=ForceEagerMeasureMemory",
    ],
  };
  if (process.env.CHROMIUM_PATH && !channel) return { name: "CHROMIUM_PATH", browser: await chromium.launch({ ...settings, executablePath: process.env.CHROMIUM_PATH }) };
  // The full browser, headless or not: Playwright's separate headless shell cannot read the memory of a page and its workers.
  const channels = channel ? [channel] : ["chromium", "chrome", "msedge"];
  for (const name of channels) {
    try {
      return { name, browser: await chromium.launch({ ...settings, channel: name }) };
    } catch (error) {
      // Only a browser that is not there makes way for the next one.
      if (!/executable doesn't exist|is not found/i.test(String(error)) || name === channels.at(-1)) throw error;
      console.log(`${name} is not installed, trying ${channels[channels.indexOf(name) + 1]}`);
    }
  }
  throw new Error("no browser");
}

function readCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  const started = performance.now();
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: false,
    cacheDir: "node_modules/.vite-harness",
    logLevel: "error",
    // The memory reading, which counts workers too, needs an isolated page; that also gives a finer clock.
    server: { host: "127.0.0.1", port: 0, headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } },
  });
  await server.listen();
  /** @type {import("@playwright/test").Browser | null} */
  let browser = null;
  try {
    const base = /** @type {string} */ (server.resolvedUrls?.local[0]);
    const launched = await launch(options);
    browser = launched.browser;
    const { renderer, intervals } = await readDisplay(browser, base);
    const software = invalidReasons({ renderer, backends: [], gpu: options.gpu, repeats: 3 });
    if (software.length > 0 && !options.software) {
      console.error(`Nothing was measured: ${software.join("; ")}. Pass --software to run anyway.`);
      process.exitCode = benchmarkExitCode({ hardwareValid: false });
      return;
    }
    const displayFrameMs = median(intervals) ?? 1000 / 60;
    const { gpu, seconds, trades, rate, repeats } = options;
    /** @type {Report} */
    const report = {
      meta: {
        createdAt: new Date().toISOString(), commit: readCommit(), renderer,
        cpu: `${cpus()[0]?.model.trim() ?? "unknown"}, ${cpus().length} threads`,
        browser: `${browser.version()} (${launched.name})`, platform: process.platform, viewport: `${VIEWPORT.width}x${VIEWPORT.height}`,
        gpu, seconds, trades, rate, repeats, displayFrameMs,
      },
      complete: false, valid: false, invalid: [], failures: [], runs: [], diagnosis: [],
    };
    const folder = resolve(options.output);
    await mkdir(folder, { recursive: true });
    const save = async (/** @type {boolean} */ complete) => {
      const { runs, diagnosis, failures } = report;
      const unequal = unequalInputs(runs);
      const unseen = [...runs, ...diagnosis].filter(({ inputToScreenP50 }) => inputToScreenP50 === null).length;
      report.complete = complete;
      report.invalid = [
        ...invalidReasons({ renderer, backends: [...runs, ...diagnosis].map(({ backend }) => backend), gpu, repeats }),
        ...(unseen > 0 ? [`in ${unseen} runs the browser's trace does not say when the drawings got to the screen`] : []),
        ...(unequal.length > 0 ? [`the modes painted different numbers of inputs (${unequal.join("; ")})`] : []),
      ];
      report.valid = complete && failures.length === 0 && report.invalid.length === 0;
      report.meta.minutes = (performance.now() - started) / 60_000;
      await writeFile(resolve(folder, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
      await writeFile(resolve(folder, "summary.md"), formatSummary(report));
    };

    const plan = [
      ...(options.diagnosis ? planDiagnosis(repeats) : []).map(({ variant, repeat }) => ({
        what: `diagnosis, ${DIAGNOSIS[variant].label}`, seconds: Math.min(seconds, DIAGNOSIS_SECONDS),
        settings: { load: /** @type {Load} */ ("light"), charts: 1, ...DIAGNOSIS[variant] },
        keep: (/** @type {Measured} */ measured) => { report.diagnosis = [...report.diagnosis, { variant, repeat, ...measured }]; },
      })),
      ...planRuns(options.charts, repeats, options.loads).map((step) => ({
        what: `${step.load} load, ${step.charts} ${step.charts === 1 ? "chart" : "charts"}, ${MODES[step.mode]}`, seconds, settings: step,
        keep: (/** @type {Measured} */ measured) => { report.runs = [...report.runs, { ...step, ...measured }]; },
      })),
    ];
    const lastStart = started + options.minutes * 60_000 - (seconds + 15) * 1000;
    let left = plan.length;
    for (const [index, { what, seconds, settings, keep }] of plan.entries()) {
      if (index > 0 && performance.now() > lastStart) {
        console.error(`Stopped because the ${options.minutes} minutes are over, with ${left} of ${plan.length} runs left.`);
        break;
      }
      left -= 1;
      const at = `${index + 1}/${plan.length} ${what}`;
      try {
        browser ??= (await launch(options)).browser;
        const running = measure(browser, base, { gpu, rate, trades, displayFrameMs, ...settings, seconds });
        // It may still fail after the time is up; that failure is on record already.
        running.catch(() => undefined);
        const measured = await Promise.race([
          running,
          sleep(seconds * 1000 + RUN_ALLOWANCE_MS, undefined, { ref: false }).then(() => { throw new Error("the run did not finish in time"); }),
        ]);
        keep(measured);
        console.log(`${at}: main thread busy ${measured.mainBusy.toFixed(0)} ms/s, late chart frames ${measured.chartFrameLate.toFixed(1)}%, `
          + `input to screen ${measured.inputToScreenP50?.toFixed(1) ?? "unknown"} ms, ${measured.backend}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.failures = [...report.failures, { what, message }];
        console.error(`${at}: FAILED: ${message}`);
        // Whatever state the browser is in, the next run gets a new one.
        const broken = browser;
        browser = null;
        await Promise.race([broken?.close().catch(() => undefined), sleep(10_000, undefined, { ref: false })]);
      }
      await save(false);
    }
    await save(left === 0);
    console.log(`\nresults: ${resolve(folder, "results.json")}\nsummary: ${resolve(folder, "summary.md")}\ntook ${report.meta.minutes.toFixed(1)} minutes`);
    // With --software only the command itself is on trial.
    process.exitCode = report.failures.length > 0 ? BENCHMARK_EXIT.failed : benchmarkExitCode({ hardwareValid: report.valid || (options.software && left === 0) });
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
