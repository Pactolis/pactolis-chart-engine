import type { View } from "../../core/engine/view.js";
import type { FootprintBar } from "../../core/types.js";
import { drawingIsAvailableAsOf, type Drawing } from "../../core/drawingTypes.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import { settings } from "../../core/settings.js";
import { isDrawingMagnetEnabled, snapPriceToOhlc, WEAK_MAGNET_THRESHOLD_PX } from "./ChartInputController.js";
import { ChartChange } from "../../core/render/scene/chartScene.js";
import type { AnalysisContext } from "../../core/analysisContext.js";

export interface MagnetSnapTarget {
  x: number;
  y: number;
  price: number;
  time: number;
  label: string;
}

export const MAGNET_SNAP_THRESHOLD_CSS_PX = 14;
/** Maximum pixel radius Strong Magnet snaps onto existing drawing anchors so whitespace clicks never collapse onto distant anchors. */
export const STRONG_MAGNET_ANCHOR_MAX_PX = 28;

export interface ChartMagnetHost {
  readonly view: View;
  readonly pipeline: { readonly series: FootprintSeries };
  readonly state: { readonly market: string };
  readonly session?: { invalidate(changes?: ChartChange): void };
  readonly overlay?: { getActiveVolumeProfileLevels?(): { poc: number | null; vah: number | null; val: number | null } | null };
  setHookAttr?(name: string, value: string): void;
  analysisContextForChart(): AnalysisContext;
  /** Replay time while a replay runs; drawings from after it are not snap targets. */
  replayAsOfTime(): number | undefined;
}

/**
 * Manages drawing magnetic snap calculations, target resolution, and snap halo/badge rendering.
 */
export class ChartMagnetController {
  activeMagnetSnap: MagnetSnapTarget | null = null;
  private magnetPocCache = new WeakMap<
    FootprintBar,
    { cellRevision: number; priceStep: number; cellsSize: number; pocPrice: number | null }
  >();
  private magnetAnchorCache: {
    listRef: readonly Drawing[] | null;
    revision: number | null;
    market: string;
    asOfTime: number | undefined;
    replayCreatedSize: number;
    anchors: Array<{ time: number; price: number; drawingId: string }>;
  } | null = null;

  constructor(private readonly host: ChartMagnetHost) {}

  clearMagnetSnap(): void {
    if (this.activeMagnetSnap !== null) {
      this.activeMagnetSnap = null;
      this.host.setHookAttr?.("data-magnet-snap", "");
      this.host.session?.invalidate(ChartChange.Interaction);
    }
  }

  indexToTime(index: number): number | null {
    const series = this.host.pipeline.series;
    return series.length === 0 ? null : series.timeOfIndex(index);
  }

  screenToDrawingPoint(cx: number, cy: number, temporaryMagnet = false, withoutMagnet = false): { time: number; price: number } {
    const idx = this.host.view.indexOfX(cx);
    // A column covers [i, i + 1), so the whole candle writes to the bar the HUD and the time axis name.
    const barIdx = Math.floor(idx);
    const magnetEnabled = !withoutMagnet && isDrawingMagnetEnabled(settings.magnet, temporaryMagnet);
    let defaultTime: number;
    if (!magnetEnabled && this.host.analysisContextForChart().drawings?.activeTool === "brush") {
      // Brush drafts keep fractional sub-bar x; raw logical x sits on a column edge, so recenter by half a column.
      defaultTime = this.indexToTime(idx - 0.5) ?? Date.now();
    } else {
      defaultTime = this.indexToTime(barIdx) ?? Date.now();
    }
    const rawPrice = this.host.view.priceOfY(cy);

    if (!magnetEnabled) {
      this.clearMagnetSnap();
      return { time: defaultTime, price: rawPrice };
    }

    if (this.host.analysisContextForChart().drawings?.activeTool === "brush") {
      this.clearMagnetSnap();
      const forceNearest = settings.magnetMode === "strong" || temporaryMagnet;
      const snappedPrice = this.magnetSnapPrice(barIdx, cy, rawPrice, forceNearest);
      return { time: defaultTime, price: snappedPrice };
    }

    return this.resolveMagnetSnap(cx, cy, rawPrice, defaultTime, barIdx, temporaryMagnet);
  }

  private magnetSnapPrice(barIdx: number, cy: number, rawPrice: number, forceNearest: boolean): number {
    const bar = this.host.pipeline.series.at(barIdx);
    if (!bar) return rawPrice;
    return snapPriceToOhlc(
      rawPrice,
      cy,
      [bar.open, bar.high, bar.low, bar.close],
      (value) => this.host.view.yOfPrice(value),
      forceNearest,
    );
  }

  private resolveMagnetSnap(
    cx: number,
    cy: number,
    rawPrice: number,
    defaultTime: number,
    barIdx: number,
    temporaryMagnet: boolean,
  ): { time: number; price: number } {
    const forceNearest = settings.magnetMode === "strong" || temporaryMagnet;
    // Anchors and candles are painted in the middle of their column.
    const centerOf = (index: number): number => this.host.view.xOfIndex(index) + this.host.view.colWidth / 2;
    interface SnapCandidate {
      x: number;
      y: number;
      price: number;
      time: number;
      label: string;
      distancePx: number;
    }
    let best: SnapCandidate | null = null;
    const considerCandidate = (
      x: number,
      y: number,
      price: number,
      time: number,
      label: string,
      distancePx: number,
    ) => {
      if (best === null || distancePx < best.distancePx) {
        best = { x, y, price, time, label, distancePx };
      }
    };

    // 1. Drawing anchors
    const drawings = this.host.analysisContextForChart().drawings;
    if (drawings) {
      const panelMarket = this.host.state.market;
      const asOfTime = this.host.replayAsOfTime();
      const replayCreatedIds = asOfTime !== undefined
        ? (drawings as { getReplayCreatedIds?: () => ReadonlySet<string> }).getReplayCreatedIds?.()
        : undefined;
      const replayCreatedSize = replayCreatedIds?.size ?? 0;
      const currentList = drawings.listCurrentReadonly
        ? drawings.listCurrentReadonly()
        : (drawings.listCurrent?.() ?? []);
      const revision = (drawings as { getRevision?: () => number }).getRevision?.() ?? null;
      const isDragActive = drawings.isPointerDragActive?.() === true;
      const selectedSet = isDragActive ? new Set(drawings.getSelectedIds?.() ?? []) : null;

      let anchorCache = this.magnetAnchorCache;
      if (
        !anchorCache
        || anchorCache.listRef !== currentList
        || anchorCache.revision !== revision
        || anchorCache.market !== panelMarket
        || anchorCache.asOfTime !== asOfTime
        || anchorCache.replayCreatedSize !== replayCreatedSize
      ) {
        const anchors: Array<{ time: number; price: number; drawingId: string }> = [];
        for (const d of currentList) {
          if (!d.visible) continue;
          if (d.market !== panelMarket) continue;
          if (!drawingIsAvailableAsOf(d, asOfTime, replayCreatedIds)) continue;
          for (const pt of d.points) {
            if (typeof pt.price !== "number" || typeof pt.time !== "number") continue;
            anchors.push({ time: pt.time, price: pt.price, drawingId: d.id });
          }
        }
        anchors.sort((a, b) => a.time - b.time);
        anchorCache = {
          listRef: currentList,
          revision,
          market: panelMarket,
          asOfTime,
          replayCreatedSize,
          anchors,
        };
        this.magnetAnchorCache = anchorCache;
      }

      const anchors = anchorCache.anchors;
      if (anchors.length > 0) {
        if (!forceNearest) {
          const tLeft = this.indexToTime(this.host.view.indexOfX(cx - MAGNET_SNAP_THRESHOLD_CSS_PX) - 0.5);
          const tRight = this.indexToTime(this.host.view.indexOfX(cx + MAGNET_SNAP_THRESHOLD_CSS_PX) - 0.5);
          if (tLeft !== null && tRight !== null) {
            const minTime = Math.min(tLeft, tRight) - 1;
            const maxTime = Math.max(tLeft, tRight) + 1;
            const pA = this.host.view.priceOfY(cy - MAGNET_SNAP_THRESHOLD_CSS_PX);
            const pB = this.host.view.priceOfY(cy + MAGNET_SNAP_THRESHOLD_CSS_PX);
            const minPrice = Math.min(pA, pB);
            const maxPrice = Math.max(pA, pB);

            let lo = 0;
            let hi = anchors.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (anchors[mid].time < minTime) lo = mid + 1;
              else hi = mid;
            }

            for (let i = lo; i < anchors.length; i++) {
              const anchor = anchors[i];
              if (anchor.time > maxTime) break;
              if (anchor.price < minPrice || anchor.price > maxPrice) continue;
              if (selectedSet !== null && selectedSet.has(anchor.drawingId)) continue;
              const ptIdx = this.host.pipeline.series.indexOfTime(anchor.time);
              const ax = centerOf(ptIdx);
              const ay = this.host.view.yOfPrice(anchor.price);
              if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
              const dist = Math.hypot(ax - cx, ay - cy);
              if (dist <= MAGNET_SNAP_THRESHOLD_CSS_PX) {
                considerCandidate(ax, ay, anchor.price, anchor.time, "ANCHOR", dist);
              }
            }
          }
        } else {
          for (let i = 0; i < anchors.length; i++) {
            const anchor = anchors[i];
            if (selectedSet !== null && selectedSet.has(anchor.drawingId)) continue;
            const ptIdx = this.host.pipeline.series.indexOfTime(anchor.time);
            const ax = centerOf(ptIdx);
            const ay = this.host.view.yOfPrice(anchor.price);
            if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
            const dist = Math.hypot(ax - cx, ay - cy);
            if (dist <= STRONG_MAGNET_ANCHOR_MAX_PX) {
              considerCandidate(ax, ay, anchor.price, anchor.time, "ANCHOR", dist);
            }
          }
        }
      }
    }

    // 2. OHLC + POC of the bar under the pointer; a neighbor's wick would write the point to another bar
    const bar = this.host.pipeline.series.at(barIdx);
    if (bar) {
      const barX = centerOf(barIdx);
      const barTime = this.indexToTime(barIdx) ?? bar.startTime;

      const considerBarLevel = (lvlPrice: number, lvlLabel: string) => {
        const lvlY = this.host.view.yOfPrice(lvlPrice);
        const distY = Math.abs(lvlY - cy);
        if (forceNearest || distY <= WEAK_MAGNET_THRESHOLD_PX) {
          considerCandidate(barX, lvlY, lvlPrice, barTime, lvlLabel, distY);
        }
      };

      considerBarLevel(bar.open, "O");
      considerBarLevel(bar.high, "H");
      considerBarLevel(bar.low, "L");
      considerBarLevel(bar.close, "C");

      // Bar POC if footprint cells exist
      if (bar.cells && bar.cells.size > 0) {
        const step = this.host.pipeline.series.config?.priceStep ?? 0;
        const cellRevision = bar.cellRevision ?? 0;
        const cellsSize = bar.cells.size;
        const pocCache = this.magnetPocCache;
        let cachedPoc = pocCache.get(bar);
        if (
          !cachedPoc
          || cachedPoc.cellRevision !== cellRevision
          || cachedPoc.priceStep !== step
          || cachedPoc.cellsSize !== cellsSize
        ) {
          let maxVol = 0;
          let pocPrice: number | null = null;
          for (const cell of bar.cells.values()) {
            const v = cell.buyVol + cell.sellVol;
            if (v > maxVol) {
              maxVol = v;
              pocPrice = cell.priceBin + step / 2;
            }
          }
          cachedPoc = { cellRevision, priceStep: step, cellsSize, pocPrice };
          pocCache.set(bar, cachedPoc);
        }
        if (cachedPoc.pocPrice !== null) {
          considerBarLevel(cachedPoc.pocPrice, "POC");
        }
      }
    }

    // 3. Volume Profile levels (PPOC, VAH, VAL)
    const vpLevels = this.host.overlay?.getActiveVolumeProfileLevels?.() ?? null;
    if (vpLevels) {
      const profileItems: Array<{ price: number | null; label: string }> = [
        { price: vpLevels.poc, label: "PPOC" },
        { price: vpLevels.vah, label: "VAH" },
        { price: vpLevels.val, label: "VAL" },
      ];
      for (const { price: vpPrice, label: vpLabel } of profileItems) {
        if (vpPrice === null || !Number.isFinite(vpPrice)) continue;
        const vpY = this.host.view.yOfPrice(vpPrice);
        const vpDistY = Math.abs(vpY - cy);
        if (forceNearest || vpDistY <= WEAK_MAGNET_THRESHOLD_PX) {
          considerCandidate(cx, vpY, vpPrice, defaultTime, vpLabel, vpDistY);
        }
      }
    }

    const resolvedBest = best as SnapCandidate | null;
    if (resolvedBest !== null) {
      this.activeMagnetSnap = {
        x: resolvedBest.x,
        y: resolvedBest.y,
        price: resolvedBest.price,
        time: resolvedBest.time,
        label: resolvedBest.label,
      };
      this.host.setHookAttr?.("data-magnet-snap", resolvedBest.label);
      this.host.session?.invalidate(ChartChange.Interaction);
      return { time: resolvedBest.time, price: resolvedBest.price };
    }

    this.clearMagnetSnap();
    return { time: defaultTime, price: rawPrice };
  }

  drawMagnetSnapRing(
    ctx: CanvasRenderingContext2D,
    view: View,
    snap: { x: number; y: number; label: string },
  ): void {
    const { x, y, label } = snap;
    if (x < view.area.left - 20 || x > view.area.left + view.area.width + 20) return;
    if (y < view.area.top - 20 || y > view.area.top + view.area.height + 20) return;

    ctx.save();
    // Halo
    ctx.beginPath();
    ctx.arc(x, y, 7.5, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(41, 98, 255, 0.4)";
    ctx.lineWidth = 3;
    ctx.stroke();

    // Core ring
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.strokeStyle = "#2962ff";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Center dot
    ctx.beginPath();
    ctx.arc(x, y, 1.5, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();

    // Badge
    if (label) {
      ctx.font = "bold 9px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      const padX = 4;
      const metrics = ctx.measureText(label);
      const badgeW = metrics.width + padX * 2;
      const badgeH = 13;
      const bx = x + 10;
      const by = y - 6;

      ctx.fillStyle = "rgba(24, 28, 38, 0.9)";
      ctx.beginPath();
      ctx.roundRect(bx, by, badgeW, badgeH, 2.5);
      ctx.fill();
      ctx.strokeStyle = "#2962ff";
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = "#e0e6ed";
      ctx.textBaseline = "middle";
      ctx.fillText(label, bx + padX, by + badgeH / 2);
    }
    ctx.restore();
  }
}
