import type { View } from "./view.js";
import type { TpoProfilePeriod } from "../settings.js";

/**
 * Horizontal zoom memory per chart view (CE #531).
 *
 * The candle-family views (candlestick, footprint, footprint profile) and the TPO view
 * share one time transform and one price transform. Only the bar spacing is kept per
 * view: switching views restores the incoming view's own spacing around a time anchor,
 * so the anchor keeps its screen X and the price axis is left alone.
 */
export type HorizontalViewMode = "candle" | "tpo";

/** Saved horizontal zoom of one view. `intervalMs` is the bar interval the spacing was saved at. */
export interface ModeHorizontalView {
  barSpacing: number;
  intervalMs?: number;
}

/** Per-view horizontal zoom saved in the panel state; a view without an entry has never been left. */
export interface ChartHorizontalViews {
  candle?: ModeHorizontalView;
  tpo?: ModeHorizontalView;
}

/** Profile counts the first TPO entry fits, the developing profile included. */
export const TPO_FIRST_ENTRY_PROFILE_COUNTS: Readonly<Record<TpoProfilePeriod, number | null>> = Object.freeze({
  daily: 5,
  weekly: 4,
  monthly: 3,
  session: 5,
  visible: null,
});

export function horizontalViewModeOf(chartType: string | undefined): HorizontalViewMode {
  return chartType === "tpo" ? "tpo" : "candle";
}

/** Profiles the first TPO entry fits for `period`; `null` keeps the candle zoom (the "visible" period). */
export function tpoFirstEntryProfileCount(period: TpoProfilePeriod | undefined): number | null {
  return period ? TPO_FIRST_ENTRY_PROFILE_COUNTS[period] ?? null : null;
}

function resolveModeView(value: unknown): ModeHorizontalView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { barSpacing, intervalMs } = value as Partial<ModeHorizontalView>;
  if (typeof barSpacing !== "number" || !Number.isFinite(barSpacing) || barSpacing <= 0) return undefined;
  return typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs > 0
    ? { barSpacing, intervalMs }
    : { barSpacing };
}

/** Validate a saved value; anything unusable is dropped, so a bad layout falls back to the first-entry rule. */
export function resolveChartHorizontalViews(value: unknown): ChartHorizontalViews | undefined {
  if (!value || typeof value !== "object") return undefined;
  const source = value as ChartHorizontalViews;
  const candle = resolveModeView(source.candle);
  const tpo = resolveModeView(source.tpo);
  if (!candle && !tpo) return undefined;
  return { ...(candle ? { candle } : {}), ...(tpo ? { tpo } : {}) };
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

/** Set the bar spacing while the time under `anchorX` keeps its screen X. */
export function applyBarSpacingAt(view: View, barSpacing: number, anchorX: number): void {
  if (!Number.isFinite(barSpacing) || barSpacing <= 0 || !Number.isFinite(anchorX)) return;
  const anchorIndex = view.indexOfX(anchorX);
  view.colWidth = clamp(barSpacing, view.minimumBarSpacing(), view.timeScaleOptions.maxBarSpacing);
  view.offsetX = anchorX - view.area.left - anchorIndex * view.colWidth;
}

export interface HorizontalAnchorInput {
  /** Pointer X when the cursor is on the plot; `null` otherwise. */
  cursorX: number | null;
  /** Whether the view follows the live edge. */
  followLatest: boolean;
}

export type HorizontalAnchorSource = "cursor" | "latest" | "center";

/**
 * The time anchor a view switch keeps in place: the cursor time when the cursor is on the
 * plot, the live right edge while following the latest bar, otherwise the visible center.
 */
export function chooseHorizontalAnchor(view: View, input: HorizontalAnchorInput): { x: number; source: HorizontalAnchorSource } {
  const left = view.area.left;
  const right = left + view.area.width;
  if (input.cursorX !== null && Number.isFinite(input.cursorX) && input.cursorX >= left && input.cursorX <= right) {
    return { x: input.cursorX, source: "cursor" };
  }
  if (input.followLatest) return { x: right, source: "latest" };
  return { x: left + view.area.width / 2, source: "center" };
}

/** Right offset of the latest bar, in bars (how far the live edge sits from the plot's right edge). */
export function latestRightOffsetBars(view: View, total: number): number {
  if (!(total > 0) || !(view.colWidth > 0)) return 0;
  return Math.max(0, (view.area.left + view.area.width - view.xOfIndex(total - 1)) / view.colWidth);
}

/** Bar spacing that fits bars `[firstIndex, total)` into the plot with `rightPadBars` empty bars on the right. */
export function recentRangeBarSpacing(view: View, firstIndex: number, total: number, rightPadBars: number): number | null {
  const bars = total - firstIndex;
  if (!(bars > 0) || !(view.area.width > 1)) return null;
  // Same divisor as View.resetTimeScale: the first bar's left edge lands on the plot's left edge.
  const divisor = bars + Math.max(0, rightPadBars) - 1;
  const spacing = divisor > 0 ? view.area.width / divisor : view.area.width;
  return Number.isFinite(spacing) && spacing > 0 ? spacing : null;
}

/** Same content gives the same key, whatever object carries it. */
export function horizontalViewsKey(views: ChartHorizontalViews | undefined): string {
  return JSON.stringify(resolveChartHorizontalViews(views) ?? {});
}

/** Per-view horizontal zoom memory of one panel; main thread and worker each own one. */
export class HorizontalViewMemory {
  private views: ChartHorizontalViews = {};

  load(views: ChartHorizontalViews | undefined): void {
    const resolved = resolveChartHorizontalViews(views);
    this.views = resolved ?? {};
  }

  snapshot(): ChartHorizontalViews {
    const out: ChartHorizontalViews = {};
    if (this.views.candle) out.candle = { ...this.views.candle };
    if (this.views.tpo) out.tpo = { ...this.views.tpo };
    return out;
  }

  has(mode: HorizontalViewMode): boolean {
    return this.views[mode] !== undefined;
  }

  save(mode: HorizontalViewMode, view: View, intervalMs: number): void {
    if (!(view.colWidth > 0)) return;
    this.views[mode] = intervalMs > 0 ? { barSpacing: view.colWidth, intervalMs } : { barSpacing: view.colWidth };
  }

  /**
   * Save the outgoing view's spacing and restore the incoming one's around `anchorX`.
   * A spacing saved at another bar interval keeps its time window. Returns false when the
   * incoming view has nothing saved; the caller then applies its first-entry rule.
   */
  switchMode(view: View, from: HorizontalViewMode, to: HorizontalViewMode, anchorX: number, intervalMs: number): boolean {
    if (from === to) return false;
    this.save(from, view, intervalMs);
    const saved = this.views[to];
    if (!saved) return false;
    const spacing = saved.intervalMs && intervalMs > 0 && saved.intervalMs !== intervalMs
      ? saved.barSpacing * (intervalMs / saved.intervalMs)
      : saved.barSpacing;
    applyBarSpacingAt(view, spacing, anchorX);
    return true;
  }
}
