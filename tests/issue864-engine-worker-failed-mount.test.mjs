// CE #864: a chart that could not be mounted, or whose services fail later, leaves the frames of
// the worker's other charts alone.
import test from "node:test";
import assert from "node:assert/strict";
import { createEngineWorkerPage, pointer } from "./support/engineWorkerLoopback.mjs";
import { historyBar } from "./support/fakeChartDataSource.mjs";

const HOUR = 3_600_000;
const lastBar = Math.floor(Date.now() / HOUR) * HOUR;
const bars = Array.from({ length: 120 }, (_, i) => historyBar(lastBar - (119 - i) * HOUR, { open: 60_000, close: 60_040, high: 60_120, low: 59_890, volume: 10 }));

test("CE #864: a mount that throws is reported and nothing of it runs on later frames", async (t) => {
  const { AbortController: Real } = globalThis;
  t.after(() => { globalThis.AbortController = Real; });
  let reads = 0;
  let fails = true;
  const page = createEngineWorkerPage(t, {
    bars,
    services(panel, create) {
      const services = create();
      if (panel.panelId !== "broken" || !fails) return services;
      const { getAnalysisContext } = services;
      // The runtime's mount needs an abort controller before it does anything else.
      globalThis.AbortController = class { constructor() { globalThis.AbortController = Real; throw new Error("no controller"); } };
      return { ...services, getAnalysisContext: () => { reads++; return getAnalysisContext(); } };
    },
  });
  const own = [];
  const broken = page.mount("broken", { onError: (message) => own.push(message) });
  const fine = page.mount("a");
  await page.settle();
  assert.deepEqual([broken.surface.status, fine.surface.status], ["failed", "ready"]);
  assert.match(own[0], /no controller/);
  assert.equal(own.length, 1);
  assert.equal(reads, 0, "its frame listener is gone, or never was there");

  // The same id opens again.
  broken.handle.dispose();
  fails = false;
  const again = page.mount("broken");
  await page.settle();
  assert.deepEqual([again.surface.status, page.errors], ["ready", []]);
});

test("CE #864: a chart whose services fail after a frame does not keep the others' news from the page", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  const own = [];
  const bad = page.mount("bad", { onError: (message) => own.push(message) });
  const fine = page.mount("a");
  await page.settle();
  const services = page.services.get("bad");
  const { getAnalysisContext } = services;
  let broken = false;
  services.getAnalysisContext = () => {
    if (broken && new Error().stack.includes("publishChanges")) throw new Error("no analysis");
    return getAnalysisContext();
  };
  broken = true;
  page.services.get("a").drawings.setTool("trend");
  pointer(bad.canvas, "wheel", 300, 200, { deltaX: 80 });
  pointer(fine.canvas, "wheel", 300, 200, { deltaX: 80 });
  await page.settle(3);
  assert.match(own[0], /no analysis/);
  assert.ok(page.workers[0].sent.some(({ type, panelId, acts }) => type === "escape" && panelId === "a" && acts), "the other chart's news arrived");
  // The page sends no more input until the last was answered.
  const { view } = page.runtimes.get("bad");
  const before = view.offsetX;
  pointer(bad.canvas, "wheel", 300, 200, { deltaX: 80 });
  await page.settle(3);
  assert.notEqual(view.offsetX, before);
});
