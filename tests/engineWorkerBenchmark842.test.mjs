import test from "node:test";
import assert from "node:assert/strict";
import { SIZE_BUCKET_COUNT_V1 } from "../dist/core/analysis/calc/ta.js";
import { SIZE_BUCKETS, buildLiveChartData } from "../harness/liveChartData.mjs";
import { parseOptions } from "../scripts/engine-worker-benchmark.mjs";
import {
  busyTime, formatSummary, histogram, inputSteps, invalidReasons, lateShare, median, missingParts, percentile, planDiagnosis, planRuns,
  screenClock, splitMemory, unequalInputs,
} from "../scripts/engineWorkerReport.mjs";

test("CE #842: the comparison runs 1, 4 and 8 charts three times, each mode in both orders", () => {
  const { charts, repeats, gpu, loads } = parseOptions([]);
  assert.deepEqual([charts, repeats, gpu, loads], [[1, 4, 8], 3, "webgl2", ["light", "heavy"]]);
  const plan = planRuns(charts, repeats, ["light"]);
  assert.equal(plan.length, 3 * (2 + 3 + 3));
  assert.deepEqual(plan.slice(0, 2), [{ load: "light", charts: 1, mode: "page", repeat: 1 }, { load: "light", charts: 1, mode: "each", repeat: 1 }]);
  assert.deepEqual(plan.slice(8, 10), [{ load: "light", charts: 8, mode: "each", repeat: 2 }, { load: "light", charts: 8, mode: "shared", repeat: 2 }]);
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

const measured = {
  backend: "webgl2", seconds: 10, mainBusy: 165.4, workerBusy: 0, workersBusy: 0, blockingMs: 0, longestTaskMs: 60, longFrames: 2, longFrameBlockingMs: 31,
  pageFrameP50: 16.6, pageFrameP95: 16.7, pageFrameLate: 1.25, chartFrameP50: 16.6, chartFrameP95: 16.8, chartFrameLate: 5, inputToScreenP50: 14, inputToScreenP95: 21.56, inputToDrawnP50: 8, inputToDrawnP95: 12.34,
  drawsPerSecond: 60, inputsSent: 900, inputs: 900, jsMemoryMb: null, canvasMemoryMb: null, memoryMb: null, frames: { page: {}, chart: {} },
};
const meta = {
  renderer: "card", cpu: "cpu", browser: "1", platform: "win32", commit: "abc", seconds: 10, trades: 100, rate: 60, gpu: "webgl2", viewport: "1x1", repeats: 3, displayFrameMs: 16.67,
};

test("CE #842: the summary gives the median and the spread of every metric per chart count", () => {
  assert.deepEqual([percentile([], 0.95), percentile([5, 1, 3], 0.95), median([3, 1, 2]), median([4, 1]), median([null])], [0, 5, 2, 2.5, null]);
  const run = (mode, repeat, blockingMs) => ({ ...measured, load: "light", charts: 4, mode, repeat, blockingMs });
  const runs = [run("page", 1, 300), run("page", 2, 100), run("page", 3, 200), run("shared", 1, 0)];
  const summary = formatSummary({ meta, runs, invalid: [] });
  assert.match(summary, /\| Metric \| main thread \| up to 3 charts per worker \|/);
  assert.match(summary, /\| Main thread blocked \(ms\) \| 200 \(100 to 300\) \| 0 \(0 to 0\) \|/);
  assert.match(summary, /\| Input to screen p95 \(ms\) \| 21\.6 \(21\.6 to 21\.6\)/);
  assert.match(summary, /\| Input to drawn canvas, not yet shown, p95 \(ms\) \| 12\.3 \(12\.3 to 12\.3\)/);
  assert.match(summary, /\| JavaScript memory \(MB\) \| not available \|/);
  assert.match(summary, /Measured on a graphics card/);
  assert.match(formatSummary({ meta, runs, invalid: ["the browser draws in software"] }), /\*\*Not evidence of speed:\*\* the browser draws in software\./);
});

test("CE #848: both loads run in every combination, and one chart is taken apart", () => {
  const plan = planRuns([1, 4, 8], 3);
  assert.equal(plan.length, 2 * 3 * (2 + 3 + 3));
  assert.deepEqual([plan[0].load, plan[8].load, plan[16].load, plan[31].load], ["light", "heavy", "heavy", "light"], "the loads turn around, too");
  assert.equal(planDiagnosis(3).length, 18);
  assert.deepEqual(parseOptions(["--loads", "heavy", "--no-diagnosis"]).loads, ["heavy"]);
  assert.equal(parseOptions(["--no-diagnosis"]).diagnosis, false);
  assert.throws(() => parseOptions(["--loads", "medium"]), /light, heavy/);
});

test("CE #848: every mode gets the same mouse, which is let go at the end", () => {
  const boxes = [{ left: 0, top: 0, width: 100, height: 100 }, { left: 100, top: 0, width: 100, height: 100 }];
  const steps = inputSteps(boxes, 600);
  assert.deepEqual(inputSteps(boxes, 600), steps);
  assert.equal(steps.length, 600);
  assert.ok(steps.some(({ x }) => x > 100), "it reaches every chart");
  for (const count of [2, 20, 62, 63, 64, 90]) {
    const some = inputSteps(boxes, count);
    const button = some.filter(({ type }) => type === "mousePressed" || type === "mouseReleased").map(({ type }) => type);
    assert.equal(button.length % 2, 0, `${count} steps leave no button down`);
    assert.equal(some.at(-1).pressed, false);
  }
});

test("CE #848: busy time counts every task of the page and its workers, and nothing twice", () => {
  const mark = (name, ts) => ({ pid: 1, tid: 1, ts, name, cat: "blink.user_timing", ph: "I" });
  const task = (tid, ts, dur, pid = 1) => ({ pid, tid, ts, dur, name: "RunTask", cat: "disabled-by-default-devtools.timeline", ph: "X" });
  const thread = (tid, name, pid = 1) => ({ pid, tid, name: "thread_name", ph: "M", args: { name } });
  const events = [
    thread(1, "CrRendererMain"), thread(2, "DedicatedWorker thread"), thread(3, "DedicatedWorker thread"), thread(4, "Compositor"), thread(2, "DedicatedWorker thread", 9),
    task(1, 500_000, 600_000), task(1, 1_900_000, 40_000), task(1, 1_910_000, 10_000), task(1, 2_990_000, 50_000),
    task(2, 1_200_000, 200_000), task(4, 1_200_000, 500_000), task(2, 1_200_000, 700_000, 9),
    mark("start", 1_000_000), mark("end", 3_000_000),
  ];
  assert.deepEqual(busyTime(events, "start", "end"), { seconds: 2, page: 75, workers: [100, 0] });
  assert.throws(() => busyTime(events, "start", "stop"), /does not hold the measurement/);
});

test("CE #848: late frames, their distribution and the two kinds of memory", () => {
  const intervals = [16.6, 16.7, 16.7, 33.4];
  assert.equal(lateShare(intervals, 16.67), 25);
  assert.equal(lateShare([], 16.67), 0);
  assert.deepEqual(histogram(intervals), { 17: 3, 33: 1 });
  const mb = 1024 * 1024;
  assert.deepEqual(splitMemory({ bytes: 9 * mb, breakdown: [
    { bytes: 4 * mb, types: ["Canvas"] }, { bytes: 2 * mb, types: ["JavaScript"] }, { bytes: 1 * mb, types: ["JavaScript"] }, { bytes: 2 * mb, types: ["DOM"] },
  ] }), { jsMemoryMb: 3, canvasMemoryMb: 4, memoryMb: 9 });
  assert.deepEqual(splitMemory(null), { jsMemoryMb: null, canvasMemoryMb: null, memoryMb: null });
});

test("CE #848: a part that is not on the canvas is named, and noise is no drawing", () => {
  assert.deepEqual(missingParts({ nothing: 0, "volume-0": 900, "cvd-4": 40, heatmap: 5_000 }), []);
  assert.deepEqual(missingParts({ nothing: 0, "volume-0": 900, "cvd-4": 0, heatmap: 0 }), ["cvd-4", "heatmap"]);
  assert.deepEqual(missingParts({ nothing: 300, "volume-0": 310, heatmap: 5_000 }), ["volume-0"]);
});

test("CE #848: modes that painted different numbers of inputs are not compared", () => {
  const run = (mode, inputs, charts = 4) => ({ ...measured, load: "heavy", charts, mode, repeat: 1, inputs });
  assert.deepEqual(unequalInputs([run("page", 570), run("shared", 600), run("each", 598)]), []);
  assert.deepEqual(unequalInputs([run("page", 569), run("shared", 600), run("page", 600, 1), run("each", 600, 1)]), ["heavy load, 4 charts"]);
});

test("CE #848: an unfinished report says so and keeps what it has", () => {
  const runs = [{ ...measured, load: "heavy", charts: 1, mode: "each", repeat: 1 }];
  const diagnosis = [{ ...measured, variant: "worker-large-one", repeat: 1 }];
  const summary = formatSummary({ meta, runs, invalid: [], complete: false, failures: [{ what: "heavy load, 8 charts", message: "gone\nat x" }], diagnosis });
  assert.match(summary, /\*\*Not finished:\*\*/);
  assert.match(summary, /\*\*Failed:\*\* heavy load, 8 charts: gone\n/);
  assert.match(summary, /## Heavy load, 1 chart\n/);
  assert.match(summary, /\| Late chart frames \(%\) \| 5\.0 \(5\.0 to 5\.0\) \|/);
  assert.match(summary, /\| worker, large, 1 canvas shown \| 16\.6/);
  assert.match(summary, /\| main thread, small \| not available \|/);
});

test("CE #848: the busy chart's data reaches the current hour and fills the trade size buckets", () => {
  assert.equal(SIZE_BUCKETS, SIZE_BUCKET_COUNT_V1);
  const { bars, books } = buildLiveChartData();
  assert.equal(books.length, bars.length);
  assert.ok(Date.now() - bars.at(-1).t < 2 * 3_600_000);
  assert.ok(bars.every(({ cells, dbs }) => cells.length > 5 && dbs.length === SIZE_BUCKETS));
});

test("CE #848: input ends on the screen, for a page and for a worker whose canvas waits for the next frame", () => {
  // Trace times are microseconds of another clock: 1000 there is 5 ms here, so 4 ms are added.
  const [renderer, viz] = [{ pid: 7 }, { pid: 8, tid: 80, ph: "X" }];
  const [page, compositor, worker] = [{ ...renderer, tid: 1 }, { ...renderer, tid: 2 }, { ...renderer, tid: 3 }];
  const mark = (thread, name, ts) => ({ ...thread, name, ts, ph: "I", cat: "blink.user_timing" });
  const frame = (ts, dur) => ({ ...worker, name: "WorkerAnimationFrameProvider::BeginFrame", ph: "X", ts, dur });
  const handover = (ts) => ({ ...worker, name: "CanvasResourceDispatcher::DispatchFrame", ph: "X", ts, dur: 20 });
  const received = (sink, ts) => ({ ...viz, name: "Surface::ActivateFrame", ts, dur: 5, args: { SurfaceId: `SurfaceId(FrameSinkId(6, ${sink}), LocalSurfaceId(1, 1, AB...))` } });
  const swap = (ts, dur) => ({ ...viz, name: "Display::DrawAndSwap", ts, dur });
  const canvas = 2 ** 31;
  const events = [
    mark(page, "start", 1_000), mark(page, "on the page", 8_000), mark(worker, "waits", 5_000), mark(worker, "in a frame", 34_200), mark(worker, "never shown", 51_000),
    // Between two frames: one canvas goes at once and could be shown at 9 ms, the others go with the next frame.
    handover(5_100), received(canvas + 2, 5_150), frame(18_000, 900), handover(18_100), handover(18_400), received(canvas, 18_150), received(canvas + 1, 18_450),
    frame(34_000, 900), handover(34_400), received(canvas, 34_450), swap(34_500, 100), frame(50_700, 900), handover(51_300), received(canvas, 51_350),
    // The page's frame before (41) is shown while 42 is on its way.
    { ...page, name: "Commit", ph: "X", ts: 9_000, dur: 700, args: { frameSeqId: 42 } },
    { ...compositor, name: "DrawFrame", ph: "I", ts: 9_100, args: { frameSeqId: 41 } }, received(10, 9_150),
    { ...compositor, name: "DrawFrame", ph: "I", ts: 9_900, args: { frameSeqId: 42 } }, received(10, 9_950),
    swap(9_200, 100), swap(10_000, 300), swap(18_200, 100), swap(19_000, 200),
  ];
  const onScreen = screenClock(events, { mark: "start", epoch: 5 });
  assert.equal(onScreen("waits"), 19.2 + 4, "with its last canvas");
  assert.equal(onScreen("in a frame"), 34.6 + 4);
  assert.equal(onScreen("never shown"), null);
  assert.equal(onScreen("on the page"), 10.3 + 4);
  assert.equal(onScreen("no such drawing"), null);
  assert.throws(() => screenClock(events, { mark: "nothing", epoch: 0 }), /does not hold the mark "nothing"/);
});
