/**
 * The worker side of the surface boundary (CE #842): a realm and a panel that are fed by messages
 * from the page. There is no document here and nothing pretends to be one; the engine asks the
 * same interfaces it asks on the main thread and does not know the difference.
 */
import { assignCanvasRealm, type FrameSource, type SurfaceCanvas, type SurfaceRealm } from "../../../core/surface/surfaceRealm.js";
import type { IndicatorSurface, PaneDrag } from "../../indicators/indicatorSurface.js";
import type { IndicatorSettingsModalCommands } from "../../indicators/indicatorSettingsModalContract.js";
import type { ChartPanelMaximizeState } from "../chartPanelFocus.js";
import type { ChartCanvasRect, ChartInputEventMap, ChartInputSurface, ChartInputTarget, ChartPanelElements, ChartPanelSurface } from "../chartPanelSurface.js";
import type {
  EngineCanvas,
  EngineInput,
  EngineMountRequest,
  EnginePageState,
  EnginePanelBox,
  EngineSettingsAction,
  EngineWorkerEvent,
  Untagged,
} from "./engineWorkerProtocol.js";

export type SendToPage = (event: Untagged<EngineWorkerEvent>) => void;

/** A set of listeners that may change while it is being called. */
class Listeners<T extends unknown[]> {
  private readonly set = new Set<(...args: T) => void>();
  add(listener: (...args: T) => void): () => void {
    this.set.add(listener);
    return () => { this.set.delete(listener); };
  }
  call(...args: T): void {
    for (const listener of [...this.set]) if (this.set.has(listener)) listener(...args);
  }
}

/** Whether `page` carries the fields `WorkerPageRealm` reads from the page. */
export function isValidEnginePageState(page: unknown): page is EnginePageState {
  if (typeof page !== "object" || page === null) return false;
  const candidate = page as Record<string, unknown>;
  return typeof candidate.devicePixelRatio === "number"
    && Number.isFinite(candidate.devicePixelRatio)
    && candidate.devicePixelRatio > 0
    && typeof candidate.visibilityState === "string"
    && typeof candidate.coarsePointer === "boolean"
    && typeof candidate.search === "string";
}

/** The window of the page, as every chart in this worker sees it. */
export class WorkerPageRealm implements SurfaceRealm {
  readonly frames: FrameSource;
  private readonly visibility = new Listeners<[]>();
  private readonly pixelRatio = new Listeners<[]>();
  private readonly afterFrame = new Listeners<[]>();
  private readonly viewWatchers = new WeakMap<SurfaceCanvas, WorkerPanelSurface>();

  constructor(private page: EnginePageState, scope: FrameSource) {
    if (!isValidEnginePageState(page)) throw new TypeError("invalid page state");
    this.frames = {
      requestAnimationFrame: (callback) => scope.requestAnimationFrame((timestamp) => {
        try {
          callback(timestamp);
        } finally {
          this.afterFrame.call();
        }
      }),
      cancelAnimationFrame: (handle) => scope.cancelAnimationFrame(handle),
    };
  }

  get location(): { readonly search: string } { return this.page; }
  get devicePixelRatio(): number { return this.page.devicePixelRatio; }
  get visibilityState(): DocumentVisibilityState { return this.page.visibilityState; }
  get coarsePointer(): boolean { return this.page.coarsePointer; }

  onVisibilityChange(listener: () => void): () => void {
    return this.visibility.add(listener);
  }

  watchPixelRatio(listener: () => void): () => void {
    listener();
    return this.pixelRatio.add(listener);
  }

  observeIntersection(canvas: SurfaceCanvas, listener: (intersecting: boolean) => void): (() => void) | null {
    return this.viewWatchers.get(canvas)?.watchView(listener) ?? null;
  }

  /** Runs after every frame callback of this realm. */
  onFrameDone(listener: () => void): () => void {
    return this.afterFrame.add(listener);
  }

  adopt(canvas: SurfaceCanvas, panel: WorkerPanelSurface): void {
    assignCanvasRealm(canvas, this);
    this.viewWatchers.set(canvas, panel);
  }

  update(next: EnginePageState): void {
    if (!isValidEnginePageState(next)) throw new TypeError("invalid page state");
    // Read before it takes effect: a broken description leaves the charts the page they had (CE #862).
    const ratioChanged = next.devicePixelRatio !== this.page.devicePixelRatio;
    const visibilityChanged = next.visibilityState !== this.page.visibilityState;
    this.page = next;
    if (ratioChanged) this.pixelRatio.call();
    if (visibilityChanged) this.visibility.call();
  }
}

/** One input as the controller reads it: the fields of the DOM event it stands for. */
class WorkerInputEvent {
  defaultPrevented = false;
  readonly target = null;
  readonly currentTarget = null;
  constructor(input: Readonly<Record<string, unknown>>) {
    Object.assign(this, input);
  }
  /** The page has answered the browser already, by the same rules; this keeps later listeners from acting twice. */
  preventDefault(): void { this.defaultPrevented = true; }
  /** Nothing in the worker is above the chart, so there is nowhere to propagate to. */
  stopPropagation(): void {}
  getCoalescedEvents(): { clientX: number; clientY: number; timeStamp: number }[] {
    const points = (this as { coalesced?: readonly (readonly [number, number, number])[] }).coalesced ?? [];
    return points.map(([clientX, clientY, timeStamp]) => ({ clientX, clientY, timeStamp }));
  }
}

type AnyListener = (event: never) => void;

/** Feeds the one ChartInputController of a panel. */
export class WorkerInputSurface implements ChartInputSurface {
  readonly attached = true;
  private readonly listeners = new Map<string, Set<AnyListener>>();
  private readonly overlayActions = new Listeners<[Event]>();
  /** Pointers the engine holds now, and those whose release the browser still has to report to it. */
  private readonly captured = new Set<number>();
  private readonly owedRelease = new Set<number>();
  private readonly presses = new Map<number, number>();
  private box: ChartCanvasRect;
  private shownCursor = "";
  private maximize: ChartPanelMaximizeState = { available: false, maximized: false };

  constructor(private readonly realm: WorkerPageRealm, private readonly send: SendToPage, private readonly panelId: string, rect: ChartCanvasRect) {
    this.box = rect;
  }

  get frames(): FrameSource { return this.realm.frames; }
  get devicePixelRatio(): number { return this.realm.devicePixelRatio; }
  get pageHidden(): boolean { return this.realm.visibilityState === "hidden"; }
  get cursor(): string { return this.shownCursor; }
  set cursor(cursor: string) {
    if (cursor === this.shownCursor) return;
    this.shownCursor = cursor;
    this.send({ type: "cursor", panelId: this.panelId, cursor });
  }

  now(): number { return performance.now(); }
  coarsePointer(): boolean { return this.realm.coarsePointer; }
  rect(): ChartCanvasRect { return this.box; }
  /** The page sends the box with the input it belongs to, so there is nothing to cache or watch. */
  watchRect(): null { return null; }

  listen<K extends keyof ChartInputEventMap>(target: ChartInputTarget, type: K, listener: (event: ChartInputEventMap[K]) => void): () => void {
    const key = `${target}:${type}`;
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, set = new Set());
    set.add(listener as AnyListener);
    return () => { set.delete(listener as AnyListener); };
  }

  onPageVisibility(listener: () => void): () => void { return this.realm.onVisibilityChange(listener); }
  onOverlayAction(listener: (event: Event) => void): () => void { return this.overlayActions.add(listener); }

  setPointerCapture(pointerId: number): void {
    this.captured.add(pointerId);
    this.owedRelease.add(pointerId);
    this.reportCapture(pointerId, true);
  }
  releasePointerCapture(pointerId: number): void {
    this.captured.delete(pointerId);
    this.reportCapture(pointerId, false);
  }
  hasPointerCapture(pointerId: number): boolean { return this.captured.has(pointerId); }

  /** The page focuses the canvas on touch by itself, because a phone opens its keyboard only from the event; this covers what it did not foresee. */
  focus(): void { this.send({ type: "focus", panelId: this.panelId }); }
  emit(name: string, detail: unknown): void { this.send({ type: "event", panelId: this.panelId, name, detail }); }
  openContextMenu(clientX: number, clientY: number): void {
    this.fire("canvas", new WorkerInputEvent({ type: "contextmenu", clientX, clientY, button: 0 }));
  }
  isOnCanvas(event: Event): boolean { return (event as unknown as { onCanvas?: boolean }).onCanvas === true; }
  isTyping(event: Event): boolean { return (event as unknown as { typing?: boolean }).typing === true; }
  shortcutOwner(event: Event): "this-chart" | "other-chart" | "active-chart" {
    return (event as unknown as { owner?: "this-chart" | "other-chart" | "active-chart" }).owner ?? "active-chart";
  }

  panelMaximize(action: "query" | "enter" | "exit"): ChartPanelMaximizeState {
    if (action !== "query") {
      this.send({ type: "maximize", panelId: this.panelId, action });
      this.maximize = { ...this.maximize, maximized: action === "enter" };
    }
    return this.maximize;
  }

  handle(input: EngineInput): void {
    if (input.rect) this.box = input.rect;
    if (input.maximize) this.maximize = input.maximize;
    if (input.type === "overlay-action") {
      this.overlayActions.call({ detail: input.detail } as unknown as Event);
      return;
    }
    if (input.type === "lostpointercapture") {
      // The page may have captured a pointer the engine had no use for; that release is not its business.
      if (!this.owedRelease.delete(input.pointerId)) return;
      this.captured.delete(input.pointerId);
    }
    const event = new WorkerInputEvent({ ...input, timeStamp: input.time - performance.timeOrigin });
    if (input.type === "blur") {
      this.fire("window", event);
      return;
    }
    if (input.type === "pointerdown") this.presses.set(input.pointerId, input.seq);
    if (input.onCanvas) this.fire("canvas", event);
    // A DOM event on the canvas reaches its window too, except the two that do not bubble.
    if (input.type !== "pointerenter" && input.type !== "pointerleave") this.fire("window", event);
    // The page captured the pointer in the event itself, before anyone could say whether it is needed.
    if (input.type === "pointerdown" && !this.captured.has(input.pointerId)) this.reportCapture(input.pointerId, false);
  }

  private reportCapture(pointerId: number, captured: boolean): void {
    const press = this.presses.get(pointerId);
    if (press !== undefined) this.send({ type: "capture", panelId: this.panelId, pointerId, press, captured });
  }

  private fire(target: ChartInputTarget, event: WorkerInputEvent): void {
    const set = this.listeners.get(`${target}:${(event as unknown as { type: string }).type}`);
    if (!set) return;
    for (const listener of [...set]) if (set.has(listener)) listener(event as never);
  }
}

export class WorkerPanelSurface implements ChartPanelSurface {
  readonly inputSurface: WorkerInputSurface;
  private box: EnginePanelBox;
  private inView: boolean;
  private readonly sizeWatchers = new Listeners<[EnginePanelBox["devicePixels"]]>();
  private readonly viewWatchers = new Listeners<[boolean]>();
  private readonly canvasIds = new WeakMap<SurfaceCanvas, number>();
  private readonly spares: OffscreenCanvas[] = [];
  private readonly settings = new Map<number, IndicatorSettingsModalCommands>();
  private paneDrag: { move(clientY: number): void; end(): void } | null = null;
  private hookChanges: Record<string, string> | null = null;

  constructor(
    readonly realm: WorkerPageRealm,
    private readonly panelId: string,
    private readonly request: EngineMountRequest,
    private readonly send: SendToPage,
  ) {
    this.box = request.box;
    this.inView = request.inView;
    this.inputSurface = new WorkerInputSurface(realm, send, panelId, request.rect);
    for (const canvas of [request.gpu, request.annotation, request.interaction]) this.adopt(canvas);
    for (const canvas of request.spares) this.addSpare(canvas);
  }

  measure(): { width: number; height: number } { return this.box; }

  observeSize(listener: (box: EnginePanelBox["devicePixels"]) => void): () => void {
    const stop = this.sizeWatchers.add(listener);
    let stopped = false;
    // Like a ResizeObserver, report the current size once, after the caller is set up.
    queueMicrotask(() => { if (!stopped) listener(this.box.devicePixels); });
    return () => {
      stopped = true;
      stop();
    };
  }

  createSceneCanvas(): SurfaceCanvas {
    const canvas = this.spares.shift();
    if (!canvas) throw new Error("the page has sent no spare chart canvas yet");
    this.send({ type: "spare-needed", panelId: this.panelId });
    return canvas;
  }

  showSceneCanvas(_previous: SurfaceCanvas, next: SurfaceCanvas): void {
    const canvasId = this.canvasIds.get(next);
    if (canvasId !== undefined) this.send({ type: "scene-canvas", panelId: this.panelId, canvasId });
  }

  mount(): ChartPanelElements {
    return {
      hook: { setAttribute: (name, value) => this.setHook(name, value) },
      gpuCanvas: this.request.gpu.canvas,
      annotationCanvas: this.request.annotation.canvas,
      interactionCanvas: this.request.interaction.canvas,
    };
  }

  /** The page removes the elements of a panel itself when it disposes the panel. */
  removeHook(): void { this.hookChanges = null; }
  configureInteractionCanvasAttributes(canvas: SurfaceCanvas, state: { market: string; timeframe: string }): void {
    this.syncInteractionCanvasAriaLabel(canvas, state);
  }
  syncInteractionCanvasAriaLabel(_canvas: SurfaceCanvas, { market, timeframe }: { market: string; timeframe: string }): void {
    this.send({ type: "label", panelId: this.panelId, market, timeframe });
  }
  /** The page holds the focus style for as long as the panel's elements are on it. */
  acquireFocusStyle(): () => void { return () => undefined; }
  input(): ChartInputSurface { return this.inputSurface; }
  panelMaximize(_canvas: SurfaceCanvas, action: "query" | "enter" | "exit"): ChartPanelMaximizeState {
    return this.inputSurface.panelMaximize(action);
  }

  indicators(): IndicatorSurface {
    return {
      owner: this.realm,
      rootHeight: () => this.box.height,
      paneDrag: (): PaneDrag => ({
        follow: (move, end) => { this.paneDrag = { move, end }; },
        stop: () => { this.paneDrag = null; },
      }),
      // The page knows which button opened the dialog and gives focus back to it.
      liveTrigger: () => null,
      restoreSettingsFocus: () => undefined,
      requestSettings: ({ instanceId, title, schema, initialSettings, token, commands }) => {
        this.settings.clear();
        this.settings.set(token, commands);
        this.send({ type: "settings-request", panelId: this.panelId, request: { instanceId, title, schema, initialSettings, token } });
        // Whether a dialog opened is known only on the page; when none did, it answers with a close.
        return true;
      },
      dismissSettings: (dismiss) => {
        this.settings.delete(dismiss.token);
        this.send({ type: "settings-dismiss", panelId: this.panelId, dismiss });
      },
    };
  }

  // --- What the page reports ----------------------------------------------------------------------

  watchView(listener: (inView: boolean) => void): () => void {
    const stop = this.viewWatchers.add(listener);
    if (!this.inView) listener(false);
    return stop;
  }

  setBox(box: EnginePanelBox): void {
    this.box = box;
    this.sizeWatchers.call(box.devicePixels);
  }

  setInView(inView: boolean): void {
    if (inView === this.inView) return;
    this.inView = inView;
    this.viewWatchers.call(inView);
  }

  addSpare(canvas: EngineCanvas): void {
    this.adopt(canvas);
    this.spares.push(canvas.canvas);
  }

  dragPane(clientY: number): void { this.paneDrag?.move(clientY); }
  endPaneDrag(): void { this.paneDrag?.end(); }

  answerSettings(token: number, answer: EngineSettingsAction): void {
    const commands = this.settings.get(token);
    if (!commands) return;
    if (answer.action === "close") {
      this.settings.delete(token);
      commands.close(answer.reason);
    } else commands[answer.action](answer.settings);
  }

  private adopt({ id, canvas }: EngineCanvas): void {
    this.canvasIds.set(canvas, id);
    this.realm.adopt(canvas, this);
  }

  private setHook(name: string, value: string): void {
    if (this.hookChanges) {
      this.hookChanges[name] = value;
      return;
    }
    // A chart writes several attributes per task; the page gets them in one message.
    this.hookChanges = { [name]: value };
    queueMicrotask(() => {
      const attributes = this.hookChanges;
      this.hookChanges = null;
      if (attributes) this.send({ type: "hook", panelId: this.panelId, attributes });
    });
  }
}
