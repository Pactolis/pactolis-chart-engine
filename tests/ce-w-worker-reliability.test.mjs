import test from "node:test";
import assert from "node:assert/strict";
import { BoundedWorkerPortQueue } from "../dist/features/chart/worker/workerProtocol.js";

function env(seq, kind, payload) {
  return {
    v: 1,
    direction: "main",
    panelId: "p1",
    generation: 1,
    seq,
    kind,
    payload,
  };
}

test("CE#674: main:state-update acts as an ordered barrier so coalescing never drops it", () => {
  const queue = new BoundedWorkerPortQueue({ maxSize: 16, initialCredits: 16, initialGeneration: 1 });
  assert.equal(queue.enqueue(env(5, "main:input", { type: "pointermove", x: 1, y: 1, timestamp: 5 })), "enqueued");
  assert.equal(queue.enqueue(env(6, "main:state-update", { timeframe: "5m" })), "enqueued");
  assert.equal(queue.enqueue(env(7, "main:input", { type: "pointermove", x: 2, y: 2, timestamp: 7 })), "enqueued");

  const drained = queue.drain(16, true);
  assert.deepEqual(drained.map((m) => m.seq), [5, 6, 7]);
  assert.equal(drained[1].kind, "main:state-update");
});

test("CE#674: coalescing across another coalescible input keeps queue seq order monotonic", () => {
  const queue = new BoundedWorkerPortQueue({ maxSize: 16, initialCredits: 16, initialGeneration: 1 });
  assert.equal(queue.enqueue(env(5, "main:input", { type: "pointermove", x: 1, y: 1, timestamp: 5 })), "enqueued");
  assert.equal(queue.enqueue(env(6, "main:input", { type: "wheel", x: 1, y: 1, deltaX: 0, deltaY: -10, deltaMode: 0, timestamp: 6 })), "enqueued");
  assert.equal(queue.enqueue(env(7, "main:input", { type: "pointermove", x: 9, y: 9, timestamp: 7 })), "coalesced");

  const drained = queue.drain(16, true);
  assert.deepEqual(drained.map((m) => m.seq), [6, 7]);
  assert.equal(drained[0].payload.type, "wheel");
  assert.equal(drained[1].payload.x, 9);
});
