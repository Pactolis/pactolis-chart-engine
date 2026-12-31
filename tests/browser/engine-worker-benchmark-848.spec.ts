import { expect, test, type Browser } from "@playwright/test";

import { LIVE_CHART_STEP, buildLiveChartData } from "../../harness/liveChartData.mjs";
import { TRACED, measure } from "../../scripts/engine-worker-benchmark.mjs";
import { median, screenClock } from "../../scripts/engineWorkerReport.mjs";
import { FUNCTIONAL_WEBGL_ARGS } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/**
 * CE #848: `npm run benchmark:engine-worker` decides whether charts move into workers. Here it only
 * has to see what it claims to see; a hosted runner has no graphics card, so no speed is expected.
 */

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const run = (browser: Browser, options: Partial<Parameters<typeof measure>[2]>) => measure(browser, "http://127.0.0.1:4173/", {
  load: "light", charts: 1, mode: "page", gpu: "webgl2", seconds: 2, rate: 60, trades: 100, displayFrameMs: 1000 / 60,
  viewport: { width: 640, height: 400 }, ...options,
});

test("a page that is slow on purpose shows up in busy time and in long animation frames", async ({ browser }) => {
  // In a worker the chart's own work stays off the page, so what is left there is the obstacle.
  const plain = await run(browser, { mode: "each" });
  const slow = await run(browser, { mode: "each", slowPage: { everyMs: 250, forMs: 120 } });
  expect(slow.mainBusy).toBeGreaterThan(plain.mainBusy + 200);
  expect(slow.longFrames).toBeGreaterThanOrEqual(plain.longFrames + 4);
  expect(slow.longFrameBlockingMs).toBeGreaterThan(plain.longFrameBlockingMs + 4 * 50);
  expect(slow.inputs).toBeGreaterThan(plain.inputs * 0.9);
});

test("the heavy load is drawn on the page and in a worker, with the same input", async ({ browser }) => {
  const [page, worker] = [await run(browser, { load: "heavy" }), await run(browser, { load: "heavy", mode: "each" })];
  expect([page.backend, worker.backend]).toEqual(["webgl2", "webgl2"]);
  expect(page.inputsSent).toBe(worker.inputsSent);
  for (const { inputs, inputsSent } of [page, worker]) {
    expect(inputs).toBeGreaterThan(inputsSent * 0.95);
    expect(inputs).toBeLessThanOrEqual(inputsSent);
  }
  expect(page.workerBusy).toBe(0);
  expect(worker.workerBusy).toBeGreaterThan(worker.mainBusy);
  expect(worker.drawsPerSecond).toBeGreaterThan(0);
  for (const { inputToScreenP50, inputToDrawnP50 } of [page, worker]) expect(inputToScreenP50).toBeGreaterThan(inputToDrawnP50);
});

test("a heatmap that is not drawn fails the run", async ({ browser }) => {
  const { bars, books } = buildLiveChartData();
  // Every level is below the smallest one the heatmap shows.
  const faint = books.map(({ t, cells }) => ({ t, cells: cells.map(([price]) => [price, 1, 1]) }));
  await expect(run(browser, { load: "heavy", data: { bars, books: faint, priceStep: LIVE_CHART_STEP } })).rejects.toThrow(/did not draw: heatmap/);
});

test("a worker's canvas drawn between two frames counts until it is on the screen, not until it is drawn", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  await page.goto("http://127.0.0.1:4173/harness/blank.html");
  await browser.startTracing(page, { categories: TRACED });
  const { epoch, drawn } = await page.evaluate(async () => {
    const { startTime } = performance.mark("start");
    const work = async (): Promise<void> => {
      const canvas = await new Promise<OffscreenCanvas>((resolve) => addEventListener("message", ({ data }) => resolve(data), { once: true }));
      const context = canvas.getContext("2d")!;
      const drawn = { inFrame: [] as number[], between: [] as number[] };
      const draw = (when: keyof typeof drawn): void => {
        context.fillStyle = `rgb(${(drawn[when].length * 40) % 255} 80 80)`;
        context.fillRect(0, 0, 200, 200);
        performance.mark(`${when} ${drawn[when].length}`);
        drawn[when].push(performance.timeOrigin + performance.now());
      };
      const frame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));
      for (let i = 0; i < 40; i++) { await frame(); draw("inFrame"); }
      let frames = 0;
      const keepFrames = (): void => { if (frames++ < 200) requestAnimationFrame(keepFrames); };
      keepFrames();
      for (let i = 0; i < 40; i++) { await frame(); await new Promise((resolve) => setTimeout(resolve, 3)); draw("between"); }
      postMessage(drawn);
    };
    const worker = new Worker(URL.createObjectURL(new Blob([`(${work})()`], { type: "text/javascript" })));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 200;
    document.body.append(canvas);
    const offscreen = canvas.transferControlToOffscreen();
    worker.postMessage(offscreen, [offscreen]);
    const drawn = await new Promise<{ inFrame: number[]; between: number[] }>((resolve) => { worker.onmessage = ({ data }) => resolve(data); });
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { epoch: performance.timeOrigin + startTime, drawn };
  });
  const onScreen = screenClock(JSON.parse((await browser.stopTracing()).toString()).traceEvents, { mark: "start", epoch });
  await page.close();
  const waits = (when: keyof typeof drawn): number[] => drawn[when].flatMap((time, i) => {
    const at = onScreen(`${when} ${i}`);
    return at === null ? [] : [at - time];
  });
  const [inFrame, between] = [waits("inFrame"), waits("between")];
  expect(Math.min(inFrame.length, between.length)).toBeGreaterThanOrEqual(38);
  expect(Math.min(...inFrame, ...between)).toBeGreaterThan(0);
  expect(median(between)!).toBeGreaterThan(median(inFrame)! + 5);
});
