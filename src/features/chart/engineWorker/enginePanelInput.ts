/**
 * The page's half of a worker chart's input (CE #842): it listens on the real canvas, answers the
 * browser at once and sends the engine plain copies. What it answers follows from the event and a
 * few fixed rules, so no gesture is decided here; the engine's own controller does that.
 */
import type { SurfaceRealm } from "../../../core/surface/surfaceRealm.js";
import { CHART_CANVAS_SHORTCUTS, type ChartCanvasShortcutAction } from "../chartCanvasAccessibility.js";
import type { ChartCanvasRect, ChartInputSurface, ShortcutOwner } from "../chartPanelSurface.js";
import { EngineInputQueue } from "./engineInputQueue.js";
import type { EngineInput, EngineKeyInput, EnginePointerEventType, EnginePointerInput } from "./engineWorkerProtocol.js";

/** Keys that switch the drawing magnet while they are held, also while the user types. */
const isMagnetKey = (key: string): boolean => key === "Control" || key === "Meta";

const POINTER_EVENTS = [
  "pointerenter", "pointermove", "pointerleave", "pointerdown", "pointerup", "pointercancel", "lostpointercapture",
  "contextmenu", "dblclick",
] as const satisfies readonly EnginePointerEventType[];

type SourceEvent = PointerEvent | MouseEvent | WheelEvent;

export interface EnginePanelInputOptions {
  readonly panelId: string;
  readonly realm: SurfaceRealm;
  readonly send: (events: readonly EngineInput[]) => void;
  /** The chart shortcuts go to when a key is pressed outside every chart; undefined when the host names none. */
  readonly keyboardTarget?: () => string | undefined;
}

export class EnginePanelInput {
  /** Set by the engine: Escape has a tool to put away or a selection to clear. */
  escapeActs = false;
  private readonly queue: EngineInputQueue;
  private readonly stops: (() => void)[] = [];
  private readonly presses = new Map<number, number>();
  private readonly canCacheRect: boolean;
  private seq = 0;
  private rect: ChartCanvasRect | null = null;
  private rectFrame: number | null = null;
  private sentRect = "";

  constructor(private readonly input: ChartInputSurface, private readonly options: EnginePanelInputOptions) {
    this.queue = new EngineInputQueue(options.send);
    for (const type of POINTER_EVENTS) this.stops.push(input.listen("canvas", type, (event) => this.onPointer(event)));
    const stopRectWatch = input.watchRect(() => { this.rect = null; });
    this.canCacheRect = stopRectWatch !== null;
    if (stopRectWatch) this.stops.push(stopRectWatch);
    this.stops.push(
      input.listen("canvas", "wheel", (event) => this.onPointer(event), { passive: false }),
      input.listen("window", "pointerup", (event) => {
        // The canvas has reported its own releases; this is for a press that ended somewhere else.
        if (!input.isOnCanvas(event) && this.presses.has(event.pointerId)) this.onPointer(event);
      }),
      input.listen("window", "keydown", (event) => this.onKey(event)),
      input.listen("window", "keyup", (event) => this.onKey(event)),
      input.listen("window", "blur", (event) => this.queue.push({ type: "blur", ...this.base(event) })),
      input.onOverlayAction((event) => {
        this.queue.push({ type: "overlay-action", detail: (event as CustomEvent).detail, ...this.base(event) });
      }),
    );
  }

  /** The canvas box now; also what the engine gets before the first event. */
  measure(): ChartCanvasRect {
    const { left, top, width, height } = this.input.rect();
    return { left, top, width, height };
  }

  /** The engine handled everything up to `seq`. */
  done(seq: number): void { this.queue.done(seq); }

  /** Keeps or gives up the capture taken for the press `press`; an answer about an older press is void. */
  setCapture(pointerId: number, press: number, captured: boolean): void {
    if (this.presses.get(pointerId) !== press) return;
    if (captured) this.capture(pointerId);
    else if (this.input.hasPointerCapture(pointerId)) this.input.releasePointerCapture(pointerId);
  }

  dispose(): void {
    this.queue.close();
    for (const stop of this.stops) stop();
    if (this.rectFrame !== null) this.input.frames?.cancelAnimationFrame(this.rectFrame);
    this.rectFrame = null;
  }

  private onPointer(event: SourceEvent): void {
    const type = event.type as EnginePointerEventType;
    if (type === "wheel" || type === "contextmenu") event.preventDefault();
    const input = this.pointerInput(type, event);
    if (type === "pointerdown") this.press(event as PointerEvent, input.seq);
    if (type === "pointerup" || type === "pointercancel") this.presses.delete(input.pointerId);
    this.queue.push(input);
  }

  private press(event: PointerEvent, seq: number): void {
    // Any button: the engine tracks fingers and right presses by pointer too.
    this.presses.set(event.pointerId, seq);
    if (event.button !== 0) return;
    // A phone gives focus, and a drag keeps its pointer outside the chart, only if asked for in the event itself.
    if (event.pointerType === "touch") this.input.focus({ preventScroll: true, focusVisible: false });
    this.capture(event.pointerId);
  }

  private capture(pointerId: number): void {
    try {
      this.input.setPointerCapture(pointerId);
    } catch {
      // The pointer is gone by now, or the event was synthetic.
    }
  }

  private pointerInput(type: EnginePointerEventType, event: SourceEvent): EnginePointerInput {
    const pointer = event as Partial<PointerEvent & WheelEvent> & SourceEvent;
    const points = type === "pointermove" ? pointer.getCoalescedEvents?.() ?? [] : [];
    const asksForPanel = type === "contextmenu" || (type === "pointerup" && pointer.pointerType === "touch");
    return {
      type,
      onCanvas: this.input.isOnCanvas(event),
      clientX: event.clientX,
      clientY: event.clientY,
      button: event.button,
      buttons: event.buttons,
      pointerId: pointer.pointerId ?? 0,
      pointerType: pointer.pointerType ?? "",
      deltaX: pointer.deltaX ?? 0,
      deltaY: pointer.deltaY ?? 0,
      deltaMode: pointer.deltaMode ?? 0,
      ...(points.length > 1 ? { coalesced: points.map((point) => [point.clientX, point.clientY, eventTime(point)] as const) } : {}),
      ...(asksForPanel ? { maximize: this.input.panelMaximize("query") } : {}),
      ...this.base(event),
    };
  }

  private onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    const typing = this.input.isTyping(event);
    const onCanvas = this.input.isOnCanvas(event);
    const owner = this.shortcutOwner(event);
    if (isMagnetKey(event.key)) {
      this.pushKey(event, onCanvas, typing, owner);
      return;
    }
    if (event.type !== "keydown" || typing) return;
    const action = CHART_CANVAS_SHORTCUTS.find((shortcut) => shortcut.matches(event))?.action;
    if (!action || !this.isForThisChart(action, onCanvas, owner)) return;
    const maximize = action === "context-menu" || action === "escape" ? this.input.panelMaximize("query") : undefined;
    if (action !== "escape" || this.escapeActs || maximize?.maximized) event.preventDefault();
    this.pushKey(event, onCanvas, typing, owner, maximize);
  }

  private pushKey(event: KeyboardEvent, onCanvas: boolean, typing: boolean, owner: ShortcutOwner, maximize?: EngineInput["maximize"]): void {
    this.queue.push({
      type: event.type as EngineKeyInput["type"],
      onCanvas,
      key: event.key,
      typing,
      owner,
      ...(maximize ? { maximize } : {}),
      ...this.base(event),
    });
  }

  private isForThisChart(action: ChartCanvasShortcutAction, onCanvas: boolean, owner: ShortcutOwner): boolean {
    return action === "help" || action === "context-menu" ? onCanvas : owner !== "other-chart";
  }

  private shortcutOwner(event: KeyboardEvent): ShortcutOwner {
    const owner = this.input.shortcutOwner(event);
    if (owner !== "active-chart" || !this.options.keyboardTarget) return owner;
    return this.options.keyboardTarget() === this.options.panelId ? "this-chart" : "other-chart";
  }

  private base(event: Event): Omit<EnginePointerInput, "type" | "onCanvas" | "clientX" | "clientY" | "button" | "buttons" | "pointerId" | "pointerType" | "deltaX" | "deltaY" | "deltaMode"> {
    const { altKey = false, shiftKey = false, ctrlKey = false, metaKey = false } = event as Partial<MouseEvent>;
    const rect = this.currentRect();
    const text = `${rect.left},${rect.top},${rect.width},${rect.height}`;
    const moved = text !== this.sentRect;
    this.sentRect = text;
    return { seq: ++this.seq, time: eventTime(event), altKey, shiftKey, ctrlKey, metaKey, ...(moved ? { rect } : {}) };
  }

  /** Measuring may force a layout, so once per frame is enough. */
  private currentRect(): ChartCanvasRect {
    if (this.rect) return this.rect;
    const rect = this.measure();
    const { frames } = this.options.realm;
    if (!this.canCacheRect || !frames) return rect;
    this.rect = rect;
    this.rectFrame ??= frames.requestAnimationFrame(() => {
      this.rectFrame = null;
      this.rect = null;
    });
    return rect;
  }
}

/** Page and worker count from different origins; the epoch is the clock they share. */
function eventTime(event: Event): number {
  return performance.timeOrigin + event.timeStamp;
}
