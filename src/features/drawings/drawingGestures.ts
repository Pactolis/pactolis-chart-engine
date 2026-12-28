/** Owns draft placement and pointer editing, including one-history-step gesture commits. Depends on selection/hit testing and the shared state/notification base; no dependency points back to DrawingManager. The facade delegates through inheritance to preserve method and field identity without a second mutable graph. */
import { getDrawingTool } from "./toolRegistry.js";
import type { Drawing, DrawingContext, DrawingPoint, DrawingType } from "../../core/drawingTypes.js";
import { applyStylePreset, constrainDraftPoint, constrainPointEdit, defaultBarsPatternPoint, defaultFibonacciExtensionPoint, defaultParallelChannelPoint, defaultPitchforkPoint, distance, isExtendedDrawingTool, isMultiVertexTool, isPatternTool, isPositionTool, isResumableDrawing, isSinglePointTool, isTextEditableTool, isThreePointTool, isWyckoffTool, isZoneTool, lastOf, nextWyckoffLabel, normalizeDrawingPointsInPlace, normalizeDrawingStyleInPlace, pointDistance, screenPoint, simplifyBrushPoints, vertexLimits, wyckoffLabelChoices } from "./drawingPrimitives.js";
import { extendedDrawingTools, loadExtendedDrawingTools } from "./extendedDrawingToolsLoader.js";
import { boxPointsAfterEdit, type DrawingHandleTarget } from "./drawingHandles.js";
import { positionLevelHitIndex } from "./drawingHitTest.js";
import { DrawingSelection } from "./drawingSelection.js";
import type { DrawingMove } from "./drawingState.js";

/** Screen distance under which a click on the last placed vertex finishes a multi-vertex draft (a double-click does this). */
const MULTI_VERTEX_FINISH_PX = 6;

function pointsEqual(a: readonly DrawingPoint[], b: readonly DrawingPoint[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.time !== b[i]!.time || a[i]!.price !== b[i]!.price) return false;
  }
  return true;
}

/** Moves a time by whole bars, keeping its place inside the bar, so a drawing keeps its width where bars are unevenly spaced. */
function shiftTimeByBars(time: number, bars: number, context: DrawingContext): number {
  if (bars === 0) return time;
  const position = context.indexForTime(time);
  const index = Math.floor(position);
  const start = context.timeForIndex(index + bars);
  if (position === index) return start;
  return Math.round(start + (position - index) * (context.timeForIndex(index + bars + 1) - start));
}

/** What the placement hint of the active draft shows. */
export interface DrawingPlacementStatus {
  state: "placing";
  /** Anchors still needed before the drawing can be finished; at least 1, the one that follows the pointer. */
  remainingAnchors: number;
  requiredAnchors: number;
  /** Pattern tools only: how many points are placed. */
  placedAnchors?: number;
  /** Pattern tools only: label of the point that follows the pointer; null when it has none, or until the pattern module has loaded. */
  nextLabel?: string | null;
  /** Wyckoff tools only: the events `setDraftLabel` takes for that point. */
  labelChoices?: readonly string[];
  /** Pattern tools only: the draft continues a finished drawing, so cancelling brings that drawing back. */
  resumed?: boolean;
}

/** Third anchor a three-anchor tool shows while its second anchor is being placed. */
function seedThirdPoint(draft: Drawing): void {
  const [a, b] = draft.points;
  if (!a || !b) return;
  if (draft.type === "parallel-channel" || draft.type === "regression-channel" || draft.type === "fibonacci-channel") draft.points[2] = defaultParallelChannelPoint(a, b);
  if (draft.type === "pitchfork") draft.points[2] = defaultPitchforkPoint(a, b);
  if (draft.type === "fibonacci-extension") draft.points[2] = defaultFibonacciExtensionPoint(a, b);
  if (draft.type === "bars-pattern") draft.points[2] = defaultBarsPatternPoint(a, b);
  if (draft.type === "trend-fib-time") draft.points[2] = { time: b.time + (b.time - a.time), price: a.price };
}

export class DrawingGestures extends DrawingSelection {
  /** Event the first point of the active Wyckoff tool will get. */
  private firstLabel: string | null = null;

  setTool(tool: DrawingType | null): void {
    if (this.draft && tool !== this.tool) this.cancelDraft();
    if (tool === null) this.cancelDraft();
    if (tool !== null && isExtendedDrawingTool(tool)) this.loadToolModule();
    this.tool = tool;
    this.firstLabel = tool === null ? null : nextWyckoffLabel(tool, []);
    this.onToolChange?.(this.tool);
  }

  private loadToolModule(): void {
    if (extendedDrawingTools()) return;
    // A pattern draft gets its next label from the module, so the host asks for the status again.
    void loadExtendedDrawingTools().then(() => { if (this.draft && isPatternTool(this.draft.type)) this.onToolChange?.(this.tool); }, () => undefined);
  }

  hasDraft(): boolean { return this.draft !== null; }

  getPlacementStatus(): DrawingPlacementStatus | null {
    if (!this.draft && isWyckoffTool(this.tool)) {
      // The first event can be skipped too, so the hint is there before the first click.
      const { min } = vertexLimits(this.tool)!;
      return { state: "placing", remainingAnchors: min, requiredAnchors: min, placedAnchors: 0, nextLabel: this.firstLabel, labelChoices: wyckoffLabelChoices(this.tool, []), resumed: false };
    }
    if (!this.draft && (this.tool === "harmonic-xabcd" || this.tool === "elliott-impulse")) {
      const { min } = vertexLimits(this.tool)!;
      const initialLabel = this.tool === "elliott-impulse"
        ? "0"
        : (extendedDrawingTools()?.patternPointLabel({ type: this.tool }, 0) ?? "X");
      return { state: "placing", remainingAnchors: min, requiredAnchors: min, placedAnchors: 0, nextLabel: initialLabel, resumed: false };
    }
    if (!this.draft || this.draft.type === "brush") return null;
    const limits = vertexLimits(this.draft.type);
    if (limits) {
      // The last point of a multi-vertex draft follows the pointer; the others are placed.
      const placed = this.draft.points.length - 1;
      const status: DrawingPlacementStatus = { state: "placing", remainingAnchors: Math.max(1, limits.min - placed), requiredAnchors: limits.min };
      if (!isPatternTool(this.draft.type)) return status;
      return {
        ...status,
        placedAnchors: placed,
        nextLabel: extendedDrawingTools()?.patternPointLabel(this.draft, placed) ?? null,
        ...(isWyckoffTool(this.draft.type) && { labelChoices: wyckoffLabelChoices(this.draft.type, this.placedLabels()) }),
        resumed: this.resumedFrom !== null,
      };
    }
    const requiredAnchors = getDrawingTool(this.draft.type).pointsRequired;
    if (requiredAnchors <= 1) return null;
    const lockedAnchors = this.draftStage === 2 ? 2 : 1;
    return {
      state: "placing",
      remainingAnchors: Math.max(1, requiredAnchors - lockedAnchors),
      requiredAnchors,
    };
  }

  private placedLabels(): (string | null)[] {
    return this.draft?.pointLabels?.slice(0, this.draft.points.length - 1) ?? [];
  }

  /**
   * Sets the event of the Wyckoff point being placed, null for a point without one; skipping and repeating an
   * event is the same call. Works before the first click too. Returns false for an event the schematic lacks.
   */
  setDraftLabel(label: string | null): boolean {
    const type = this.draft?.type ?? this.tool;
    if (!isWyckoffTool(type) || (label !== null && !wyckoffLabelChoices(type, this.placedLabels()).includes(label))) return false;
    if (this.draft) this.draft.pointLabels = [...this.placedLabels(), label];
    else this.firstLabel = label;
    this.onToolChange?.(this.tool);
    return true;
  }

  /** Suggests the event of the point just added to the draft. */
  private suggestDraftLabel(): void {
    if (!this.draft || !isWyckoffTool(this.draft.type)) return;
    const placed = this.draft.points.slice(0, -1).map((_, index) => this.draft!.pointLabels?.[index] ?? null);
    this.draft.pointLabels = [...placed, nextWyckoffLabel(this.draft.type, placed)];
  }

  isPointerDragActive(): boolean {
    return this.draggingSelection !== null || this.editingPoint !== null || this.draft?.type === "brush";
  }

  /** True while the pointer drags whole drawings; false while it drags one handle. */
  isMovingSelection(): boolean { return this.draggingSelection !== null; }

  /** A whole drawing and a box side that edits only time have no price to snap, so the host maps them without the magnet. */
  dragIgnoresMagnet(): boolean { return this.draggingSelection !== null || this.editingPoint?.price === null; }

  /** What the host subtracts from the pointer position before mapping it to a drag's data point. The x that is left is the left edge of the column the point goes to. */
  dragGrabOffset(): { x: number; y: number } | null { return this.grab; }

  cancelDraft(): void {
    if (!this.draft) return;
    const draftId = this.draft.id;
    this.drawings = this.committedDrawings();
    if (this.resumedFrom) {
      this.resumedFrom = null;
      this.tool = null;
      this.summaryRevision++;
    }
    this.displayNameCache = null;
    this.draft = null;
    this.draftStage = null;
    this.placementPointerDown = false;
    this.placementMoved = false;
    this.placementCommitted = false;
    this.draggingSelection = null;
    this.editingPoint = null;
    this.grab = null;
    this.editingDrawing = null;
    this.gestureMoved = false;
    this.editingPointBeforePoints = null;
    this.gestureSelectionChanged = false;
    this.selectedIds.delete(draftId);
    if (this.selectedId === draftId) this.selectedId = lastOf([...this.selectedIds]) ?? null;
    this.onToolChange?.(this.tool);
  }

  get activeTool(): DrawingType | null {
    return this.tool;
  }

  /**
   * Turns a pattern that still misses points back into a draft whose next point follows the pointer.
   * Finishing it is one undo step back to the drawing as it was; cancelling (also by picking another tool)
   * leaves that drawing untouched. Returns false for a drawing that is locked, hidden, complete, on another
   * market or not a pattern.
   */
  resumeDraft(id: string): boolean {
    const original = this.drawings.find((drawing) => drawing.id === id);
    if (!original || original === this.draft || original.market !== this.currentMarket || !isResumableDrawing(original)) return false;
    this.cancelDraft();
    this.cancelActiveGesture();
    // The draft is not the saved drawing, so nothing may edit it through the selection meanwhile.
    this.setSelection([]);
    const draft = structuredClone(original);
    draft.dataState = "placing";
    draft.points.push({ ...lastOf(draft.points)! });
    this.drawings = this.drawings.map((drawing) => drawing === original ? draft : drawing);
    this.resumedFrom = original;
    this.draft = draft;
    this.suggestDraftLabel();
    this.draftStage = 1;
    this.tool = draft.type;
    this.loadToolModule();
    this.selectionChanged();
    this.onToolChange?.(this.tool);
    return true;
  }

  protected override cancelResume(): void {
    if (this.resumedFrom) this.cancelDraft();
  }

  /**
   * Ends a multi-vertex draft with the vertices placed so far, dropping the point that follows the pointer.
   * Fewer than the tool's minimum, or no new point on a resumed drawing, cancels it. Returns true when a
   * drawing was added or changed.
   */
  finishDraft(): boolean {
    const limits = this.draft && vertexLimits(this.draft.type);
    if (!this.draft || !limits) return false;
    this.draft.points = this.draft.points.slice(0, -1);
    if (this.draft.points.length < limits.min || this.draft.points.length === this.resumedFrom?.points.length) {
      this.cancelDraft();
      return false;
    }
    this.draft.pointLabels?.pop();
    this.multiVertexFinished = true;
    this.commitDraft();
    return true;
  }

  /** True once after a click finished a multi-vertex draft; the double-click that caused it should do nothing else. */
  consumeFinishedPlacement(): boolean {
    const finished = this.multiVertexFinished;
    this.multiVertexFinished = false;
    return finished;
  }

  private placeMultiVertex(draft: Drawing, point: DrawingPoint, screen?: { x: number; y: number }): void {
    const placed = draft.points.slice(0, -1);
    const previous = lastOf(placed);
    if (previous && this.isFinishingClick(previous, point, screen)) {
      this.finishDraft();
      return;
    }
    draft.points[draft.points.length - 1] = point;
    if (draft.points.length >= vertexLimits(draft.type)!.max) {
      this.multiVertexFinished = true;
      this.commitDraft();
      return;
    }
    draft.points.push({ ...point });
    this.suggestDraftLabel();
    this.onToolChange?.(this.tool);
  }

  private isFinishingClick(previous: DrawingPoint, point: DrawingPoint, screen?: { x: number; y: number }): boolean {
    if (screen && this.lastView && this.lastTime) {
      const placed = screenPoint(previous, this.lastView, this.lastTime);
      // The magnet and wide columns put a vertex away from the pointer, so the point this click would place counts too.
      return distance(placed, screen) <= MULTI_VERTEX_FINISH_PX
        || distance(placed, screenPoint(point, this.lastView, this.lastTime)) <= MULTI_VERTEX_FINISH_PX;
    }
    return previous.time === point.time && previous.price === point.price;
  }

  pointerDown(point: DrawingPoint, screen?: { x: number; y: number }, options: { additive?: boolean; touch?: boolean } = {}): boolean {
    this.placementCommitted = false;
    this.multiVertexFinished = false;
    this.touchTargets = options.touch === true;
    if (this.draft && isMultiVertexTool(this.draft.type)) {
      this.placeMultiVertex(this.draft, point, screen);
      return true;
    }
    if (this.draft && this.draft.type !== "brush") {
      const tool = getDrawingTool(this.draft.type);
      if (tool.pointsRequired === 3 && this.draftStage === 1) {
        this.draft.points[1] = constrainDraftPoint(this.draft, point, 1);
        seedThirdPoint(this.draft);
        normalizeDrawingPointsInPlace(this.draft, 1);
        this.draftStage = 2;
        this.onToolChange?.(this.tool);
        return true;
      }
      if (tool.pointsRequired === 3 && this.draftStage === 2) {
        this.draft.points[2] = constrainDraftPoint(this.draft, point, 2);
        normalizeDrawingPointsInPlace(this.draft, 2);
        this.commitDraft();
        return true;
      }
      if (tool.pointsRequired === 2 && this.draftStage === 1) {
        this.draft.points[1] = constrainDraftPoint(this.draft, point, 1);
        normalizeDrawingPointsInPlace(this.draft, 1);
        this.commitDraft();
        return true;
      }
    }
    if (!this.tool) {
      const pick = this.pickAt(point, screen, this.touchTargets, options.additive === true);
      const selectable = pick?.drawing;
      if (!selectable) {
        if (!options.additive && (this.selectedId !== null || this.selectedIds.size > 0)) {
          this.selectedId = null;
          this.selectedIds.clear();
          this.selectionChanged();
        }
        return false;
      }
      if (options.additive) {
        this.toggleSelection(selectable.id);
        this.selectionChanged();
        return true;
      }
      if (!this.selectedIds.has(selectable.id) || this.selectedIds.size <= 1) {
        this.setSelection([selectable.id], selectable.id, false);
      } else {
        this.selectedId = selectable.id;
      }
      // A locked drawing gets no drag, so no pointerUp change follows: report the selection now.
      if (selectable.locked) { if (this.selectionKey() !== this.lastNotifiedSelectionKey) this.selectionChanged(); return true; }
      this.gestureSelectionChanged = this.selectionKey() !== this.lastNotifiedSelectionKey;
      this.gestureMoved = false;
      this.editingPointBeforePoints = null;
      this.grab = null;
      if (this.selectedIds.size > 1 && this.selectedIds.has(selectable.id)) {
        this.beginMove(this.selectedInDrawOrder().filter((drawing) => !drawing.locked), point, screen);
        return true;
      }
      if (pick.handle) {
        this.beginEdit(selectable, pick.handle, screen, pick.handle);
        return true;
      }
      if (isPositionTool(selectable.type)) {
        const levelIndex = positionLevelHitIndex(selectable, point, screen, this.hitContext(this.touchTargets));
        if (levelIndex !== null) {
          this.beginEdit(selectable, { time: levelIndex, price: levelIndex }, screen);
          return true;
        }
      } else if (isSinglePointTool(selectable.type)) {
        // One anchor is the whole drawing: editing it keeps the magnet working on a dragged price line.
        this.beginEdit(selectable, { time: 0, price: 0 }, screen);
        return true;
      } else if (!screen || !this.lastView || !this.lastTime) {
        // Without a screen position there are no handles to test, so the nearest anchor takes the edit.
        const nearest = selectable.points.reduce(
          (best, item, index) => pointDistance(item, point) < pointDistance(selectable.points[best]!, point) ? index : best,
          0,
        );
        this.beginEdit(selectable, { time: nearest, price: nearest });
        return true;
      }
      this.beginMove([selectable], point, screen);
      return true;
    }
    const tool = getDrawingTool(this.tool);
    const draftPoints = (tool.pointsRequired === 1 || this.tool === "brush" || isMultiVertexTool(this.tool)) ? [point, { ...point }] : [point];
    this.draft = {
      schemaVersion: 2,
      id: crypto.randomUUID(),
      type: this.tool,
      points: draftPoints,
      color: tool.color,
      lineWidth: tool.lineWidth,
      lineStyle: tool.lineStyle ?? "solid",
      showLabel: tool.showLabel ?? true,
      showPriceLabel: tool.showPriceLabel ?? false,
      showTimeLabel: tool.showTimeLabel ?? false,
      fillOpacity: tool.fillOpacity,
      text: isTextEditableTool(this.tool) ? "" : undefined,
      locked: false,
      visible: true,
      market: this.currentMarket,
      opacity: tool.opacity,
      valueAreaPercent: 0.7,
      showPoc: true,
      showVah: true,
      showVal: true,
      profileWidth: 0.3,
      dataState: "placing",
      extendLeft: tool.extendLeft,
      extendRight: tool.extendRight,
    };
    applyStylePreset(this.draft, this.drawingTemplates.defaults[this.tool] ?? {});
    normalizeDrawingStyleInPlace(this.draft);
    if (isWyckoffTool(this.tool)) {
      this.draft.pointLabels = [this.firstLabel];
      this.suggestDraftLabel();
    }
    this.draftStage = 1;
    this.placementPointerDown = true;
    this.placementMoved = false;
    this.drawings.push(this.draft);
    this.displayNameCache = null;
    this.summaryRevision++;
    if (tool.pointsRequired > 1 && this.tool !== "brush") this.onToolChange?.(this.tool);
    if (tool.pointsRequired === 1) this.commitDraft();
    return true;
  }

  private beginEdit(drawing: Drawing, target: DrawingHandleTarget, screen?: { x: number; y: number }, at?: { x: number; y: number }): void {
    this.editingPoint = { time: target.time, price: target.price };
    this.editingDrawing = drawing;
    if (!screen || !this.lastView || !this.lastTime) return;
    const handle = at ?? screenPoint(drawing.points[target.price ?? 0]!, this.lastView, this.lastTime);
    this.grab = {
      // Half a column takes the handle from its column's centre to that column's left edge.
      // A horizontal line has no start and a position level keeps its time, so the magnet reads the bar under the pointer.
      x: (drawing.type === "horizontal" || isPositionTool(drawing.type) ? 0 : screen.x - handle.x) + this.lastView.colWidth / 2,
      y: screen.y - handle.y,
    };
  }

  private beginMove(drawings: Drawing[], point: DrawingPoint, screen?: { x: number; y: number }): void {
    this.draggingSelection = {
      start: { ...point },
      // Captured here: another chart on this store may paint, and replace them, during the drag.
      view: this.lastView,
      time: this.lastTime,
      before: drawings.map((drawing) => ({
        drawing, id: drawing.id, points: drawing.points.map((item) => ({ ...item })), ladderRangeEnd: drawing.ladder?.rangeEnd,
      })),
    };
    // Measured from the pressed column, so the drawing changes column after half a column of travel either way.
    if (screen && this.lastView && this.lastTime) {
      this.grab = { x: screen.x - this.lastView.xOfIndex(this.lastTime.indexForTime(point.time)), y: 0 };
    }
  }

  /** How a move takes each anchor along: by bars and by distance on the price scale, so the drawing keeps its shape on screen. */
  private moveShift(drag: DrawingMove, point: DrawingPoint): (original: DrawingPoint) => DrawingPoint {
    const { start, view, time } = drag;
    const deltaPrice = point.price - start.price;
    const shiftPrice = view?.scaleMode === "log"
      ? (price: number) => view.fromScale(view.toScale(price) + view.toScale(point.price) - view.toScale(start.price))
      : (price: number) => price + deltaPrice;
    if (!time) return (original) => ({ time: original.time + point.time - start.time, price: shiftPrice(original.price) });
    let bars = Math.round(time.indexForTime(point.time) - time.indexForTime(start.time));
    if (time.asOfTime !== undefined && bars > 0) {
      // Replay hides a drawing with an anchor in the future, so a move stops at the replay bar.
      let latest = -Infinity;
      for (const item of drag.before) for (const original of item.points) latest = Math.max(latest, original.time);
      while (bars > 0 && shiftTimeByBars(latest, bars, time) > time.asOfTime) bars--;
    }
    return (original) => ({ time: shiftTimeByBars(original.time, bars, time), price: shiftPrice(original.price) });
  }

  pointerMove(point: DrawingPoint): boolean {
    if (this.draggingSelection) {
      const { start } = this.draggingSelection;
      if (!this.gestureMoved && point.time === start.time && point.price === start.price) return true;
      this.gestureMoved = true;
      const shift = this.moveShift(this.draggingSelection, point);
      for (const item of this.draggingSelection.before) {
        const drawing = item.drawing;
        if (!drawing || drawing.locked) continue;
        drawing.points = item.points.map(shift);
        if (drawing.ladder && item.ladderRangeEnd !== undefined) {
          drawing.ladder = { ...drawing.ladder, rangeEnd: shift({ time: start.time, price: item.ladderRangeEnd }).price };
        }
      }
      return true;
    }
    if (this.editingPoint !== null && this.selectedId) {
      const drawing = this.editingDrawing;
      if (!drawing || drawing.locked) return false;
      const target = this.editingPoint;
      const index = target.price ?? target.time!;
      const nextPoints = isZoneTool(drawing.type)
        ? boxPointsAfterEdit(drawing.points, target, point)
        : drawing.points.map((item, at) => at === index ? constrainPointEdit(drawing, index, point) : item);
      if (pointsEqual(nextPoints, drawing.points)) return true;
      if (this.editingPointBeforePoints === null) {
        this.editingPointBeforePoints = drawing.points.map((item) => ({ ...item }));
      }
      this.gestureMoved = true;
      drawing.points = nextPoints;
      normalizeDrawingPointsInPlace(drawing, index);
      return true;
    }
    if (!this.draft) return false;
    if (this.placementPointerDown) this.placementMoved = true;
    if (this.draft.type === "brush") {
      this.draft.points.push(point);
      return true;
    }
    if (isMultiVertexTool(this.draft.type)) {
      this.draft.points[this.draft.points.length - 1] = point;
      return true;
    }
    if (isSinglePointTool(this.draft.type)) {
      this.draft.points[0] = point;
      this.draft.points[1] = point;
    } else if (isThreePointTool(this.draft.type) && this.draftStage === 2) {
      this.draft.points[2] = constrainDraftPoint(this.draft, point, 2);
      normalizeDrawingPointsInPlace(this.draft, 2);
    } else {
      this.draft.points[1] = constrainDraftPoint(this.draft, point, 1);
      seedThirdPoint(this.draft);
      if (isThreePointTool(this.draft.type)) normalizeDrawingPointsInPlace(this.draft, 1);
    }
    return true;
  }

  pointerUp(): boolean {
    if (this.placementCommitted) {
      this.placementCommitted = false;
      return true;
    }
    if (this.draggingSelection || this.editingPoint !== null) {
      const drag = this.draggingSelection;
      const editedDrawing = this.editingDrawing;
      const editedBeforePoints = this.editingPointBeforePoints;
      const moved = this.gestureMoved;
      this.draggingSelection = null;
      this.editingPoint = null;
      this.grab = null;
      this.editingDrawing = null;
      this.editingPointBeforePoints = null;
      this.gestureMoved = false;
      const selectionChanged = this.gestureSelectionChanged;
      this.gestureSelectionChanged = false;
      const mutated = moved ? this.commitGesture(drag, editedDrawing, editedBeforePoints) : false;
      if (mutated) this.changed();
      else if (selectionChanged) this.selectionChanged();
      return true;
    }
    if (!this.draft) return false;
    if (isMultiVertexTool(this.draft.type)) {
      // Vertices are placed by clicks; releasing the pointer adds none.
      this.placementPointerDown = false;
      this.placementMoved = false;
      return true;
    }
    if (this.draft.type !== "brush") {
      const wasPressed = this.placementPointerDown;
      const moved = this.placementMoved;
      this.placementPointerDown = false;
      this.placementMoved = false;
      if (wasPressed && moved && this.draftStage === 1 && getDrawingTool(this.draft.type).pointsRequired === 3) {
        this.draftStage = 2;
        this.onToolChange?.(this.tool);
      } else if (wasPressed && moved && this.draftStage === 1) {
        this.commitDraft();
      }
      return true;
    }
    this.draft.points = simplifyBrushPoints(this.draft.points);
    this.commitDraft();
    return true;
  }

  protected commitDraft(): void {
    if (!this.draft) return;
    const requiredAnchors = getDrawingTool(this.draft.type).pointsRequired;
    if (this.draft.points.length < requiredAnchors) return;
    const completedId = this.draft.id;
    const completedType = this.draft.type;
    const completedDraft = this.draft;
    completedDraft.dataState = "ready";
    const resumedFrom = this.resumedFrom;
    this.resumedFrom = null;
    if (!resumedFrom) {
      this.drawings = this.drawings.filter((drawing) => drawing.id !== completedId);
      this.drawings.push(completedDraft);
    }
    normalizeDrawingPointsInPlace(completedDraft, isThreePointTool(completedType) ? 2 : 1);
    if (!resumedFrom && this.lastTime?.asOfTime !== undefined) {
      this.replayCreatedIds.add(completedId);
    }
    this.pushDeltaHistory([{ id: completedId, index: this.drawings.indexOf(completedDraft), before: resumedFrom, after: structuredClone(completedDraft) }]);
    this.setSelection([completedId], completedId, false);
    this.draft = null;
    this.draftStage = null;
    this.placementPointerDown = false;
    this.placementMoved = false;
    this.placementCommitted = true;
    this.tool = null;
    this.onToolChange?.(this.tool);
    this.changed();
    if (isTextEditableTool(completedType)) this.onRequestText?.(completedId, true);
  }

  protected override cancelActiveGesture(): void {
    this.draggingSelection = null;
    this.editingPoint = null;
    this.grab = null;
    this.editingDrawing = null;
    this.editingPointBeforePoints = null;
    this.gestureMoved = false;
    this.gestureSelectionChanged = false;
  }

  /** A drag is one undo step; a click that only selects adds none and keeps the redo stack. */
  protected commitGesture(
    drag: Pick<DrawingMove, "before"> | null,
    editedDrawing: Drawing | null,
    editedBeforePoints: DrawingPoint[] | null,
  ): boolean {
    const changes: Array<{ id: string; index: number; before: Drawing; after: Drawing }> = [];
    if (drag) {
      for (let i = 0; i < drag.before.length; i++) {
        const item = drag.before[i]!;
        const drawing = item.drawing;
        if (!drawing || drawing.locked) continue;
        if (pointsEqual(item.points, drawing.points)) continue;
        const index = this.drawings.indexOf(drawing);
        if (index < 0) continue;
        const after = structuredClone(drawing);
        const before = structuredClone(after);
        before.points = item.points.map((p) => ({ ...p }));
        if (before.ladder && item.ladderRangeEnd !== undefined) before.ladder.rangeEnd = item.ladderRangeEnd;
        changes.push({ id: item.id, index, before, after });
      }
    } else if (editedDrawing && editedBeforePoints && !editedDrawing.locked) {
      if (!pointsEqual(editedBeforePoints, editedDrawing.points)) {
        const index = this.drawings.indexOf(editedDrawing);
        if (index >= 0) {
          const after = structuredClone(editedDrawing);
          const before = structuredClone(after);
          before.points = editedBeforePoints.map((p) => ({ ...p }));
          changes.push({ id: after.id, index, before, after });
        }
      }
    }
    if (changes.length === 0) return false;
    this.pushDeltaHistory(changes);
    return true;
  }
}
