// What browser specs and the engine worker benchmark ask a chart, answered next to the engine:
// on the page for a main-thread chart, inside the worker for a worker chart. Both sides run this
// same code, so a difference in the answers is a difference between the charts.
import type { DrawingType } from "../src/features/drawings/drawingManager.js";
import type { ChartRuntime } from "../src/features/chart/ChartRuntime.js";
import type { AggTrade } from "../src/core/types.js";
import { getChartRuntime } from "./ports.js";
import { readPresentedPixels } from "./webgpuOffscreenPresent.js";
import { createHarnessServices, type HarnessServices } from "./services.js";

/** The runtime's own parts, which its public contract does not list. */
interface RuntimeParts {
  readonly view: {
    colWidth: number; offsetX: number; priceTop: number; pricePerPx: number;
    area: { left: number; top: number; width: number; height: number };
    isPriceAutoScale(): boolean;
  };
  readonly session: { readonly needsRender: boolean; readonly gpuCanvas: HTMLCanvasElement | OffscreenCanvas; invalidate(): void };
  readonly pipeline: { readonly series: { readonly length: number } };
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

/** All charts of one thread share their services, as they would in a host. */
export const services: HarnessServices = createHarnessServices();

const partsOf = (panelId: string): RuntimeParts => {
  const runtime = getChartRuntime(panelId);
  if (!runtime) throw new Error(`no chart is mounted under ${panelId}`);
  return runtime as ChartRuntime & RuntimeParts;
};

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

// --- Input to paint -----------------------------------------------------------------------------

const paintDelays: number[] = [];
const waiting = new Map<string, number[]>();
let watching = false;

function watchPaint(): void {
  if (watching) return;
  watching = true;
  // Asked for after the engine handled the input, so it runs after the frame the engine asked for.
  requestAnimationFrame(() => {
    watching = false;
    const now = performance.timeOrigin + performance.now();
    for (const [panelId, times] of waiting) {
      if (getChartRuntime(panelId) && partsOf(panelId).session.needsRender) continue;
      for (const time of times) paintDelays.push(now - time);
      waiting.delete(panelId);
    }
    if (waiting.size > 0) watchPaint();
  });
}

/** Call it when the engine has handled an input that happened at `time` (epoch ms). */
export function notePaintOf(panelId: string, time: number): void {
  const times = waiting.get(panelId);
  if (times) times.push(time);
  else waiting.set(panelId, [time]);
  watchPaint();
}

// --- Frames and trades --------------------------------------------------------------------------

let frameTimes: number[] | null = null;
let tradeTimer: ReturnType<typeof setInterval> | null = null;

function recordFrames(timestamp: number): void {
  if (!frameTimes) return;
  frameTimes.push(timestamp);
  requestAnimationFrame(recordFrames);
}

// --- Commands -----------------------------------------------------------------------------------

export const probes = {
  view(panelId: string) {
    const { view, session, pipeline } = partsOf(panelId);
    return {
      colWidth: round(view.colWidth), offsetX: round(view.offsetX), priceTop: round(view.priceTop), pricePerPx: round(view.pricePerPx),
      autoScale: view.isPriceAutoScale(), area: { ...view.area }, bars: pipeline.series.length, needsRender: session.needsRender,
      drawings: services.drawings.listCurrent().map(({ type, points }) => ({ type, points })),
      selected: services.drawings.getSelectedIds().length,
      canvas: { width: session.gpuCanvas.width, height: session.gpuCanvas.height },
    };
  },
  /** Resolves once everything asked for so far is on the canvases. */
  async settled(panelId: string) {
    for (let quiet = 0; quiet < 2;) {
      await nextFrame();
      quiet = partsOf(panelId).session.needsRender ? 0 : quiet + 1;
    }
  },
  tool(_panelId: string, tool: DrawingType | null) {
    services.drawings.setTool(tool);
  },
  zoomTo(panelId: string, columns: number) {
    const { view, session } = partsOf(panelId);
    view.colWidth = view.area.width / columns;
    view.offsetX = 0;
    session.invalidate();
  },
  /** The scene canvas's last WebGPU frame, where `installWebGpuOffscreenPresent` stands in for the screen. */
  scenePixels: (panelId: string) => readPresentedPixels(partsOf(panelId).session.gpuCanvas),
  /** Loses the WebGL2 context of the scene canvas for good, as a crashed GPU process does. */
  loseContext(panelId: string) {
    const gl = partsOf(panelId).session.gpuCanvas.getContext("webgl2") as WebGL2RenderingContext | null;
    const extension = gl?.getExtension("WEBGL_lose_context");
    if (!extension) throw new Error("this chart does not draw with WebGL2");
    extension.loseContext();
  },
  /** Blocks the thread the chart runs on. */
  block(_panelId: string, milliseconds: number) {
    const end = performance.now() + milliseconds;
    while (performance.now() < end) { /* busy */ }
  },
  /** Live trades at `perSecond` for each market, produced on the chart's own thread. */
  startTrades(_panelId: string, { markets, perSecond, price }: { markets: string[]; perSecond: number; price: number }) {
    let id = 0;
    const period = 20;
    tradeTimer = setInterval(() => {
      for (const market of markets) {
        for (let i = 0; i < (perSecond * period) / 1000; i++) {
          id += 1;
          const trade: AggTrade = {
            time: Date.now(), price: price + Math.round(Math.sin(id / 40) * 8) * 10, qty: 0.1 + (id % 9) / 10, isBuy: id % 2 === 0,
            market, id: String(id), source: "live", receivedAt: Date.now(),
          };
          services.pushTrade(market, trade);
        }
      }
    }, period);
  },
  /** Starts a measurement; `stopMeasure` returns what this thread saw of it. */
  startMeasure() {
    paintDelays.length = 0;
    waiting.clear();
    frameTimes = [];
    requestAnimationFrame(recordFrames);
  },
  stopMeasure() {
    if (tradeTimer !== null) clearInterval(tradeTimer);
    tradeTimer = null;
    const times = frameTimes ?? [];
    frameTimes = null;
    return { inputToPaint: [...paintDelays], frameIntervals: times.slice(1).map((time, i) => time - times[i]!) };
  },
} as const;

export type ProbeName = keyof typeof probes;
export type ProbeArgument<Name extends ProbeName> = Parameters<(typeof probes)[Name]>[1];
export type ProbeResult<Name extends ProbeName> = Awaited<ReturnType<(typeof probes)[Name]>>;

export const PROBE_CHANNEL = "harness-probe";
export interface ProbeQuestion { channel: typeof PROBE_CHANNEL; id: number; panelId: string; name: ProbeName; argument: unknown }
export interface ProbeAnswer { channel: typeof PROBE_CHANNEL; id: number; result?: unknown; error?: string }

export async function runProbe(name: ProbeName, panelId: string, argument: unknown): Promise<unknown> {
  return (probes[name] as (panelId: string, argument: never) => unknown)(panelId, argument as never);
}
