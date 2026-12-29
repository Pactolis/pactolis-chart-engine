import { createScratchCanvas, getCanvasOwnerDocument, getScratch2dContext, type CanvasTarget } from "../../core/gpu/canvasTarget.js";
import { incrementPerformanceCounter } from "../../core/performanceTelemetry.js";
import { uiColor } from "../../core/ui/seriesPalette.js";
import {
  DEFAULT_BOOK_PROFILE_SETTINGS,
  type BookProfileLevel,
  type BookProfileSettings,
  type BookProfileSnapshot,
  type BookProfileUnit,
} from "./bookProfileContracts.js";

// Loaded on demand: only when a chart turns the order book profile on.

export interface BookProfileBucket {
  /** Bucket start price (bucket covers [price, price + step)). */
  price: number;
  /** Size in the display unit; the running total when the profile is cumulative. */
  value: number;
}

export interface BookProfileBuckets {
  /** Best (highest) bid bucket first. */
  bids: BookProfileBucket[];
  /** Best (lowest) ask bucket first. */
  asks: BookProfileBucket[];
}

export interface BookProfileBar {
  side: "bid" | "ask";
  price: number;
  value: number;
  /** Top edge and height in CSS px, in chart coordinates. */
  y: number;
  height: number;
  /** Bar length in CSS px, from the strip's outer edge. */
  length: number;
  label: boolean;
}

/** Fills in defaults and clamps every field to its allowed range. */
export function normalizeBookProfileSettings(partial: Partial<BookProfileSettings> | null | undefined): BookProfileSettings {
  const source = partial ?? {};
  const number = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  return {
    enabled: source.enabled === true,
    position: source.position === "toolbar" ? "toolbar" : DEFAULT_BOOK_PROFILE_SETTINGS.position,
    width: Math.round(number(source.width, DEFAULT_BOOK_PROFILE_SETTINGS.width, 24, 400)),
    opacity: number(source.opacity, DEFAULT_BOOK_PROFILE_SETTINGS.opacity, 0.05, 1),
    unit: source.unit === "base" || source.unit === "usd" ? source.unit : DEFAULT_BOOK_PROFILE_SETTINGS.unit,
    cumulative: source.cumulative === true,
    labelTopN: Math.round(number(source.labelTopN, DEFAULT_BOOK_PROFILE_SETTINGS.labelTopN, 0, 20)),
  };
}

function convertSize(size: number, price: number, from: BookProfileUnit, to: BookProfileUnit): number {
  if (from === to) return size;
  if (from === "base") return size * price;
  return price > 0 ? size / price : 0;
}

/** Start price of the bucket that holds `price`; tolerant of float noise at exact bucket edges. */
export function bookProfileBucketPrice(price: number, step: number): number {
  const index = Math.floor(price / step + 1e-9);
  return Number((index * step).toPrecision(12));
}

function groupSide(levels: readonly BookProfileLevel[], step: number, from: BookProfileUnit, to: BookProfileUnit, descending: boolean): BookProfileBucket[] {
  const sums = new Map<number, number>();
  for (const level of levels) {
    const price = level[0];
    const size = level[1];
    if (!Number.isFinite(price) || !Number.isFinite(size) || price <= 0 || size <= 0) continue;
    const index = Math.floor(price / step + 1e-9);
    sums.set(index, (sums.get(index) ?? 0) + convertSize(size, price, from, to));
  }
  const buckets = Array.from(sums, ([index, value]) => ({
    price: Number((index * step).toPrecision(12)),
    value,
  }));
  buckets.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  return buckets;
}

/**
 * Groups the snapshot's levels into buckets of `step` (the heatmap's bucket step), converts
 * sizes to the display unit and, for the cumulative mode, keeps a running total from the best
 * price outward on each side.
 */
export function groupBookLevels(
  snapshot: BookProfileSnapshot,
  step: number,
  displayUnit: BookProfileUnit,
  cumulative: boolean,
): BookProfileBuckets {
  if (!(step > 0) || !Number.isFinite(step)) return { bids: [], asks: [] };
  const sourceUnit: BookProfileUnit = snapshot.unit === "base" ? "base" : "usd";
  const bids = groupSide(snapshot.bids, step, sourceUnit, displayUnit, true);
  const asks = groupSide(snapshot.asks, step, sourceUnit, displayUnit, false);
  if (cumulative) {
    for (const side of [bids, asks]) {
      let running = 0;
      for (const bucket of side) {
        running += bucket.value;
        bucket.value = running;
      }
    }
  }
  return { bids, asks };
}

/** Price-to-y mapping and plot rectangle the profile is laid out against. */
export interface BookProfileViewport {
  area: { left: number; top: number; width: number; height: number };
  yOfPrice(price: number): number;
}

/**
 * Lays the buckets out against the price axis. Buckets outside the visible price range are
 * dropped, bar lengths are normalised to the largest visible bucket (bids and asks on one
 * scale), and the `labelTopN` largest visible buckets are marked for a label.
 */
export function layoutBookProfileBars(
  buckets: BookProfileBuckets,
  step: number,
  viewport: BookProfileViewport,
  settings: Pick<BookProfileSettings, "width" | "labelTopN">,
): BookProfileBar[] {
  const top = viewport.area.top;
  const bottom = viewport.area.top + viewport.area.height;
  const bars: BookProfileBar[] = [];
  let max = 0;
  const add = (side: "bid" | "ask", bucket: BookProfileBucket) => {
    const yLow = viewport.yOfPrice(bucket.price);
    const yHigh = viewport.yOfPrice(bucket.price + step);
    const y0 = Math.min(yLow, yHigh);
    const y1 = Math.max(yLow, yHigh);
    if (!Number.isFinite(y0) || !Number.isFinite(y1) || y1 <= top || y0 >= bottom) return;
    bars.push({ side, price: bucket.price, value: bucket.value, y: y0, height: y1 - y0, length: 0, label: false });
    if (bucket.value > max) max = bucket.value;
  };
  for (const bucket of buckets.bids) add("bid", bucket);
  for (const bucket of buckets.asks) add("ask", bucket);
  if (max <= 0) return [];
  for (const bar of bars) bar.length = (bar.value / max) * settings.width;
  if (settings.labelTopN > 0) {
    const ranked = bars.slice().sort((a, b) => b.value - a.value || a.price - b.price);
    for (let i = 0; i < Math.min(settings.labelTopN, ranked.length); i++) ranked[i].label = true;
  }
  return bars;
}

export function formatBookProfileValue(value: number, unit: BookProfileUnit): string {
  const abs = Math.abs(value);
  const prefix = unit === "usd" ? "$" : "";
  const compact = abs >= 1e9 ? `${(value / 1e9).toFixed(2)}B`
    : abs >= 1e6 ? `${(value / 1e6).toFixed(2)}M`
    : abs >= 1e3 ? `${(value / 1e3).toFixed(1)}K`
    : abs >= 10 ? value.toFixed(0)
    : value.toFixed(2);
  return `${prefix}${compact.replace(/(\.\d*?)0+(?=[KMB]?$)/, "$1").replace(/\.(?=[KMB]?$)/, "")}`;
}

/** Strip rectangle for the position setting: right edge next to the price axis, or left edge. */
export function bookProfileStrip(area: BookProfileViewport["area"], settings: Pick<BookProfileSettings, "position" | "width">): { x: number; width: number } {
  const width = Math.min(settings.width, Math.max(0, area.width));
  return settings.position === "toolbar"
    ? { x: area.left, width }
    : { x: area.left + area.width - width, width };
}

type Ctx2d = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** The chart `View` satisfies this; the optional fields only key the raster cache. */
export type BookProfileView = BookProfileViewport & {
  priceTop?: number;
  pricePerPx?: number;
  pixelRatio?: number | null;
  isLogScale?(): boolean;
};

/**
 * Draws bars and labels for one strip. Bars of each side go into one path and one fill.
 * `originX`/`originY` shift the chart coordinates into the target canvas.
 */
export function paintBookProfileBars(
  ctx: Ctx2d,
  bars: readonly BookProfileBar[],
  strip: { x: number; width: number },
  settings: Pick<BookProfileSettings, "position" | "unit">,
  originX = 0,
  originY = 0,
): void {
  const fromRight = settings.position !== "toolbar";
  const outerEdge = fromRight ? strip.x + strip.width : strip.x;
  for (const side of ["bid", "ask"] as const) {
    let any = false;
    ctx.beginPath();
    for (const bar of bars) {
      if (bar.side !== side || bar.length <= 0) continue;
      const height = bar.height >= 4 ? bar.height - 1 : Math.max(1, bar.height);
      const length = Math.min(strip.width, Math.max(1, bar.length));
      const x = fromRight ? outerEdge - length : outerEdge;
      ctx.rect(x - originX, bar.y - originY, length, height);
      any = true;
    }
    if (!any) continue;
    ctx.fillStyle = side === "bid" ? uiColor.buy : uiColor.sell;
    ctx.fill();
  }
  ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#e5e7eb";
  for (const bar of bars) {
    if (!bar.label || bar.height < 6) continue;
    const text = formatBookProfileValue(bar.value, settings.unit);
    const textWidth = text.length * 6;
    const length = Math.min(strip.width, bar.length);
    const room = strip.width - length;
    // Next to the bar's end when it fits, otherwise inside the bar near the outer edge.
    const outside = room >= textWidth + 6;
    let x: number;
    if (fromRight) {
      ctx.textAlign = "right";
      x = outside ? outerEdge - length - 3 : outerEdge - 3;
    } else {
      ctx.textAlign = "left";
      x = outside ? outerEdge + length + 3 : outerEdge + 3;
    }
    ctx.fillText(text, x - originX, bar.y + bar.height / 2 - originY);
  }
}

/**
 * Keeps the grouped buckets and a raster of the strip. Grouping runs only for a new snapshot,
 * step or unit; layout and painting run only when the price mapping, plot size or settings
 * change. Every other frame copies the raster (one drawImage). Without a scratch canvas
 * (headless tests) the cached bars are painted straight onto the target.
 */
export class BookProfileRenderer {
  private snapshot: BookProfileSnapshot | null = null;
  private snapshotRevision = 0;
  private settings: BookProfileSettings = normalizeBookProfileSettings(undefined);
  private bucketsKey = "";
  private buckets: BookProfileBuckets = { bids: [], asks: [] };
  private rasterKey = "";
  private bars: BookProfileBar[] = [];
  private raster: CanvasTarget | null = null;
  private rasterSize = { width: 0, height: 0 };
  private rasterFailed = false;

  setSnapshot(snapshot: BookProfileSnapshot | null): void {
    this.snapshot = snapshot;
    this.snapshotRevision++;
  }

  setSettings(partial: Partial<BookProfileSettings>): void {
    this.settings = normalizeBookProfileSettings(partial);
  }

  getSettings(): BookProfileSettings {
    return { ...this.settings };
  }

  isActive(): boolean {
    return this.settings.enabled && this.snapshot !== null;
  }

  /** Changes whenever what is drawn could change apart from the price mapping. */
  cacheKey(): string {
    const s = this.settings;
    return `${this.snapshotRevision}|${s.enabled ? 1 : 0}|${s.position}|${s.width}|${s.opacity}|${s.unit}|${s.cumulative ? 1 : 0}|${s.labelTopN}`;
  }

  /** Bars as last laid out; for tests and diagnostics. */
  lastBars(): readonly BookProfileBar[] {
    return this.bars;
  }

  draw(ctx: Ctx2d, view: BookProfileView, step: number): boolean {
    const snapshot = this.snapshot;
    if (!this.settings.enabled || !snapshot || !(step > 0)) return false;
    const s = this.settings;
    const bucketsKey = `${this.snapshotRevision}|${step}|${s.unit}|${s.cumulative ? 1 : 0}`;
    if (bucketsKey !== this.bucketsKey) {
      this.buckets = groupBookLevels(snapshot, step, s.unit, s.cumulative);
      this.bucketsKey = bucketsKey;
      this.rasterKey = "";
      incrementPerformanceCounter("chart.bookProfile.group");
    }
    const area = view.area;
    const v = view;
    const dpr = v.pixelRatio && v.pixelRatio > 0 ? v.pixelRatio : 1;
    const strip = bookProfileStrip(area, s);
    if (strip.width <= 0 || area.height <= 0) return false;
    const rasterKey = `${bucketsKey}|${v.priceTop}|${v.pricePerPx}|${v.isLogScale?.() ? 1 : 0}|${area.left},${area.top},${area.width},${area.height}|${dpr}|${s.position}|${s.width}|${s.labelTopN}`;
    const rebuild = rasterKey !== this.rasterKey;
    if (rebuild) {
      this.bars = layoutBookProfileBars(this.buckets, step, view, s);
      this.rasterKey = rasterKey;
      incrementPerformanceCounter("chart.bookProfile.layout");
    }
    if (this.bars.length === 0) return false;

    const raster = rebuild ? this.paintRaster(ctx, strip, area, dpr) : this.raster;
    ctx.save();
    ctx.globalAlpha = s.opacity;
    if (raster && !this.rasterFailed) {
      ctx.drawImage(raster as CanvasImageSource, 0, 0, this.rasterSize.width, this.rasterSize.height, strip.x, area.top, strip.width, area.height);
      incrementPerformanceCounter("chart.bookProfile.blit");
    } else {
      ctx.beginPath();
      ctx.rect(strip.x, area.top, strip.width, area.height);
      ctx.clip();
      paintBookProfileBars(ctx, this.bars, strip, s);
      incrementPerformanceCounter("chart.bookProfile.direct");
    }
    ctx.restore();
    return true;
  }

  private paintRaster(target: Ctx2d, strip: { x: number; width: number }, area: BookProfileViewport["area"], dpr: number): CanvasTarget | null {
    if (this.rasterFailed) return null;
    const width = Math.max(1, Math.round(strip.width * dpr));
    const height = Math.max(1, Math.round(area.height * dpr));
    if (!this.raster) {
      this.raster = createScratchCanvas(width, height, getCanvasOwnerDocument(target.canvas as CanvasTarget));
      if (!this.raster) {
        this.rasterFailed = true;
        return null;
      }
    }
    if (this.raster.width !== width) this.raster.width = width;
    if (this.raster.height !== height) this.raster.height = height;
    const ctx = getScratch2dContext(this.raster) as Ctx2d | null;
    if (!ctx) {
      this.rasterFailed = true;
      return null;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintBookProfileBars(ctx, this.bars, strip, this.settings, strip.x, area.top);
    this.rasterSize = { width, height };
    incrementPerformanceCounter("chart.bookProfile.paint");
    return this.raster;
  }

  dispose(): void {
    if (this.raster) {
      this.raster.width = 1;
      this.raster.height = 1;
    }
    this.raster = null;
    this.snapshot = null;
    this.bars = [];
  }
}
