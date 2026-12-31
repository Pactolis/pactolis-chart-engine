/**
 * The DOM side of the surface boundary: together with `features/chart/chartDomSurface.ts` and the
 * page side of the engine worker, the only engine code that touches `document`, `window` and
 * `createElement` (CE #842, held by tests/surfaceBoundary842.test.mjs).
 *
 * Importing it touches nothing, so Node tests and workers can load modules that depend on it.
 * Documents in tests are partial, hence the optional calls.
 */
import {
  assignedCanvasRealm,
  installedRealm,
  type DevicePixelBox,
  type FrameSource,
  type SurfaceCanvas,
  type SurfaceContainer,
  type SurfaceRealm,
} from "./surfaceRealm.js";

/** What a caller may hold as "the owner of this canvas". */
export type SurfaceOwner = Document | null | undefined;

const realms = new WeakMap<Document, DomRealm>();

class DomRealm implements SurfaceRealm {
  /** Kept because it is read on every pan step; the browser keeps `matches` current. */
  private reducedMotion: MediaQueryList | null = null;

  constructor(private readonly doc: Document) {}

  get frames(): (FrameSource & Window) | null { return this.doc.defaultView; }
  get location(): Location | null { return this.doc.defaultView?.location ?? null; }
  get devicePixelRatio(): number | undefined { return this.doc.defaultView?.devicePixelRatio; }
  get visibilityState(): DocumentVisibilityState | undefined { return this.doc.visibilityState; }

  onVisibilityChange(listener: () => void): () => void {
    this.doc.addEventListener?.("visibilitychange", listener);
    return () => this.doc.removeEventListener?.("visibilitychange", listener);
  }

  watchPixelRatio(listener: () => void): () => void {
    const win = this.doc.defaultView;
    if (!win) return () => undefined;
    let query: MediaQueryList | null = null;
    const rearm = (): void => {
      query?.removeEventListener("change", rearm);
      query = win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
      query.addEventListener("change", rearm);
      listener();
    };
    rearm();
    return () => query?.removeEventListener("change", rearm);
  }

  prefersReducedMotion(): boolean | undefined {
    this.reducedMotion ??= this.doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
    return this.reducedMotion?.matches;
  }

  observeIntersection(canvas: SurfaceCanvas, listener: (intersecting: boolean) => void): (() => void) | null {
    const Observer = (this.doc.defaultView as { IntersectionObserver?: typeof IntersectionObserver } | null | undefined)?.IntersectionObserver
      ?? (typeof IntersectionObserver === "function" ? IntersectionObserver : undefined);
    if (typeof Observer !== "function") return null;
    try {
      const observer = new Observer((entries) => {
        const entry = entries[entries.length - 1];
        if (entry) listener(entry.isIntersecting);
      });
      observer.observe(canvas as HTMLCanvasElement);
      return () => {
        try {
          observer.disconnect();
        } catch {
          // Ignore mock observer teardown failures.
        }
      };
    } catch {
      // Non-Element mock targets are ignored when native IntersectionObserver exists.
      return null;
    }
  }
}

export function domRealm(doc: Document): SurfaceRealm {
  let realm = realms.get(doc);
  if (!realm) realms.set(doc, realm = new DomRealm(doc));
  return realm;
}

/** The document a canvas belongs to; null for an OffscreenCanvas. */
export function getCanvasOwnerDocument(canvas: SurfaceCanvas | null | undefined): Document | null {
  if (!canvas) return null;
  return isOwnedByDocument(canvas) ? canvas.ownerDocument ?? null : null;
}

/** True for canvas elements, also ones whose document is gone; an OffscreenCanvas never has one. */
export function isOwnedByDocument(canvas: SurfaceCanvas): canvas is HTMLCanvasElement {
  return "ownerDocument" in canvas;
}

/** The realm a canvas is drawn for; null when nothing is known about it. */
export function canvasRealm(canvas: SurfaceCanvas | null | undefined): SurfaceRealm | null {
  if (!canvas) return null;
  const doc = getCanvasOwnerDocument(canvas);
  return doc ? domRealm(doc) : assignedCanvasRealm(canvas);
}

/** The page this code runs for: the installed realm in an engine worker, else the global document; null in plain Node and in other workers. */
export function pageRealm(): SurfaceRealm | null {
  return installedRealm() ?? (typeof document !== "undefined" ? domRealm(document) : null);
}

/** The address of the page; not every page global comes with a document (tests, some workers). */
export function pageLocation(): { readonly search?: string } | null {
  const installed = installedRealm();
  if (installed) return installed.location;
  return typeof window !== "undefined" ? window.location ?? null : null;
}

/** Pixel ratio of the global window, else of the page an engine worker draws for. */
export function pagePixelRatio(): number | undefined {
  if (typeof window !== "undefined") return window.devicePixelRatio;
  return installedRealm()?.devicePixelRatio;
}

// --- Canvases that are never shown --------------------------------------------------------------

export function ownerCreatesElements(owner: SurfaceOwner): owner is Document {
  return typeof owner?.createElement === "function";
}

export function createOwnerElement<K extends keyof HTMLElementTagNameMap>(owner: Document, tag: K): HTMLElementTagNameMap[K] {
  return owner.createElement(tag);
}

function pageCreatesCanvas(): boolean {
  return typeof document !== "undefined" && typeof document.createElement === "function";
}

/** True when a scratch canvas can be created for a canvas owned by `owner`. */
export function canCreateScratchCanvas(owner: SurfaceOwner): boolean {
  return ownerCreatesElements(owner) || typeof OffscreenCanvas === "function";
}

/** True when a scratch canvas can be created without knowing an owner. */
export function canCreatePageCanvas(): boolean {
  return typeof OffscreenCanvas === "function" || pageCreatesCanvas();
}

/** A canvas for probing contexts: an element where there is a page, else an OffscreenCanvas. */
export function createProbeCanvas(): SurfaceCanvas | null {
  if (pageCreatesCanvas()) return document.createElement("canvas");
  return typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : null;
}

export function createScratchCanvas(width: number, height: number, owner?: SurfaceOwner): SurfaceCanvas | null {
  const safeW = Math.max(1, Math.floor(width) || 1);
  const safeH = Math.max(1, Math.floor(height) || 1);
  const sized = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
    canvas.width = safeW;
    canvas.height = safeH;
    return canvas;
  };
  if (ownerCreatesElements(owner)) return sized(owner.createElement("canvas"));
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(safeW, safeH);
  if (pageCreatesCanvas()) return sized(document.createElement("canvas"));
  return null;
}

/** Encodes a canvas as PNG; null when the encoder returns nothing. */
export function encodeCanvasPng(canvas: SurfaceCanvas): Promise<Blob | null> {
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type: "image/png" });
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

// --- Canvases on screen -------------------------------------------------------------------------

const offscreenBoxes = new WeakMap<SurfaceCanvas, { width: string; height: string }>();

/**
 * The CSS box of a canvas: its own style on the main thread. An OffscreenCanvas has none, and its
 * element fills the panel, so there it only remembers the size the canvas was last given.
 */
export function canvasCssBox(canvas: SurfaceCanvas): { width: string; height: string } {
  if ("style" in canvas) return canvas.style;
  let box = offscreenBoxes.get(canvas);
  if (!box) offscreenBoxes.set(canvas, box = { width: "", height: "" });
  return box;
}

/** Marks `canvas` as the chart's GPU scene surface, laid out like the one it stands in for. */
export function markSceneCanvas(canvas: SurfaceCanvas, like: SurfaceCanvas): void {
  if (!("dataset" in canvas)) return;
  canvas.dataset.chartSurface = "gpu-scene";
  canvas.setAttribute?.("aria-hidden", "true");
  const css = "style" in like ? like.style?.cssText : "";
  if (css) canvas.style.cssText = css;
}

export function detachCanvas(canvas: SurfaceCanvas): void {
  if ("remove" in canvas) canvas.remove?.();
}

/** The container of a chart mounted into the page. `ownerDocument` wins over the element's own. */
export function domContainer(element: HTMLElement, ownerDocument?: Document): SurfaceContainer {
  return {
    get realm() { return domRealm(ownerDocument ?? element.ownerDocument); },
    element,
    measure: () => element.getBoundingClientRect(),
    observeSize(listener) {
      const Observer = (ownerDocument ?? element.ownerDocument).defaultView?.ResizeObserver ?? ResizeObserver;
      const observer = new Observer((entries: ResizeObserverEntry[]) => {
        const entry = entries?.find((e) => e.target === element) ?? entries?.[0];
        listener(devicePixelBox(entry));
      });
      try {
        observer.observe(element, { box: "device-pixel-content-box" });
      } catch {
        observer.observe(element);
      }
      return () => observer.disconnect();
    },
    createSceneCanvas: () => (ownerDocument ?? element.ownerDocument).createElement("canvas"),
    showSceneCanvas(previous, next) {
      if ("parentNode" in previous && previous.parentNode) previous.replaceWith(next as HTMLCanvasElement);
    },
  };
}

/** Accepts the plain elements a page mounts into and the containers an engine worker builds. */
export function surfaceContainer(
  { container, ownerDocument }: { container: HTMLElement | SurfaceContainer; ownerDocument?: Document },
): SurfaceContainer {
  return "observeSize" in container ? container : domContainer(container, ownerDocument);
}

/** The physical size a ResizeObserver entry reports, or null when it reports none that is usable. */
export function devicePixelBox(entry: ResizeObserverEntry | undefined): DevicePixelBox | null {
  const box = entry?.devicePixelContentBoxSize?.[0];
  if (!box || !Number.isFinite(box.inlineSize) || box.inlineSize <= 0
    || !Number.isFinite(box.blockSize) || box.blockSize <= 0) return null;
  return { width: Math.round(box.inlineSize), height: Math.round(box.blockSize) };
}

// --- Events and drags ---------------------------------------------------------------------------

/** Dispatches a CustomEvent from an element of the page and returns it, answered. */
export function dispatchFrom<T>(target: Element, name: string, init: CustomEventInit<T>): CustomEvent<T> | null {
  const event = customEventFor(target.ownerDocument, name, init);
  if (event) target.dispatchEvent(event);
  return event;
}

/** Builds a CustomEvent with the constructor of the target's own window (a popout has its own). */
export function customEventFor<T>(
  owner: SurfaceOwner,
  name: string,
  init: CustomEventInit<T>,
): CustomEvent<T> | null {
  const Constructor = (owner?.defaultView as { CustomEvent?: typeof CustomEvent } | null | undefined)?.CustomEvent
    ?? (typeof CustomEvent === "function" ? CustomEvent : null);
  return Constructor ? new Constructor<T>(name, init) : null;
}
