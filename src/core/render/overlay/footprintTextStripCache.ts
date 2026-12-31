/**
 * Per-bar footprint cell text strip cache (#546, option a).
 *
 * The Canvas2D annotation pass used to rasterise every visible footprint cell
 * label with `fillText` on every pan/zoom frame. This cache rasterises the
 * labels of one bar once into a small offscreen strip (device pixels, anchored
 * at the bar's footprint column centre) and blits it with a single `drawImage`
 * per bar on later frames.
 *
 * A strip stays valid while the bar's cell revision, the text mode key, the
 * font size and the device pixel ratio are unchanged and the visible cells stay
 * inside the strip's covered price band. Horizontal pan/zoom never rebuilds a
 * strip; vertical pan only rebuilds when the visible cells leave the covered
 * band; a changed row spacing is reused only while the worst row offset stays
 * within half a device pixel. While the spacing changes frame after frame (the
 * price axis glides or is zoomed) outdated strips are left alone and those bars
 * use the direct path (CE #851). The live bar is rebuilt whenever its cells change.
 *
 * Strip memory is bounded by a byte budget with least-recently-used eviction.
 * Strips used in the current frame are never evicted; when the budget cannot
 * fit a strip the caller draws that bar with the direct `fillText` path.
 *
 * Only linear price axes are supported; callers fall back to the direct path on
 * a logarithmic axis or a rotated/skewed transform.
 */
import type { FootprintBar, FootprintCell } from "../../types.js";
import type { FootprintCellData } from "../../settings.js";
import type { View } from "../../engine/view.js";
import { getFootprintBarKeysRevision, getSortedFootprintBarCells } from "../../model/footprint.js";
import { createScratchCanvas, getCanvasOwnerDocument, type CanvasTarget } from "../../gpu/canvasTarget.js";
import { incrementPerformanceCounter } from "../../performanceTelemetry.js";
import { CHART_RASTER_BUDGET } from "../sharedRasterBudget.js";
import {
  barCellRevision,
  getOrFormatBarCellText,
  type BarCellTextCacheEntry,
  type FormattedCellText,
} from "./footprintCellText.js";
import { canCreatePageCanvas } from "../../surface/domSurface.js";

/** Default strip memory budget (bytes, RGBA8). */
export const FOOTPRINT_TEXT_STRIP_DEFAULT_BUDGET_BYTES = 32 * 1024 * 1024;
/** Largest strip edge in device pixels; taller/wider strips use the direct path. */
export const FOOTPRINT_TEXT_STRIP_MAX_EDGE_PX = 8192;
/** Extra price band kept above and below the visible cells, as a fraction of the plot height. */
export const FOOTPRINT_TEXT_STRIP_MARGIN_FRACTION = 0.25;
/** Text gap between the column centre and the bid/ask labels (CSS px), same as the direct path. */
const SIDE_GAP_CSS = 4;
/** Largest accepted row drift when reusing a strip after a row spacing change (device px). */
const MAX_ROW_DRIFT_DEVICE_PX = 0.5;
const MAX_WIDTH_CACHE_ENTRIES = 4096;
/** Font size key resolution (1/8 CSS px). */
const FONT_KEY_QUANTUM = 8;

export const FOOTPRINT_TEXT_FONT_FAMILY = "ui-monospace, Menlo, monospace";

/** Minimal 2D context surface the strip renderer needs. */
export interface FootprintTextStripContext {
  font: string;
  fillStyle: string | CanvasGradient | CanvasPattern;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
  clearRect(x: number, y: number, w: number, h: number): void;
  setTransform?(a: number, b: number, c: number, d: number, e: number, f: number): void;
}

export interface FootprintTextStripSurface {
  width: number;
  height: number;
  getContext(kind: "2d"): unknown;
}

export type FootprintTextStripCanvasFactory = (
  width: number,
  height: number,
  target: CanvasRenderingContext2D,
) => FootprintTextStripSurface | null;

export interface FootprintTextStripCacheOptions {
  budgetBytes?: number;
  createCanvas?: FootprintTextStripCanvasFactory;
}

export interface FootprintTextStripCacheStats {
  /** Strips currently held. */
  entries: number;
  /** Bytes currently held (width × height × 4). */
  bytes: number;
  /** Highest `bytes` seen since creation or the last `resetPeak`. */
  peakBytes: number;
  budgetBytes: number;
  /** Strip (re)builds. */
  builds: number;
  /** Frames where an existing strip was blitted without rebuilding. */
  reuses: number;
  /** `drawImage` blits. */
  draws: number;
  /** `fillText` calls made while building strips. */
  stripFillText: number;
  /** `fillStyle`/`textAlign` assignments made while building strips. */
  stripStateChanges: number;
  evictions: number;
  /** Bars handed back to the direct `fillText` path (budget, size or unsupported). */
  fallbacks: number;
}

/** Per-call text parameters shared by all bars of one `drawCells` pass. */
export interface FootprintTextStripTextParams {
  cacheKey: string;
  mode: FootprintCellData;
  compact: boolean;
  step: number;
  showNotional: boolean;
  fontSize: number;
  minVisPrice: number;
  maxVisPrice: number;
}

interface StripEntry {
  key: string;
  cellRevision: number;
  /** `bar.cells.size` at build time; a cheap extra guard next to the revision. */
  cellsSize: number;
  keysRevision: number | undefined;
  surface: FootprintTextStripSurface;
  widthPx: number;
  heightPx: number;
  bytes: number;
  /** Lowest/highest covered cell bins. */
  loBin: number;
  hiBin: number;
  /** Top edge price of the strip's first row; local y origin (+ pad). */
  topPrice: number;
  pricePerPx: number;
  dpr: number;
  padPx: number;
  centerPx: number;
  frame: number;
}

interface PendingBlit {
  surface: FootprintTextStripSurface;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
}

interface DeviceTransform {
  a: number;
  e: number;
  f: number;
}

function defaultCanvasFactory(
  width: number,
  height: number,
  target: CanvasRenderingContext2D,
): FootprintTextStripSurface | null {
  const doc = getCanvasOwnerDocument(target.canvas as CanvasTarget | undefined);
  return createScratchCanvas(width, height, doc);
}

/** True when this runtime can create strip canvases by default. */
export function footprintTextStripCanvasAvailable(): boolean {
  return canCreatePageCanvas();
}

export function footprintTextFont(fontSize: number): string {
  return `${fontSize}px ${FOOTPRINT_TEXT_FONT_FAMILY}`;
}

export class FootprintTextStripCache {
  private readonly entries = new Map<FootprintBar, StripEntry>();
  private readonly createCanvas: FootprintTextStripCanvasFactory;
  private readonly widthCache = new Map<string, number>();
  private measureSurface: FootprintTextStripSurface | null = null;
  private budget: number;
  private bytes = 0;
  private peak = 0;
  private frame = 0;
  /** Last frame that was checked for a moving row spacing, and its spacing. */
  private spacingFrame = 0;
  private spacing = Number.NaN;
  /** Last frame in which a new row spacing made a strip useless. */
  private outdatedFrame = Number.NEGATIVE_INFINITY;
  /** The spacing outdated strips in the frame before and changed again: a strip built now is lost in the next. */
  private spacingMoving = false;
  private pending: PendingBlit[] = [];
  private tx: DeviceTransform | null = null;
  private readonly counters = {
    builds: 0,
    reuses: 0,
    draws: 0,
    stripFillText: 0,
    stripStateChanges: 0,
    evictions: 0,
    fallbacks: 0,
  };

  constructor(options: FootprintTextStripCacheOptions = {}) {
    this.budget = sanitizeBudget(options.budgetBytes);
    this.createCanvas = options.createCanvas ?? defaultCanvasFactory;
  }

  /** Starts a new annotation frame; strips touched in earlier frames become evictable. */
  beginFrame(): void {
    this.frame++;
  }

  setBudgetBytes(budgetBytes: number): void {
    this.budget = sanitizeBudget(budgetBytes);
    this.evictUntil(0, true);
  }

  stats(): FootprintTextStripCacheStats {
    return {
      entries: this.entries.size,
      bytes: this.bytes,
      peakBytes: this.peak,
      budgetBytes: this.budget,
      ...this.counters,
    };
  }

  resetPeak(): void {
    this.peak = this.bytes;
  }

  clear(): void {
    for (const entry of this.entries.values()) releaseSurface(entry.surface);
    this.entries.clear();
    this.bytes = 0;
    CHART_RASTER_BUDGET.report(this, 0);
    this.pending = [];
    this.widthCache.clear();
    if (this.measureSurface) releaseSurface(this.measureSurface);
    this.measureSurface = null;
  }

  /**
   * Prepares one `drawCells` pass. Returns false when the strip path cannot be
   * used for this context/view (log axis, rotated transform, no drawImage).
   */
  begin(ctx: CanvasRenderingContext2D, view: View): boolean {
    this.pending = [];
    this.tx = null;
    this.noteRowSpacing(view.pricePerPx);
    if (view.isLogScale()) return false;
    if (typeof ctx.drawImage !== "function") return false;
    const raw = typeof ctx.getTransform === "function" ? ctx.getTransform() : null;
    if (raw) {
      if (
        !Number.isFinite(raw.a) || !Number.isFinite(raw.d)
        || !Number.isFinite(raw.e) || !Number.isFinite(raw.f)
        || raw.b !== 0 || raw.c !== 0 || raw.a <= 0 || raw.a !== raw.d
      ) {
        return false;
      }
      this.tx = { a: raw.a, e: raw.e, f: raw.f };
    } else {
      const dpr = view.pixelRatio !== null && view.pixelRatio !== undefined && view.pixelRatio > 0 ? view.pixelRatio : 1;
      this.tx = { a: dpr, e: 0, f: 0 };
    }
    return true;
  }

  private noteRowSpacing(pricePerPx: number): void {
    if (this.spacingFrame === this.frame) return;
    this.spacingMoving = pricePerPx !== this.spacing && this.outdatedFrame === this.frame - 1;
    this.spacingFrame = this.frame;
    this.spacing = pricePerPx;
  }

  /**
   * Queues the strip blit for one bar. Returns false when the caller must draw
   * this bar with the direct path.
   */
  drawBar(
    ctx: CanvasRenderingContext2D,
    view: View,
    bar: FootprintBar,
    barCache: BarCellTextCacheEntry | null,
    centerX: number,
    p: FootprintTextStripTextParams,
  ): boolean {
    const tx = this.tx;
    if (tx === null || !(p.fontSize > 0)) {
      return this.fallback();
    }
    const cells = getSortedFootprintBarCells(bar);
    const step = p.step;
    const top = view.area.top;
    const bottom = view.area.top + view.area.height;
    // Same visibility rule as the direct path: price band and row centre inside the plot.
    const belowBottom = (cell: FootprintCell): boolean =>
      cell.priceBin + step < p.minVisPrice || view.yOfPrice(cell.priceBin + step / 2) > bottom;
    const aboveTop = (cell: FootprintCell): boolean =>
      cell.priceBin > p.maxVisPrice || view.yOfPrice(cell.priceBin + step / 2) < top;
    const lo = lowerBound(cells, (cell) => !belowBottom(cell));
    const hi = lowerBound(cells, aboveTop, lo);
    if (lo >= hi) return true;
    if (!Number.isFinite(view.yOfPrice(cells[lo].priceBin)) || !Number.isFinite(centerX)) {
      return this.fallback();
    }

    const dpr = tx.a;
    const pricePerPx = view.pricePerPx;
    // Font size follows the row height (min(12, cellH - 2)); quantise the key so
    // sub-pixel auto-scale drift does not rebuild every frame (glyph size
    // difference stays under 1/16 CSS px).
    const key = `${p.cacheKey}|${Math.round(p.fontSize * FONT_KEY_QUANTUM) / FONT_KEY_QUANTUM}|${dpr}`;
    const keysRevision = getFootprintBarKeysRevision(bar);
    const visLoBin = cells[lo].priceBin;
    const visHiBin = cells[hi - 1].priceBin;

    let entry = this.entries.get(bar);
    if (
      entry !== undefined
      && entry.key === key
      && entry.cellRevision === barCellRevision(bar)
      && entry.cellsSize === bar.cells.size
      && entry.keysRevision === keysRevision
      && entry.loBin <= visLoBin
      && entry.hiBin >= visHiBin
      && rowDriftPx(entry, pricePerPx, visLoBin, visHiBin) <= MAX_ROW_DRIFT_DEVICE_PX
    ) {
      this.counters.reuses++;
      this.touch(bar, entry);
    } else {
      if (entry !== undefined && entry.pricePerPx !== pricePerPx) this.outdatedFrame = this.frame;
      if (this.spacingMoving) return this.fallback();
      const built = this.build(ctx, view, bar, barCache, cells, lo, hi, key, keysRevision, dpr, p);
      if (built === null) return this.fallback();
      entry = built;
    }

    // Anchor at the middle visible row so a reused spacing drifts symmetrically.
    const midBin = cells[(lo + hi - 1) >> 1].priceBin;
    const midPrice = midBin + step / 2;
    const screenMidY = view.yOfPrice(midPrice) * dpr + tx.f;
    const localMidY = entry.padPx + ((entry.topPrice - midPrice) / entry.pricePerPx) * dpr;
    const offsetY = Math.round(screenMidY - localMidY);
    const dx = Math.round(centerX * dpr + tx.e) - entry.centerPx;

    // Source rows: band of the visible cells only, so rows whose centre lies
    // outside the plot are not shown (direct path parity).
    const rowTop = (bin: number) => entry!.padPx + ((entry!.topPrice - (bin + step)) / entry!.pricePerPx) * dpr;
    const rowBottom = (bin: number) => entry!.padPx + ((entry!.topPrice - bin) / entry!.pricePerPx) * dpr;
    const sy = clamp(Math.floor(rowTop(visHiBin)), 0, entry.heightPx);
    const syEnd = clamp(Math.ceil(rowBottom(visLoBin)), 0, entry.heightPx);
    if (syEnd <= sy) return true;
    this.pending.push({
      surface: entry.surface,
      sx: 0,
      sy,
      sw: entry.widthPx,
      sh: syEnd - sy,
      dx,
      dy: offsetY + sy,
    });
    return true;
  }

  /** Blits all queued strips in device space with one save/restore. */
  flush(ctx: CanvasRenderingContext2D): number {
    const pending = this.pending;
    this.pending = [];
    if (pending.length === 0) return 0;
    ctx.save();
    try {
      ctx.setTransform?.(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = false;
      for (const blit of pending) {
        ctx.drawImage(
          blit.surface as CanvasImageSource,
          blit.sx,
          blit.sy,
          blit.sw,
          blit.sh,
          blit.dx,
          blit.dy,
          blit.sw,
          blit.sh,
        );
      }
    } finally {
      ctx.restore();
    }
    this.counters.draws += pending.length;
    incrementPerformanceCounter("chart.annotation.footprint-text.strip.draw", pending.length);
    return pending.length;
  }

  private fallback(): false {
    this.counters.fallbacks++;
    incrementPerformanceCounter("chart.annotation.footprint-text.strip.fallback");
    return false;
  }

  private touch(bar: FootprintBar, entry: StripEntry): void {
    entry.frame = this.frame;
    this.entries.delete(bar);
    this.entries.set(bar, entry);
  }

  private build(
    target: CanvasRenderingContext2D,
    view: View,
    bar: FootprintBar,
    barCache: BarCellTextCacheEntry | null,
    cells: readonly FootprintCell[],
    lo: number,
    hi: number,
    key: string,
    keysRevision: number | undefined,
    dpr: number,
    p: FootprintTextStripTextParams,
  ): StripEntry | null {
    const step = p.step;
    const pricePerPx = view.pricePerPx;
    if (!(pricePerPx > 0)) return null;
    const margin = view.area.height * pricePerPx * FOOTPRINT_TEXT_STRIP_MARGIN_FRACTION;
    const coverLoPrice = cells[lo].priceBin - margin;
    const coverHiPrice = cells[hi - 1].priceBin + margin;
    const cLo = lowerBound(cells, (cell) => cell.priceBin >= coverLoPrice, 0, lo);
    const cHi = lowerBound(cells, (cell) => cell.priceBin > coverHiPrice, hi);
    const loBin = cells[cLo].priceBin;
    const hiBin = cells[cHi - 1].priceBin;
    const topPrice = hiBin + step;

    const fontPx = p.fontSize * dpr;
    const font = footprintTextFont(fontPx);
    const gapPx = SIDE_GAP_CSS * dpr;
    const formatted: FormattedCellText[] = [];
    let leftExtent = 0;
    let rightExtent = 0;
    for (let i = cLo; i < cHi; i++) {
      const entry = getOrFormatBarCellText(barCache, cells[i], p.mode, p.compact, step, p.showNotional);
      formatted.push(entry);
      if (entry.centerText !== undefined) {
        const half = this.measure(target, font, entry.centerText) / 2;
        if (half > leftExtent) leftExtent = half;
        if (half > rightExtent) rightExtent = half;
      } else {
        const lw = gapPx + this.measure(target, font, entry.leftText ?? "");
        const rw = gapPx + this.measure(target, font, entry.rightText ?? "");
        if (lw > leftExtent) leftExtent = lw;
        if (rw > rightExtent) rightExtent = rw;
      }
    }
    const padPx = Math.max(2, Math.ceil(2 * dpr));
    const centerPx = padPx + Math.ceil(leftExtent);
    const widthPx = centerPx + Math.ceil(rightExtent) + padPx;
    const heightPx = Math.ceil(2 * padPx + ((topPrice - loBin) / pricePerPx) * dpr);
    if (
      !(widthPx > 0) || !(heightPx > 0)
      || widthPx > FOOTPRINT_TEXT_STRIP_MAX_EDGE_PX || heightPx > FOOTPRINT_TEXT_STRIP_MAX_EDGE_PX
    ) {
      return null;
    }
    const bytes = widthPx * heightPx * 4;

    const previous = this.entries.get(bar);
    if (previous !== undefined) {
      this.entries.delete(bar);
      this.bytes -= previous.bytes;
    }
    if (!this.evictUntil(bytes, false)) {
      if (previous !== undefined) releaseSurface(previous.surface);
      return null;
    }
    let surface = previous?.surface ?? null;
    if (surface !== null) {
      surface.width = widthPx;
      surface.height = heightPx;
    } else {
      surface = this.createCanvas(widthPx, heightPx, target);
    }
    const sctx = (surface?.getContext("2d") ?? null) as FootprintTextStripContext | null;
    if (surface === null || sctx === null) {
      if (surface !== null) releaseSurface(surface);
      return null;
    }

    sctx.setTransform?.(1, 0, 0, 1, 0, 0);
    sctx.clearRect(0, 0, widthPx, heightPx);
    sctx.font = font;
    sctx.textBaseline = "middle";

    // Group draws by colour and alignment to cut canvas state changes.
    const groups = new Map<string, { color: string; align: CanvasTextAlign; ops: Array<[string, number, number]> }>();
    const push = (color: string, align: CanvasTextAlign, text: string, x: number, y: number) => {
      const gk = `${color}|${align}`;
      let group = groups.get(gk);
      if (group === undefined) {
        group = { color, align, ops: [] };
        groups.set(gk, group);
      }
      group.ops.push([text, x, y]);
    };
    for (let i = cLo; i < cHi; i++) {
      const entry = formatted[i - cLo];
      const y = padPx + ((topPrice - (cells[i].priceBin + step / 2)) / pricePerPx) * dpr;
      if (entry.centerText !== undefined) {
        push(entry.centerColor!, "center", entry.centerText, centerPx, y);
      } else {
        push(entry.leftColor!, "right", entry.leftText!, centerPx - gapPx, y);
        push(entry.rightColor!, "left", entry.rightText!, centerPx + gapPx, y);
      }
    }
    let fills = 0;
    let stateChanges = 0;
    let lastAlign: CanvasTextAlign | null = null;
    for (const group of groups.values()) {
      sctx.fillStyle = group.color;
      stateChanges++;
      if (group.align !== lastAlign) {
        sctx.textAlign = group.align;
        lastAlign = group.align;
        stateChanges++;
      }
      for (const [text, x, y] of group.ops) {
        sctx.fillText(text, x, y);
        fills++;
      }
    }

    const entry: StripEntry = {
      key,
      cellRevision: barCellRevision(bar),
      cellsSize: bar.cells.size,
      keysRevision,
      surface,
      widthPx,
      heightPx,
      bytes,
      loBin,
      hiBin,
      topPrice,
      pricePerPx,
      dpr,
      padPx,
      centerPx,
      frame: this.frame,
    };
    this.entries.set(bar, entry);
    this.bytes += bytes;
    CHART_RASTER_BUDGET.report(this, this.bytes);
    if (this.bytes > this.peak) this.peak = this.bytes;
    this.counters.builds++;
    this.counters.stripFillText += fills;
    this.counters.stripStateChanges += stateChanges;
    incrementPerformanceCounter("chart.annotation.footprint-text.strip.build");
    incrementPerformanceCounter("chart.annotation.footprint-text.strip.fillText", fills);
    return entry;
  }

  /**
   * Evicts least-recently-used strips until `incoming` more bytes fit the
   * budget. Strips used in the current frame are kept unless `force`.
   */
  private evictUntil(incoming: number, force: boolean): boolean {
    const budget = CHART_RASTER_BUDGET.allowance(this, this.budget);
    if (incoming > budget) return false;
    for (const [bar, entry] of this.entries) {
      if (this.bytes + incoming <= budget) break;
      if (!force && entry.frame === this.frame) continue;
      this.entries.delete(bar);
      this.bytes -= entry.bytes;
      releaseSurface(entry.surface);
      this.counters.evictions++;
      incrementPerformanceCounter("chart.annotation.footprint-text.strip.evict");
    }
    CHART_RASTER_BUDGET.report(this, this.bytes);
    return this.bytes + incoming <= budget;
  }

  private measure(target: CanvasRenderingContext2D, font: string, text: string): number {
    const cacheKey = `${font}|${text}`;
    const cached = this.widthCache.get(cacheKey);
    if (cached !== undefined) {
      this.widthCache.delete(cacheKey);
      this.widthCache.set(cacheKey, cached);
      return cached;
    }
    if (this.measureSurface === null) this.measureSurface = this.createCanvas(1, 1, target);
    const mctx = (this.measureSurface?.getContext("2d") ?? null) as FootprintTextStripContext | null;
    let width: number;
    if (mctx !== null) {
      mctx.font = font;
      width = mctx.measureText(text).width;
    } else {
      // Monospace advance estimate when no measuring context exists.
      width = text.length * Number.parseFloat(font) * 0.62;
    }
    if (!Number.isFinite(width) || width < 0) width = 0;
    if (this.widthCache.size >= MAX_WIDTH_CACHE_ENTRIES) {
      const oldestKey = this.widthCache.keys().next().value;
      if (oldestKey !== undefined) this.widthCache.delete(oldestKey);
    }
    this.widthCache.set(cacheKey, width);
    return width;
  }
}

/** Largest row offset (device px) when reusing `entry` at `pricePerPx` across the visible bins. */
function rowDriftPx(entry: StripEntry, pricePerPx: number, visLoBin: number, visHiBin: number): number {
  if (pricePerPx === entry.pricePerPx) return 0;
  if (!(pricePerPx > 0)) return Number.POSITIVE_INFINITY;
  const spanPrice = visHiBin - visLoBin;
  // Conservative: the anchor row sits inside the span, so no row drifts more than the full span.
  return Math.abs(spanPrice * entry.dpr * (1 / pricePerPx - 1 / entry.pricePerPx));
}

/** First index in `[from, to)` where `pred` holds; `pred` must be monotone false→true. */
function lowerBound<T>(items: readonly T[], pred: (item: T) => boolean, from = 0, to = items.length): number {
  let lo = from;
  let hi = to;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(items[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function sanitizeBudget(budgetBytes: number | undefined): number {
  if (budgetBytes === undefined) return FOOTPRINT_TEXT_STRIP_DEFAULT_BUDGET_BYTES;
  return Number.isFinite(budgetBytes) && budgetBytes >= 0 ? Math.floor(budgetBytes) : FOOTPRINT_TEXT_STRIP_DEFAULT_BUDGET_BYTES;
}

function releaseSurface(surface: FootprintTextStripSurface): void {
  surface.width = 0;
  surface.height = 0;
}
