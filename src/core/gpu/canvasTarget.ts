/**
 * Unified canvas target abstraction for DOM (`HTMLCanvasElement`) and Worker
 * (`OffscreenCanvas`) rendering surfaces.
 *
 * Strictly DOM-free at module load time so plain Node tests and DedicatedWorkers
 * can import it without `window` or `document`. The page-touching half lives behind the
 * surface boundary in `core/surface/domSurface.ts`.
 */
import { isOwnedByDocument } from "../surface/domSurface.js";
import type { SurfaceCanvas } from "../surface/surfaceRealm.js";

export { createScratchCanvas, getCanvasOwnerDocument } from "../surface/domSurface.js";

export type CanvasTarget = SurfaceCanvas;
export type Canvas2dContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function isOffscreenCanvas(canvas: CanvasTarget | null | undefined): canvas is OffscreenCanvas {
  if (!canvas) return false;
  if (typeof OffscreenCanvas !== "undefined" && canvas instanceof OffscreenCanvas) {
    return true;
  }
  return !isOwnedByDocument(canvas) && typeof (canvas as OffscreenCanvas).convertToBlob === "function";
}

export function getScratch2dContext(canvas: CanvasTarget | null | undefined): Canvas2dContext | null {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  return (canvas.getContext("2d") as Canvas2dContext | null) ?? null;
}
