import type { FootprintSeries } from "../../core/model/footprint.js";
import type { BookProfileSettings, BookProfileSnapshot } from "./bookProfileContracts.js";

type BookProfileModule = typeof import("./bookProfile.js");
type Renderer = InstanceType<BookProfileModule["BookProfileRenderer"]>;
type DrawContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type DrawView = Parameters<Renderer["draw"]>[1];

/**
 * Bucket step for grouping book levels: the heatmap's resolved step when it has one, then a
 * fixed step from the heatmap settings, then the series price step.
 */
export function resolveBookProfileStep(heatmapStep: number, settingsStep: number | undefined, series: FootprintSeries): number {
  if (Number.isFinite(heatmapStep) && heatmapStep > 0) return heatmapStep;
  if (settingsStep !== undefined && Number.isFinite(settingsStep) && settingsStep > 0) return settingsStep;
  const priceStep = series.config.priceStep;
  return Number.isFinite(priceStep) && priceStep > 0 ? priceStep : 0;
}

export interface BookProfileControllerOptions {
  /** Redraw the annotation surface. */
  invalidate(): void;
  /** Bucket step used to group levels: the heatmap's step, or the price step when none. */
  resolveStep(series: FootprintSeries): number;
  /** Test seam; defaults to a dynamic import of `bookProfile.js`. */
  load?(): Promise<BookProfileModule>;
}

/**
 * Order book profile state for one chart, used by `ChartRuntime` and by the worker runtime
 * alike so both draw from the same code. The renderer module loads only once the profile is
 * enabled; while it is off, snapshots are kept but cause no redraw.
 */
export class BookProfileController {
  private snapshot: BookProfileSnapshot | null = null;
  private settings: Partial<BookProfileSettings> = {};
  private renderer: Renderer | null = null;
  private loading: Promise<void> | null = null;
  private disposed = false;
  private lastStep = 0;

  constructor(private readonly options: BookProfileControllerOptions) {}

  setSnapshot(snapshot: BookProfileSnapshot | null): void {
    if (this.disposed) return;
    const next = snapshot ?? null;
    if (next === this.snapshot) return;
    this.snapshot = next;
    this.renderer?.setSnapshot(this.snapshot);
    if (this.settings.enabled === true) {
      this.ensureLoaded();
      this.options.invalidate();
    }
  }

  setSettings(partial: Partial<BookProfileSettings>): void {
    if (this.disposed) return;
    let changed = false;
    for (const key of Object.keys(partial) as (keyof BookProfileSettings)[]) {
      if (partial[key] !== this.settings[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    const wasEnabled = this.settings.enabled === true;
    this.settings = { ...this.settings, ...partial };
    this.renderer?.setSettings(this.settings);
    if (this.settings.enabled === true) this.ensureLoaded();
    if (wasEnabled || this.settings.enabled === true) this.options.invalidate();
  }

  /** Settings as last set by the host (unset fields take the defaults when drawn). */
  getSettings(): Partial<BookProfileSettings> {
    return { ...this.settings };
  }

  isActive(): boolean {
    return this.renderer?.isActive() ?? false;
  }

  cacheKey(): string {
    const key = this.renderer?.cacheKey();
    return key === undefined ? "" : `${key}|${this.lastStep}`;
  }

  draw(ctx: DrawContext, view: DrawView, series: FootprintSeries): void {
    const renderer = this.renderer;
    if (!renderer?.isActive()) return;
    this.lastStep = this.options.resolveStep(series);
    renderer.draw(ctx, view, this.lastStep);
  }

  /** Resolves once the renderer module is loaded (immediately when it is not needed). */
  whenReady(): Promise<void> {
    return this.loading ?? Promise.resolve();
  }

  dispose(): void {
    this.disposed = true;
    this.renderer?.dispose();
    this.renderer = null;
    this.snapshot = null;
  }

  private ensureLoaded(): void {
    if (this.renderer || this.loading) return;
    const load = this.options.load ?? (() => import("./bookProfile.js"));
    this.loading = load().then((module) => {
      if (this.disposed) return;
      const renderer = new module.BookProfileRenderer();
      renderer.setSettings(this.settings);
      renderer.setSnapshot(this.snapshot);
      this.renderer = renderer;
      this.options.invalidate();
    }, () => {
      // A failed chunk load leaves the profile off; the next enable or snapshot tries again.
      this.loading = null;
    });
  }
}
