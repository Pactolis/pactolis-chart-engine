import { expect, test, type Page } from "@playwright/test";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import type { IndicatorInstance } from "../../src/features/indicators/types.js";
import { buildBars, installHistory, openHarness } from "./support/history.js";

type IndicatorProbe = Window & {
  readIndicatorPixels?: (png?: string) => Promise<boolean>;
  savedIndicators?: () => IndicatorInstance[] | undefined;
  publishedIndicators?: () => IndicatorInstance[] | undefined;
  updateIndicators?: (indicators: IndicatorInstance[]) => void;
  workerReady?: () => Promise<{ intervalMs: number; indicatorCount: number; barCount: number }>;
  sendHistory?: () => void;
};

const savedIndicator: IndicatorInstance = {
  id: "saved-rsi",
  type: "rsi",
  title: "Saved RSI",
  visible: true,
  paneId: "saved-pane",
  order: 0,
  settings: { period: 7, color: "#31f2a7", lineWidth: 3 },
};
const savedState: ChartPanelState = {
  type: "chart",
  market: "FIXTURE:sample",
  timeframe: "15m",
  scaleMode: "linear",
  chartType: "candlestick",
  indicators: [savedIndicator],
};
const indicatorModule = /\/features\/indicators\/builtins\/rsi\.ts(?:\?|$)/;

async function openPanel(page: Page, mode: "main" | "update" | "worker"): Promise<void> {
  const bars = buildBars(90);
  await installHistory(page, { bars });
  await openHarness(page, mode === "worker" ? "?chartWorker=1&gpu=canvas2d" : "?gpu=canvas2d");
  await page.evaluate(async ({ mode, bars, savedState }) => {
    const isWorker = new URLSearchParams(location.search).get("chartWorker") === "1";
    const panelRoot = document.createElement("div");
    panelRoot.style.cssText = "position:fixed;left:0;top:0;width:640px;height:420px;";
    document.body.append(panelRoot);

    const { indicators, ...baseState } = savedState;
    const probe = window as IndicatorProbe;
    const hasIndicatorColor = (pixels: Uint8Array | Uint8ClampedArray): boolean => {
      let matched = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i]! - 49) < 6 && Math.abs(pixels[i + 1]! - 242) < 6 && Math.abs(pixels[i + 2]! - 167) < 6) matched++;
        if (matched > 8) return true;
      }
      return false;
    };

    if (!isWorker) {
      const { createChartSurfaceModel, getChartRuntime, mountChart } = await import("/harness/chart.ts");
      const { createHarnessServices } = await import("/harness/services.ts");
      let published: ChartPanelState | undefined;
      mountChart(
        panelRoot, mode === "update" ? baseState : savedState, createHarnessServices(), "saved",
        createChartSurfaceModel(), (state) => { published = state; },
      );
      probe.updateIndicators = (next) => {
        const runtime = getChartRuntime("saved")!;
        runtime.updateState({ ...runtime.getState(), indicators: next });
      };
      probe.savedIndicators = () => getChartRuntime("saved")?.getState().indicators;
      probe.publishedIndicators = () => published?.indicators;
      probe.readIndicatorPixels = async () => {
        const annotation = panelRoot.querySelector<HTMLCanvasElement>('[data-chart-surface="annotation"]');
        if (!annotation) return false;
        const pixels = annotation.getContext("2d")!.getImageData(0, 0, annotation.width, annotation.height);
        return hasIndicatorColor(pixels.data);
      };
      return;
    }

    const { OffscreenCanvasOwnershipManager } = await import("/src/features/chart/worker/offscreenSurfaceAdapter.ts");
    const { WorkerChartHostBridge } = await import("/src/features/chart/worker/workerRuntimeAdapter.ts");
    const size = { width: 640, height: 420, dpr: 1 };
    const ownership = new OffscreenCanvasOwnershipManager();
    const transfer = (role: "gpu-scene" | "annotation" | "interaction") => {
      const canvas = document.createElement("canvas");
      canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;";
      panelRoot.append(canvas);
      return ownership.transferSurface(role, {
        width: size.width,
        height: size.height,
        transferControlToOffscreen: () => canvas.transferControlToOffscreen(),
      }, size);
    };
    const offscreenCanvases = {
      "gpu-scene": transfer("gpu-scene"),
      annotation: transfer("annotation"),
      interaction: transfer("interaction"),
    };
    const endpoint = { panelId: "saved", marketId: baseState.market };
    const worker = new Worker("/harness/chartWorker.ts", { type: "module" });
    const main = new MessageChannel();
    const history = new MessageChannel();
    worker.postMessage({
      type: "attach-panel", ...endpoint, backendPreference: "canvas2d",
      ports: { mainPort: main.port2, historyPort: history.port2 },
    }, [main.port2, history.port2]);

    const bridge = new WorkerChartHostBridge(endpoint);
    bridge.attachPorts({ mainPort: main.port1 });
    bridge.sendInit(ownership.getSurfaceSnapshot(), size, { backendPreference: "canvas2d", offscreenCanvases });
    bridge.sendStateUpdate({ timeframe: baseState.timeframe, chartType: baseState.chartType, indicators });
    probe.workerReady = () => new Promise((resolve) => {
      const listener = (event: MessageEvent) => {
        if (event.data?.type !== "diagnostics" || event.data.panelId !== endpoint.panelId) return;
        worker.removeEventListener("message", listener);
        resolve(event.data.diagnostics);
      };
      worker.addEventListener("message", listener);
      worker.postMessage({ type: "diagnostics", panelId: endpoint.panelId });
    });
    probe.sendHistory = () => history.port1.postMessage({
      channel: "history", kind: "history:chunk", ...endpoint, generation: 0, seq: 1, revision: 1,
      payload: {
        timeframe: baseState.timeframe, hasMore: false, chunkIndex: 0,
        bars: bars.map((bar) => ({
          time: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v,
        })),
      },
    });
    probe.readIndicatorPixels = async (png) => {
      const bytes = Uint8Array.from(atob(png!), (character) => character.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const capture = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
      capture.drawImage(bitmap, 0, 0);
      bitmap.close();
      return hasIndicatorColor(capture.getImageData(0, 0, size.width, size.height).data);
    };
  }, { mode, bars, savedState });
  if (mode === "worker") {
    const readWorker = () => page.evaluate(() => (window as IndicatorProbe).workerReady!());
    await expect.poll(readWorker).toMatchObject({ intervalMs: 900_000, indicatorCount: 1 });
    await page.evaluate(() => (window as IndicatorProbe).sendHistory!());
    await expect.poll(readWorker).toMatchObject({ barCount: bars.length });
  } else {
    await page.waitForFunction(async () => {
      const { getChartRuntime } = await import("/harness/chart.ts");
      return !!getChartRuntime("saved");
    });
  }
}

for (const mode of ["main", "update", "worker"] as const) {
  test(`saved indicator draws after a cold definition load (${mode})`, async ({ page }) => {
    let allowLoad!: () => void;
    const blocked = new Promise<void>((resolve) => { allowLoad = resolve; });
    let requests = 0;
    await page.context().route(indicatorModule, async (route) => {
      requests++;
      await blocked;
      await route.continue();
    });
    try {
      await openPanel(page, mode);
      if (mode === "update") {
        expect(requests).toBe(0);
        await page.evaluate((indicator) => (window as IndicatorProbe).updateIndicators!([indicator]), savedIndicator);
        expect(await page.evaluate(() => (window as IndicatorProbe).publishedIndicators!())).toEqual([savedIndicator]);
      }
      await expect.poll(() => requests).toBe(1);
      if (mode !== "worker") {
        expect(await page.evaluate(() => (window as IndicatorProbe).savedIndicators!())).toEqual([savedIndicator]);
      }
    } finally {
      allowLoad();
    }
    await expect.poll(async () => {
      const png = mode === "worker"
        ? (await page.screenshot({ clip: { x: 0, y: 0, width: 640, height: 420 } })).toString("base64")
        : undefined;
      return page.evaluate((png) => (window as IndicatorProbe).readIndicatorPixels!(png), png);
    }).toBe(true);
    if (mode !== "worker") {
      expect(await page.evaluate(() => (window as IndicatorProbe).savedIndicators!())).toEqual([savedIndicator]);
    }
    expect(requests).toBe(1);
  });
}

test("a failed definition load leaves the indicator saved and logs once across restores", async ({ page }) => {
  let requests = 0;
  await page.route(indicatorModule, (route) => {
    requests++;
    return route.abort();
  });
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().startsWith("Could not load indicator definition:")) {
      warnings.push(message.text());
    }
  });
  await openPanel(page, "main");
  await expect.poll(() => warnings.length).toBe(1);
  const saved = await page.evaluate((indicator) => {
    const probe = window as IndicatorProbe;
    probe.updateIndicators!([]);
    probe.updateIndicators!([indicator]);
    return probe.savedIndicators!();
  }, savedIndicator);
  expect(saved).toEqual([savedIndicator]);
  expect(await page.evaluate(() => (window as IndicatorProbe).readIndicatorPixels!())).toBe(false);
  expect(requests).toBe(1);
  expect(warnings).toHaveLength(1);
});
