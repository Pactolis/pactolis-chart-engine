// CE #854: neither a malformed message nor a failing handler takes down the worker, or stops the
// panel it was sent to. A listener that throws would throw out of these tests' ports.
import test from "node:test";
import assert from "node:assert/strict";
import { INGRESS_TICKS_STRIDE, isWorkerProtocolMessage } from "../dist/features/chart/worker/workerProtocol.js";
import { HISTORY, LAST, createWorkerPanels } from "./support/workerPanels.mjs";

const tick = (fields = {}) => ({ price: LAST.c, size: 0.5, timestamp: LAST.t + 60_000, side: "buy", ...fields });
const flushed = () => new Promise((resolve) => setImmediate(resolve));

async function loadedPanel(t) {
  const worker = createWorkerPanels(t);
  const panel = await worker.panel("a");
  panel.sendHistory("history:chunk", HISTORY);
  worker.runFrame();
  assert.equal(panel.runtime.series.length, HISTORY.bars.length);
  assert.deepEqual(panel.errors, []);
  return { ...panel, worker };
}

const envelope = { panelId: "a", marketId: "m", generation: 0, seq: 1_000, revision: 1 };
const malformed = {
  "no object": "main:lifecycle",
  null: null,
  "a number": 7,
  "an array": [],
  "a lifecycle message without a payload": { ...envelope, channel: "main", kind: "main:lifecycle" },
  "a lifecycle message without an action": { ...envelope, channel: "main", kind: "main:lifecycle", payload: {} },
  "an input message without an event": { ...envelope, channel: "main", kind: "main:input", payload: null },
  "an unknown kind": { ...envelope, channel: "main", kind: "main:from-a-newer-host", payload: {} },
  "a name every object has": { ...envelope, channel: "main", kind: "constructor", payload: {} },
  "a kind of another channel": { ...envelope, channel: "main", kind: "ingress:tick", payload: tick() },
  "a message without a number": { ...envelope, seq: undefined, channel: "main", kind: "main:resize", payload: { width: 1, height: 1, dpr: 1 } },
  "a message without a generation": { ...envelope, generation: "0", channel: "main", kind: "main:resize", payload: { width: 1, height: 1, dpr: 1 } },
};

for (const [name, message] of Object.entries(malformed)) {
  test(`CE #854: ${name} is dropped and counted, and the panel goes on`, async (t) => {
    const { runtime, hostMain, ingress, history, sendIngress, errors, stats } = await loadedPanel(t);
    assert.equal(isWorkerProtocolMessage(message), false);
    for (const port of [hostMain, ingress, history]) port.postMessage(message);
    assert.equal(stats().droppedMalformed, 3);
    const before = runtime.series.get(LAST.t).volume;
    sendIngress("ingress:tick", tick());
    assert.equal(runtime.series.get(LAST.t).volume, before + 0.5);
    assert.deepEqual([runtime.width, errors], [800, []]);
  });
}

test("CE #854: every message the bridge and the producers send passes the check", async (t) => {
  const { bridge, hostMain, ingress, history, sendIngress, stats } = await loadedPanel(t);
  bridge.sendResize(700, 500, 1);
  bridge.sendInput({ type: "pointermove", x: 10, y: 10, timestamp: 1 });
  bridge.sendStateUpdate({ chartType: "candlestick" });
  bridge.sendLifecycle("pause");
  bridge.sendLifecycle("resume");
  bridge.bumpGeneration();
  bridge.abortPending();
  await bridge.requestHitTest(10, 10);
  await bridge.requestTooltip(10, 10);
  await bridge.requestMemoryDiagnostics();
  sendIngress("ingress:tick", tick());
  for (const port of [hostMain, ingress, history]) {
    for (const message of [...port.sent, ...port.peer.sent]) assert.equal(isWorkerProtocolMessage(message), true, message.kind);
  }
  assert.equal(stats().droppedMalformed, 0);
});

test("CE #854: malformed messages give the host its credits back", async (t) => {
  const { runtime, bridge } = await loadedPanel(t);
  await flushed();
  const full = bridge.getStats().queue.availableCredits;
  // More of them than the bridge has credits; without a return it could not send again.
  for (let i = 0; i < 200; i++) {
    bridge.sendStateUpdate(undefined);
    await flushed();
  }
  assert.equal(bridge.getStats().queue.availableCredits, full);
  bridge.sendResize(640, 480, 1);
  assert.equal(runtime.width, 640);
});

test("CE #854: a handler that fails is reported to the host and the next message is handled", async (t) => {
  const { runtime, bridge, errors, sendIngress } = await loadedPanel(t);
  sendIngress("ingress:tick", tick({ price: Number.NaN }));
  assert.equal(errors.length, 1);
  assert.deepEqual([errors[0].code, errors[0].fatal], ["WORKER_HANDLER_FAILED", false]);
  assert.match(errors[0].message, /^ingress:tick: /);
  const before = runtime.series.get(LAST.t).volume;
  sendIngress("ingress:tick", tick());
  assert.equal(runtime.series.get(LAST.t).volume, before + 0.5);

  // These two answer later, past the endpoint's own try.
  bridge.sendStateUpdate({ indicators: 5 });
  runtime.setupSurfaces = async () => { throw new Error("no canvas"); };
  bridge.sendInit([], { width: 800, height: 600, dpr: 1 });
  await flushed();
  assert.deepEqual(errors.slice(1).map(({ message }) => message.split(":").slice(0, 2).join(":")), ["main:state-update", "main:init"]);
});

test("CE #854: one bad tick costs a batch neither its other ticks nor the producer's budget", async (t) => {
  const { runtime, ingress, errors, sendIngress } = await loadedPanel(t);
  const before = runtime.series.get(LAST.t).volume;
  const ticks = [[LAST.c, 1], [Number.NaN, 1], [LAST.c, 2], [-1, 1], [LAST.c, 4]];
  const buffer = new Float64Array(ticks.length * INGRESS_TICKS_STRIDE);
  ticks.forEach(([price, size], i) => buffer.set([LAST.t + 60_000 + i, price, size, 1], i * INGRESS_TICKS_STRIDE));
  sendIngress("ingress:ticks", { buffer: buffer.buffer, count: ticks.length, firstSeq: 0, schema: 1 });
  assert.equal(runtime.series.get(LAST.t).volume, before + 7);
  assert.equal(errors.length, 1, "one report for the batch");
  assert.deepEqual(ingress.peer.sent.map(({ kind, payload }) => [kind, payload.granted]), [["ingress:credit", ticks.length]]);
});

test("CE #854: history that cannot be read is reported and answered, so the sender goes on", async (t) => {
  const { runtime, history, errors, sendHistory } = await loadedPanel(t);
  history.peer.sent.length = 0;
  sendHistory("history:chunk", { ...HISTORY, bars: [{ ...HISTORY.bars[0], high: Number.NaN }] }, { seq: 50 });
  assert.match(errors[0].message, /^history:chunk: /);
  assert.deepEqual(history.peer.sent.map(({ kind, payload }) => [kind, payload.ackedSeq]), [["history:ack", 50]]);
  sendHistory("history:chunk", HISTORY, { seq: 51 });
  assert.deepEqual([history.peer.sent.length, errors.length, runtime.series.length], [2, 1, HISTORY.bars.length]);
});

test("CE #854: an input event that fails takes neither the ones after it nor the frame with it", async (t) => {
  const { runtime, bridge, errors, worker } = await loadedPanel(t);
  const handled = [];
  const handle = runtime.handleInputEvent.bind(runtime);
  runtime.handleInputEvent = (event) => {
    if (event.type === "keydown") throw new Error("a broken shortcut");
    handled.push(event.type);
    handle(event);
  };
  const { frameCount } = runtime;
  bridge.sendInput({ type: "keydown", key: "x", code: "KeyX", timestamp: 1 });
  bridge.sendInput({ type: "pointermove", x: 100, y: 100, timestamp: 2 });
  worker.runFrame();
  assert.deepEqual(handled, ["pointermove"]);
  assert.match(errors[0].message, /a broken shortcut/);
  assert.equal(runtime.frameCount, frameCount + 1);
});
