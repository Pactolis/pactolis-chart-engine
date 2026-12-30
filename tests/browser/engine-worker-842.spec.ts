import { expect, test, type CDPSession, type Page } from "@playwright/test";

import type { EngineChart, EngineMode } from "../../harness/engineCharts.js";
import type { ProbeArgument, ProbeName, ProbeResult } from "../../harness/engineProbe.js";
import { webGpuFlushLaunchArgs } from "../../harness/webgpuNativeBenchmark.mjs";
import { FUNCTIONAL_WEBGL_ARGS, buildBars, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/**
 * CE #842: one engine, two places to run. Every test acts on a chart in an engine worker with
 * real browser input; most act on a main-thread chart in the same way and expect the same outcome.
 */

test.use({
  launchOptions: chromiumLaunchOptions(webGpuFlushLaunchArgs({
    kind: "webgpu", variant: "no-vulkan-compositor", hardwareMode: false,
    platform: process.platform, functionalWebglArgs: FUNCTIONAL_WEBGL_ARGS,
  })),
  viewport: { width: 900, height: 600 },
});

const MARKET = "BINANCE_FUTURES:btcusdt";
const BARS = 240;
type View = ProbeResult<"view">;
declare global { interface Window { __charts: EngineChart[] } }

async function open(page: Page, mode: EngineMode, { gpu = "webgl2", count = 1, ...options }: { gpu?: string; count?: number; answerTimeoutMs?: number; presentOffscreen?: boolean } = {}): Promise<void> {
  await installHistory(page, { bars: buildBars(BARS) });
  await openHarness(page, `?gpu=${gpu}`);
  await page.evaluate(async ({ mode, count, market, options }) => {
    const { openCharts } = await import("/harness/engineCharts.ts");
    window.__charts = openCharts({ mode, states: Array.from({ length: count }, () => ({ market })), ...options });
  }, { mode, count, market: MARKET, options });
  for (let index = 0; index < count; index++) await ready(page, index);
}

async function ready(page: Page, index = 0): Promise<void> {
  const hook = page.locator(`#chart-${index} [data-testid="chart-hook"]`);
  await expect(hook).toHaveAttribute("data-series-len", String(BARS), { timeout: 30_000 });
  await expect(hook).toHaveAttribute("data-history-loading", "false", { timeout: 30_000 });
  await expect.poll(() => page.evaluate((i) => window.__charts[i]!.surface.status, index)).toBe("ready");
  await probe(page, "settled", undefined, index);
}

const probe = <Name extends ProbeName>(page: Page, name: Name, argument?: ProbeArgument<Name>, index = 0): Promise<ProbeResult<Name>> =>
  page.evaluate(({ name, argument, index }) => window.__charts[index]!.probe(name, argument as never), { name, argument, index }) as Promise<ProbeResult<Name>>;

const problems = (page: Page): Promise<string[]> => page.evaluate(() => window.__charts.flatMap((chart) => chart.problems));

/** Real input is on its way for a moment: wait until the view stops changing, then return it. */
async function settledView(page: Page, index = 0): Promise<View> {
  let last = "";
  let view!: View;
  await expect.poll(async () => {
    await probe(page, "settled", undefined, index);
    view = await probe(page, "view", undefined, index);
    const text = JSON.stringify(view);
    const quiet = text === last;
    last = text;
    return quiet;
  }).toBe(true);
  return view;
}

const drag = async (page: Page, from: [number, number], to: [number, number]): Promise<void> => {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(...to, { steps: 8 });
  await page.mouse.up();
};
const PRICE_AXIS = 870;
const TIME_AXIS = 590;

const touch = (cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", points: [number, number][] = []) =>
  cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id, radiusX: 8, radiusY: 8, force: 1 })) });

const drawLine = async (page: Page): Promise<void> => {
  await probe(page, "tool", "trend");
  for (const point of [[250, 200], [520, 330]] as const) await page.mouse.click(...point);
};

const interactions: Record<string, (page: Page) => Promise<void>> = {
  "horizontal scroll": (page) => drag(page, [500, 250], [640, 250]),
  "vertical scroll": async (page) => {
    await drag(page, [PRICE_AXIS, 200], [PRICE_AXIS, 260]);
    await drag(page, [500, 200], [500, 290]);
  },
  "price axis drag": (page) => drag(page, [PRICE_AXIS, 200], [PRICE_AXIS, 320]),
  "time axis drag": (page) => drag(page, [400, TIME_AXIS], [520, TIME_AXIS]),
  "wheel zoom": async (page) => {
    await page.mouse.move(450, 250);
    for (const delta of [-120, -120, 120, -120]) {
      await page.mouse.wheel(0, delta);
      await probe(page, "settled");
    }
  },
  "touch scroll": async (page) => {
    const cdp = await page.context().newCDPSession(page);
    await touch(cdp, "touchStart", [[400, 250]]);
    for (let step = 1; step <= 6; step++) await touch(cdp, "touchMove", [[400 + step * 20, 250]]);
    await touch(cdp, "touchEnd");
  },
  "drawing a line and moving it": async (page) => {
    await drawLine(page);
    await drag(page, [385, 265], [420, 300]);
  },
  "selecting all drawings and deleting them": async (page) => {
    await drawLine(page);
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Delete");
    await probe(page, "tool", "horizontal");
    await page.mouse.click(300, 220);
  },
};

for (const [name, act] of Object.entries(interactions)) {
  test(`${name} ends the same in a worker as on the page`, async ({ page }) => {
    const outcomes: { before: View; after: View; cursor: string }[] = [];
    for (const mode of ["page", "shared"] as const) {
      await open(page, mode);
      const before = await settledView(page);
      await act(page);
      const after = await settledView(page);
      const cursor = await page.locator('#chart-0 canvas[data-chart-surface="interaction"]').evaluate((canvas) => (canvas as HTMLCanvasElement).style.cursor);
      outcomes.push({ before, after, cursor });
      expect(await problems(page)).toEqual([]);
    }
    const [main, worker] = outcomes;
    expect(main!.after).not.toEqual(main!.before);
    expect(worker).toEqual(main);
  });
}

/** Share of pixels that differ visibly between two screenshots. */
async function difference(page: Page, a: Buffer, b: Buffer): Promise<number> {
  return page.evaluate(async (images) => {
    const [first, second] = await Promise.all(images.map(async (base64) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    }));
    let different = 0;
    for (let i = 0; i < first!.length; i += 4) {
      if ([0, 1, 2].some((channel) => Math.abs(first![i + channel]! - second![i + channel]!) > 24)) different += 1;
    }
    return different / (first!.length / 4);
  }, [a.toString("base64"), b.toString("base64")]);
}

const backendOf = (page: Page) => page.locator('[data-testid="chart-hook"]').getAttribute("data-gpu-backend");

for (const gpu of ["webgl2", "canvas2d"]) {
  test(`${gpu} draws the same chart in a worker as on the page`, async ({ page }, testInfo) => {
    const shots: Buffer[] = [];
    for (const mode of ["page", "shared"] as const) {
      await open(page, mode, { gpu });
      expect(await backendOf(page)).toBe(gpu);
      let shot!: Buffer;
      // What is on screen, not in the canvas: the page shows a worker's frame a moment later.
      await expect.poll(async () => {
        const first = await page.screenshot();
        shot = await page.screenshot();
        return first.equals(shot);
      }).toBe(true);
      shots.push(shot);
      await testInfo.attach(`${gpu}-${mode}.png`, { body: shot, contentType: "image/png" });
      expect(await problems(page)).toEqual([]);
    }
    expect(await difference(page, shots[0]!, shots[1]!)).toBeLessThan(0.002);
  });
}

test("webgpu draws the same scene in a worker as on the page", async ({ page }) => {
  const scenes: Buffer[] = [];
  for (const mode of ["page", "shared"] as const) {
    await open(page, mode, { gpu: "webgpu", presentOffscreen: true });
    expect(await backendOf(page)).toBe("webgpu");
    scenes.push(Buffer.from(await probe(page, "scenePixels"), "base64"));
    expect(await problems(page)).toEqual([]);
  }
  const [main, worker] = scenes as [Buffer, Buffer];
  expect(worker).toHaveLength(900 * 600 * 4);
  const background = main.readUInt32LE(0);
  let painted = 0;
  let different = 0;
  for (let i = 0; i < main.length; i += 4) {
    if (main.readUInt32LE(i) !== background) painted += 1;
    if ([0, 1, 2, 3].some((channel) => Math.abs(main[i + channel]! - worker[i + channel]!) > 2)) different += 1;
  }
  expect(painted).toBeGreaterThan(5_000);
  expect(different / (main.length / 4)).toBeLessThan(0.002);
});

test("a worker chart follows its panel's size and the pixel ratio", async ({ page }) => {
  await open(page, "shared");
  const canvas = async () => (await settledView(page)).canvas;
  expect(await canvas()).toEqual({ width: 900, height: 600 });
  await page.setViewportSize({ width: 700, height: 500 });
  await expect.poll(canvas).toEqual({ width: 700, height: 500 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 500, deviceScaleFactor: 2, mobile: false });
  await expect.poll(canvas).toEqual({ width: 1440, height: 1000 });
  expect(await problems(page)).toEqual([]);
});

test("a worker chart on a hidden page goes on with its data and is drawn again when shown", async ({ page }) => {
  await open(page, "shared");
  const setHidden = (hidden: boolean): Promise<void> => page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (next ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await setHidden(true);
  await probe(page, "startTrades", { markets: [MARKET], perSecond: 200, price: 60_200 });
  await expect.poll(async () => (await probe(page, "view")).bars).toBeGreaterThan(BARS);
  await setHidden(false);
  await probe(page, "stopMeasure");
  await probe(page, "settled");
  expect((await probe(page, "view")).needsRender).toBe(false);
  expect(await problems(page)).toEqual([]);
});

test("a worker chart survives a lost WebGL2 context on a new canvas", async ({ page }) => {
  await open(page, "shared");
  const before = await settledView(page);
  const scene = page.locator('#chart-0 canvas[data-chart-surface="gpu-scene"]');
  await scene.evaluate((canvas) => { (canvas as HTMLElement).dataset.first = "yes"; });
  await probe(page, "loseContext");
  await expect.poll(() => scene.getAttribute("data-first")).toBeNull();
  await expect(scene).toHaveCount(1);
  expect(await settledView(page)).toEqual(before);
  await drag(page, [500, 250], [600, 250]);
  expect((await settledView(page)).offsetX).not.toBe(before.offsetX);
});

test("a menu request leaves the worker as the page's own event", async ({ page }) => {
  await open(page, "shared");
  const request = page.evaluate(() => new Promise((resolve) => {
    document.addEventListener("chartcontextmenu", (event) => resolve((event as CustomEvent).detail), { once: true });
  }));
  await page.mouse.click(400, 250, { button: "right" });
  expect(await request).toMatchObject({ panelId: "chart-0", market: MARKET, target: "plot", clientX: 400, clientY: 250 });
});

test("panels share a worker, close one by one, and the worker ends with the last", async ({ page }) => {
  await open(page, "shared", { count: 3 });
  expect(page.workers()).toHaveLength(1);
  for (const hook of await page.locator('[data-testid="chart-hook"]').all()) await expect(hook).toHaveAttribute("data-gpu-backend", "webgl2");
  await page.evaluate(() => window.__charts[0]!.close());
  await expect(page.locator("#chart-0 canvas")).toHaveCount(0);
  const before = await settledView(page, 2);
  await drag(page, [200, 450], [280, 450]);
  expect((await settledView(page, 2)).offsetX).not.toBe(before.offsetX);
  await page.evaluate(() => { for (const chart of window.__charts.slice(1)) chart.close(); });
  await expect.poll(() => page.workers().length).toBe(0);
  await expect(page.locator("canvas")).toHaveCount(0);
});

test("a worker that hangs takes its own chart, the others go on and the chart opens again", async ({ page }) => {
  await open(page, "each", { count: 2, answerTimeoutMs: 1_000 });
  expect(page.workers()).toHaveLength(2);
  await page.evaluate(() => { void window.__charts[0]!.probe("block", 60_000).catch(() => undefined); });
  await page.mouse.move(200, 300);
  await expect.poll(() => page.evaluate(() => window.__charts[0]!.surface.status), { timeout: 20_000 }).toBe("failed");
  expect(await problems(page)).toEqual([expect.stringMatching(/^crash: /)]);
  expect(await page.evaluate(() => window.__charts[1]!.surface.status)).toBe("ready");
  await expect.poll(() => page.workers().length).toBe(1);

  await page.evaluate(async (market) => {
    const { openCharts } = await import("/harness/engineCharts.ts");
    for (const chart of window.__charts) chart.close();
    document.querySelectorAll("#chart-0, #chart-1").forEach((element) => element.remove());
    window.__charts = openCharts({ mode: "each", states: [{ market }] });
  }, MARKET);
  await ready(page);
  expect((await settledView(page)).bars).toBe(BARS);
});
