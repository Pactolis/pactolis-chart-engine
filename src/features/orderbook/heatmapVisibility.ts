// Whether the heatmap can be seen: panel, tab, detached canvas and scrolled-out canvas.
import { getCanvasOwnerDocument, isOffscreenCanvas, type CanvasTarget } from "../../core/gpu/canvasTarget.js";

/** What the visibility tracker needs from its overlay. */
export interface HeatmapVisibilityHost {
  readonly disposed: boolean;
  invalidate(): void;
  releaseRasterCache(): void;
}

export class HeatmapVisibility {
  private explicitVisible = true;
  needsRedrawOnVisible = false;
  private observedDoc: Document | null = null;
  private observedCanvas: CanvasTarget | null = null;
  private observer: IntersectionObserver | null = null;
  private observedIntersecting: boolean | null = null;

  constructor(private readonly host: HeatmapVisibilityHost) {}

  private readonly handleDocumentChange = (): void => {
    if (this.host.disposed) return;
    if (this.observedDoc?.visibilityState === "hidden") {
      this.host.releaseRasterCache();
    } else if (
      this.needsRedrawOnVisible
      && !this.isObservedCanvasHidden()
    ) {
      this.needsRedrawOnVisible = false;
      this.host.invalidate();
    }
  };

  setVisible(visible: boolean): void {
    this.explicitVisible = visible;
    if (!visible) {
      this.host.releaseRasterCache();
    } else if (
      this.needsRedrawOnVisible
      && !this.isObservedCanvasHidden()
    ) {
      this.needsRedrawOnVisible = false;
      this.host.invalidate();
    }
  }

  track(canvas: CanvasTarget | undefined): void {
    if (this.host.disposed) return;
    const nextDoc = getCanvasOwnerDocument(canvas);
    if (nextDoc !== this.observedDoc) {
      if (this.observedDoc && typeof this.observedDoc.removeEventListener === "function") {
        this.observedDoc.removeEventListener("visibilitychange", this.handleDocumentChange);
      }
      this.observedDoc = nextDoc;
      if (nextDoc && typeof nextDoc.addEventListener === "function") {
        nextDoc.addEventListener("visibilitychange", this.handleDocumentChange);
      }
    }

    const nextCanvas = canvas ?? null;
    if (nextCanvas !== this.observedCanvas) {
      if (this.observer) {
        try {
          this.observer.disconnect();
        } catch {
          // Ignore mock observer teardown failures.
        }
        this.observer = null;
      }
      this.observedCanvas = nextCanvas;
      this.observedIntersecting = null;
      if (nextCanvas && nextDoc && !isOffscreenCanvas(nextCanvas)) {
        const ObserverCtor =
          (nextDoc as { defaultView?: { IntersectionObserver?: typeof IntersectionObserver } | null } | null)
            ?.defaultView?.IntersectionObserver
          ?? (typeof IntersectionObserver === "function" ? IntersectionObserver : undefined);
        if (typeof ObserverCtor === "function") {
          try {
            const observer = new ObserverCtor((entries) => {
              if (this.host.disposed || this.observer !== observer) return;
              const entry = entries[entries.length - 1];
              if (!entry) return;
              this.observedIntersecting = entry.isIntersecting;
              if (!entry.isIntersecting) {
                this.host.releaseRasterCache();
              } else if (
                this.needsRedrawOnVisible
                && !this.isObservedCanvasHidden()
              ) {
                this.needsRedrawOnVisible = false;
                this.host.invalidate();
              }
            });
            observer.observe(nextCanvas);
            this.observer = observer;
          } catch {
            // Non-Element mock targets are ignored when native IntersectionObserver exists.
            this.observer = null;
          }
        }
      }
    }
  }

  isObservedCanvasHidden(): boolean {
    return this.isHidden(this.observedCanvas ?? undefined);
  }

  isHidden(canvas: CanvasTarget | undefined): boolean {
    if (!this.explicitVisible) return true;
    const doc = getCanvasOwnerDocument(canvas) ?? this.observedDoc;
    if (doc?.visibilityState === "hidden") return true;
    if ((canvas as { isConnected?: boolean } | undefined)?.isConnected === false) return true;
    if (canvas && canvas === this.observedCanvas && this.observedIntersecting === false) {
      return true;
    }
    return false;
  }

  release(): void {
    if (this.observer) {
      try {
        this.observer.disconnect();
      } catch {
        // Ignore mock observer teardown failures.
      }
      this.observer = null;
    }
    this.observedCanvas = null;
    this.observedIntersecting = null;
    if (this.observedDoc && typeof this.observedDoc.removeEventListener === "function") {
      this.observedDoc.removeEventListener("visibilitychange", this.handleDocumentChange);
    }
    this.observedDoc = null;
  }
}
