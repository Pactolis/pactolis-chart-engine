import { expect, test, type Browser } from "@playwright/test";

import { LIVE_CHART_STEP, buildLiveChartData } from "../../harness/liveChartData.mjs";
import { measure } from "../../scripts/engine-worker-benchmark.mjs";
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
});

test("a heatmap that is not drawn fails the run", async ({ browser }) => {
  const { bars, books } = buildLiveChartData();
  // Every level is below the smallest one the heatmap shows.
  const faint = books.map(({ t, cells }) => ({ t, cells: cells.map(([price]) => [price, 1, 1]) }));
  await expect(run(browser, { load: "heavy", data: { bars, books: faint, priceStep: LIVE_CHART_STEP } })).rejects.toThrow(/did not draw: heatmap/);
});
