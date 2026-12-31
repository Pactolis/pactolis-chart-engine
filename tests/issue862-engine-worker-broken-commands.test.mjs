// CE #862: a command the engine worker cannot handle is reported and ignored; the worker's charts go on.
import test from "node:test";
import assert from "node:assert/strict";
import { ENGINE_WORKER_CHANNEL } from "../dist/features/chart/engineWorker/engineWorkerProtocol.js";
import { createEngineWorkerPage, pointer } from "./support/engineWorkerLoopback.mjs";
import { historyBar } from "./support/fakeChartDataSource.mjs";

const HOUR = 3_600_000;
const lastBar = Math.floor(Date.now() / HOUR) * HOUR;
const bars = Array.from({ length: 120 }, (_, i) => historyBar(lastBar - (119 - i) * HOUR, { open: 60_000, close: 60_040, high: 60_120, low: 59_890, volume: 10 }));

const broken = {
  "an input command with no event": { type: "input", events: [] },
  "an input command without its events": { type: "input" },
  "an input command whose events are no list": { type: "input", events: "pointermove" },
  "an input command with a hole for an event": { type: "input", events: [null] },
  "a header command without a command": { type: "header" },
};

for (const [name, command] of Object.entries(broken)) {
  test(`CE #862: ${name} is reported and ignored`, async (t) => {
    const page = createEngineWorkerPage(t, { bars });
    const own = [];
    const chart = page.mount("a", { onError: (message) => own.push(message) });
    const other = page.mount("b");
    await page.settle();
    const [worker] = page.workers;
    // An error the worker did not catch would throw here instead of reaching the page.
    worker.postMessage({ channel: ENGINE_WORKER_CHANNEL, panelId: "a", ...command });
    await page.settle(2);
    assert.equal(own.length, 1, "the chart it was for hears about it");
    assert.deepEqual([worker.sent.some(({ type }) => type === "input-done"), page.errors], [false, []]);

    for (const [panelId, { canvas }] of Object.entries({ a: chart, b: other })) {
      const { view } = page.runtimes.get(panelId);
      const before = view.offsetX;
      pointer(canvas, "wheel", 300, 200, { deltaX: 80 });
      await page.settle(3);
      assert.notEqual(view.offsetX, before, `${panelId} still takes input`);
    }
    assert.deepEqual([chart.surface.status, other.surface.status, worker.terminated], ["ready", "ready", false]);
  });
}

test("CE #862: a broken command for no chart, or for the page itself, is reported to the host", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  const chart = page.mount("a");
  await page.settle();
  page.workers[0].postMessage({ channel: ENGINE_WORKER_CHANNEL, type: "page" });
  await page.settle(2);
  assert.equal(page.errors.length, 1);
  assert.equal(chart.surface.status, "ready");
  const { view } = page.runtimes.get("a");
  const before = view.offsetX;
  pointer(chart.canvas, "wheel", 300, 200, { deltaX: 80 });
  await page.settle(3);
  assert.notEqual(view.offsetX, before);
  assert.equal(page.errors.length, 1, "the chart still knows its page");
});
