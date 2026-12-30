import test from "node:test";
import assert from "node:assert/strict";
import { EngineInputQueue, mergeInput } from "../dist/features/chart/engineWorker/engineInputQueue.js";

let seq = 0;
const event = (type, fields = {}) => ({
  type, seq: ++seq, time: seq * 10, onCanvas: true, clientX: seq, clientY: 0, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse",
  deltaX: 0, deltaY: 0, deltaMode: 0, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, ...fields,
});

function queue() {
  const sent = [];
  const made = new EngineInputQueue((events) => sent.push(events));
  return { queue: made, sent, types: () => sent.map((batch) => batch.map(({ type }) => type)) };
}

test("CE #842: input goes out at once while the worker is idle", () => {
  const { queue: q, types } = queue();
  q.push(event("pointermove"));
  assert.deepEqual(types(), [["pointermove"]]);
});

test("CE #842: moves and wheel steps merge while a batch is under way; presses, releases, cancels and keys never do", () => {
  const { queue: q, sent, types } = queue();
  q.push(event("pointerdown"));
  const waiting = [
    event("pointermove"), event("pointermove"), event("pointermove"),
    event("wheel", { deltaY: 3 }), event("wheel", { deltaY: 4 }),
    event("pointerup"), event("pointerdown"), event("pointerdown", { pointerId: 2 }),
    event("pointercancel"), event("pointercancel"),
    event("keydown", { key: "Delete" }), event("keydown", { key: "Delete" }), event("keyup", { key: "Control" }),
    event("pointermove"),
  ];
  for (const next of waiting) q.push(next);
  assert.deepEqual(types(), [["pointerdown"]], "nothing overtakes the batch under way");

  q.done(sent[0][0].seq);
  assert.deepEqual(types()[1], [
    "pointermove", "wheel", "pointerup", "pointerdown", "pointerdown", "pointercancel", "pointercancel",
    "keydown", "keydown", "keyup", "pointermove",
  ]);
  const [move, wheel] = sent[1];
  assert.equal(move.seq, waiting[2].seq, "a merged move is the newest one");
  assert.deepEqual(move.coalesced, waiting.slice(0, 3).map((e) => [e.clientX, e.clientY, e.time]));
  assert.equal(wheel.deltaY, 7);
  const order = sent.flat().map((e) => e.seq);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "the order of the page is kept");
});

test("CE #842: only what means the same is merged", () => {
  const move = event("pointermove");
  assert.equal(mergeInput(move, event("pointermove", { pointerId: 2 })), null, "another finger");
  assert.equal(mergeInput(move, event("pointermove", { buttons: 0 })), null, "another button state");
  assert.equal(mergeInput(move, event("pointermove", { ctrlKey: true })), null, "another modifier");
  assert.equal(mergeInput(event("wheel"), event("wheel", { shiftKey: true })), null);
  assert.equal(mergeInput(event("wheel"), event("wheel", { deltaMode: 1 })), null);
  assert.equal(mergeInput(event("pointerup"), event("pointerup")), null);

  assert.equal(mergeInput(event("wheel", { deltaY: 60 }), event("wheel", { deltaY: 39 })).deltaY, 99);
  assert.equal(mergeInput(event("wheel", { deltaY: 120 }), event("wheel", { deltaY: 120 })), null, "two notches are two zoom steps");
  assert.equal(mergeInput(event("wheel", { deltaY: 60 }), event("wheel", { deltaY: 60 })), null, "their sum would hit the step limit");
  assert.equal(mergeInput(event("wheel", { deltaY: 2, deltaMode: 1 }), event("wheel", { deltaY: 2, deltaMode: 1 })), null, "lines count as 32 px");

  const rect = { left: 1, top: 2, width: 3, height: 4 };
  assert.deepEqual(mergeInput(event("wheel", { rect }), event("wheel")).rect, rect, "the canvas box is not lost");
  const coalesced = [[1, 1, 1], [2, 2, 2]];
  assert.equal(mergeInput(event("pointermove", { coalesced }), event("pointermove")).coalesced.length, 3);
});

test("CE #842: an old answer releases nothing, and a closed queue sends nothing", () => {
  const { queue: q, sent } = queue();
  q.push(event("pointerdown"));
  const first = sent[0][0].seq;
  q.push(event("pointerup"));
  q.done(first - 1);
  assert.equal(sent.length, 1);
  q.done(first);
  assert.equal(sent.length, 2);
  q.push(event("pointermove"));
  q.close();
  q.done(sent[1][0].seq);
  q.push(event("pointermove"));
  assert.equal(sent.length, 2);
});
