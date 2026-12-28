/** Owns the drawing graph, cloned persistence boundaries, caches and undo/redo snapshots. Selection hooks are supplied by DrawingSelection; the graph is not duplicated between components. Depends on notifications and pure primitives, never on pointer editing. This mechanical move preserves existing in-place gesture updates and immutable history/host snapshots. */
import type { View } from "../../core/engine/view.js";
import { t } from "../../core/chartLocale.js";
import type { Drawing, DrawingContext, DrawingNamedPreset, DrawingPoint, DrawingStylePreset, DrawingTemplateState, DrawingType, PositionRiskSettings } from "../../core/drawingTypes.js";
import { DEFAULT_DRAWING_TEMPLATE_STATE, DEFAULT_POSITION_RISK_SETTINGS, applyStylePreset, drawingStylePresetFromDrawing, duplicateDrawing, lastOf, normalizeDrawing, normalizeDrawingPointsInPlace, normalizeDrawingStyleInPlace, normalizeDrawingTemplateState, normalizePositionRiskSettings, safeDrawingTypeLabel, summarizeMarketDrawings, type DrawingMarketSummary } from "./drawingPrimitives.js";
import type { DrawingHandleTarget } from "./drawingHandles.js";
import { DrawingNotifications } from "./drawingNotifications.js";

const MAX_DRAWING_MARKET_CACHE_ENTRIES = 16;

export interface DrawingDeltaItem {
  readonly id: string;
  readonly index: number;
  readonly before: Drawing | null;
  readonly after: Drawing | null;
}

/** A drag that moves whole drawings, with the chart it started on. */
export interface DrawingMove {
  readonly start: DrawingPoint;
  readonly view: View | null;
  readonly time: DrawingContext | null;
  readonly before: Array<{ drawing: Drawing; id: string; points: DrawingPoint[]; ladderRangeEnd?: number }>;
}

export type DrawingHistoryEntry =
  | { readonly kind: "full"; readonly before: Drawing[]; readonly after: Drawing[] }
  | { readonly kind: "delta"; readonly changes: DrawingDeltaItem[] };

export abstract class DrawingState extends DrawingNotifications {
  abstract get selected(): Drawing | null;
  protected abstract setSelection(ids: string[], primary?: string | null, emit?: boolean): void;
  protected abstract pruneSelection(): void;
  protected abstract selectedInDrawOrder(): Drawing[];

  protected drawings: Drawing[] = [];
  protected undoStack: DrawingHistoryEntry[] = [];
  protected redoStack: DrawingHistoryEntry[] = [];
  protected tool: DrawingType | null = null;
  protected draft: Drawing | null = null;
  /** The finished drawing the draft continues (`resumeDraft`). It stays the saved state until the draft is committed. */
  protected resumedFrom: Drawing | null = null;
  protected draftStage: 1 | 2 | null = null;
  protected placementPointerDown = false;
  protected placementMoved = false;
  protected placementCommitted = false;
  /** Set when a click finished a multi-vertex draft, so the double-click that follows opens no dialog. */
  protected multiVertexFinished = false;
  protected selectedId: string | null = null;
  protected selectedIds = new Set<string>();
  /** The handle being dragged: which anchors its time and price go to. */
  protected editingPoint: DrawingHandleTarget | null = null;
  /** Press position minus the grabbed handle (or, for a move, minus the pressed column), so nothing jumps to the pointer. */
  protected grab: { x: number; y: number } | null = null;
  protected editingDrawing: Drawing | null = null;
  protected draggingSelection: DrawingMove | null = null;
  protected gestureMoved = false;
  protected editingPointBeforePoints: DrawingPoint[] | null = null;
  protected gestureSelectionChanged = false;
  protected clipboard: Drawing[] = [];
  protected positionRiskSettings: PositionRiskSettings = structuredClone(DEFAULT_POSITION_RISK_SETTINGS);
  protected drawingTemplates: DrawingTemplateState = structuredClone(DEFAULT_DRAWING_TEMPLATE_STATE);
  protected styleClipboard: DrawingStylePreset | null = null;
  protected currentMarket = "";
  protected lastView: View | null = null;
  protected lastTime: DrawingContext | null = null;
  /** The last press came from a finger: hit tests pick wider and selected drawings draw bigger handles. */
  protected touchTargets = false;
  protected summaryRevision = 0;
  /** Session-only ids of drawings placed while replay is active; never persisted on Drawing objects. */
  protected replayCreatedIds = new Set<string>();
  protected readonly summaryCache = new Map<string, { revision: number; summary: DrawingMarketSummary }>();
  protected readonly readonlyListCache = new Map<string, { revision: number; draftId: string | null; list: readonly Drawing[] }>();
  protected displayNameCache: Map<string, string> | null = null;

  protected committedDrawings(): Drawing[] {
    const { draft, resumedFrom } = this;
    if (!draft) return this.drawings;
    if (resumedFrom) return this.drawings.map((drawing) => drawing === draft ? resumedFrom : drawing);
    return this.drawings.filter((drawing) => drawing.id !== draft.id);
  }

  /** Puts a resumed drawing back before something else reads or changes it. */
  protected cancelResume(): void {}

  protected getDisplayNames(): Map<string, string> {
    if (this.displayNameCache) return this.displayNameCache;
    const cache = new Map<string, string>();
    const typeCounters = new Map<DrawingType, number>();
    for (const drawing of this.drawings) {
      const count = (typeCounters.get(drawing.type) ?? 0) + 1;
      typeCounters.set(drawing.type, count);
      if (drawing.text && drawing.text.trim()) {
        cache.set(drawing.id, drawing.text);
      } else if (drawing.type === "text") {
        cache.set(drawing.id, t("draw.text"));
      } else {
        const base = safeDrawingTypeLabel(drawing.type);
        cache.set(drawing.id, `${base} ${count}`);
      }
    }
    this.displayNameCache = cache;
    return cache;
  }

  protected clearMarketCaches(): void {
    this.summaryCache.clear();
    this.readonlyListCache.clear();
  }

  private setBoundedMarketCache<V extends { revision: number }>(
    cache: Map<string, V>,
    market: string,
    entry: V,
  ): void {
    for (const [key, value] of cache) {
      if (value.revision !== this.summaryRevision) {
        cache.delete(key);
      }
    }
    cache.delete(market);
    cache.set(market, entry);
    while (cache.size > MAX_DRAWING_MARKET_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  /** Drawings and stored points, undo/redo deltas and clipboard included, for memory estimates. */
  getMemoryStats(): { drawings: number; points: number } {
    let drawings = 0;
    let points = 0;
    const add = (list: readonly Drawing[]): void => {
      drawings += list.length;
      for (const drawing of list) points += drawing.points?.length ?? 0;
    };
    const addEntry = (entry: DrawingHistoryEntry): void => {
      if (entry.kind === "full") {
        add(entry.before);
        add(entry.after);
        return;
      }
      for (const item of entry.changes) {
        if (item.before) {
          drawings++;
          points += item.before.points?.length ?? 0;
        }
        if (item.after) {
          drawings++;
          points += item.after.points?.length ?? 0;
        }
      }
    };
    add(this.drawings);
    for (const entry of this.undoStack) addEntry(entry);
    for (const entry of this.redoStack) addEntry(entry);
    add(this.clipboard);
    return { drawings, points };
  }

  setMarket(market: string): void {
    if (market === this.currentMarket) return;
    this.cancelResume();
    this.currentMarket = market;
    this.clearMarketCaches();
    this.changed();
  }

  getMarket(): string {
    return this.currentMarket;
  }

  getPositionRiskSettings(): PositionRiskSettings {
    return structuredClone(this.positionRiskSettings);
  }

  setPositionRiskSettings(settings: Partial<PositionRiskSettings>, notify = true): void {
    this.positionRiskSettings = normalizePositionRiskSettings({ ...this.positionRiskSettings, ...settings });
    if (notify) this.changed();
  }

  getDrawingTemplateState(): DrawingTemplateState {
    return structuredClone(this.drawingTemplates);
  }

  setDrawingTemplateState(state: Partial<DrawingTemplateState> | undefined, notify = true): void {
    this.drawingTemplates = normalizeDrawingTemplateState(state);
    if (notify) this.changed();
  }

  exportDrawingTemplates(): string {
    return JSON.stringify(this.drawingTemplates, null, 2);
  }

  importDrawingTemplates(json: string): boolean {
    try {
      const parsed = JSON.parse(json) as Partial<DrawingTemplateState>;
      this.setDrawingTemplateState(parsed);
      return true;
    } catch {
      return false;
    }
  }

  saveSelectedAsDefault(): void {
    const drawing = this.drawings.find((item) => item.id === this.selectedId);
    if (!drawing) return;
    this.drawingTemplates.defaults[drawing.type] = drawingStylePresetFromDrawing(drawing);
    this.changed();
  }

  resetDefaultForSelectedTool(): void {
    const type = this.selected?.type;
    if (!type || !this.drawingTemplates.defaults[type]) return;
    delete this.drawingTemplates.defaults[type];
    this.changed();
  }

  applyDefaultToSelected(): void {
    const drawing = this.drawings.find((item) => item.id === this.selectedId);
    if (!drawing) return;
    const preset = this.drawingTemplates.defaults[drawing.type];
    if (!preset) return;
    if (this.recordSingleUpdate(drawing, () => {
      applyStylePreset(drawing, preset);
      normalizeDrawingStyleInPlace(drawing);
      normalizeDrawingPointsInPlace(drawing, 0);
    })) {
      this.changed();
    }
  }

  copySelectedStyle(): void {
    const drawing = this.drawings.find((item) => item.id === this.selectedId);
    if (!drawing) return;
    this.styleClipboard = drawingStylePresetFromDrawing(drawing);
  }

  pasteStyleToSelected(): void {
    if (!this.styleClipboard) return;
    const style = this.styleClipboard;
    const selected = this.selectedInDrawOrder().filter((drawing) => !drawing.locked);
    if (!selected.length) return;
    if (this.recordBatchMutation(selected, (drawing) => {
      applyStylePreset(drawing, style);
      normalizeDrawingStyleInPlace(drawing);
      normalizeDrawingPointsInPlace(drawing, 0);
    })) {
      this.changed();
    }
  }

  saveSelectedPreset(name: string): void {
    const drawing = this.drawings.find((item) => item.id === this.selectedId);
    const cleanName = name.trim();
    if (!drawing || !cleanName) return;
    const preset: DrawingNamedPreset = {
      id: crypto.randomUUID(),
      name: cleanName,
      type: drawing.type,
      style: drawingStylePresetFromDrawing(drawing),
      createdAt: Date.now(),
    };
    this.drawingTemplates.presets = [preset, ...this.drawingTemplates.presets].slice(0, 50);
    this.changed();
  }

  applyPresetToSelected(presetId: string): void {
    const drawing = this.drawings.find((item) => item.id === this.selectedId);
    if (!drawing) return;
    const preset = this.drawingTemplates.presets.find((item) => item.id === presetId && item.type === drawing.type);
    if (!preset) return;
    if (this.recordSingleUpdate(drawing, () => {
      applyStylePreset(drawing, preset.style);
      normalizeDrawingStyleInPlace(drawing);
      normalizeDrawingPointsInPlace(drawing, 0);
    })) {
      this.changed();
    }
  }

  deletePreset(presetId: string): void {
    const before = this.drawingTemplates.presets.length;
    this.drawingTemplates.presets = this.drawingTemplates.presets.filter((preset) => preset.id !== presetId);
    if (this.drawingTemplates.presets.length !== before) this.changed();
  }

  replace(drawings: Drawing[]): void {
    this.cancelResume();
    this.displayNameCache = null;
    this.clearMarketCaches();
    this.drawings = structuredClone(drawings).map(normalizeDrawing);
    this.pruneSelection();
    this.draggingSelection = null;
    this.editingPoint = null;
    this.grab = null;
    this.editingDrawing = null;
    this.gestureMoved = false;
    this.editingPointBeforePoints = null;
    this.gestureSelectionChanged = false;
    this.undoStack = [];
    this.redoStack = [];
    this.replayCreatedIds.clear();
    this.summaryRevision++;
  }

  getReplayCreatedIds(): ReadonlySet<string> {
    return this.replayCreatedIds;
  }

  markReplayCreated(id: string): void {
    if (this.replayCreatedIds.has(id)) return;
    this.replayCreatedIds.add(id);
    this.summaryRevision++;
  }

  clearReplayCreatedIds(): void {
    if (this.replayCreatedIds.size === 0) return;
    this.replayCreatedIds.clear();
    this.summaryRevision++;
  }

  getRevision(): number {
    return this.summaryRevision;
  }

  list(): Drawing[] {
    return structuredClone(this.resumedFrom ? this.committedDrawings() : this.drawings);
  }

  listCurrent(): Drawing[] {
    return this.listForMarket(this.currentMarket);
  }

  listCurrentReadonly(): readonly Drawing[] {
    return this.listForMarketReadonly(this.currentMarket);
  }

  listForMarket(market: string): Drawing[] {
    return structuredClone(this.committedDrawings().filter((drawing) => drawing.market === market));
  }

  listForMarketReadonly(market: string): readonly Drawing[] {
    const draftId = this.draft?.id ?? null;
    const cached = this.readonlyListCache.get(market);
    if (cached && cached.revision === this.summaryRevision && cached.draftId === draftId) {
      this.readonlyListCache.delete(market);
      this.readonlyListCache.set(market, cached);
      return cached.list;
    }
    const list = this.committedDrawings().filter((drawing) => drawing.market === market);
    this.setBoundedMarketCache(this.readonlyListCache, market, { revision: this.summaryRevision, draftId, list });
    return list;
  }

  /** Read-only test-hook seam: summarizes one market's drawings without cloning them. */
  marketSummary(market: string): DrawingMarketSummary {
    const cached = this.summaryCache.get(market);
    if (cached && cached.revision === this.summaryRevision) {
      this.summaryCache.delete(market);
      this.summaryCache.set(market, cached);
      return cached.summary;
    }
    const summary = summarizeMarketDrawings(this.drawings, market, this.selectedId, this.selectedIds, this.resumedFrom ? null : this.draft?.id ?? null);
    this.setBoundedMarketCache(this.summaryCache, market, { revision: this.summaryRevision, summary });
    return summary;
  }

  /** True when the market has a visible drawing whose values come from footprint cells (CE #549). */
  hasFootprintCellDrawings(market = this.currentMarket): boolean {
    return this.marketSummary(market).hasFootprintCellDrawings;
  }

  /** True when a drawing is selected; its handles snap with the magnet (CE #549). */
  hasSelectedDrawing(): boolean {
    return this.selectedId !== null;
  }

  /** True when the market has at least one visible drawing whose values change on live series/tail updates. */
  hasLiveSeriesDrawings(market = this.currentMarket): boolean {
    return this.marketSummary(market).hasLiveSeriesDrawings;
  }

  /** True when the market has at least one visible drawing, the in-progress draft included. */
  hasVisibleDrawings(market = this.currentMarket): boolean {
    return this.marketSummary(market).hasVisibleDrawings;
  }

  update(id: string, patch: Partial<Drawing>, notify = true): void {
    if (id === this.resumedFrom?.id) this.cancelResume();
    const drawing = this.drawings.find((item) => item.id === id);
    if (!drawing) return;
    Object.assign(drawing, structuredClone(patch));
    normalizeDrawingStyleInPlace(drawing);
    normalizeDrawingPointsInPlace(drawing, 0);
    if (notify) this.changed();
  }

  /** Transient single-drawing preview (redraws, not persisted); pair with `commitUpdateFromSnapshot`. */
  preview(id: string, patch: Partial<Drawing>): void { this.update(id, patch, false); this.changed(true); }
  updateWithHistory(id: string, patch: Partial<Drawing>): void {
    if (id === this.resumedFrom?.id) this.cancelResume();
    const drawing = this.drawings.find((item) => item.id === id);
    if (!drawing) return;
    if (this.recordSingleUpdate(drawing, () => this.update(id, patch, false))) {
      this.changed();
    }
  }

  commitUpdateFromSnapshot(id: string, before: Drawing): void {
    const index = this.drawings.findIndex((item) => item.id === id);
    if (index < 0) return;
    const current = this.drawings[index]!;
    const normalizedBefore = normalizeDrawing(before);
    if (JSON.stringify(normalizeDrawing(current)) === JSON.stringify(normalizedBefore)) return;
    this.pushDeltaHistory([{
      id,
      index,
      before: structuredClone(normalizedBefore),
      after: structuredClone(current),
    }]);
    this.changed();
  }

  /**
   * Appends several drawings as one undo step with one change notification, and returns their ids.
   * All or nothing: an empty batch, a blank id or an id already in use (in the batch or on the chart,
   * any market) adds nothing and returns `[]`. The drawings are cloned and normalized like `replace`.
   */
  addDrawingsBatch(drawings: readonly Drawing[], options: { select?: boolean } = {}): string[] {
    const ids = drawings.map((drawing) => drawing.id);
    if (!ids.length || ids.some((id) => typeof id !== "string" || !id.trim())) return [];
    const usedIds = new Set(this.drawings.map((drawing) => drawing.id));
    for (const id of ids) {
      if (usedIds.has(id)) return [];
      usedIds.add(id);
    }
    const added = structuredClone([...drawings]).map(normalizeDrawing);
    const startIndex = this.drawings.length;
    this.drawings.push(...added);
    this.recordAppendedCopies(added, startIndex);
    if (options.select) this.setSelection(ids, lastOf(ids) ?? null, false);
    this.changed();
    return ids;
  }

  duplicateSelected(): void {
    const selected = this.selectedInDrawOrder().filter((drawing) => !drawing.locked);
    if (!selected.length) return;
    const copies: Drawing[] = [];
    const visible = this.lastView?.priceRange();
    for (const drawing of selected) {
      const copy = duplicateDrawing(drawing, [...this.drawings, ...copies], this.currentMarket, visible);
      copies.push(copy);
    }
    const startIndex = this.drawings.length;
    this.drawings.push(...copies);
    this.recordAppendedCopies(copies, startIndex);
    this.setSelection(copies.map((drawing) => drawing.id), lastOf(copies)?.id ?? null, false);
    this.changed();
  }

  copySelected(): void {
    const selected = this.selectedInDrawOrder();
    if (!selected.length) return;
    this.clipboard = structuredClone(selected);
  }

  pasteClipboard(): void {
    this.pasteClipboardForMarket(this.currentMarket);
  }

  pasteClipboardForMarket(market: string): void {
    if (!this.clipboard.length) return;
    const copies: Drawing[] = [];
    const visible = this.lastView?.priceRange();
    for (const drawing of this.clipboard) {
      const copy = duplicateDrawing(drawing, [...this.drawings, ...copies], market, visible);
      copies.push(copy);
    }
    const startIndex = this.drawings.length;
    this.drawings.push(...copies);
    this.recordAppendedCopies(copies, startIndex);
    this.setSelection(copies.map((drawing) => drawing.id), lastOf(copies)?.id ?? null, false);
    this.changed();
  }

  duplicateToMarket(id: string, market: string): void {
    if (id === this.resumedFrom?.id) this.cancelResume();
    const drawing = this.drawings.find((item) => item.id === id);
    if (!drawing) return;
    const copy = duplicateDrawing(drawing, this.drawings, market, this.lastView?.priceRange());
    const startIndex = this.drawings.length;
    this.drawings.push(copy);
    this.recordAppendedCopies([copy], startIndex);
    this.setSelection([copy.id], copy.id, false);
    this.changed();
  }

  bringSelectedForward(): void {
    this.moveSelectedZ(1);
  }

  sendSelectedBackward(): void {
    this.moveSelectedZ(-1);
  }

  protected moveSelectedZ(delta: 1 | -1): void {
    if (!this.selectedIds.size) return;
    let moved = false;
    const next = [...this.drawings];
    if (delta > 0) {
      for (let index = next.length - 2; index >= 0; index--) {
        if (this.selectedIds.has(next[index].id) && !this.selectedIds.has(next[index + 1].id)) {
          [next[index], next[index + 1]] = [next[index + 1], next[index]];
          moved = true;
        }
      }
    } else {
      for (let index = 1; index < next.length; index++) {
        if (this.selectedIds.has(next[index].id) && !this.selectedIds.has(next[index - 1].id)) {
          [next[index], next[index - 1]] = [next[index - 1], next[index]];
          moved = true;
        }
      }
    }
    if (!moved) return;
    const before = structuredClone(this.drawings);
    this.drawings = next;
    this.pushHistoryEntry({ kind: "full", before, after: structuredClone(next) });
    this.pruneSelection();
    this.changed();
  }

  setSelectedVisible(visible: boolean): void {
    this.updateSelectedBatch((drawing) => { drawing.visible = visible; });
  }

  setSelectedLocked(locked: boolean): void {
    this.updateSelectedBatch((drawing) => { drawing.locked = locked; });
  }

  /** Applies one style patch to every selected drawing as a single undo step. */
  updateSelectedWithHistory(patch: Partial<Drawing>): void { this.updateSelectedBatch((drawing) => { Object.assign(drawing, structuredClone(patch)); }); }

  /** Transient live preview (not persisted); pair with `commitPreview` for one undo step and one save. */
  previewSelected(patch: Partial<Drawing>): void {
    const selected = this.selectedInDrawOrder();
    if (!selected.length) return;
    for (const drawing of selected) {
      Object.assign(drawing, structuredClone(patch));
      normalizeDrawingStyleInPlace(drawing);
      normalizeDrawingPointsInPlace(drawing, 0);
    }
    this.changed(true);
  }

  /** Records `previous` (a `list()` taken before the preview began) as the undo step for it. */
  commitPreview(previous: Drawing[]): void {
    if (previous.length === this.drawings.length && previous.every((item, idx) => item.id === this.drawings[idx]?.id)) {
      const changes: DrawingDeltaItem[] = [];
      for (let i = 0; i < previous.length; i++) {
        const prevDrawing = previous[i]!;
        const currDrawing = this.drawings[i]!;
        if (JSON.stringify(prevDrawing) !== JSON.stringify(currDrawing)) {
          changes.push({
            id: currDrawing.id,
            index: i,
            before: structuredClone(prevDrawing),
            after: structuredClone(currDrawing),
          });
        }
      }
      if (changes.length === 0) return;
      this.pushDeltaHistory(changes);
      this.changed();
      return;
    }
    if (JSON.stringify(previous) === JSON.stringify(this.drawings)) return;
    this.pushHistoryEntry({ kind: "full", before: structuredClone(previous), after: structuredClone(this.drawings) });
    this.changed();
  }

  setVisible(id: string, visible: boolean): void { this.updateWithHistory(id, { visible }); }
  setLocked(id: string, locked: boolean): void { this.updateWithHistory(id, { locked }); }
  setVisibleMany(ids: string[], visible: boolean): void { this.setVisibleWhere((drawing) => ids.includes(drawing.id), visible); }

  setAllVisible(visible: boolean): void { this.setAllVisibleForMarket(this.currentMarket, visible); }

  setAllVisibleForMarket(market: string, visible: boolean): void { this.setVisibleWhere((drawing) => drawing.market === market, visible); }

  protected setVisibleWhere(match: (drawing: Drawing) => boolean, visible: boolean): void {
    this.cancelResume();
    const targets = this.drawings.filter((drawing) => match(drawing) && drawing.visible !== visible);
    if (!targets.length) return;
    if (this.recordBatchMutation(targets, (drawing) => { drawing.visible = visible; })) {
      this.changed();
    }
  }

  delete(id: string): void {
    this.setSelection([id], id, false);
    this.deleteSelected();
  }

  deleteSelected(): void {
    const selected = this.selectedInDrawOrder().filter((drawing) => !drawing.locked);
    if (!selected.length) return;
    const deleted = new Set(selected.map((drawing) => drawing.id));
    const changes: DrawingDeltaItem[] = [];
    for (let i = 0; i < this.drawings.length; i++) {
      const drawing = this.drawings[i]!;
      if (deleted.has(drawing.id)) {
        changes.push({ id: drawing.id, index: i, before: structuredClone(drawing), after: null });
      }
    }
    this.pushDeltaHistory(changes);
    this.drawings = this.drawings.filter((drawing) => !deleted.has(drawing.id));
    this.selectedIds = new Set([...this.selectedIds].filter((id) => !deleted.has(id)));
    this.selectedId = this.selectedId && this.selectedIds.has(this.selectedId) ? this.selectedId : (lastOf([...this.selectedIds]) ?? null);
    this.changed();
  }

  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
  get undoCount(): number { return this.undoStack.length; }
  get redoCount(): number { return this.redoStack.length; }

  protected cancelActiveGesture(): void {}

  /** While a drawing is being resumed, undo only drops that and takes no step of the history. */
  undo(): void {
    if (this.resumedFrom) return this.cancelResume();
    this.cancelActiveGesture();
    const entry = this.undoStack.pop();
    if (!entry) return;
    this.applyHistoryEntry(entry, "undo");
    this.redoStack.push(entry);
    this.pruneSelection();
    this.changed();
  }

  redo(): void {
    this.cancelResume();
    this.cancelActiveGesture();
    const entry = this.redoStack.pop();
    if (!entry) return;
    this.applyHistoryEntry(entry, "redo");
    this.undoStack.push(entry);
    this.pruneSelection();
    this.changed();
  }

  protected updateSelectedBatch(mutator: (drawing: Drawing) => void): void {
    const selected = this.selectedInDrawOrder();
    if (!selected.length) return;
    if (this.recordBatchMutation(selected, (drawing) => {
      mutator(drawing);
      normalizeDrawingStyleInPlace(drawing);
      normalizeDrawingPointsInPlace(drawing, 0);
    })) {
      this.changed();
    }
  }

  private findDrawingIndex(id: string, hint: number): number {
    if (hint >= 0 && hint < this.drawings.length && this.drawings[hint]?.id === id) return hint;
    return this.drawings.findIndex((item) => item.id === id);
  }

  private applyHistoryEntry(entry: DrawingHistoryEntry, direction: "undo" | "redo"): void {
    if (entry.kind === "full") {
      this.drawings = structuredClone(direction === "undo" ? entry.before : entry.after);
      return;
    }
    const removals: Array<{ index: number; id: string }> = [];
    const updates: Array<{ index: number; id: string; value: Drawing }> = [];
    const insertions: Array<{ index: number; value: Drawing }> = [];

    for (let i = 0; i < entry.changes.length; i++) {
      const item = entry.changes[i]!;
      const target = direction === "undo" ? item.before : item.after;
      const source = direction === "undo" ? item.after : item.before;
      if (target === null && source !== null) {
        removals.push({ index: item.index, id: item.id });
      } else if (target !== null && source !== null) {
        updates.push({ index: item.index, id: item.id, value: target });
      } else if (target !== null && source === null) {
        insertions.push({ index: item.index, value: target });
      }
    }

    if (removals.length > 0) {
      const resolvedIndices: number[] = [];
      for (const rem of removals) {
        const idx = this.findDrawingIndex(rem.id, rem.index);
        if (idx >= 0) resolvedIndices.push(idx);
      }
      resolvedIndices.sort((a, b) => b - a);
      for (const idx of resolvedIndices) this.drawings.splice(idx, 1);
    }

    for (const upd of updates) {
      const idx = this.findDrawingIndex(upd.id, upd.index);
      if (idx >= 0) this.drawings[idx] = structuredClone(upd.value);
    }

    if (insertions.length > 0) {
      insertions.sort((a, b) => a.index - b.index);
      for (const ins of insertions) {
        const idx = Math.max(0, Math.min(ins.index, this.drawings.length));
        this.drawings.splice(idx, 0, structuredClone(ins.value));
      }
    }
  }

  protected pushHistoryEntry(entry: DrawingHistoryEntry): void {
    this.undoStack.push(entry);
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
  }

  protected pushDeltaHistory(changes: DrawingDeltaItem[]): void {
    if (changes.length > 0) this.pushHistoryEntry({ kind: "delta", changes });
  }

  protected recordAppendedCopies(copies: Drawing[], startIndex: number): void {
    const changes: DrawingDeltaItem[] = [];
    for (let i = 0; i < copies.length; i++) {
      const copy = copies[i]!;
      changes.push({ id: copy.id, index: startIndex + i, before: null, after: structuredClone(copy) });
    }
    this.pushDeltaHistory(changes);
  }

  protected recordSingleUpdate(drawing: Drawing, mutator: () => void): boolean {
    const index = this.drawings.indexOf(drawing);
    const before = structuredClone(drawing);
    mutator();
    if (JSON.stringify(before) === JSON.stringify(drawing)) return false;
    this.pushDeltaHistory([{ id: drawing.id, index, before, after: structuredClone(drawing) }]);
    return true;
  }

  protected recordBatchMutation(targets: Drawing[], mutator: (drawing: Drawing) => void): boolean {
    if (targets.length === 0) return false;
    const captured = targets.map((drawing) => ({
      drawing,
      index: this.drawings.indexOf(drawing),
      before: structuredClone(drawing),
    }));
    for (const item of captured) mutator(item.drawing);
    const changes: DrawingDeltaItem[] = [];
    for (const item of captured) {
      if (JSON.stringify(item.before) !== JSON.stringify(item.drawing)) {
        changes.push({
          id: item.drawing.id,
          index: item.index,
          before: item.before,
          after: structuredClone(item.drawing),
        });
      }
    }
    if (changes.length === 0) return false;
    this.pushDeltaHistory(changes);
    return true;
  }
}
