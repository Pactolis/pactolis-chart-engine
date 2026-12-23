/**
 * One byte ceiling for the raster caches of every chart on the page (CE #678).
 *
 * Each cache keeps its own per-chart budget; this adds what they may hold together. While the total
 * is under the limit nothing changes. Over it, a cache above its fair share (the limit divided by
 * the caches that hold something) has to shrink as it grows next, and one below it may still grow
 * up to that share, so a chart opened late is not left without a cache by the ones before it.
 */
export class SharedRasterBudget {
  private readonly held = new Map<object, number>();
  private total = 0;

  constructor(readonly limitBytes: number) {}

  /** Bytes all caches hold now. */
  get usedBytes(): number {
    return this.total;
  }

  /** Bytes `owner` may hold in total right now, never more than its own budget. */
  allowance(owner: object, ownBudgetBytes: number): number {
    const own = this.held.get(owner) ?? 0;
    const owners = this.held.has(owner) ? this.held.size : this.held.size + 1;
    const fairShare = Math.floor(this.limitBytes / owners);
    return Math.min(ownBudgetBytes, Math.max(fairShare, own + this.limitBytes - this.total));
  }

  /** Records what `owner` holds; 0 forgets it. */
  report(owner: object, bytes: number): void {
    this.total += bytes - (this.held.get(owner) ?? 0);
    if (bytes > 0) this.held.set(owner, bytes);
    else this.held.delete(owner);
  }
}

/**
 * Annotation pass bitmaps, footprint text strips and heatmap cell rasters of all charts together.
 * The per-chart budgets alone would allow 16 charts about 1.75 GiB.
 */
export const CHART_RASTER_BUDGET = new SharedRasterBudget(256 * 1024 * 1024);
