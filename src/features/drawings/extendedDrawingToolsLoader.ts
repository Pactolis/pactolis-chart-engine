/**
 * On-demand loader for extendedDrawingTools. The drawing manager asks for the module the
 * first time one of the #539 or chart-pattern tools is picked, placed or found in a loaded workspace; until it
 * arrives those drawings show only their anchors and are picked by their anchors.
 * Listeners run once the module is ready so the chart can redraw.
 */
export type ExtendedDrawingToolsModule = typeof import("./extendedDrawingTools.js");

let loadedModule: ExtendedDrawingToolsModule | null = null;
let pending: Promise<ExtendedDrawingToolsModule> | null = null;
const listeners = new Set<() => void>();

/** The module when it has loaded, otherwise null. Never starts a load. */
export function extendedDrawingTools(): ExtendedDrawingToolsModule | null {
  return loadedModule;
}

/** Starts loading the module once; later calls share the same promise. */
export function loadExtendedDrawingTools(): Promise<ExtendedDrawingToolsModule> {
  if (loadedModule) return Promise.resolve(loadedModule);
  if (!pending) {
    pending = import("./extendedDrawingTools.js").then(
      (module) => {
        loadedModule = module;
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // A failing listener must not keep the others from redrawing.
          }
        }
        return module;
      },
      (error: unknown) => {
        // Allow a later request to retry after a failed chunk load.
        pending = null;
        throw error;
      },
    );
  }
  return pending;
}

/** Same as loadExtendedDrawingTools, for callers that only need the side effect. */
export function requestExtendedDrawingTools(): void {
  void loadExtendedDrawingTools().catch(() => undefined);
}

/** Runs `listener` each time the module finishes loading. Returns an unsubscribe function. */
export function onExtendedDrawingToolsLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
