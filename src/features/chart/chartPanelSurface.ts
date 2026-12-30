/**
 * What one chart needs from the panel it is mounted in, on top of the window-level
 * `SurfaceRealm` (CE #842). `chartDomSurface.ts` answers from the page; in an engine worker
 * `engineWorker/workerPanelSurface.ts` answers from messages. ChartRuntime, ChartSession and
 * ChartInputController only ever see these interfaces, so they do not know which one it is.
 */
import type { ChartPanelState } from "../../core/chartPanelState.js";
import type { FrameSource, SurfaceCanvas, SurfaceContainer } from "../../core/surface/surfaceRealm.js";
import type { IndicatorSurface } from "../indicators/indicatorSurface.js";
import type { ChartPanelMaximizeAction, ChartPanelMaximizeState } from "./chartPanelFocus.js";

/** Attributes browser tests and diagnostics read; an element on the page. */
export interface ChartHookElement {
  setAttribute(name: string, value: string): void;
}

export interface ChartPanelElements {
  readonly hook: ChartHookElement;
  readonly gpuCanvas: SurfaceCanvas;
  readonly annotationCanvas: SurfaceCanvas;
  readonly interactionCanvas: SurfaceCanvas;
}

/** Where an input listener is attached: the chart itself, or everything in its window. */
export type ChartInputTarget = "canvas" | "window";

export interface ChartInputEventMap {
  wheel: WheelEvent;
  pointerenter: PointerEvent;
  pointermove: PointerEvent;
  pointerleave: PointerEvent;
  pointerdown: PointerEvent;
  pointerup: PointerEvent;
  pointercancel: PointerEvent;
  lostpointercapture: PointerEvent;
  contextmenu: MouseEvent;
  dblclick: MouseEvent;
  keydown: KeyboardEvent;
  keyup: KeyboardEvent;
  blur: Event;
}

export type ChartCanvasRect = Pick<DOMRect, "left" | "top" | "width" | "height">;

/**
 * Who a window-wide shortcut belongs to: this chart, another chart or, when the key was pressed
 * outside every chart, whichever chart the host calls active.
 */
export type ShortcutOwner = "this-chart" | "other-chart" | "active-chart";

export interface ChartInputSurface {
  /** False once the canvas has no window to listen on. */
  readonly attached: boolean;
  readonly frames: FrameSource | null;
  readonly devicePixelRatio: number | undefined;
  readonly pageHidden: boolean;
  cursor: string;
  /** The clock input velocity is measured on. */
  now(): number;
  coarsePointer(): boolean;
  /** Canvas box in client pixels, the space of `clientX` and `clientY`. */
  rect(): ChartCanvasRect;
  /** Calls `invalidate` when the box may have moved; null when `rect()` is cheap and never cached. */
  watchRect(invalidate: () => void): (() => void) | null;
  listen<K extends keyof ChartInputEventMap>(
    target: ChartInputTarget,
    type: K,
    listener: (event: ChartInputEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): () => void;
  onPageVisibility(listener: () => void): () => void;
  /** Actions the host's menu sends back to the chart (`CHART_OVERLAY_ACTION_EVENT`). */
  onOverlayAction(listener: (event: Event) => void): () => void;
  setPointerCapture(pointerId: number): void;
  releasePointerCapture(pointerId: number): void;
  hasPointerCapture(pointerId: number): boolean;
  /** `focusVisible: false` keeps the focus ring for keyboard users. */
  focus(options: FocusOptions & { focusVisible?: boolean }): void;
  /** Tells the host something happened on this chart, as a bubbling event named `name`. */
  emit(name: string, detail: unknown): void;
  /** Runs the context-menu route a right click takes, from the middle of the chart. */
  openContextMenu(clientX: number, clientY: number): void;
  isOnCanvas(event: Event): boolean;
  /** Typing into a field must not trigger shortcuts. */
  isTyping(event: Event): boolean;
  shortcutOwner(event: Event): ShortcutOwner;
  panelMaximize(action: ChartPanelMaximizeAction): ChartPanelMaximizeState;
}

export interface ChartPanelSurface extends SurfaceContainer {
  /** Adds the test hook and the three stacked canvases of one chart. */
  mount(panelId: string): ChartPanelElements;
  removeHook(hook: ChartHookElement): void;
  configureInteractionCanvasAttributes(canvas: SurfaceCanvas, state: Pick<ChartPanelState, "market" | "timeframe">): void;
  syncInteractionCanvasAriaLabel(canvas: SurfaceCanvas, state: Pick<ChartPanelState, "market" | "timeframe">): void;
  acquireFocusStyle(): () => void;
  input(canvas: SurfaceCanvas): ChartInputSurface;
  indicators(): IndicatorSurface;
  panelMaximize(canvas: SurfaceCanvas, action: ChartPanelMaximizeAction): ChartPanelMaximizeState;
}
