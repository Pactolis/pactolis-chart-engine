// Whether the heatmap can be seen: panel, tab, detached canvas and scrolled-out canvas.
import type { CanvasTarget } from "../../core/gpu/canvasTarget.js";
import { canvasRealm } from "../../core/surface/domSurface.js";
import type { SurfaceRealm } from "../../core/surface/surfaceRealm.js";

/** What the visibility tracker needs from its overlay. */
export interface HeatmapVisibilityHost {
  readonly disposed: boolean;
  invalidate(): void;
  releaseRasterCache(): void;
}

export class HeatmapVisibility {
  private explicitVisible = true;
  needsRedrawOnVisible = false;
  private observedRealm: SurfaceRealm | null = null;
  private stopVisibilityWatch: (() => void) | null = null;
  private observedCanvas: CanvasTarget | null = null;
  private stopIntersectionWatch: (() => void) | null = null;
  private observedIntersecting: boolean | null = null;

  constructor(private readonly host: HeatmapVisibilityHost) {}

  private readonly handleDocumentChange = (): void => {
    if (this.host.disposed) return;
    if (this.observedRealm?.visibilityState === "hidden") {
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
    const nextRealm = canvasRealm(canvas);
    if (nextRealm !== this.observedRealm) {
      this.stopVisibilityWatch?.();
      this.observedRealm = nextRealm;
      this.stopVisibilityWatch = nextRealm?.onVisibilityChange(this.handleDocumentChange) ?? null;
    }

    const nextCanvas = canvas ?? null;
    if (nextCanvas !== this.observedCanvas) {
      this.stopIntersectionWatch?.();
      this.stopIntersectionWatch = null;
      this.observedCanvas = nextCanvas;
      this.observedIntersecting = null;
      if (nextCanvas && nextRealm) {
        this.stopIntersectionWatch = nextRealm.observeIntersection(nextCanvas, (intersecting) => {
          if (this.host.disposed || this.observedCanvas !== nextCanvas) return;
          this.observedIntersecting = intersecting;
          if (!intersecting) {
            this.host.releaseRasterCache();
          } else if (
            this.needsRedrawOnVisible
            && !this.isObservedCanvasHidden()
          ) {
            this.needsRedrawOnVisible = false;
            this.host.invalidate();
          }
        });
      }
    }
  }

  isObservedCanvasHidden(): boolean {
    return this.isHidden(this.observedCanvas ?? undefined);
  }

  isHidden(canvas: CanvasTarget | undefined): boolean {
    if (!this.explicitVisible) return true;
    const realm = canvasRealm(canvas) ?? this.observedRealm;
    if (realm?.visibilityState === "hidden") return true;
    if ((canvas as { isConnected?: boolean } | undefined)?.isConnected === false) return true;
    if (canvas && canvas === this.observedCanvas && this.observedIntersecting === false) {
      return true;
    }
    return false;
  }

  release(): void {
    this.stopIntersectionWatch?.();
    this.stopIntersectionWatch = null;
    this.observedCanvas = null;
    this.observedIntersecting = null;
    this.stopVisibilityWatch?.();
    this.stopVisibilityWatch = null;
    this.observedRealm = null;
  }
}
