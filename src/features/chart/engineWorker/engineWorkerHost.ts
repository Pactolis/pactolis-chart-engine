/**
 * The page side of charts that run in a worker (CE #842). It keeps what only a page can keep: the
 * canvas elements, focus, the events other parts of the page listen to and the indicator headers.
 * A chart mounted here looks to its host like one mounted with `mountChartRuntime`: same elements,
 * same attributes, same surface model, same events on the interactive canvas.
 */
import type { ChartPanelState } from "../../../core/chartPanelState.js";
import { domContainer, domRealm, getCanvasOwnerDocument, markSceneCanvas } from "../../../core/surface/domSurface.js";
import type { SurfaceContainer } from "../../../core/surface/surfaceRealm.js";
import { domIndicatorSurface } from "../../indicators/indicatorDomSurface.js";
import type { IndicatorPaneHeaderCommands } from "../../indicators/indicatorPaneHeaders.js";
import type { IndicatorSurface } from "../../indicators/indicatorSurface.js";
import { acquireInteractionCanvasFocusStyle, configureInteractionCanvasAttributes, syncInteractionCanvasAriaLabel } from "../chartCanvasAccessibility.js";
import { domInputSurface, mountChartElements, type DomChartElements } from "../chartDomSurface.js";
import type { ChartInputSurface } from "../chartPanelSurface.js";
import type { ChartSurfaceModel } from "../chartSurfaceModel.js";
import { EnginePanelInput } from "./enginePanelInput.js";
import {
  ENGINE_WORKER_CHANNEL,
  isEngineMessage,
  type EngineCanvas,
  type EngineHeaderCommand,
  type EnginePageState,
  type EnginePanelBox,
  type EngineSettingsRequest,
  type EngineWorkerCommand,
  type EngineWorkerEvent,
  type Untagged,
} from "./engineWorkerProtocol.js";

/** Scene canvases a chart may need at once: one for each GPU backend it can fall back to. */
const SPARE_CANVASES = 2;
const DEFAULT_ANSWER_TIMEOUT_MS = 10_000;

/**
 * How many WebGL2 charts one worker should carry. Chromium keeps 4 live WebGL contexts per worker
 * (16 per page) and takes the oldest away for a fifth; each chart holds one, and the indicator
 * lines of all charts share another. WebGPU and Canvas2D charts have no such limit.
 */
export const MAX_WEBGL_CHARTS_PER_WORKER = 3;

export type EngineWorkerLike = Pick<Worker, "postMessage" | "terminate" | "addEventListener">;

export interface ChartEngineWorkerOptions {
  /** Creates the worker whose script calls `startChartEngineWorker`; called again after a crash. */
  createWorker(): EngineWorkerLike;
  /** The chart shortcuts go to when a key is pressed outside every chart, as `getKeyboardTargetChartId` does on the page. */
  keyboardTarget?(): string | undefined;
  /** How long a worker may leave a question unanswered before it counts as crashed. */
  readonly answerTimeoutMs?: number;
  /** Errors in the worker that belong to no single chart, or to one without an `onError` of its own. */
  onError?(message: string, panelId: string | null): void;
}

export interface EngineChartOptions {
  onStateChange?(next: ChartPanelState): void;
  onError?(message: string): void;
  /**
   * The worker is gone and took the chart with it: its elements are off the page and the surface
   * model says "failed". Mounting again starts a new worker with new canvases.
   */
  onCrash?(message: string): void;
  /** Handed to the worker's `services` factory; anything that can be cloned. */
  readonly hostData?: unknown;
}

export interface EngineChartHandle {
  dispose(): void;
}

/** What this browser lacks to run charts in a worker; empty when nothing is missing. */
export function missingEngineWorkerFeatures(scope: object = globalThis): readonly string[] {
  const { Worker: WorkerType, OffscreenCanvas: Offscreen, HTMLCanvasElement: Canvas } = scope as Partial<typeof globalThis>;
  const missing: string[] = [];
  if (typeof WorkerType !== "function") missing.push("Worker");
  if (typeof Offscreen !== "function") missing.push("OffscreenCanvas");
  if (typeof Canvas?.prototype?.transferControlToOffscreen !== "function") missing.push("transferControlToOffscreen");
  return missing;
}

type SendCommand = (command: Untagged<EngineWorkerCommand>, transfer?: Transferable[]) => void;

let lastCanvasId = 0;

/** One chart's elements and everything the page does for them. */
class HostedChart {
  private readonly container: SurfaceContainer;
  private readonly elements: DomChartElements;
  private readonly canvases = new Map<number, HTMLCanvasElement>();
  private readonly surface: ChartInputSurface;
  private readonly input: EnginePanelInput;
  private readonly indicators: IndicatorSurface;
  private readonly releaseFocusStyle: () => void;
  private readonly stops: (() => void)[] = [];
  private scene: HTMLCanvasElement;
  private sentBox = "";
  private settingsTrigger: HTMLElement | null = null;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    readonly panelId: string,
    root: HTMLElement,
    state: ChartPanelState,
    private readonly model: ChartSurfaceModel,
    readonly options: EngineChartOptions,
    private readonly worker: {
      send: SendCommand; syncPage(): void; unanswered(): void; timeoutMs: number; keyboardTarget?: () => string | undefined;
    },
  ) {
    this.container = domContainer(root);
    this.elements = mountChartElements(root, panelId);
    const { gpuCanvas, annotationCanvas, interactionCanvas } = this.elements;
    configureInteractionCanvasAttributes(interactionCanvas, state);
    this.scene = gpuCanvas;
    this.surface = domInputSurface(interactionCanvas);
    const ownerDocument = getCanvasOwnerDocument(interactionCanvas) ?? undefined;
    this.releaseFocusStyle = acquireInteractionCanvasFocusStyle(ownerDocument, root);
    this.indicators = domIndicatorSurface({ ownerDocument, root });
    this.input = new EnginePanelInput(this.surface, {
      panelId,
      realm: this.container.realm,
      send: (events) => this.sendInput(events),
      ...(worker.keyboardTarget ? { keyboardTarget: worker.keyboardTarget } : {}),
    });
    try {
      const gpu = this.handOver(gpuCanvas);
      const annotation = this.handOver(annotationCanvas);
      const interaction = this.handOver(interactionCanvas);
      const spares = Array.from({ length: SPARE_CANVASES }, () => this.createSpare());
      const box = this.box(null);
      this.sentBox = JSON.stringify(box);
      worker.send({
        type: "mount",
        panelId,
        mount: { state, gpu, annotation, interaction, spares, box, rect: this.input.measure(), inView: true, hostData: options.hostData },
      }, [gpu, annotation, interaction, ...spares].map(({ canvas }) => canvas));
    } catch (error) {
      this.dispose();
      throw error;
    }
    model.status = "loading";
    model.indicatorHeaders.commands = this.headerCommands();
    this.stops.push(this.container.observeSize((devicePixels) => {
      const next = this.box(devicePixels);
      const text = JSON.stringify(next);
      if (text === this.sentBox) return;
      this.sentBox = text;
      // The pixel ratio may have changed with the box, before its own event says so.
      worker.syncPage();
      worker.send({ type: "box", panelId, box: next });
    }));
    const stopViewWatch = this.container.realm.observeIntersection(interactionCanvas, (inView) => worker.send({ type: "in-view", panelId, inView }));
    if (stopViewWatch) this.stops.push(stopViewWatch);
  }

  handle(event: EngineWorkerEvent): void {
    const { elements, model, surface } = this;
    switch (event.type) {
      case "status":
        // As on the page, a chart that could not be mounted leaves no elements behind.
        if (event.status === "failed") this.dispose();
        model.status = event.status;
        return;
      case "surface": {
        const { headers, historyOverlay, historyBackground } = event.view;
        model.historyOverlay = historyOverlay;
        model.historyBackground = historyBackground;
        model.indicatorHeaders.layer = headers.layer;
        model.indicatorHeaders.panes = [...headers.panes];
        model.indicatorHeaders.resizable = headers.resizable;
        model.indicatorHeaders.lastRemovedTitle = headers.lastRemovedTitle;
        return;
      }
      case "hook":
        for (const [name, value] of Object.entries(event.attributes)) elements.hook.setAttribute(name, value);
        return;
      case "label": syncInteractionCanvasAriaLabel(elements.interactionCanvas, event); return;
      case "cursor": surface.cursor = event.cursor; return;
      case "escape": this.input.escapeActs = event.acts; return;
      case "capture": this.input.setCapture(event.pointerId, event.press, event.captured); return;
      case "focus": surface.focus({ preventScroll: true, focusVisible: false }); return;
      case "event": surface.emit(event.name, event.detail); return;
      case "maximize": surface.panelMaximize(event.action); return;
      case "settings-request": this.openSettings(event.request); return;
      case "settings-dismiss": this.indicators.dismissSettings(event.dismiss); return;
      case "scene-canvas": this.showScene(event.canvasId); return;
      case "spare-needed": {
        const canvas = this.createSpare();
        this.worker.send({ type: "spare", panelId: this.panelId, canvas }, [canvas.canvas]);
        return;
      }
      case "state": this.options.onStateChange?.(event.state); return;
      case "input-done":
        this.stopAnswerTimer();
        this.input.done(event.seq);
    }
  }

  /** Takes the chart off the page; the worker is told separately, if there still is one. */
  dispose(): void {
    // A chart that failed to mount is already off the page when the caller disposes it.
    if (this.disposed) return;
    this.disposed = true;
    this.stopAnswerTimer();
    this.input.dispose();
    for (const stop of this.stops) stop();
    this.releaseFocusStyle();
    this.model.indicatorHeaders.commands = null;
    this.model.indicatorHeaders.panes = [];
    this.model.indicatorHeaders.lastRemovedTitle = "";
    this.elements.hook.remove();
    for (const canvas of [this.scene, this.elements.annotationCanvas, this.elements.interactionCanvas]) canvas.remove();
    this.canvases.clear();
  }

  crash(message: string): void {
    this.dispose();
    this.model.status = "failed";
    this.options.onCrash?.(message);
  }

  private box(devicePixels: EnginePanelBox["devicePixels"]): EnginePanelBox {
    const { width, height } = this.container.measure();
    return { width, height, devicePixels };
  }

  private handOver(element: HTMLCanvasElement): EngineCanvas {
    const id = ++lastCanvasId;
    const canvas = element.transferControlToOffscreen();
    this.canvases.set(id, element);
    return { id, canvas };
  }

  private createSpare(): EngineCanvas {
    const element = this.container.createSceneCanvas() as HTMLCanvasElement;
    markSceneCanvas(element, this.scene);
    return this.handOver(element);
  }

  private showScene(canvasId: number): void {
    const next = this.canvases.get(canvasId);
    if (!next || next === this.scene) return;
    this.scene.replaceWith(next);
    for (const [id, canvas] of this.canvases) if (canvas === this.scene) this.canvases.delete(id);
    this.scene = next;
  }

  private sendInput(events: Parameters<ConstructorParameters<typeof EnginePanelInput>[1]["send"]>[0]): void {
    this.worker.send({ type: "input", panelId: this.panelId, events });
    this.answerTimer = setTimeout(() => {
      this.answerTimer = null;
      this.worker.unanswered();
    }, this.worker.timeoutMs);
  }

  private stopAnswerTimer(): void {
    if (this.answerTimer !== null) clearTimeout(this.answerTimer);
    this.answerTimer = null;
  }

  private headerCommands(): IndicatorPaneHeaderCommands {
    const send = (command: EngineHeaderCommand): void => this.worker.send({ type: "header", panelId: this.panelId, command });
    return {
      toggleCollapsed: (id) => send({ command: "toggleCollapsed", id }),
      toggleVisible: (id) => send({ command: "toggleVisible", id }),
      remove: (id) => send({ command: "remove", id }),
      move: (id, direction) => send({ command: "move", id, direction }),
      refresh: () => send({ command: "refresh" }),
      undoRemove: () => send({ command: "undoRemove" }),
      dismissUndo: () => send({ command: "dismissUndo" }),
      openSettings: (id, trigger) => {
        this.settingsTrigger = trigger;
        send({ command: "openSettings", id });
      },
      beginResize: (event, id) => {
        if (event.button !== 0) return;
        const drag = this.indicators.paneDrag(event);
        if (!drag) return;
        event.preventDefault();
        event.stopPropagation();
        send({ command: "resizeStart", id, clientY: event.clientY });
        let ended = false;
        drag.follow((clientY) => send({ command: "resizeMove", clientY }), () => {
          if (ended) return;
          ended = true;
          drag.stop();
          send({ command: "resizeEnd" });
        });
      },
    };
  }

  private openSettings(request: EngineSettingsRequest): void {
    const { panelId } = this;
    const { instanceId, token } = request;
    const trigger = this.indicators.liveTrigger(this.settingsTrigger);
    const taken = this.indicators.requestSettings({
      ...request,
      trigger,
      restoreFocus: () => this.indicators.restoreSettingsFocus(instanceId, trigger),
      commands: {
        preview: (settings) => this.worker.send({ type: "settings", panelId, token, answer: { action: "preview", settings } }),
        save: (settings) => this.worker.send({ type: "settings", panelId, token, answer: { action: "save", settings } }),
        close: (reason) => this.worker.send({ type: "settings", panelId, token, answer: { action: "close", reason } }),
      },
    });
    if (!taken) this.worker.send({ type: "settings", panelId, token, answer: { action: "close", reason: "dispose" } });
  }
}

/** One life of the worker: from the first chart until the last one left, or until it crashed. */
class EngineConnection {
  readonly charts = new Map<string, HostedChart>();
  readonly worker: EngineWorkerLike;
  /** Charts the worker still has to take down, by id; what it says about them meanwhile concerns nobody. */
  private readonly leaving = new Map<string, number>();
  private readonly stops: (() => void)[];
  /** Commands from before the worker's script was ready to listen. */
  private waiting: { command: EngineWorkerCommand; transfer: Transferable[] }[] | null = [];
  private closed = false;
  private sentPage = "";
  private lastPing = 0;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly ownerDocument: Document,
    private readonly options: ChartEngineWorkerOptions,
    readonly timeoutMs: number,
    private readonly onClosed: () => void,
  ) {
    this.worker = options.createWorker();
    this.worker.addEventListener("message", (event) => this.onMessage((event as MessageEvent).data));
    this.worker.addEventListener("error", (event) => this.onError(event as ErrorEvent));
    this.worker.addEventListener("messageerror", () => this.report("a message from the chart worker could not be read", null));
    const realm = domRealm(ownerDocument);
    // The first thing the worker hears about.
    this.syncPage();
    this.stops = [realm.watchPixelRatio(this.syncPage), realm.onVisibilityChange(this.syncPage)];
  }

  readonly syncPage = (): void => {
    const page = describePage(this.ownerDocument);
    const text = JSON.stringify(page);
    if (text === this.sentPage) return;
    this.sentPage = text;
    this.send({ type: "page", page });
  };

  readonly send: SendCommand = (command, transfer = []) => {
    if (this.closed) return;
    const message: EngineWorkerCommand = { channel: ENGINE_WORKER_CHANNEL, ...command };
    if (this.waiting) this.waiting.push({ command: message, transfer });
    else this.worker.postMessage(message, transfer);
  };

  /** Asks the worker for a sign of life; no answer in time means it hangs or is gone. */
  readonly check = (): void => {
    if (this.closed || this.pingTimer !== null || this.waiting) return;
    this.send({ type: "ping", id: ++this.lastPing });
    this.pingTimer = setTimeout(() => this.crash("the chart worker stopped answering"), this.timeoutMs);
  };

  release(chart: HostedChart): void {
    const { panelId } = chart;
    if (this.charts.get(panelId) !== chart) return;
    this.charts.delete(panelId);
    this.leaving.set(panelId, (this.leaving.get(panelId) ?? 0) + 1);
    this.send({ type: "dispose", panelId });
    chart.dispose();
    // The worker gets to free its GPU memory itself, unless it does not answer.
    if (this.charts.size === 0) this.leaveTimer = setTimeout(() => this.closeIfEmpty(true), this.timeoutMs);
  }

  add(chart: HostedChart): void {
    this.charts.set(chart.panelId, chart);
    if (this.leaveTimer !== null) clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
  }

  closeIfEmpty(force = false): void {
    if (this.charts.size === 0 && (force || this.leaving.size === 0)) this.close();
  }

  private crash(message: string): void {
    if (this.closed) return;
    const charts = [...this.charts.values()];
    this.charts.clear();
    this.close();
    for (const chart of charts) chart.crash(message);
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.waiting = null;
    for (const timer of [this.pingTimer, this.leaveTimer]) if (timer !== null) clearTimeout(timer);
    for (const stop of this.stops) stop();
    this.worker.terminate();
    this.onClosed();
  }

  private onError(event: ErrorEvent): void {
    event.preventDefault?.();
    const message = event.message || "the chart worker could not be loaded";
    // A script that failed before it was ready never will be. Later errors need not be fatal.
    if (this.waiting) this.crash(message);
    else {
      this.report(message, null);
      this.check();
    }
  }

  private onMessage(data: unknown): void {
    if (this.closed || !isEngineMessage(data)) return;
    const event = data as EngineWorkerEvent;
    switch (event.type) {
      case "ready": {
        const waiting = this.waiting ?? [];
        this.waiting = null;
        for (const { command, transfer } of waiting) this.worker.postMessage(command, transfer);
        return;
      }
      case "pong":
        if (event.id !== this.lastPing || this.pingTimer === null) return;
        clearTimeout(this.pingTimer);
        this.pingTimer = null;
        return;
      case "error": this.report(event.message, event.panelId); return;
      case "disposed": {
        const left = (this.leaving.get(event.panelId) ?? 1) - 1;
        if (left > 0) this.leaving.set(event.panelId, left);
        else this.leaving.delete(event.panelId);
        this.closeIfEmpty();
        return;
      }
      default:
        if (!this.leaving.has(event.panelId)) this.charts.get(event.panelId)?.handle(event);
    }
  }

  private report(message: string, panelId: string | null): void {
    const own = panelId !== null && !this.leaving.has(panelId) ? this.charts.get(panelId)?.options.onError : undefined;
    if (own) own(message);
    else if (this.options.onError) this.options.onError(message, panelId);
    else console.error("[ChartEngineWorker]", message);
  }
}

function describePage(ownerDocument: Document): EnginePageState {
  const realm = domRealm(ownerDocument);
  return {
    visibilityState: realm.visibilityState ?? "visible",
    devicePixelRatio: realm.devicePixelRatio ?? 1,
    search: realm.location?.search ?? "",
    coarsePointer: matchesCoarsePointer(realm.frames),
  };
}

function matchesCoarsePointer(frames: object | null): boolean {
  try {
    return (frames as Partial<Window> | null)?.matchMedia?.("(pointer: coarse)").matches === true;
  } catch {
    return false;
  }
}

/**
 * One worker for one or more charts. Which charts share a worker is up to the caller: it creates
 * one of these per worker it wants and mounts each chart in the one it should run in, WebGL2
 * charts up to `MAX_WEBGL_CHARTS_PER_WORKER`. The worker starts with the first chart, ends with
 * the last, and is replaced after a crash.
 */
export class ChartEngineWorkerHost {
  private connection: EngineConnection | null = null;

  constructor(private readonly options: ChartEngineWorkerOptions) {}

  /** The worker while one runs, for messages of the host's own. */
  get worker(): EngineWorkerLike | null { return this.connection?.worker ?? null; }
  get chartCount(): number { return this.connection?.charts.size ?? 0; }

  /**
   * `mountChartRuntime` for a chart that runs in this worker. All its charts must be in the same
   * window, because a worker draws in step with the window that created it; a chart that moves to
   * another window is disposed here and mounted there.
   */
  mount(
    panelRoot: HTMLElement,
    initialState: ChartPanelState,
    panelId: string,
    surface: ChartSurfaceModel,
    options: EngineChartOptions = {},
  ): EngineChartHandle {
    const { ownerDocument } = panelRoot;
    const connection = this.connection ?? this.connect(ownerDocument);
    if (connection.ownerDocument !== ownerDocument) throw new Error("the charts of one engine worker must be in the same window");
    if (connection.charts.has(panelId)) throw new Error(`a chart is already mounted under ${panelId}`);
    const { keyboardTarget } = this.options;
    let chart: HostedChart;
    try {
      chart = new HostedChart(panelId, panelRoot, initialState, surface, options, {
        send: connection.send,
        syncPage: connection.syncPage,
        unanswered: connection.check,
        timeoutMs: connection.timeoutMs,
        ...(keyboardTarget ? { keyboardTarget: () => keyboardTarget.call(this.options) } : {}),
      });
    } catch (error) {
      connection.closeIfEmpty();
      throw error;
    }
    connection.add(chart);
    return { dispose: () => connection.release(chart) };
  }

  private connect(ownerDocument: Document): EngineConnection {
    const connection = new EngineConnection(ownerDocument, this.options, this.options.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS, () => {
      if (this.connection === connection) this.connection = null;
    });
    this.connection = connection;
    return connection;
  }
}
