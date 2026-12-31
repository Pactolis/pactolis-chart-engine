// @ts-check
// What the engine worker benchmark (CE #842, #848) plans, computes and writes, apart from the
// browser: no function here opens anything.

/** @typedef {"page" | "shared" | "each"} Mode */
/** @typedef {"light" | "heavy"} Load */
/** @typedef {{ load: Load, charts: number, mode: Mode, repeat: number }} Step */
/** @typedef {Record<string, number>} Histogram how many intervals lasted this many whole milliseconds */
/**
 * @typedef {object} Measured
 * @property {string} backend what the charts drew with
 * @property {number} seconds how long the measurement lasted
 * @property {number} mainBusy ms per second the page's thread spent in tasks
 * @property {number} workerBusy the same for the busiest chart worker; 0 without one
 * @property {number} workersBusy the same for all chart workers together
 * @property {number} blockingMs what long tasks on the page's thread took beyond 50 ms each
 * @property {number} longestTaskMs
 * @property {number} longFrames animation frames of the page that took more than 50 ms
 * @property {number} longFrameBlockingMs
 * @property {number} pageFrameP50 time between frames of the page's thread
 * @property {number} pageFrameP95
 * @property {number} pageFrameLate share of those intervals that lasted longer than one and a half display frames, in percent
 * @property {number} chartFrameP50 time between frames of the slowest thread that draws charts
 * @property {number} chartFrameP95
 * @property {number} chartFrameLate
 * @property {number | null} inputToScreenP50 from the event until the browser put the frame with its drawing on the screen
 * @property {number | null} inputToScreenP95
 * @property {number} inputToDrawnP50 from the event until the chart's canvases were drawn, before the browser took them over
 * @property {number} inputToDrawnP95
 * @property {number} drawsPerSecond how often one chart was drawn
 * @property {number} inputsSent
 * @property {number} inputs how many of those moves and wheel steps the charts painted
 * @property {number | null} jsMemoryMb page and workers together
 * @property {number | null} canvasMemoryMb
 * @property {number | null} memoryMb everything the browser reports, as in the first version of this benchmark
 * @property {{ page: Histogram, chart: Histogram }} frames
 */
/** @typedef {Step & Measured} Run */
/** @typedef {{ variant: string, repeat: number } & Measured} DiagnosisRun */
/** @typedef {{ what: string, message: string }} Failure */
/**
 * @typedef {object} Report
 * @property {Record<string, any>} meta
 * @property {boolean} complete every planned run is in it
 * @property {boolean} valid
 * @property {readonly string[]} invalid
 * @property {readonly Failure[]} failures
 * @property {readonly Run[]} runs
 * @property {readonly DiagnosisRun[]} diagnosis
 */

export const MODES = /** @type {const} */ ({ page: "main thread", shared: "up to 3 charts per worker", each: "a worker per chart" });
export const LOADS = /** @type {const} */ ({
  light: "footprint only",
  heavy: "footprint, order book heatmap and five indicators",
});

/** One chart, drawn large or small and shown on one canvas or on all three, to tell the two costs apart. */
export const DIAGNOSIS = /** @type {const} */ ({
  "page-large": { label: "main thread, large", mode: "page", small: false, presentSceneOnly: false },
  "worker-large": { label: "worker, large, 3 canvases shown", mode: "each", small: false, presentSceneOnly: false },
  "worker-large-one": { label: "worker, large, 1 canvas shown", mode: "each", small: false, presentSceneOnly: true },
  "page-small": { label: "main thread, small", mode: "page", small: true, presentSceneOnly: false },
  "worker-small": { label: "worker, small, 3 canvases shown", mode: "each", small: true, presentSceneOnly: false },
  "worker-small-one": { label: "worker, small, 1 canvas shown", mode: "each", small: true, presentSceneOnly: true },
});

/** @type {readonly (readonly [Exclude<keyof Measured, "backend" | "frames">, string, number])[]} */
const METRICS = [
  ["mainBusy", "Main thread busy (ms/s)", 0],
  ["workerBusy", "Busiest worker busy (ms/s)", 0],
  ["workersBusy", "All workers busy (ms/s)", 0],
  ["blockingMs", "Main thread blocked (ms)", 0],
  ["longestTaskMs", "Longest task (ms)", 0],
  ["longFrames", "Long animation frames", 0],
  ["longFrameBlockingMs", "Blocked in long animation frames (ms)", 0],
  ["pageFrameP50", "Page frame interval p50 (ms)", 1],
  ["pageFrameP95", "Page frame interval p95 (ms)", 1],
  ["pageFrameLate", "Late page frames (%)", 1],
  ["chartFrameP50", "Chart frame interval p50 (ms)", 1],
  ["chartFrameP95", "Chart frame interval p95 (ms)", 1],
  ["chartFrameLate", "Late chart frames (%)", 1],
  ["inputToScreenP50", "Input to screen p50 (ms)", 1],
  ["inputToScreenP95", "Input to screen p95 (ms)", 1],
  ["inputToDrawnP50", "Input to drawn canvas, not yet shown, p50 (ms)", 1],
  ["inputToDrawnP95", "Input to drawn canvas, not yet shown, p95 (ms)", 1],
  ["drawsPerSecond", "Draws per second and chart", 1],
  ["inputs", "Inputs painted", 0],
  ["jsMemoryMb", "JavaScript memory (MB)", 0],
  ["canvasMemoryMb", "Canvas memory (MB, counted on the page only)", 0],
];
const DIAGNOSIS_METRICS = /** @type {const} */ (["chartFrameP50", "chartFrameP95", "chartFrameLate", "pageFrameLate", "inputToScreenP50"]);

/** The most the painted inputs of two modes may differ before their numbers stop being comparable. */
const INPUT_TOLERANCE = 0.05;

/**
 * Every combination once per repeat. The order turns around each time, so that a machine warming
 * up does not favour the same mode every time.
 * @param {readonly number[]} charts @param {number} repeats @param {readonly Load[]} loads @returns {Step[]}
 */
export function planRuns(charts, repeats, loads = ["light", "heavy"]) {
  const combinations = loads.flatMap((load) => charts.flatMap((count) => /** @type {Mode[]} */ (count === 1 ? ["page", "each"] : ["page", "shared", "each"])
    .map((mode) => ({ load, charts: count, mode }))));
  return inTurns(combinations, repeats);
}

/** @template T @param {readonly T[]} items @param {number} repeats @returns {(T & { repeat: number })[]} */
function inTurns(items, repeats) {
  return Array.from({ length: repeats }, (_, i) => (i % 2 ? items.toReversed() : items).map((item) => ({ ...item, repeat: i + 1 }))).flat();
}

/** @param {number} repeats */
export const planDiagnosis = (repeats) =>
  inTurns(/** @type {(keyof typeof DIAGNOSIS)[]} */ (Object.keys(DIAGNOSIS)).map((variant) => ({ variant })), repeats);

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

/** @param {readonly number[]} intervals @returns {Histogram} */
export function histogram(intervals) {
  /** @type {Histogram} */
  const counts = {};
  for (const interval of intervals) {
    const ms = String(Math.round(interval));
    counts[ms] = (counts[ms] ?? 0) + 1;
  }
  return counts;
}

/** Percent of the intervals that skipped a frame of a display with this frame time. @param {readonly number[]} intervals @param {number} displayFrameMs */
export const lateShare = (intervals, displayFrameMs) => intervals.length === 0 ? 0
  : (100 * intervals.filter((interval) => interval > displayFrameMs * 1.5).length) / intervals.length;

/**
 * How busy the page's thread and its workers were between two marks of the page, from the
 * browser's own trace: every task counts, however short, whatever it ran.
 * @param {readonly any[]} events @param {string} startMark @param {string} endMark
 */
export function busyTime(events, startMark, endMark) {
  const markOf = (/** @type {string} */ name) => events.find((event) => event.name === name && event.cat?.includes("blink.user_timing"));
  const start = markOf(startMark);
  const end = markOf(endMark);
  if (!start || !end) throw new Error("the browser's trace does not hold the measurement");
  const { pid, tid: page } = start;
  const workers = new Set(events.filter((event) => event.pid === pid && event.name === "thread_name" && /^DedicatedWorker/.test(event.args?.name))
    .map(({ tid }) => tid));
  /** @type {Map<number, { from: number, to: number }[]>} */
  const tasks = new Map([page, ...workers].map((tid) => [tid, []]));
  for (const event of events) {
    if (event.pid !== pid || event.name !== "RunTask" || event.ph !== "X") continue;
    const from = Math.max(event.ts, start.ts);
    const to = Math.min(event.ts + (event.dur ?? 0), end.ts);
    if (to > from) tasks.get(event.tid)?.push({ from, to });
  }
  const seconds = (end.ts - start.ts) / 1e6;
  const perSecond = (/** @type {number} */ tid) => {
    let busy = 0;
    let done = 0;
    // A task may run others inside it; those are part of its time already.
    for (const { from, to } of (tasks.get(tid) ?? []).sort((a, b) => a.from - b.from)) {
      busy += Math.max(0, to - Math.max(from, done));
      done = Math.max(done, to);
    }
    return busy / 1000 / seconds;
  };
  return { seconds, page: perSecond(page), workers: [...workers].map(perSecond) };
}

/** The first of these events, sorted by time, that starts at `ts` or later. @param {readonly any[]} sorted @param {number} ts */
function firstFrom(sorted, ts) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle].ts < ts) low = middle + 1;
    else high = middle;
  }
  return sorted[low];
}

/** The canvases of a worker hand over their own frames; the browser numbers these frame sinks from here on. */
const FIRST_CANVAS_SINK = 2 ** 31;

/**
 * When drawings got to the screen, from the browser's own trace. A drawing passes two places after
 * its canvas: the thread hands the canvas over (the page with its next commit, a worker with the
 * canvas's own frame), and the display compositor puts a frame that holds it on the screen. Both
 * modes end at that same second place, `Display::DrawAndSwap`.
 * @param {readonly any[]} events
 * @param {{ mark: string, epoch: number }} clock a mark of the page and when it was set (epoch ms)
 * @returns {(drawingMark: string) => number | null} when the drawing that ended with this mark, on whatever
 *   thread, was on the screen (epoch ms); null when the trace does not tell
 */
export function screenClock(events, { mark, epoch }) {
  /** @type {Map<string, any>} */
  const marks = new Map(events.filter(({ cat }) => cat?.includes("blink.user_timing")).map((event) => [event.name, event]));
  const page = marks.get(mark);
  if (!page) throw new Error(`the browser's trace does not hold the mark "${mark}"`);
  const offset = page.ts - epoch * 1000;
  const byTime = (/** @type {(event: any) => boolean} */ wanted) => events.filter(wanted).sort((a, b) => a.ts - b.ts);
  const sinkOf = (/** @type {any} */ event) => Number(/FrameSinkId\(\d+, (\d+)\)/.exec(event.args?.SurfaceId ?? "")?.[1] ?? NaN);
  const swaps = byTime(({ name, ph }) => name === "Display::DrawAndSwap" && ph === "X");
  const received = byTime(({ name }) => name === "Surface::ActivateFrame");
  const fromCanvases = received.filter((event) => sinkOf(event) >= FIRST_CANVAS_SINK);
  const fromPages = received.filter((event) => sinkOf(event) < FIRST_CANVAS_SINK);
  const shown = byTime(({ name, pid, args }) => name === "DrawFrame" && pid === page.pid && args?.frameSeqId !== undefined);
  const byThread = (/** @type {string} */ name) => Map.groupBy(byTime((event) => event.name === name && event.pid === page.pid && event.ph === "X"), ({ tid }) => tid);
  const [commits, handovers, workerFrames] = [byThread("Commit"), byThread("CanvasResourceDispatcher::DispatchFrame"), byThread("WorkerAnimationFrameProvider::BeginFrame")];

  /** The frame that brings the drawing to the display compositor. @param {any} drawing */
  const frameWith = (drawing) => {
    if (drawing.tid === page.tid) {
      const commit = firstFrom(commits.get(page.tid) ?? [], drawing.ts);
      // The page's compositor may still show the frame before; it says which one it hands over.
      const frame = commit && shown.find(({ ts, args }) => ts >= commit.ts && args.frameSeqId >= commit.args.frameSeqId);
      return frame && firstFrom(fromPages, frame.ts);
    }
    const own = handovers.get(drawing.tid) ?? [];
    // A chart has several canvases. Drawn in a frame, they are handed over at its end; drawn between
    // two frames, some go at once and the others with the next frame. The drawing is there with the last.
    const frame = workerFrames.get(drawing.tid)?.find(({ ts, dur = 0 }) => ts + dur >= drawing.ts);
    const last = frame && own.findLast(({ ts }) => ts >= drawing.ts && ts <= frame.ts + frame.dur);
    const handover = last ?? firstFrom(own, drawing.ts);
    return handover && firstFrom(fromCanvases, handover.ts);
  };

  return (drawingMark) => {
    const drawing = marks.get(drawingMark);
    const frame = drawing && frameWith(drawing);
    const swap = frame && firstFrom(swaps, frame.ts);
    return swap ? (swap.ts + (swap.dur ?? 0) - offset) / 1000 : null;
  };
}

/**
 * JavaScript and canvas memory apart: only the page's own canvases are counted by the browser, so
 * a sum of both would favour the workers.
 * @param {{ bytes: number, breakdown: readonly { bytes: number, types: readonly string[] }[] } | null} memory
 */
export function splitMemory(memory) {
  if (memory === null) return { jsMemoryMb: null, canvasMemoryMb: null, memoryMb: null };
  const of = (/** @type {string} */ type) =>
    memory.breakdown.filter(({ types }) => types.includes(type)).reduce((sum, { bytes }) => sum + bytes, 0) / 1024 / 1024;
  return { jsMemoryMb: of("JavaScript"), canvasMemoryMb: of("Canvas"), memoryMb: memory.bytes / 1024 / 1024 };
}

/** The parts of a busy chart that are not on its canvases. @param {Readonly<Record<string, number>>} pixels what the `drawnPixels` probe answered */
export function missingParts(pixels) {
  const { nothing = 0, ...parts } = pixels;
  return Object.entries(parts).filter(([, changed]) => changed < nothing + 20).map(([part]) => part);
}

/**
 * The same mouse for every mode: it drags, zooms and hovers over every chart in turn, one step at a
 * time, for as many steps as were asked for.
 * @param {readonly { left: number, top: number, width: number, height: number }[]} boxes @param {number} steps
 */
export function inputSteps(boxes, steps) {
  /** @type {{ type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel", x: number, y: number, pressed: boolean, deltaY: number }[]} */
  const all = [];
  let pressed = false;
  let at = { x: 0, y: 0 };
  const add = (/** @type {(typeof all)[number]["type"]} */ type, deltaY = 0) => { all.push({ type, ...at, pressed, deltaY }); };
  for (let turn = 0; all.length < steps; turn++) {
    const box = /** @type {(typeof boxes)[number]} */ (boxes[turn % boxes.length]);
    const move = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ count) => {
      const from = at;
      const to = { x: box.left + box.width * x, y: box.top + box.height * y };
      for (let i = 1; i <= count; i++) {
        at = { x: from.x + ((to.x - from.x) * i) / count, y: from.y + ((to.y - from.y) * i) / count };
        add("mouseMoved");
      }
    };
    move(0.3, 0.4, 1);
    pressed = true;
    add("mousePressed");
    move(0.6, 0.45, 30);
    move(0.3, 0.4, 30);
    pressed = false;
    add("mouseReleased");
    for (const delta of [-60, -60, 60, 60]) add("mouseWheel", delta);
    move(0.7, 0.6, 20);
  }
  all.length = steps;
  const last = all.at(-1);
  if (last?.pressed) all.push({ ...last, type: "mouseReleased", pressed: false });
  return all;
}

/** The combinations whose modes did not paint about the same number of inputs. @param {readonly Run[]} runs */
export function unequalInputs(runs) {
  /** @type {string[]} */
  const unequal = [];
  for (const group of Map.groupBy(runs, ({ load, charts }) => `${load} load, ${charts} ${charts === 1 ? "chart" : "charts"}`)) {
    const [name, members] = group;
    const counts = [...Map.groupBy(members, ({ mode }) => mode).values()].map((ofMode) => median(ofMode.map(({ inputs }) => inputs)) ?? 0);
    if (Math.min(...counts) < Math.max(...counts) * (1 - INPUT_TOLERANCE)) unequal.push(name);
  }
  return unequal;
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

/** @param {readonly (number | null)[]} values @param {number} digits */
function cell(values, digits) {
  const known = values.filter((value) => value !== null);
  const middle = median(values);
  if (middle === null) return "not available";
  return `${middle.toFixed(digits)} (${Math.min(...known).toFixed(digits)} to ${Math.max(...known).toFixed(digits)})`;
}

/** @param {readonly DiagnosisRun[]} runs */
function diagnosisLines(runs) {
  if (runs.length === 0) return [];
  const labels = new Map(METRICS.map(([metric, label, digits]) => [metric, { label, digits }]));
  const columns = DIAGNOSIS_METRICS.map((metric) => ({ metric, .../** @type {{ label: string, digits: number }} */ (labels.get(metric)) }));
  const rows = Object.entries(DIAGNOSIS).map(([variant, { label }]) => {
    const own = runs.filter((run) => run.variant === variant);
    return `| ${label} | ${columns.map(({ metric, digits }) => cell(own.map((run) => run[metric]), digits)).join(" | ")} |`;
  });
  return [
    "",
    "## Where late frames come from",
    "",
    "One chart with the light load. Large fills the window, small is 480x270. With one canvas shown the worker",
    "draws the same, but hands over only the scene canvas. Late frames that go away with the small chart come",
    "from the size of the canvases, those that go away with one canvas from their number.",
    "",
    `| Chart | ${columns.map(({ label }) => label).join(" | ")} |`,
    `| --- |${" ---: |".repeat(columns.length)}`,
    ...rows,
  ];
}

/** @param {Pick<Report, "meta" | "runs" | "invalid"> & Partial<Report>} report */
export function formatSummary({ meta, runs, invalid, complete = true, failures = [], diagnosis = [] }) {
  const lines = [
    "# Charts on the main thread and in engine workers",
    "",
    invalid.length > 0 ? `**Not evidence of speed:** ${invalid.join("; ")}.` : "Measured on a graphics card.",
    ...(complete ? [] : ["", "**Not finished:** some of the planned runs are missing."]),
    ...failures.map(({ what, message }) => `\n**Failed:** ${what}: ${message.split("\n")[0]}`),
    "",
    `- Graphics card: ${meta.renderer || "unknown"}`,
    `- Processor: ${meta.cpu}`,
    `- Browser: ${meta.browser} on ${meta.platform}`,
    `- Commit: ${meta.commit}`,
    `- Load: ${meta.seconds} s per run, ${meta.trades} trades per second and chart, ${meta.rate} inputs per second, ${meta.gpu}, viewport ${meta.viewport}`,
    `- Display: a frame every ${Number(meta.displayFrameMs).toFixed(1)} ms; a frame is late after one and a half of them`,
    `- Repeats: ${meta.repeats}; each cell is the median, with the lowest and highest run in brackets`,
  ];
  for (const [load, description] of /** @type {[Load, string][]} */ (Object.entries(LOADS))) {
    for (const count of [...new Set(runs.filter((run) => run.load === load).map((run) => run.charts))].sort((a, b) => a - b)) {
      const own = runs.filter((run) => run.load === load && run.charts === count);
      const modes = /** @type {Mode[]} */ (Object.keys(MODES)).filter((mode) => own.some((run) => run.mode === mode));
      lines.push(
        "", `## ${load[0]?.toUpperCase()}${load.slice(1)} load, ${count} ${count === 1 ? "chart" : "charts"}`, "", `${description[0]?.toUpperCase()}${description.slice(1)}.`,
        "", `| Metric | ${modes.map((mode) => MODES[mode]).join(" | ")} |`, `| --- |${" ---: |".repeat(modes.length)}`,
      );
      for (const [metric, label, digits] of METRICS) {
        lines.push(`| ${label} | ${modes.map((mode) => cell(own.filter((run) => run.mode === mode).map((run) => run[metric]), digits)).join(" | ")} |`);
      }
    }
  }
  lines.push(
    ...diagnosisLines(diagnosis),
    "",
    "Busy is the time a thread spent in tasks, from the browser's own trace. The light load is that of the first",
    "version of this benchmark, but its input now goes out at a fixed rate instead of waiting for each answer.",
    "Input to screen runs from the event until the browser's compositor has put the frame that holds its drawing on",
    "the screen, read from the same trace for both modes; what the display itself takes after that is in neither.",
    "A drawn canvas is earlier: one drawn between two frames waits for the browser to take it over. Moves that the",
    "browser or the page merged count from the oldest one.",
    "Compare JavaScript memory; the browser counts canvases only when they belong to the page.",
  );
  return `${lines.join("\n")}\n`;
}
