/**
 * The surface boundary (CE #842): what the engine needs from the place its canvases live in.
 *
 * Engine code never reaches for the page itself. It asks a `SurfaceRealm`, which is backed by a
 * DOM document on the main thread (`domSurface.ts`) and by messages from the page in a worker
 * (`features/chart/engineWorker`). That is what lets the same engine files run in both places.
 *
 * This file is DOM-free: it names DOM types only where they vanish from the built code.
 */

export type SurfaceCanvas = HTMLCanvasElement | OffscreenCanvas;

/** Frame callbacks of one window; the object is also the key its charts share a render scheduler by. */
export interface FrameSource {
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}

/** The window-level facts every chart in one window shares. */
export interface SurfaceRealm {
  /** Null while there is no window to draw in (a closed popout). */
  readonly frames: FrameSource | null;
  /** The page's address, for the GPU settings a URL can override. */
  readonly location: { readonly search?: string } | null;
  /** Undefined when the window does not say. */
  readonly devicePixelRatio: number | undefined;
  readonly visibilityState: DocumentVisibilityState | undefined;
  onVisibilityChange(listener: () => void): () => void;
  /** Calls `listener` at once and again whenever the pixel ratio changes. */
  watchPixelRatio(listener: () => void): () => void;
  /**
   * Whether the user asked the system for less motion; undefined when this realm cannot tell, and
   * then nothing is animated. An engine worker leaves it out, so charts there move at once (CE #851).
   */
  prefersReducedMotion?(): boolean | undefined;
  /** Reports when the canvas scrolls into or out of view; null when this realm cannot tell. */
  observeIntersection(canvas: SurfaceCanvas, listener: (intersecting: boolean) => void): (() => void) | null;
}

/** Physical pixels of the observed box, when the browser reports them. */
export interface DevicePixelBox {
  readonly width: number;
  readonly height: number;
}

/** The box a chart is sized by, and the only source of canvases that are shown on screen. */
export interface SurfaceContainer {
  /** Read it again after a chart moves to another window. */
  readonly realm: SurfaceRealm;
  /** The element on the page this stands for, only to tell charts apart; absent in a worker. */
  readonly element?: HTMLElement;
  measure(): { readonly width: number; readonly height: number };
  observeSize(listener: (box: DevicePixelBox | null) => void): () => void;
  /** A canvas that can stand in for the GPU scene canvas; shown once `showSceneCanvas` puts it there. */
  createSceneCanvas(): SurfaceCanvas;
  /** Puts `next` where `previous` is shown. */
  showSceneCanvas(previous: SurfaceCanvas, next: SurfaceCanvas): void;
}

const canvasRealms = new WeakMap<object, SurfaceRealm>();
let installedPageRealm: SurfaceRealm | null = null;

/** Records which realm a canvas without a document of its own (an OffscreenCanvas) belongs to. */
export function assignCanvasRealm(canvas: SurfaceCanvas, realm: SurfaceRealm): void {
  canvasRealms.set(canvas, realm);
}

export function assignedCanvasRealm(canvas: SurfaceCanvas): SurfaceRealm | null {
  return canvasRealms.get(canvas) ?? null;
}

/** A worker has no page of its own; it installs the realm that stands for the page it draws for. */
export function installPageRealm(realm: SurfaceRealm | null): void {
  installedPageRealm = realm;
}

export function installedRealm(): SurfaceRealm | null {
  return installedPageRealm;
}
