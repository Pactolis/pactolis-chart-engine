// Opens the same charts on the page or in engine workers, for specs and the benchmark that
// compare the two (CE #842).
import type { ChartPanelState } from "../src/core/chartPanelState.js";
import type { ChartSurfaceModel } from "../src/features/chart/chartSurfaceModel.js";
import { ChartEngineWorkerHost, MAX_WEBGL_CHARTS_PER_WORKER } from "../src/features/chart/engineWorker/engineWorkerHost.js";
import type { EngineWorkerCommand, EngineWorkerEvent } from "../src/features/chart/engineWorker/engineWorkerProtocol.js";
import { createChartSurfaceModel, mountChart } from "./chart.js";
import { createIndicatorInstanceAsync } from "../src/features/indicators/registry.js";
import { installWebGpuOffscreenPresent } from "./webgpuOffscreenPresent.js";
import {
  PROBE_CHANNEL, notePaintOf, runProbe, services, threadMark,
  type ProbeAnswer, type ProbeArgument, type ProbeName, type ProbeQuestion, type ProbeResult,
} from "./engineProbe.js";

export { threadMark };

/**
 * `page` runs the engine on the main thread, `shared` in workers that carry as many charts as
 * WebGL2 allows, `each` in a worker per chart.
 */
export type EngineMode = "page" | "shared" | "each";

export interface EngineChart {
  readonly panelId: string;
  readonly market: string;
  readonly root: HTMLElement;
  readonly surface: ChartSurfaceModel;
  /** What the host of a worker chart was told went wrong. */
  readonly problems: string[];
  probe<Name extends ProbeName>(name: Name, argument?: ProbeArgument<Name>): Promise<ProbeResult<Name>>;
  /** The worker the chart runs in; null on the page. */
  worker(): Worker | null;
  close(): void;
}

export interface OpenChartsOptions {
  readonly mode: EngineMode;
  readonly states: readonly Partial<ChartPanelState>[];
  readonly answerTimeoutMs?: number;
  /** Draw WebGPU into a texture instead of the canvas; headless Chromium cannot present it. */
  readonly presentOffscreen?: boolean;
  /** Price step the data services answer with. */
  readonly priceStep?: number;
  /** Size of the area the charts share; the whole window by default. */
  readonly size?: { readonly width: number; readonly height: number };
  /** In a worker, draw the annotation and interaction canvases but do not show them. */
  readonly presentSceneOnly?: boolean;
}

/** What `openCharts` tells the harness's engine worker about a chart. */
export interface EngineChartHostData {
  readonly priceStep: number;
  readonly presentSceneOnly: boolean;
}

/** A busy chart: footprint with room for the heatmap (`showHeatmap`) and five indicators. */
export async function busyChartState(market: string): Promise<Partial<ChartPanelState>> {
  const indicators = [
    ["volume", {}],
    ["volume-profile", { profilePlacement: "right" }],
    ["volume-profile", { profilePlacement: "left", mode: "lookback", profileMetric: "delta" }],
    ["live-trade-bubbles", {}],
    ["cvd", {}],
  ] as const;
  return {
    market, chartType: "footprint", timeframe: "1h",
    indicators: await Promise.all(indicators.map(async ([type, settings], order) => {
      const instance = await createIndicatorInstanceAsync(type, order);
      // The engine keeps what an indicator worked out by its id, for all charts of a thread.
      return { ...instance, id: `${type}-${order} of ${market}`, settings: { ...instance.settings, ...settings } };
    })),
  };
}

let probeId = 0;
const grid = document.createElement("div");

/** Input batches each worker still has to answer; a question must not overtake them. */
const unanswered = new WeakMap<Worker, Set<string>>();

function createEngineWorker(presentOffscreen: boolean): Worker {
  // Vite reads the options without running the code, so each worker spells its own out.
  const worker = presentOffscreen
    ? new Worker(new URL("./engineWorker.ts", import.meta.url), { type: "module", name: "webgpu-offscreen-present" })
    : new Worker(new URL("./engineWorker.ts", import.meta.url), { type: "module" });
  const waiting = new Set<string>();
  unanswered.set(worker, waiting);
  const post = worker.postMessage.bind(worker);
  worker.postMessage = (message: EngineWorkerCommand, transfer?: Transferable[] | StructuredSerializeOptions) => {
    if (message.type === "input") waiting.add(message.panelId);
    post(message, transfer as Transferable[]);
  };
  worker.addEventListener("message", ({ data }: MessageEvent<EngineWorkerEvent>) => {
    if (data.type === "input-done") waiting.delete(data.panelId);
  });
  return worker;
}

const inputHandled = async (worker: Worker): Promise<void> => {
  while (unanswered.get(worker)?.size) await new Promise((resolve) => setTimeout(resolve, 5));
};

function askWorker(worker: Worker, name: ProbeName, panelId: string, argument: unknown): Promise<unknown> {
  const id = ++probeId;
  return new Promise((resolve, reject) => {
    const listen = (event: MessageEvent): void => {
      const answer = event.data as ProbeAnswer;
      if (answer.channel !== PROBE_CHANNEL || answer.id !== id) return;
      worker.removeEventListener("message", listen);
      if (answer.error !== undefined) reject(new Error(answer.error));
      else resolve(answer.result);
    };
    worker.addEventListener("message", listen);
    const question: ProbeQuestion = { channel: PROBE_CHANNEL, id, panelId, name, argument };
    worker.postMessage(question);
  });
}

export function openCharts({
  mode, states, answerTimeoutMs, presentOffscreen = false, priceStep = 10, size, presentSceneOnly = false,
}: OpenChartsOptions): EngineChart[] {
  if (presentOffscreen && mode === "page") installWebGpuOffscreenPresent();
  services.setPriceStep(priceStep);
  const hostData: EngineChartHostData = { priceStep, presentSceneOnly };
  const columns = Math.ceil(Math.sqrt(states.length));
  grid.style.cssText = `position:fixed;${size ? `left:0;top:0;width:${size.width}px;height:${size.height}px` : "inset:0"};display:grid;gap:2px;grid-template-columns:repeat(${columns},1fr);`
    + `grid-template-rows:repeat(${Math.ceil(states.length / columns)},1fr);`;
  document.body.append(grid);
  const createHost = (): ChartEngineWorkerHost => new ChartEngineWorkerHost({
    createWorker: () => createEngineWorker(presentOffscreen),
    ...(answerTimeoutMs ? { answerTimeoutMs } : {}),
    onError: (message) => { for (const chart of charts) chart.problems.push(message); },
  });
  const hosts = mode === "page" ? [] : Array.from({ length: mode === "each" ? states.length : Math.ceil(states.length / MAX_WEBGL_CHARTS_PER_WORKER) }, createHost);
  const charts: (EngineChart & { host: ChartEngineWorkerHost | null })[] = [];
  for (const [index, state] of states.entries()) {
    const panelId = `chart-${index}`;
    const root = document.createElement("div");
    root.id = panelId;
    root.style.cssText = "position:relative;overflow:hidden;min-width:0;min-height:0;";
    grid.append(root);
    const surface = createChartSurfaceModel();
    const problems: string[] = [];
    const full = { type: "chart", timeframe: "15m", scaleMode: "linear", chartType: "candlestick", candles: true, priceStep: 10, ...state } as ChartPanelState;
    const host = hosts[index % hosts.length] ?? null;
    const handle = host
      ? host.mount(root, full, panelId, surface, { hostData, onError: (message) => problems.push(message), onCrash: (message) => problems.push(`crash: ${message}`) })
      : mountChart(root, full, services, panelId, surface);
    if (!host) {
      const note = (event: Event): void => {
        const moves = (event as PointerEvent).getCoalescedEvents?.();
        notePaintOf(panelId, { time: performance.timeOrigin + (moves?.[0] ?? event).timeStamp, inputs: moves?.length || 1 });
      };
      // On the panel, above the canvas: the engine has handled the event when it gets here.
      for (const type of ["pointermove", "wheel"]) root.addEventListener(type, note, { passive: true });
    }
    charts.push({
      panelId, market: full.market, root, surface, problems, host,
      worker: () => (host?.worker as Worker | null | undefined) ?? null,
      close: () => handle.dispose(),
      probe: (async (name: ProbeName, argument: unknown) => {
        if (!host) return runProbe(name, panelId, argument);
        const worker = host.worker as Worker | null;
        if (!worker) throw new Error("the worker is gone");
        await inputHandled(worker);
        return askWorker(worker, name, panelId, argument);
      }) as EngineChart["probe"],
    });
  }
  return charts;
}

/** Names of the marks around a measurement; the benchmark finds them in the browser's trace. */
export const MEASURE_START = "engine-benchmark-start";
export const MEASURE_END = "engine-benchmark-end";

export interface PageMeasurement {
  /** Total blocking time: what each long task took beyond the 50 ms a page may be busy unnoticed. */
  readonly blockingMs: number;
  readonly longestTaskMs: number;
  /** Long animation frames: frames that took more than 50 ms, however many tasks they had. */
  readonly longFrames: number;
  readonly longFrameBlockingMs: number;
  readonly frameIntervals: number[];
}

/** What the page's own thread sees while charts are used. */
export function measurePage(): { readonly startedAt: number; end(): void; result(): Promise<PageMeasurement> } {
  const observers = ["longtask", "long-animation-frame"].map((type) => {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) throw new Error(`this browser does not report "${type}" entries`);
    const entries: (PerformanceEntry & { readonly blockingDuration?: number })[] = [];
    const observer = new PerformanceObserver((list) => { entries.push(...list.getEntries()); });
    observer.observe({ type });
    return { observer, entries };
  });
  const frames: number[] = [];
  let endedAt = Infinity;
  const frame = (timestamp: number): void => {
    if (endedAt < Infinity) return;
    frames.push(timestamp);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const start = performance.mark(MEASURE_START);
  return {
    /** When the start mark was set, in epoch ms: the browser's trace has the same mark in its own time. */
    startedAt: performance.timeOrigin + start.startTime,
    end() {
      endedAt = performance.now();
      performance.mark(MEASURE_END);
    },
    /** Ask once the page is quiet: a busy one hears about its long frames late. */
    async result() {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const [tasks, longFrames] = observers.map(({ observer, entries }) => {
        entries.push(...observer.takeRecords());
        observer.disconnect();
        return entries.filter(({ startTime }) => startTime < endedAt);
      }) as [PerformanceEntry[], (PerformanceEntry & { readonly blockingDuration?: number })[]];
      return {
        blockingMs: tasks.reduce((sum, { duration }) => sum + Math.max(0, duration - 50), 0),
        longestTaskMs: Math.max(0, ...tasks.map(({ duration }) => duration)),
        longFrames: longFrames.length,
        longFrameBlockingMs: longFrames.reduce((sum, { blockingDuration = 0 }) => sum + blockingDuration, 0),
        frameIntervals: frames.slice(1).map((time, i) => time - frames[i]!),
      };
    },
  };
}
