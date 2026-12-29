/** Owns selection policy, reverse-index hit testing, per-chart hit context and selection handles. Depends on the state owner and notification boundary; it does not depend on gesture editing. State and facade call these hooks on the same instance. */
import type { View } from "../../core/engine/view.js";
import { uiColor, axisMajorLabelColor, drawingAnchorPrimaryFill, drawingAnchorOutline } from "../../core/ui/seriesPalette.js";
import { drawingIsAvailableAsOf, type Drawing, type DrawingContext, type DrawingPoint } from "../../core/drawingTypes.js";
import { isMultiVertexTool, isTextEditableTool, lastOf, screenPoint } from "./drawingPrimitives.js";
import { DRAWING_HANDLE_RADIUS_PX, TOUCH_DRAWING_HANDLE_RADIUS_PX, drawingHandles, nearestHandle, sameHandle, type DrawingHandle, type DrawingHandleTarget } from "./drawingHandles.js";
import { drawingHitTest, positionLevelHitIndex, TOUCH_DRAWING_HIT_TOLERANCE_PX, DRAWING_HIT_TOLERANCE_PX, type DrawingHitContext } from "./drawingHitTest.js";
import { DrawingState } from "./drawingState.js";

/** How much a hovered or dragged handle grows. */
const ACTIVE_HANDLE_GROWTH_PX = 2;

/** What a press at one position would act on. */
export interface DrawingPick {
  readonly drawing: Drawing;
  /** The handle under the pointer; null when the press is on the drawing's body. */
  readonly handle: DrawingHandle | null;
}

export class DrawingSelection extends DrawingState {
  /** The drawing under a resting mouse and the chart it is on; that chart shows its handles before it is selected. */
  private hover: { id: string; handle: DrawingHandleTarget | null; view: View } | null = null;

  get selected(): Drawing | null {
    return structuredClone(this.drawings.find((drawing) => drawing.id === this.selectedId) ?? null);
  }

  getSelectedIds(): string[] {
    return [...this.selectedIds];
  }

  getSelectedDrawings(): Drawing[] {
    return structuredClone(this.drawings.filter((drawing) => this.selectedIds.has(drawing.id)));
  }

  select(id: string, additive = false): Drawing | null {
    const drawing = this.drawings.find((item) => item.id === id);
    if (!drawing) return null;
    if (additive) this.toggleSelection(id);
    else this.setSelection([id], id);
    // The host asked for this selection, so it already knows it; a later pointer click must compare against it.
    this.lastNotifiedSelectionKey = this.currentSelectionKey();
    return structuredClone(drawing);
  }

  selectMany(ids: string[]): void {
    this.setSelection(ids);
    this.lastNotifiedSelectionKey = this.currentSelectionKey();
  }

  clearSelection(): void {
    if (!this.selectedId && this.selectedIds.size === 0) return;
    this.selectedId = null;
    this.selectedIds.clear();
    this.changed();
  }

  requestText(id: string): void {
    const drawing = this.drawings.find((item) => item.id === id);
    if (!drawing || !isTextEditableTool(drawing.type)) return;
    this.setSelection([id], id);
    this.onRequestText?.(id, false);
  }

  requestSettings(id: string): void {
    const drawing = this.drawings.find((item) => item.id === id);
    if (!drawing || isTextEditableTool(drawing.type)) return;
    // Always notify: the hit test before a double-click may already have selected it silently.
    this.setSelection([id], id, true);
    this.onRequestSettings?.(id);
  }

  setHitTestContext(view: View, time: DrawingContext): void {
    this.lastView = view;
    this.lastTime = time;
  }

  /** Drops the view and time mapping `view`'s chart supplied, so a disposed chart is not kept reachable here; other charts' stay. */
  releaseHitTestContext(view: View): void {
    if (this.lastView === view) { this.lastView = null; this.lastTime = null; }
    if (this.hover?.view === view) this.hover = null;
  }

  /** Selects the topmost drawing whose body is hit; with `handles`, the handles of selected drawings come first, as for a press. */
  hitTestAt(point: DrawingPoint, screen?: { x: number; y: number }, options: { handles?: boolean } = {}): Drawing | null {
    const selectable = options.handles
      ? this.pickAt(point, screen, this.touchTargets)?.drawing
      : this.bodyAt(point, screen, this.hitContext(this.touchTargets), this.currentMarket);
    if (!selectable) return null;
    if (!this.selectedIds.has(selectable.id)) this.setSelection([selectable.id], selectable.id, false);
    else this.selectedId = selectable.id;
    return structuredClone(selectable);
  }

  /** The drawing under the pointer and whether it is already selected; unlike hitTestAt it selects nothing. */
  peekAt(point: DrawingPoint, screen?: { x: number; y: number }, options: { touch?: boolean } = {}): { id: string; selected: boolean } | null {
    const found = this.pickAt(point, screen, options.touch === true)?.drawing;
    return found ? { id: found.id, selected: this.selectedIds.has(found.id) } : null;
  }

  /**
   * Tracks the mouse over one chart without selecting anything, and returns the cursor for what a press
   * there would do (null: nothing under the pointer). The view, time mapping and market come from the
   * caller, because several charts share this store.
   */
  hoverAt(screen: { x: number; y: number }, view: View, time: DrawingContext, market: string): string | null {
    const context: DrawingHitContext = { view, time, positionRisk: this.positionRiskSettings, touch: false };
    // The next press comes from this mouse, so the handles are drawn at the size it grabs.
    this.touchTargets = false;
    const pick = this.pickAt(undefined, screen, false, false, context, market);
    if (!pick) {
      this.hover = null;
      return null;
    }
    const { drawing } = pick;
    // Several selected drawings move together, so their handles edit nothing.
    const group = this.selectedIds.size > 1 && this.selectedIds.has(drawing.id);
    const handle = group ? null : pick.handle;
    if (this.hover?.id !== drawing.id || this.hover.view !== view || !sameHandle(this.hover.handle, handle)) {
      this.hover = { id: drawing.id, handle, view };
    }
    if (drawing.locked) return "pointer";
    if (handle) return handle.cursor;
    return !group && positionLevelHitIndex(drawing, undefined, screen, context) !== null ? "ns-resize" : "move";
  }

  clearHover(): void { this.hover = null; }

  /**
   * What a press acts on. The handles of the selected drawing come first, even under another drawing,
   * unless the press adds to a selection or several drawings are selected (handles edit nothing then);
   * then the topmost drawing whose body is hit, with its own handle when the pointer is on one.
   */
  protected pickAt(
    point: DrawingPoint | undefined,
    screen: { x: number; y: number } | undefined,
    touch: boolean,
    additive = false,
    context: DrawingHitContext = this.hitContext(touch),
    market = this.currentMarket,
  ): DrawingPick | null {
    const { view, time } = context;
    if (screen && view && time && !additive && this.selectedIds.size === 1 && insidePlot(view, screen)) {
      const drawing = this.drawings.find((item) => this.selectedIds.has(item.id));
      if (drawing && !drawing.locked && this.isPickable(drawing, market, time)) {
        const handle = nearestHandle(drawingHandles(drawing, view, time, touch), screen, touch);
        if (handle) return { drawing, handle };
      }
    }
    const drawing = this.bodyAt(point, screen, context, market);
    if (!drawing) return null;
    const handle = screen && view && time && !drawing.locked && insidePlot(view, screen)
      ? nearestHandle(drawingHandles(drawing, view, time, touch), screen, touch)
      : null;
    return { drawing, handle };
  }

  private bodyAt(point: DrawingPoint | undefined, screen: { x: number; y: number } | undefined, context: DrawingHitContext, market: string): Drawing | undefined {
    const queryRange = queryTimeWindow(point, screen, context);
    for (let i = this.drawings.length - 1; i >= 0; i--) {
      const drawing = this.drawings[i]!;
      if (!this.isPickable(drawing, market, context.time)) continue;
      if (queryRange !== null && isDrawingOutsideTimeWindow(drawing, queryRange[0], queryRange[1])) continue;
      if (drawingHitTest(drawing, point, screen, context)) return drawing;
    }
    return undefined;
  }

  private isPickable(drawing: Drawing, market: string, time: DrawingContext | null): boolean {
    const replayCreatedIds = time?.asOfTime !== undefined ? (time.replayCreatedIds ?? this.replayCreatedIds) : undefined;
    return drawing.visible && drawing.market === market && drawingIsAvailableAsOf(drawing, time?.asOfTime, replayCreatedIds);
  }

  protected hitContext(touch: boolean): DrawingHitContext {
    return { view: this.lastView, time: this.lastTime, positionRisk: this.positionRiskSettings, touch };
  }

  /** Render selection handles on the interaction surface, separate from annotation drawings; a hovered drawing shows its handles too. */
  renderSelection(
    ctx: CanvasRenderingContext2D,
    view: View,
    time: DrawingContext,
    market?: string
  ): void {
    const hover = this.hover?.view === view ? this.hover : null;
    if (this.selectedIds.size === 0 && !hover && !this.draft) return;
    const renderMarket = market ?? this.currentMarket;
    ctx.save();
    for (const drawing of this.drawings) {
      const hovered = hover?.id === drawing.id;
      if ((!hovered && !this.selectedIds.has(drawing.id)) || drawing.points.length < 2 || !this.isPickable(drawing, renderMarket, time)) continue;
      this.drawSelection(ctx, drawing, view, time, hovered ? hover!.handle : null);
    }
    if (this.draft && this.isPickable(this.draft, renderMarket, time)) this.drawPlacedAnchors(ctx, this.draft, view, time);
    ctx.restore();
  }

  /** Dots on the anchors already placed, so the first press shows before the pointer moves (a finger never hovers). */
  private drawPlacedAnchors(ctx: CanvasRenderingContext2D, draft: Drawing, view: View, time: DrawingContext): void {
    if (draft.type === "brush") return;
    const placed = isMultiVertexTool(draft.type) ? draft.points.length - 1 : this.draftStage ?? 1;
    ctx.fillStyle = drawingAnchorPrimaryFill;
    ctx.strokeStyle = drawingAnchorOutline;
    ctx.lineWidth = 1;
    for (const point of draft.points.slice(0, placed)) {
      const { x, y } = screenPoint(point, view, time);
      ctx.beginPath();
      ctx.arc(x, y, this.touchTargets ? TOUCH_DRAWING_HANDLE_RADIUS_PX : DRAWING_HANDLE_RADIUS_PX, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  protected setSelection(ids: string[], primary: string | null | undefined = undefined, emit = false): void {
    if (ids.length > 0) this.cancelResume();
    const validIds = new Set(this.drawings.map((drawing) => drawing.id));
    const valid = ids.filter((id) => validIds.has(id));
    this.selectedIds = new Set(valid);
    this.selectedId = primary && this.selectedIds.has(primary) ? primary : (lastOf(valid) ?? null);
    this.summaryRevision++;
    if (emit) this.changed();
  }

  protected toggleSelection(id: string): void {
    this.cancelResume();
    if (!this.drawings.some((drawing) => drawing.id === id)) return;
    if (this.selectedIds.has(id)) {
      this.selectedIds.delete(id);
      this.selectedId = this.selectedId === id ? (lastOf([...this.selectedIds]) ?? null) : this.selectedId;
    } else {
      this.selectedIds.add(id);
      this.selectedId = id;
    }
    this.summaryRevision++;
  }

  protected pruneSelection(): void {
    const validIds = new Set(this.drawings.map((drawing) => drawing.id));
    this.selectedIds = new Set([...this.selectedIds].filter((id) => validIds.has(id)));
    this.selectedId = this.selectedId && this.selectedIds.has(this.selectedId) ? this.selectedId : (lastOf([...this.selectedIds]) ?? null);
  }

  protected selectedInDrawOrder(): Drawing[] {
    return this.drawings.filter((drawing) => this.selectedIds.has(drawing.id));
  }

  protected selectionKey(): string { return `${this.selectedId ?? ""}|${[...this.selectedIds].join(",")}`; }

  private drawSelection(
    ctx: CanvasRenderingContext2D,
    drawing: Drawing,
    view: View,
    time: DrawingContext,
    hoveredHandle: DrawingHandleTarget | null,
  ): void {
    ctx.save();
    const fill = drawing.id === this.selectedId || !this.selectedIds.has(drawing.id) ? drawingAnchorPrimaryFill : uiColor.buy;
    const radius = this.touchTargets ? TOUCH_DRAWING_HANDLE_RADIUS_PX : DRAWING_HANDLE_RADIUS_PX;
    const activeHandle = this.editingDrawing === drawing ? this.editingPoint : hoveredHandle;
    // A brush stroke has no handles; its two ends still show that it is selected.
    const dots: Array<{ x: number; y: number } & Partial<DrawingHandleTarget>> = drawing.type === "brush"
      ? [drawing.points[0]!, lastOf(drawing.points)!].map((point) => screenPoint(point, view, time))
      : drawingHandles(drawing, view, time, this.touchTargets);
    for (const dot of dots) {
      const active = activeHandle !== null && dot.time === activeHandle.time && dot.price === activeHandle.price;
      ctx.fillStyle = active ? uiColor.buy : fill;
      ctx.strokeStyle = active ? drawingAnchorPrimaryFill : drawingAnchorOutline;
      ctx.lineWidth = active ? 2 : 1;
      ctx.beginPath();
      ctx.arc(dot.x, dot.y, active ? radius + ACTIVE_HANDLE_GROWTH_PX : radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (drawing.locked) {
      const a = screenPoint(drawing.points[0]!, view, time);
      ctx.fillStyle = axisMajorLabelColor;
      ctx.font = "10px ui-monospace, monospace";
      ctx.fillText("🔒", a.x + 7, a.y - 7);
    }
    ctx.restore();
  }
}

/** Handles are clipped to the price plot, so a pointer in an indicator pane below is not on one. */
function insidePlot(view: View, screen: { x: number; y: number }): boolean {
  const { left, top, width, height } = view.area;
  return screen.x >= left && screen.x <= left + width && screen.y >= top && screen.y <= top + height;
}

/** Drawing types whose rendered geometry stays strictly within the min/max time of their anchor points. */
const TIME_BOUNDED_DRAWING_TYPES: ReadonlySet<string> = new Set([
  "trend",
  "partial-price-line",
  "ellipse",
  "triangle",
  "brush",
  "fixed-range-volume-profile",
  "long-position",
  "short-position",
  "price-range",
  "date-range",
  "date-and-price-range",
  "rectangle",
]);

function queryTimeWindow(
  point: DrawingPoint | undefined,
  screen: { x: number; y: number } | undefined,
  context: DrawingHitContext,
): [number, number] | null {
  const { view, time } = context;
  if (screen && view && time) {
    // Never fall back to `point.time` when a screen hit test will use screen coordinates.
    if (typeof view.indexOfX !== "function" || typeof time.timeForIndex !== "function") {
      return null;
    }
    const baseTol = context.touch ? TOUCH_DRAWING_HIT_TOLERANCE_PX : DRAWING_HIT_TOLERANCE_PX;
    const tol = baseTol + Math.abs(view.colWidth ?? 0);
    const tA = time.timeForIndex(view.indexOfX(screen.x - tol));
    const tB = time.timeForIndex(view.indexOfX(screen.x + tol));
    if (Number.isFinite(tA) && Number.isFinite(tB)) {
      return [Math.min(tA, tB), Math.max(tA, tB)];
    }
    return null;
  }
  if (point && Number.isFinite(point.time)) {
    return [point.time - 1, point.time + 1];
  }
  return null;
}

function isDrawingOutsideTimeWindow(drawing: Drawing, minTime: number, maxTime: number): boolean {
  if (drawing.extendLeft || drawing.extendRight) return false;
  if (!TIME_BOUNDED_DRAWING_TYPES.has(drawing.type) || drawing.points.length < 2) return false;
  let tMin = Infinity;
  let tMax = -Infinity;
  for (let i = 0; i < drawing.points.length; i++) {
    const t = drawing.points[i]!.time;
    if (!Number.isFinite(t)) return false;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  return tMax < minTime || tMin > maxTime;
}
