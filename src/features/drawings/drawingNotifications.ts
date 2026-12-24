/** Owns host callbacks and the persisted/transient notification boundary. Depends only on the state capabilities declared below; it never selects or edits drawings. The state owner supplies those capabilities; outward callbacks retain their original order. */
import type { Drawing, DrawingType } from "../../core/drawingTypes.js";

export abstract class DrawingNotifications {
  protected abstract drawings: Drawing[];
  protected abstract selectedId: string | null;
  protected abstract selectedIds: Set<string>;
  protected abstract displayNameCache: Map<string, string> | null;
  protected abstract summaryRevision: number;
  /** The drawings a save sees: without the draft being placed, and with a resumed drawing as it was before. */
  protected abstract committedDrawings(): Drawing[];
  protected lastNotifiedSelectionKey = "|";

  /**
   * @param onSelectionChange Invoked only for pointer-driven selection changes;
   *   mutating/programmatic paths (`clearSelection`, `select`, `requestText`, `undo`/`redo`/`delete`) still emit via `onChange`.
   */
  constructor(
    protected readonly onChange: (drawings: Drawing[], transient: boolean) => void,
    protected readonly onToolChange?: (tool: DrawingType | null) => void,
    protected readonly onRequestText?: (id: string, deleteOnCancel?: boolean) => void,
    protected readonly onRequestSettings?: (id: string) => void,
    protected readonly onSelectionChange?: (selectedIds: string[], selectedId: string | null) => void,
  ) {}

  protected currentSelectionKey(): string {
    return `${this.selectedId ?? ""}|${[...this.selectedIds].join(",")}`;
  }

  protected changed(transient = false): void {
    this.displayNameCache = null;
    this.summaryRevision++;
    if (!transient) {
      this.lastNotifiedSelectionKey = this.currentSelectionKey();
    }
    this.onChange(structuredClone(this.committedDrawings()), transient);
  }

  protected selectionChanged(): void {
    this.summaryRevision++;
    this.lastNotifiedSelectionKey = this.currentSelectionKey();
    if (this.onSelectionChange) {
      this.onSelectionChange([...this.selectedIds], this.selectedId);
      return;
    }
    this.changed();
  }
}
