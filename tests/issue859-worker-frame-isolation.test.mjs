// CE #859: the panels of a worker share one frame loop; a panel that fails to draw is reported and
// costs the others nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { ChartWorkerFrameScheduler } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { HISTORY, LAST, createWorkerPanels } from "./support/workerPanels.mjs";

function createClock() {
  const frames = [];
  let now = 0;
  return {
    frames,
    clock: { requestAnimationFrame: (callback) => frames.push(callback), cancelAnimationFrame: () => frames.pop(), now: () => now },
    run(cost = 0) { const frame = frames.shift(); now += cost; frame(now); },
  };
}

test("CE #859: a frame callback that throws stops neither the frame nor the loop", () => {
  const { clock, frames, run } = createClock();
  const scheduler = new ChartWorkerFrameScheduler(clock);
  const [bad, good] = [{}, {}];
  const drawn = [];
  const errors = [];
  const fail = () => { throw new Error("no texture"); };
  scheduler.schedule(bad, () => { scheduler.schedule(bad, fail, "interactive", () => false, (error) => errors.push(error.message)); fail(); },
    "interactive", () => false, (error) => errors.push(error.message));
  scheduler.schedule(good, () => drawn.push("good"), "visible", () => false);
  run();
  assert.deepEqual([drawn, errors], [["good"], ["no texture"]]);
  assert.equal(frames.length, 1, "what was scheduled meanwhile gets its frame");
  scheduler.schedule(good, () => drawn.push("again"), "visible", () => false);
  run();
  assert.deepEqual([drawn, errors.length, frames.length], [["good", "again"], 2, 0]);
});

test("CE #859: even a report that throws leaves the loop running", () => {
  const { clock, frames, run } = createClock();
  const scheduler = new ChartWorkerFrameScheduler(clock);
  const drawn = [];
  scheduler.schedule({}, () => { throw new Error("no texture"); }, "interactive", () => false, () => { throw new Error("port closed"); });
  scheduler.schedule({}, () => drawn.push("good"), "visible", () => false);
  assert.throws(() => run(), /port closed/);
  assert.equal(frames.length, 1);
  run();
  assert.deepEqual(drawn, ["good"]);
});

/** Two panels with history on screen; `a` draws first. */
async function twoPanels(t) {
  const worker = createWorkerPanels(t);
  const a = await worker.panel("a");
  const b = await worker.panel("b");
  for (const panel of [a, b]) panel.sendHistory("history:chunk", HISTORY);
  while (worker.frameWaits()) worker.runFrame();
  const tick = (panel) => panel.sendIngress("ingress:tick", { price: LAST.c, size: 0.5, timestamp: LAST.t + 60_000 });
  return { worker, a, b, tick };
}

test("CE #859: a panel that cannot draw is reported, retried once and leaves the other panel its frames", async (t) => {
  const { worker, a, b, tick } = await twoPanels(t);
  let attempts = 0;
  a.runtime.renderer.renderLayers = () => { attempts++; throw new Error("no texture"); };
  for (let round = 1; round <= 3; round++) {
    const { frameCount } = b.runtime;
    tick(a);
    tick(b);
    worker.runFrame();
    assert.equal(b.runtime.frameCount, frameCount + 1, `round ${round}: the other panel drew in the same frame`);
    while (worker.frameWaits()) worker.runFrame();
    assert.equal(attempts, round + 1, "one retry the first time, then one attempt for each change");
  }
  assert.equal(a.errors.length, 4);
  assert.deepEqual([a.errors[0].code, a.errors[0].fatal, b.errors], ["WORKER_FRAME_FAILED", false, []]);
  assert.match(a.errors[0].message, /no texture/);
});

test("CE #859: a passing fault is made up for in the next frame", async (t) => {
  const { worker, a, tick } = await twoPanels(t);
  const { renderer } = a.runtime;
  const draw = renderer.renderLayers.bind(renderer);
  let drawn = 0;
  renderer.renderLayers = () => { throw new Error("no texture"); };
  tick(a);
  worker.runFrame();
  renderer.renderLayers = (...args) => { drawn++; draw(...args); };
  assert.equal(worker.runFrame(), true, "it does not wait for the next tick");
  assert.deepEqual([drawn, a.errors.length, worker.frameWaits()], [1, 1, false]);
});
