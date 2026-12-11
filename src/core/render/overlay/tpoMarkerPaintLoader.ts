import type { TpoMarkerPainter } from "./tpoMarkerPaint.js";

/**
 * On-demand loader for the TPO marker painter (CE #535). The painter module is only fetched once a
 * panel turns a marker on; until it arrives the profile paints without markers and the caller is
 * told when to repaint.
 */

let painter: TpoMarkerPainter | null = null;
let pending: Promise<TpoMarkerPainter> | null = null;

/** The painter if it has loaded, else null. Never starts a load. */
export function loadedTpoMarkerPainter(): TpoMarkerPainter | null {
  return painter;
}

/** Load the painter once; concurrent and later callers share the same load. */
export function loadTpoMarkerPainter(): Promise<TpoMarkerPainter> {
  if (painter) return Promise.resolve(painter);
  pending ??= import("./tpoMarkerPaint.js").then(
    (module) => {
      painter = module.paintTpoMarkers;
      return painter;
    },
    (error: unknown) => {
      pending = null;
      throw error;
    },
  );
  return pending;
}
