// What browser specs and the engine worker benchmark ask a chart, answered next to the engine:
// on the page for a main-thread chart, inside the worker for a worker chart. Both sides run this
// same code, so a difference in the answers is a difference between the charts.
import type { DrawingType } from "../src/features/drawings/drawingManager.js";
import type { ChartRuntime } from "../src/features/chart/ChartRuntime.js";
import { isOrderbookHeatmapHistoryMarket } from "../src/core/orderbookHeatmap/settings.js";
import type { AggTrade } from "../src/core/types.js";
import { configureIndicatorDataSource, indicatorDataSource } from "../src/features/indicators/indicatorDataSource.js";
import type { LiveTradeEventsRequest } from "../src/features/indicators/metricContracts.js";
import { getIndicatorDefinition } from "../src/features/indicators/registry.js";
import { getChartRuntime, listChartRuntimeEntries, setOrderbookHeatmapModeFor, updateOrderbookHeatmapSettings } from "./ports.js";
import { readPresentedPixels } from "./webgpuOffscreenPresent.js";
import { createHarnessServices, type HarnessServices } from "./services.js";

/** The runtime's own parts, which its public contract does not list. */
interface RuntimeParts {
  readonly view: {
    colWidth: number; offsetX: number; priceTop: number; pricePerPx: number;
    area: { left: number; top: number; width: number; height: number };
    isPriceAutoScale(): boolean;
  };
  readonly session: {
    readonly needsRender: boolean;
    readonly gpuCanvas: HTMLCanvasElement | OffscreenCanvas;
    readonly annotationCanvas: HTMLCanvasElement | OffscreenCanvas;
    invalidate(): void;
    renderDirtySurfaces(): void;
  };
  readonly pipeline: { readonly series: { readonly length: number } };
  whenOrderbookHeatmapReady(): Promise<void>;
  whenHeatmapGpuRendererReady(): Promise<void>;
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

// --- From input to a drawn canvas -----------------------------------------------------------------

/** One event the engine handled: when it happened (epoch ms) and how many inputs it stands for. */
interface HandledInput { time: number; inputs: number }

/**
 * An input whose chart is up to date, in epoch ms. `drawing` names the mark of the drawing that
 * holds it, null when the input changed nothing. A drawn canvas is not on the screen yet: the
 * browser still has to take it over, which the benchmark reads from the browser's trace.
 */
export interface SettledInput { readonly time: number; readonly settled: number; readonly drawing: string | null }

const settledInputs: SettledInput[] = [];
let paintedInputs = 0;
const waiting = new Map<string, HandledInput[]>();
let watching = false;

const epochNow = (): number => performance.timeOrigin + performance.now();

function painted(panelId: string, at: number, { time, inputs }: HandledInput): void {
  const drawn = performance.timeOrigin + (drawnAt.get(panelId) ?? -Infinity);
  settledInputs.push({ time, settled: at, drawing: drawn >= time ? drawingMark(panelId) : null });
  paintedInputs += inputs;
}

/** Settles the inputs of every chart that has nothing left to draw. */
function settlePainted(): void {
  const now = epochNow();
  for (const [panelId, inputs] of waiting) {
    if (getChartRuntime(panelId) && partsOf(panelId).session.needsRender) continue;
    for (const input of inputs) painted(panelId, now, input);
    waiting.delete(panelId);
  }
}

/** For inputs that leave nothing to draw; a drawing settles its own, whenever it happens. */
function watchPaint(): void {
  if (watching) return;
  watching = true;
  // Asked for after the engine handled the input, so it runs after the frame the engine asked for.
  requestAnimationFrame(() => {
    watching = false;
    settlePainted();
    if (waiting.size > 0) watchPaint();
  });
}

/**
 * Call it when the engine has handled an input. `arrived` is when this thread got the input: a
 * chart drawn since then has painted it already, without waiting for a frame.
 */
export function notePaintOf(panelId: string, input: HandledInput, arrived = Infinity): void {
  if ((drawnAt.get(panelId) ?? -Infinity) >= arrived && !partsOf(panelId).session.needsRender) {
    painted(panelId, epochNow(), input);
    return;
  }
  const inputs = waiting.get(panelId);
  if (inputs) inputs.push(input);
  else waiting.set(panelId, [input]);
  watchPaint();
}

// --- Draws ----------------------------------------------------------------------------------------

/** When each chart was last drawn (`performance.now()`), and how often, while a measurement runs. */
const drawnAt = new Map<string, number>();
const drawings = new Map<string, number>();
let draws = 0;
/** The mark in the browser's trace that says where a chart's latest drawing ended, and on which thread. */
const drawingMark = (panelId: string): string => `engine-benchmark-drawing ${drawings.get(panelId)} of ${panelId}`;
const stopCounting: (() => void)[] = [];

function countDraws(): void {
  draws = 0;
  drawnAt.clear();
  for (const [panelId] of listChartRuntimeEntries()) {
    const { session } = partsOf(panelId);
    const draw = session.renderDirtySurfaces;
    session.renderDirtySurfaces = function () {
      const due = session.needsRender;
      draw.call(session);
      if (!due) return;
      draws += 1;
      drawnAt.set(panelId, performance.now());
      drawings.set(panelId, (drawings.get(panelId) ?? 0) + 1);
      performance.mark(drawingMark(panelId));
      performance.clearMarks(drawingMark(panelId));
      // After the other charts of this frame, which may be drawn outside a frame callback.
      queueMicrotask(settlePainted);
    };
    stopCounting.push(() => { session.renderDirtySurfaces = draw; });
  }
}

// --- What a busy chart shows ----------------------------------------------------------------------

// The host's side of the live trade bubbles: every trade of the load, as a venue's feed would send it.
const tradeEventListeners = new Map<string, Set<LiveTradeEventsRequest["onEvents"]>>();
configureIndicatorDataSource({
  ...indicatorDataSource(),
  subscribeLiveTradeEvents({ market, onEvents }) {
    const key = market.toLowerCase();
    let listeners = tradeEventListeners.get(key);
    if (!listeners) tradeEventListeners.set(key, listeners = new Set());
    listeners.add(onEvents);
    return () => { listeners.delete(onEvents); };
  },
});

/** The chart as it is drawn right now: scene and annotations over each other. */
function picture(panelId: string): Uint8ClampedArray {
  const { session } = partsOf(panelId);
  const { width, height } = session.gpuCanvas;
  const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
  // Drawn and read in one task: a GPU canvas is empty once its frame has been handed over.
  session.invalidate();
  session.renderDirtySurfaces();
  context.drawImage(session.gpuCanvas, 0, 0);
  context.drawImage(session.annotationCanvas, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}

function changedPixels(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i]! - b[i]!) > 8 || Math.abs(a[i + 1]! - b[i + 1]!) > 8 || Math.abs(a[i + 2]! - b[i + 2]!) > 8) changed += 1;
  }
  return changed;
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
  /** Turns the order book heatmap on and resolves once its bars and its renderer are there. */
  async showHeatmap(panelId: string, bucketStep: number) {
    const runtime = getChartRuntime(panelId)!;
    const parts = partsOf(panelId);
    const { market } = runtime.getState();
    updateOrderbookHeatmapSettings({
      unit: "btc", bucketStep, single: { usd: 1e6, btc: 10 }, scaleMode: "auto", opacity: 0.85,
    });
    setOrderbookHeatmapModeFor(market, "single");
    await parts.whenOrderbookHeatmapReady();
    await parts.whenHeatmapGpuRendererReady();
    if (!isOrderbookHeatmapHistoryMarket(market)) {
      // Only one market has a stored book; the host pushes the others in.
      const { bars } = await services.fetchOrderbookHeatmap!({
        source: "single", resolution: "1h", from: 0, to: Date.now(), bucketStep,
      });
      runtime.invalidateOrderbookHeatmapLiveTail?.({ market, bars });
    }
    const deadline = performance.now() + 20_000;
    for (;;) {
      const status = runtime.getOrderbookHeatmapStatus?.();
      if (status?.state === "ready" && status.hasBars) break;
      if (performance.now() > deadline) throw new Error(`the order book heatmap of ${market} got no data`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  },
  /**
   * How many pixels each indicator and the heatmap put on the canvases: the chart is drawn once
   * whole and once without each of them. `nothing` is the difference between two whole ones. It
   * goes to the latest bar, where the live trades are, and leaves the heatmap off, so ask last.
   */
  async drawnPixels(panelId: string): Promise<Record<string, number>> {
    const runtime = getChartRuntime(panelId)!;
    runtime.goLatest();
    // The price range follows in a frame of its own.
    await probes.settled(panelId);
    const whole = picture(panelId);
    const pixels: Record<string, number> = { nothing: changedPixels(whole, picture(panelId)) };
    for (const { id, type } of runtime.listIndicators()) {
      const definition = getIndicatorDefinition(type);
      if (!definition) {
        pixels[id] = 0;
        continue;
      }
      const { drawSubPane, drawPriceOverlay } = definition;
      const others = (draw: typeof drawSubPane): typeof drawSubPane =>
        draw && ((context, prepared) => { if (context.instance.id !== id) draw(context, prepared); });
      Object.assign(definition, { drawSubPane: others(drawSubPane), drawPriceOverlay: others(drawPriceOverlay) });
      try {
        pixels[id] = changedPixels(whole, picture(panelId));
      } finally {
        Object.assign(definition, { drawSubPane, drawPriceOverlay });
      }
    }
    setOrderbookHeatmapModeFor(runtime.getState().market, "off");
    pixels.heatmap = changedPixels(whole, picture(panelId));
    return pixels;
  },
  /**
   * Live trades at `perSecond` for each market, produced on the chart's own thread. With `even`
   * every market gets the same trades, whichever others share its thread; without, prices and
   * sizes follow one count for all of them.
   */
  startTrades(_panelId: string, { markets, perSecond, price, even = false }: { markets: string[]; perSecond: number; price: number; even?: boolean }) {
    let id = 0;
    let tick = 0;
    const period = 20;
    const perTick = Math.ceil((perSecond * period) / 1000);
    tradeTimer = setInterval(() => {
      for (const market of markets) {
        for (let i = 0; i < perTick; i++) {
          id += 1;
          const count = even ? tick * perTick + i : id;
          const trade: AggTrade = {
            time: Date.now(), price: price + Math.round(Math.sin(count / 40) * 8) * 10, qty: 0.1 + (count % 9) / 10, isBuy: count % 2 === 0,
            market, id: String(id), source: "live", receivedAt: Date.now(),
          };
          services.pushTrade(market, trade);
          for (const listener of tradeEventListeners.get(market.toLowerCase()) ?? []) {
            listener([{
              id: trade.id!, kind: "trade", time: trade.time, price: trade.price, qty: trade.qty,
              notionalUsd: trade.price * trade.qty, side: trade.isBuy ? "buy" : "sell", venue: "binance",
            }]);
          }
        }
      }
      tick += 1;
    }, period);
  },
  /** Starts a measurement; `stopMeasure` returns what this thread saw of it. */
  startMeasure() {
    settledInputs.length = 0;
    paintedInputs = 0;
    waiting.clear();
    countDraws();
    frameTimes = [];
    requestAnimationFrame(recordFrames);
  },
  async stopMeasure() {
    if (tradeTimer !== null) clearInterval(tradeTimer);
    tradeTimer = null;
    const times = frameTimes ?? [];
    frameTimes = null;
    // A thread that is behind still owes the last inputs their drawing.
    const deadline = performance.now() + 5_000;
    while (waiting.size > 0 && performance.now() < deadline) await nextFrame();
    for (const stop of stopCounting.splice(0)) stop();
    return { settledInputs: [...settledInputs], inputs: paintedInputs, draws, frameIntervals: times.slice(1).map((time, i) => time - times[i]!) };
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
