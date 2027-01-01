// The 5x5 table of bucket amounts around the cursor and the requests that fill it.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { Crosshair } from "../../core/render/overlay.js";
import {
  activeOrderbookHeatmapThreshold,
  normalizeOrderbookHeatmapSources,
  resolveOrderbookHeatmapOpacity,
  type OrderbookHeatmapSettings,
} from "../../core/orderbookHeatmap/settings.js";
import { clipHeatmapRequestToReplay, hasOrderbookHeatmapHistoryForMarket } from "./heatmapHistoryPolicy.js";
import { type HeatmapPaletteSpec } from "../../core/orderbookHeatmap/heatmapPalette.js";
import type {
  OrderbookHeatmapBar,
  OrderbookHeatmapFetch,
  OrderbookHeatmapRequest,
  OrderbookHeatmapResponse,
} from "./heatmapContracts.js";
import {
  HEATMAP_HOVER_SPAN,
  HEATMAP_WINDOW_MAX_BARS,
  formatHeatmapValue,
  heatmapCellUsd,
  heatmapCellColor,
  heatmapIntensity,
  heatmapStepDecimalPlaces,
  heatmapSubBarEndForReplay,
  heatmapValueInUnit,
  lastHeatmapSubBar,
  liveHeatmapSubBar,
  mergeHeatmapBars,
  snapHeatmapPriceToBucket,
  type HeatmapTier,
} from "./heatmapModel.js";
import { LIVE_REFRESH_MS, type HeatmapShownRange } from "./heatmapFrame.js";

const HOVER_DEBOUNCE_MS = 120;
const HOVER_CACHE_LIMIT = 40;
interface HoverWindow {
  status: "loading" | "ready" | "error";
  bars: Map<number, OrderbookHeatmapBar>;
}

interface HoverRangeRequest {
  key: string;
  controller: AbortController;
  promise: Promise<OrderbookHeatmapResponse>;
  consumers: Set<string>;
}

/** What the hover table needs from its overlay. */
export interface HeatmapHoverHost {
  readonly disposed: boolean;
  readonly dataKey: string;
  readonly settings: OrderbookHeatmapSettings;
  readonly bars: ReadonlyMap<number, OrderbookHeatmapBar>;
  readonly shown: Readonly<HeatmapShownRange>;
  readonly fetchHeatmap: OrderbookHeatmapFetch | undefined;
  now(): number;
  getMarket(): string;
  hasHistoryMarket?(market: string): boolean;
  active(): boolean;
  isReplayActive(): boolean;
  getReplayTime?(): number | null;
  isViewportMoving(): boolean;
  paletteSpecFor(settingsPalette: unknown): HeatmapPaletteSpec;
  baseRequest(tier: HeatmapTier): Pick<OrderbookHeatmapRequest, "source" | "sources" | "resolution" | "bucketStep">;
  invalidateHover(): void;
}

export class HeatmapHover {
  private windows = new Map<string, HoverWindow>();
  private rangeRequests = new Map<string, HoverRangeRequest>();
  private consumerRanges = new Map<string, Set<string>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingKey = "";
  private pointerDragging = false;

  constructor(private readonly host: HeatmapHoverHost) {}

  draw(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    crosshair: Crosshair,
    settings: OrderbookHeatmapSettings,
    tier: HeatmapTier,
    step: number,
  ): void {
    const center = Math.floor(view.indexOfX(crosshair.x));
    if (center < 0 || center > series.length - 1) return;
    const bucket = snapHeatmapPriceToBucket(view.priceOfY(crosshair.y), step);
    if (!(bucket > 0)) return;
    const half = Math.floor(HEATMAP_HOVER_SPAN / 2);
    const columns = Array.from({ length: HEATMAP_HOVER_SPAN }, (_, offset) => center - half + offset)
      .filter((index) => index >= 0 && index <= series.length - 1);
    const rows = Array.from({ length: HEATMAP_HOVER_SPAN }, (_, offset) =>
      snapHeatmapPriceToBucket(bucket + (half - offset) * step, step));
    const windowFrom = series.timeOfIndex(columns[0]);
    const windowTo = series.timeOfIndex(columns[columns.length - 1] + 1);
    const replayActive = this.host.isReplayActive();
    const replayTime = replayActive ? (this.host.getReplayTime?.() ?? null) : null;
    const liveSlot = !replayActive && columns[columns.length - 1] === series.length - 1
      ? Math.floor(this.host.now() / LIVE_REFRESH_MS)
      : 0;
    const sourcesKey = settings.mode === "custom"
      ? normalizeOrderbookHeatmapSources(settings.customSources ?? []).join(",")
      : "";
    const hoverKey = `${this.host.dataKey}|${sourcesKey}|${windowFrom}|${windowTo}|${bucket}|${replayActive}|${replayTime ?? ""}|${liveSlot}`;
    const isHistoryMarket = this.isHistoryMarket(this.host.getMarket());
    const hover = isHistoryMarket ? this.windows.get(hoverKey) : undefined;
    if (isHistoryMarket && this.host.fetchHeatmap) {
      if (this.pointerDragging || this.host.isViewportMoving()) {
        this.cancelPending();
      } else if (!hover) {
        this.schedule(hoverKey, series, columns, rows, tier);
      }
    }

    const threshold = activeOrderbookHeatmapThreshold(settings);
    const sourceBars = isHistoryMarket ? (hover?.status === "ready" ? hover.bars : null) : this.host.bars;
    const cellTol = step * 1e-6;
    const columnBars = columns.map((index) => {
      if (!sourceBars) return undefined;
      const live = !replayActive && index === series.length - 1;
      const barStart = series.timeOfIndex(index);
      const barEnd = replayActive
        ? heatmapSubBarEndForReplay(barStart, series.timeOfIndex(index + 1), tier, replayTime)
        : series.timeOfIndex(index + 1);
      return (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        sourceBars, barStart, barEnd, tier);
    });
    const findCell = (bar: OrderbookHeatmapBar | undefined, price: number) => {
      const cells = bar?.cells;
      if (!cells || cells.length === 0) return undefined;
      if (cells.length >= 8) {
        let lo = 0;
        let hi = cells.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const diff = cells[mid][0] - price;
          if (Math.abs(diff) <= cellTol) return cells[mid];
          if (diff < 0) lo = mid + 1;
          else hi = mid - 1;
        }
        return undefined;
      }
      for (let i = 0; i < cells.length; i++) {
        if (Math.abs(cells[i][0] - price) <= cellTol) return cells[i];
      }
      return undefined;
    };
    const values = rows.map((price) => columnBars.map((bar) => {
      if (!sourceBars) return null;
      const cell = findCell(bar, price);
      return heatmapValueInUnit(cell ? heatmapCellUsd(cell) : 0, price, step, settings.unit);
    }));
    drawHoverTable(ctx, view, crosshair, {
      rows,
      values,
      centerColumn: columns.indexOf(center),
      centerRow: half,
      threshold,
      floor: this.host.shown.floor > 0 ? this.host.shown.floor : threshold,
      ceiling: this.host.shown.ceiling,
      opacity: resolveOrderbookHeatmapOpacity(settings.opacity),
      palette: this.host.paletteSpecFor(settings.palette),
      unit: settings.unit,
      failed: isHistoryMarket && hover?.status === "error",
      pricePrecision: Math.min(8, Math.max(1, heatmapStepDecimalPlaces(step))),
    });
  }

  setDragging(active: boolean): void {
    this.pointerDragging = active;
    if (active) this.cancelPending();
  }

  /** Stops a hover request that is still waiting for the pointer to rest. */
  private cancelPending(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.pendingKey = "";
  }

  /** Forgets the loaded hover windows; running requests settle without a window to fill. */
  dropWindows(): void {
    this.windows = new Map();
  }

  /** Stops everything and forgets the loaded windows. */
  reset(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pendingKey = "";
    this.abortAll();
    this.dropWindows();
  }

  abortAll(): void {
    for (const req of this.rangeRequests.values()) {
      req.controller.abort();
    }
    this.rangeRequests.clear();
    for (const [hoverKey, hover] of this.windows) {
      if (hover.status === "loading") {
        this.windows.delete(hoverKey);
      }
    }
    this.consumerRanges.clear();
  }

  private schedule(
    hoverKey: string,
    series: FootprintSeries,
    columns: number[],
    rows: number[],
    tier: HeatmapTier,
  ): void {
    const fetchHeatmap = this.host.fetchHeatmap;
    if (!fetchHeatmap || !this.isHistoryMarket(this.host.getMarket())) return;
    if (this.pendingKey === hoverKey) return;
    this.pendingKey = hoverKey;
    if (this.timer) clearTimeout(this.timer);
    const replayActive = this.host.isReplayActive();
    const replayTime = replayActive ? (this.host.getReplayTime?.() ?? null) : null;
    const ranges = hoverRanges(series, columns, tier, replayActive, replayTime, this.host.now());
    if (ranges.length === 0) {
      this.pendingKey = "";
      return;
    }
    const step = this.host.settings.bucketStep;
    const priceFrom = rows[rows.length - 1];
    const priceTo = rows[0] + step - 1;
    const base = this.host.baseRequest(tier);
    const key = this.host.dataKey;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (key !== this.host.dataKey || !this.host.active()) {
        if (this.pendingKey === hoverKey) this.pendingKey = "";
        return;
      }
      const market = this.host.getMarket();
      const rangeKeys = ranges.map(([from, to]) => `${market}|${key}|${priceFrom}|${priceTo}|${tier.name}|${from}|${to}`);
      const neededKeys = new Set(rangeKeys);

      // Drop superseded hover consumers and abort only unshared old range requests first so the new hover is prioritized.
      for (const [otherHoverKey, otherRanges] of [...this.consumerRanges]) {
        if (otherHoverKey === hoverKey) continue;
        for (const rKey of otherRanges) {
          const req = this.rangeRequests.get(rKey);
          if (!req) continue;
          req.consumers.delete(otherHoverKey);
          if (req.consumers.size === 0 && !neededKeys.has(rKey)) {
            req.controller.abort();
            this.rangeRequests.delete(rKey);
          }
        }
        this.consumerRanges.delete(otherHoverKey);
        const otherHover = this.windows.get(otherHoverKey);
        if (otherHover?.status === "loading") {
          this.windows.delete(otherHoverKey);
        }
      }

      const hover: HoverWindow = { status: "loading", bars: new Map() };
      this.remember(hoverKey, hover);
      this.consumerRanges.set(hoverKey, new Set(rangeKeys));

      const rangePromises = ranges.map(([from, to], idx) => {
        const rKey = rangeKeys[idx];
        const existing = this.rangeRequests.get(rKey);
        if (existing && !existing.controller.signal.aborted) {
          existing.consumers.add(hoverKey);
          return existing.promise;
        }
        const controller = new AbortController();
        const req: HoverRangeRequest = {
          key: rKey,
          controller,
          promise: null as unknown as Promise<OrderbookHeatmapResponse>,
          consumers: new Set([hoverKey]),
        };
        const promise = fetchHeatmap({ ...base, from, to, priceFrom, priceTo }, controller.signal)
          .finally(() => {
            if (this.rangeRequests.get(rKey) === req) {
              this.rangeRequests.delete(rKey);
            }
          });
        req.promise = promise;
        this.rangeRequests.set(rKey, req);
        return promise;
      });

      Promise.all(rangePromises)
        .then((responses) => {
          if (key !== this.host.dataKey || market !== this.host.getMarket() || this.host.disposed) return;
          if (this.windows.get(hoverKey) !== hover) return;
          for (const response of responses) mergeHeatmapBars(hover.bars, response.bars);
          hover.status = "ready";
        }, () => {
          if (key !== this.host.dataKey || market !== this.host.getMarket() || this.host.disposed) return;
          if (this.windows.get(hoverKey) !== hover) return;
          hover.status = "error";
        })
        .finally(() => {
          this.consumerRanges.delete(hoverKey);
          if (this.pendingKey === hoverKey) this.pendingKey = "";
          if (key === this.host.dataKey && market === this.host.getMarket() && !this.host.disposed && this.windows.get(hoverKey) === hover) {
            this.host.invalidateHover();
          }
        });
    }, HOVER_DEBOUNCE_MS);
  }

  private isHistoryMarket(market: string): boolean {
    return hasOrderbookHeatmapHistoryForMarket(market, this.host.hasHistoryMarket);
  }

  private remember(key: string, hover: HoverWindow): void {
    this.windows.set(key, hover);
    while (this.windows.size > HOVER_CACHE_LIMIT) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

/**
 * Tier-bar ranges for the hover columns: one request when they fit the
 * backend's unthresholded bar cap, else one per chart bar (e.g. monthly bars).
 */
function hoverRanges(
  series: FootprintSeries,
  columns: number[],
  tier: HeatmapTier,
  replayActive: boolean,
  replayTime: number | null,
  now: number,
): Array<[number, number]> {
  const from = series.timeOfIndex(columns[0]);
  const to = series.timeOfIndex(columns[columns.length - 1] + 1) - 1;
  const raw: Array<[number, number]> = (to - from) / tier.periodMs < HEATMAP_WINDOW_MAX_BARS
    ? [[from, to]]
    : columns.map((index) => [series.timeOfIndex(index), series.timeOfIndex(index + 1) - 1]);
  if (!replayActive) return raw;
  const clipped: Array<[number, number]> = [];
  for (const [rFrom, rTo] of raw) {
    const window = clipHeatmapRequestToReplay(rFrom, rTo, true, replayTime, now);
    if (window) clipped.push([window.from, window.to]);
  }
  return clipped;
}

interface HoverTable {
  rows: number[];
  values: Array<Array<number | null>>;
  centerColumn: number;
  centerRow: number;
  threshold: number;
  floor: number;
  ceiling: number;
  opacity: number;
  palette: HeatmapPaletteSpec;
  unit: "usd" | "btc";
  failed: boolean;
  pricePrecision: number;
}

const HOVER_CELL_W = 62;
const HOVER_PRICE_W = 70;
const HOVER_ROW_H = 20;
const HOVER_OFFSET = 18;

function drawHoverTable(ctx: CanvasRenderingContext2D, view: View, crosshair: Crosshair, table: HoverTable): void {
  const columns = table.values[0]?.length ?? 0;
  const tableW = columns * HOVER_CELL_W + HOVER_PRICE_W;
  const tableH = table.rows.length * HOVER_ROW_H;
  const { left, top, width, height } = view.area;
  let x = crosshair.x + HOVER_OFFSET;
  if (x + tableW > left + width) x = crosshair.x - HOVER_OFFSET - tableW;
  let y = crosshair.y + HOVER_OFFSET;
  if (y + tableH > top + height) y = crosshair.y - HOVER_OFFSET - tableH;
  x = Math.max(left, x);
  y = Math.max(top, y);

  ctx.save();
  ctx.fillStyle = "rgba(11, 16, 24, 0.95)";
  ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
  ctx.lineWidth = 1;
  if (typeof ctx.roundRect === "function" && typeof ctx.fill === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, tableW, tableH, 6);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, Math.max(0, tableW - 1), Math.max(0, tableH - 1), 5.5);
    ctx.stroke();
  } else {
    ctx.fillRect(x, y, tableW, tableH);
    ctx.strokeRect(x + 0.5, y + 0.5, tableW - 1, tableH - 1);
  }
  const priceColX = x + columns * HOVER_CELL_W;
  ctx.strokeStyle = "rgba(148, 163, 184, 0.18)";
  ctx.beginPath();
  ctx.moveTo(priceColX + 0.5, y + 1);
  ctx.lineTo(priceColX + 0.5, y + tableH - 1);
  ctx.stroke();
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  table.rows.forEach((price, row) => {
    const rowY = y + row * HOVER_ROW_H;
    table.values[row].forEach((value, column) => {
      const cellX = x + column * HOVER_CELL_W;
      if (value !== null && value > 0 && (table.threshold === 0 || value >= table.threshold)) {
        const floor = table.floor > 0 ? table.floor : table.threshold;
        ctx.fillStyle = heatmapCellColor(
          heatmapIntensity(value, floor, Math.max(table.ceiling, value)),
          1,
          table.opacity,
          table.palette,
        );
        ctx.fillRect(cellX + 1, rowY + 1, HOVER_CELL_W - 2, HOVER_ROW_H - 2);
      }
      if (row === table.centerRow && column === table.centerColumn) {
        ctx.strokeStyle = "rgba(56, 189, 248, 0.92)";
        ctx.strokeRect(cellX + 1.5, rowY + 1.5, HOVER_CELL_W - 3, HOVER_ROW_H - 3);
      }
      ctx.fillStyle = "#eef2fb";
      const text = value === null ? (table.failed ? "–" : "…") : formatHeatmapValue(value, table.unit);
      ctx.fillText(text, cellX + HOVER_CELL_W / 2, rowY + HOVER_ROW_H / 2);
    });
    ctx.fillStyle = "#94a3b8";
    ctx.fillText(price.toFixed(table.pricePrecision), priceColX + HOVER_PRICE_W / 2, rowY + HOVER_ROW_H / 2);
  });
  ctx.restore();
}
