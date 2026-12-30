/**
 * The page side of a chart panel: canvases, events and focus on real elements. Part of the
 * surface boundary (CE #842), see `core/surface/domSurface.ts`.
 */
import { dispatchFrom, domContainer } from "../../core/surface/domSurface.js";
import { domIndicatorSurface } from "../indicators/indicatorDomSurface.js";
import {
  CHART_INTERACTION_CANVAS_CLASS,
  acquireInteractionCanvasFocusStyle,
  configureInteractionCanvasAttributes,
  syncInteractionCanvasAriaLabel,
} from "./chartCanvasAccessibility.js";
import { CHART_OVERLAY_ACTION_EVENT } from "./chartOverlayAction.js";
import { requestChartPanelMaximize } from "./chartPanelFocus.js";
import type { ChartHookElement, ChartInputSurface, ChartPanelElements, ChartPanelSurface } from "./chartPanelSurface.js";

const SCENE_CANVAS_STYLE = "position:absolute;inset:0;z-index:1;width:100%;height:100%;pointer-events:none;";
const ANNOTATION_CANVAS_STYLE = "position:absolute;inset:0;z-index:2;width:100%;height:100%;pointer-events:none;";
// touch-action:none hands every touch to the pointer handlers (pan, pinch, long press); without it
// the browser claims the gesture and cancels it, or zooms the whole page on a pinch.
const INTERACTION_CANVAS_STYLE = "position:absolute;inset:0;width:100%;height:100%;pointer-events:auto;"
  + "touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;"
  + "-webkit-tap-highlight-color:transparent;";

/** The hook element with every attribute present, so tests can wait on values. */
function createChartTestHook(doc: Document, panelId: string): HTMLElement {
  const hook = doc.createElement("div");
  hook.setAttribute("data-testid", "chart-hook");
  hook.setAttribute("aria-hidden", "true");
  hook.setAttribute("data-panel-id", panelId);
  hook.setAttribute("data-hud", "");
  hook.setAttribute("data-series-len", "0");
  hook.setAttribute("data-series-first", "");
  hook.setAttribute("data-series-last", "");
  hook.setAttribute("data-series-interval", "");
  hook.setAttribute("data-series-cells", "0");
  hook.setAttribute("data-bars-with-cells", "0");
  hook.setAttribute("data-series-tail", "[]");
  hook.setAttribute("data-active-tool", "");
  hook.setAttribute("data-selected", "");
  hook.setAttribute("data-selected-count", "0");
  hook.setAttribute("data-drawing-count", "0");
  hook.setAttribute("data-drawing-types", "");
  hook.setAttribute("data-sync-time", "");
  hook.setAttribute("data-visible-range", "");
  hook.setAttribute("data-follow-latest", "true");
  hook.setAttribute("data-history-loading", "false");
  hook.setAttribute("data-history-overlay", "false");
  hook.setAttribute("data-history-background", "false");
  hook.setAttribute("data-timeframe", "");
  hook.setAttribute("data-link-group", "");
  hook.setAttribute("data-replay-state", "");
  hook.setAttribute("data-replay-visible", "");
  hook.setAttribute("data-replay-total", "");
  hook.setAttribute("data-gpu-backend", "webgl2");
  hook.setAttribute("data-heatmap-path", "off");
  hook.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;";
  return hook;
}

export interface DomChartElements extends ChartPanelElements {
  readonly hook: HTMLElement;
  readonly gpuCanvas: HTMLCanvasElement;
  readonly annotationCanvas: HTMLCanvasElement;
  readonly interactionCanvas: HTMLCanvasElement;
}

/** Adds the elements of one chart to `panelRoot`; also the page side of a chart that runs in a worker. */
export function mountChartElements(panelRoot: HTMLElement, panelId: string): DomChartElements {
  const doc = panelRoot.ownerDocument;
  const hook = createChartTestHook(doc, panelId);
  panelRoot.appendChild(hook);

  const gpuCanvas = doc.createElement("canvas");
  const annotationCanvas = doc.createElement("canvas");
  const interactionCanvas = doc.createElement("canvas");
  gpuCanvas.dataset.chartSurface = "gpu-scene";
  gpuCanvas.setAttribute("aria-hidden", "true");
  annotationCanvas.dataset.chartSurface = "annotation";
  annotationCanvas.setAttribute("aria-hidden", "true");
  gpuCanvas.style.cssText = SCENE_CANVAS_STYLE;
  annotationCanvas.style.cssText = ANNOTATION_CANVAS_STYLE;
  interactionCanvas.style.cssText = INTERACTION_CANVAS_STYLE;
  interactionCanvas.style.zIndex = String(Number(annotationCanvas.style.zIndex) + 1);
  panelRoot.append(gpuCanvas, annotationCanvas, interactionCanvas);
  return { hook, gpuCanvas, annotationCanvas, interactionCanvas };
}

export function domPanelSurface(panelRoot: HTMLElement): ChartPanelSurface {
  const container = domContainer(panelRoot);
  let annotationCanvas: HTMLCanvasElement | null = null;
  return {
    get realm() { return container.realm; },
    element: panelRoot,
    measure: () => container.measure(),
    observeSize: (listener) => container.observeSize(listener),
    createSceneCanvas: () => container.createSceneCanvas(),
    showSceneCanvas(previous, next) {
      // Choosing a GPU backend can take a failed canvas off the page before its replacement is known.
      if (annotationCanvas && (previous as HTMLCanvasElement).parentNode === null) panelRoot.insertBefore(next as HTMLCanvasElement, annotationCanvas);
      else container.showSceneCanvas(previous, next);
    },
    mount(panelId) {
      const elements = mountChartElements(panelRoot, panelId);
      annotationCanvas = elements.annotationCanvas;
      return elements;
    },
    removeHook: (hook: ChartHookElement) => (hook as HTMLElement).remove(),
    configureInteractionCanvasAttributes: (canvas, state) => configureInteractionCanvasAttributes(canvas as HTMLCanvasElement, state),
    syncInteractionCanvasAriaLabel: (canvas, state) => { syncInteractionCanvasAriaLabel(canvas as HTMLCanvasElement, state); },
    acquireFocusStyle: () => acquireInteractionCanvasFocusStyle(panelRoot.ownerDocument, panelRoot),
    input: (canvas) => domInputSurface(canvas as HTMLCanvasElement),
    indicators: () => domIndicatorSurface({ ownerDocument: panelRoot.ownerDocument, root: panelRoot }),
    panelMaximize: (canvas, action) => requestChartPanelMaximize(canvas as HTMLCanvasElement, action),
  };
}

/** Accepts the element a page mounts a chart into, or the panel an engine worker built. */
export function chartPanelSurface(root: HTMLElement | ChartPanelSurface): ChartPanelSurface {
  return "mount" in root ? root : domPanelSurface(root);
}

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

export function domInputSurface(canvas: HTMLCanvasElement): ChartInputSurface {
  const win = canvas.ownerDocument.defaultView;
  const listenOn = (
    target: EventTarget | null | undefined,
    type: string,
    listener: (event: never) => void,
    options?: AddEventListenerOptions,
  ): (() => void) => {
    if (!target) return () => undefined;
    const handler = listener as unknown as EventListener;
    if (options) target.addEventListener(type, handler, options);
    else target.addEventListener(type, handler);
    return () => {
      if (options?.capture) target.removeEventListener(type, handler, { capture: true });
      else target.removeEventListener(type, handler);
    };
  };
  return {
    attached: win !== null && win !== undefined,
    get frames() { return typeof win?.requestAnimationFrame === "function" ? win : null; },
    get devicePixelRatio() { return win?.devicePixelRatio; },
    get pageHidden() { return win?.document.visibilityState === "hidden"; },
    get cursor() { return canvas.style.cursor; },
    set cursor(value) { canvas.style.cursor = value; },
    now: () => win?.performance?.now() ?? Date.now(),
    coarsePointer() {
      try {
        return win?.matchMedia?.("(pointer: coarse)").matches === true;
      } catch {
        return false;
      }
    },
    rect: () => canvas.getBoundingClientRect(),
    watchRect(invalidate) {
      if (typeof ResizeObserver !== "function") return null;
      const observer = new ResizeObserver(invalidate);
      observer.observe(canvas);
      const stopResize = listenOn(win, "resize", invalidate, { passive: true });
      const stopScroll = listenOn(win, "scroll", invalidate, { passive: true, capture: true });
      return () => {
        observer.disconnect();
        stopResize();
        stopScroll();
      };
    },
    listen: (target, type, listener, options) => listenOn(target === "canvas" ? canvas : win, type, listener as (event: never) => void, options),
    onPageVisibility: (listener) => listenOn(win?.document, "visibilitychange", listener),
    onOverlayAction: (listener) => listenOn(canvas, CHART_OVERLAY_ACTION_EVENT, listener as (event: never) => void),
    setPointerCapture: (pointerId) => canvas.setPointerCapture(pointerId),
    releasePointerCapture: (pointerId) => canvas.releasePointerCapture(pointerId),
    hasPointerCapture: (pointerId) => canvas.hasPointerCapture(pointerId),
    focus: (options) => canvas.focus(options),
    emit(name, detail) {
      dispatchFrom(canvas, name, { bubbles: true, cancelable: true, detail });
    },
    openContextMenu(clientX, clientY) {
      const Constructor = (win as (Window & typeof globalThis) | null)?.MouseEvent ?? MouseEvent;
      canvas.dispatchEvent(new Constructor("contextmenu", { bubbles: true, cancelable: true, clientX, clientY }));
    },
    isOnCanvas: (event) => event.target === canvas,
    isTyping: (event) => isTypingTarget(event.target),
    shortcutOwner(event) {
      const target = event.target;
      if (target instanceof Node && canvas.parentElement?.contains(target)) return "this-chart";
      if (target instanceof Element && target.closest(`.${CHART_INTERACTION_CANVAS_CLASS}`)) return "other-chart";
      return "active-chart";
    },
    panelMaximize: (action) => requestChartPanelMaximize(canvas, action),
  };
}

/** Accepts the interactive canvas of a page, or the input a worker panel feeds from messages. */
export function chartInputSurface(input: HTMLCanvasElement | ChartInputSurface): ChartInputSurface {
  return "listen" in input ? input : domInputSurface(input);
}
