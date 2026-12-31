import test from "node:test";
import assert from "node:assert/strict";
import { EngineWorkerFrames } from "../dist/features/chart/engineWorker/engineWorkerFrames.js";

const FRAME = 16;

/** A display that starts a frame every 16 ms, and a clock both sides read. */
function display(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const asked = new Map();
  let lastId = 0;
  let framesDone = 0;
  const frames = new EngineWorkerFrames({
    requestAnimationFrame(callback) {
      asked.set(++lastId, callback);
      return lastId;
    },
    cancelAnimationFrame: (id) => asked.delete(id),
  }, () => { framesDone += 1; });
  const report = (timestamp) => {
    const due = [...asked.values()];
    asked.clear();
    for (const callback of due) callback(timestamp);
  };
  /** Every draw, by the time since the first frame. */
  const drawn = [];
  return {
    frames, asked, drawn, report,
    get now() { return now - 1_000; },
    get framesDone() { return framesDone; },
    draw(name) { frames.requestAnimationFrame(() => drawn.push(`${name}@${now - 1_000}`)); },
    /** Time passes; frames begin and timers fire as it does. */
    pass(ms) {
      for (let i = 0; i < ms; i++) {
        now += 1;
        t.mock.timers.tick(1);
        if ((now - 1_000) % FRAME === 0) report(now);
      }
    },
    input(name) {
      if (name) this.draw(name);
      frames.inputHandled();
    },
  };
}

test("CE #848: without input a drawing waits for the frame, as requestAnimationFrame does", (t) => {
  const screen = display(t);
  screen.draw("trade");
  screen.pass(10);
  assert.deepEqual(screen.drawn, []);
  screen.pass(10);
  assert.deepEqual([screen.drawn, screen.framesDone], [["trade@16"], 1]);
  assert.equal(screen.asked.size, 0, "nothing to draw, nothing asked for");
  const handle = screen.frames.requestAnimationFrame(() => assert.fail("it was cancelled"));
  screen.frames.cancelAnimationFrame(handle);
  assert.equal(screen.asked.size, 0);
  screen.pass(40);
});

test("CE #848: input is drawn when it is handled, once per frame", (t) => {
  const screen = display(t);
  screen.pass(17);
  screen.input("a");
  assert.deepEqual(screen.drawn, ["a@17"], "at once");
  screen.pass(3);
  screen.input("b");
  screen.pass(3);
  screen.input();
  assert.deepEqual(screen.drawn, ["a@17"], "the frame has had its drawing");
  screen.pass(FRAME);
  assert.deepEqual(screen.drawn, ["a@17", "b@36"], "what is left is drawn in the next one");
});

test("CE #848: a stream of input with live data in every frame is drawn as it comes, one drawing per frame", (t) => {
  const screen = display(t);
  for (let frame = 0; frame < 20; frame++) {
    screen.draw("trade");
    screen.pass(FRAME - (screen.now % FRAME));
    screen.pass(1);
    screen.input(`move${frame}`);
    screen.pass(9);
  }
  screen.pass(FRAME * 3);
  const perFrame = Map.groupBy(screen.drawn, (entry) => Math.floor(Number(entry.split("@")[1]) / FRAME));
  const times = [...perFrame.values()].map((entries) => new Set(entries.map((entry) => entry.split("@")[1])).size);
  assert.deepEqual([...new Set(times)], [1], "never twice in a frame");
  const moves = screen.drawn.filter((entry) => entry.startsWith("move"));
  assert.equal(moves.length, 20);
  for (const entry of moves.slice(1)) assert.equal(Number(entry.split("@")[1]) % FRAME, 1, `${entry} did not wait for the next frame`);
});

test("CE #848: a frame waits for input only briefly, and not at all once it has stopped", (t) => {
  const screen = display(t);
  screen.pass(17);
  screen.input("move");
  screen.pass(5);
  screen.draw("trade");
  screen.pass(10);
  assert.deepEqual(screen.drawn, ["move@17"], "the input may still come");
  screen.pass(5);
  assert.deepEqual(screen.drawn, ["move@17", "trade@36"], "a quarter of a frame at most");
  screen.pass(20);
  screen.draw("late");
  screen.pass(FRAME);
  assert.deepEqual(screen.drawn.at(-1), "late@64");
});

test("CE #848: a frame reported again after its drawing does not get a second one", (t) => {
  const screen = display(t);
  screen.pass(20);
  screen.input("a");
  screen.draw("b");
  screen.report(1_016);
  assert.deepEqual(screen.drawn, ["a@20"]);
  assert.equal(screen.asked.size, 1, "it asks for the next one instead");
  screen.pass(FRAME * 2);
  assert.equal(screen.drawn.length, 2);
});

test("CE #848: a drawing that throws does not take the others of its frame with it", (t) => {
  const screen = display(t);
  screen.frames.requestAnimationFrame(() => { throw new Error("broken"); });
  screen.draw("b");
  assert.throws(() => screen.frames.inputHandled(), /broken/);
  assert.deepEqual([screen.drawn, screen.framesDone], [["b@0"], 1]);
});
