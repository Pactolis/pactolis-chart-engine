// CE #741: bars narrower than one CSS pixel overlap, because every cell is drawn at
// least 1 px wide. The run renderer alpha-blends overlapping quads, so the bars are
// reduced here to the largest value per device-pixel column and price bucket first,
// the rule the texture path follows for each pixel (CE #532).

export interface HeatmapColumnCell {
  x: number;
  yTop: number;
  width: number;
  height: number;
  value: number;
  bucketHeight: number;
}

/** Neighbouring device pixels [start, end) that show the same bars. */
interface PixelColumn {
  start: number;
  end: number;
  /** From the bottom of the plot to the top, one per price bucket. */
  cells: HeatmapColumnCell[];
  /** Where the current bar's next cell is expected in `cells`. */
  cursor: number;
}

/**
 * Takes the cells bar by bar in ascending x, each bar from its lowest price up, and
 * emits non-overlapping columns on the device-pixel grid. A column covers the bars
 * whose 1 CSS px wide rectangle holds its pixel centers.
 */
export class HeatmapRunColumns {
  private pending: PixelColumn[] = [];
  private pendingHead = 0;
  private barX = Number.NaN;
  private lastTop = Number.POSITIVE_INFINITY;

  constructor(
    private readonly pixelRatio: number,
    private readonly emit: (cells: readonly HeatmapColumnCell[]) => void,
  ) {}

  add(x: number, yTop: number, height: number, value: number, bucketHeight: number): void {
    if (x !== this.barX) this.startBar(x);
    else if (yTop > this.lastTop) {
      for (let i = this.pendingHead; i < this.pending.length; i++) this.pending[i].cursor = 0;
    }
    this.lastTop = yTop;
    for (let i = this.pendingHead; i < this.pending.length; i++) {
      const column = this.pending[i];
      const { cells } = column;
      let at = column.cursor;
      while (at < cells.length && cells[at].yTop > yTop) at++;
      column.cursor = at;
      // One price bucket has the same top edge in every bar.
      if (at < cells.length && cells[at].yTop === yTop) {
        if (value > cells[at].value) cells[at].value = value;
        continue;
      }
      const cell = { x: 0, yTop, width: 0, height, value, bucketHeight };
      if (at === cells.length) cells.push(cell);
      else cells.splice(at, 0, cell);
    }
  }

  finish(): void {
    while (this.pendingHead < this.pending.length) this.emitFirst();
  }

  private startBar(x: number): void {
    const { pixelRatio } = this;
    this.barX = x;
    const start = Math.ceil(x * pixelRatio - 0.5);
    const end = Math.ceil((x + 1) * pixelRatio - 0.5);
    while (this.pendingHead < this.pending.length && this.pending[this.pendingHead].end <= start) {
      this.emitFirst();
    }
    const first = this.pendingHead < this.pending.length ? this.pending[this.pendingHead] : undefined;
    if (first && first.start < start) {
      // The new bar begins inside this column: keep its right part in place and emit the left part now.
      const rightCells = first.cells.length > 0 ? first.cells.map((cell) => ({ ...cell })) : [];
      const rightCol: PixelColumn = { start, end: first.end, cells: rightCells, cursor: 0 };
      first.end = start;
      this.pending[this.pendingHead] = rightCol;
      this.emitColumn(first);
    }
    for (let i = this.pendingHead; i < this.pending.length; i++) this.pending[i].cursor = 0;
    const from = this.pendingHead < this.pending.length ? this.pending[this.pending.length - 1].end : start;
    if (from < end) this.pending.push({ start: from, end, cells: [], cursor: 0 });
  }

  private emitFirst(): void {
    const column = this.pending[this.pendingHead++];
    if (this.pendingHead === this.pending.length) {
      this.pending.length = 0;
      this.pendingHead = 0;
    } else if (this.pendingHead >= 1024 && this.pendingHead * 2 >= this.pending.length) {
      this.pending = this.pending.slice(this.pendingHead);
      this.pendingHead = 0;
    }
    this.emitColumn(column);
  }

  private emitColumn(column: PixelColumn): void {
    const { start, end, cells } = column;
    const x = start / this.pixelRatio;
    const width = (end - start) / this.pixelRatio;
    for (const cell of cells) {
      cell.x = x;
      cell.width = width;
    }
    this.emit(cells);
  }
}
