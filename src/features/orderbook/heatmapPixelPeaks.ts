// CE #754: the largest value per device pixel for bars narrower than one CSS pixel.
// Such bars overlap, so only the few pixel columns the next bar can still reach stay open.

/** One device-pixel column's rows [pyStart, pyEnd) that share a value. */
export type HeatmapPeakRun = (px: number, pyStart: number, pyEnd: number, value: number) => void;

/** Takes the cells bar by bar in ascending x and emits each finished pixel column once, as vertical runs. */
export class HeatmapPixelPeaks {
  /** `columns` rings of `rows` values; -1 marks a pixel no cell covers. */
  private values = new Float64Array(0);
  /** Rows [low, high) touched in each open column. */
  private lows = new Int32Array(0);
  private highs = new Int32Array(0);
  private columns = 0;
  private rows = 0;
  private top = 0;
  /** Open device-pixel columns [first, end). */
  private first = 0;
  private end = 0;
  private emit: HeatmapPeakRun = () => {};

  /** Starts a walk over rows [top, bottom); no bar may cover more than `columns` pixel columns. */
  begin(top: number, bottom: number, columns: number, emit: HeatmapPeakRun): void {
    this.top = top;
    this.rows = Math.max(0, bottom - top);
    this.columns = columns;
    this.emit = emit;
    this.first = this.end = 0;
    if (this.values.length < columns * this.rows) this.values = new Float64Array(columns * this.rows);
    this.values.fill(-1);
    if (this.lows.length < columns) {
      this.lows = new Int32Array(columns);
      this.highs = new Int32Array(columns);
    }
    this.lows.fill(this.rows);
    this.highs.fill(0);
  }

  /** Adds one cell covering columns [pxStart, pxEnd) and rows [pyStart, pyEnd). */
  add(pxStart: number, pxEnd: number, pyStart: number, pyEnd: number, value: number): void {
    const { values, lows, highs, rows, columns } = this;
    const low = Math.max(0, pyStart - this.top);
    const high = Math.min(rows, pyEnd - this.top);
    if (pxEnd <= pxStart || high <= low) return;
    if (this.first === this.end) this.first = this.end = pxStart;
    else if (pxStart > this.first) this.flushBefore(pxStart);
    if (pxEnd > this.end) this.end = pxEnd;
    for (let px = pxStart; px < pxEnd; px++) {
      const slot = ((px % columns) + columns) % columns;
      if (low < lows[slot]) lows[slot] = low;
      if (high > highs[slot]) highs[slot] = high;
      const offset = slot * rows;
      for (let at = offset + low; at < offset + high; at++) {
        if (value > values[at]) values[at] = value;
      }
    }
  }

  finish(): void {
    this.flushBefore(this.end);
    this.emit = () => {};
  }

  private flushBefore(px: number): void {
    const { values, lows, highs, rows, columns, top, emit } = this;
    const stop = Math.min(px, this.end);
    for (let column = this.first; column < stop; column++) {
      const slot = ((column % columns) + columns) % columns;
      const offset = slot * rows;
      const high = highs[slot];
      for (let row = lows[slot]; row < high;) {
        const value = values[offset + row];
        const start = row;
        do row++; while (row < high && values[offset + row] === value);
        if (value >= 0) emit(column, top + start, top + row, value);
      }
      values.fill(-1, offset + lows[slot], offset + high);
      lows[slot] = rows;
      highs[slot] = 0;
    }
    this.first = stop;
    if (stop === this.end) this.first = this.end = px;
  }
}
