// CE #545: Canvas2D heatmap raster cache at cell resolution.
//
// The heatmap grid (one column per bar, one row per price bucket) is cut into
// the same chunks as the WebGL2 data texture (heatmapTextureChunks.ts). Each
// chunk keeps its cell values and one small canvas per pyramid level in which
// one texel is one cell (level 0) or the max of a 2^lx x 2^ly block of cells.
// The screen gets one drawImage per visible chunk with image smoothing off,
// so pan and zoom only move the destination rectangle: no cell is read and no
// pixel is written until the data or the colors change.
//
// Zoom-out picks the smallest level whose texel is at least 1 CSS pixel on
// both axes; the texel holds the max of its block, so a large wall never loses
// to a smaller neighbor (#532, the same rule as the WebGL2 shader). A live
// update rewrites one 1 px column per built level with putImageData.
//
// The log price axis and non-linear x mappings keep the device-pixel raster in
// heatmapOverlay.ts; so does any frame this cache skips.
import type { GpuNativeHeatmapResidentFrame } from "../../../../core/gpu/gpuBackend.js";
import { heatmapPaletteKey } from "../../../../core/orderbookHeatmap/heatmapPalette.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../../../../core/performanceTelemetry.js";
import { CHART_RASTER_BUDGET } from "../../../../core/render/sharedRasterBudget.js";
import { getHeatmapPackedRgbaLut, heatmapIntensity } from "../../../orderbook/heatmapModel.js";
import {
  HEATMAP_TEXTURE_ABSENT,
  HEATMAP_TEXTURE_CHUNK_BARS,
  HEATMAP_TEXTURE_LIVE_ROW_PAD,
  heatmapTextureAtlasRows,
  packHeatmapTextureChunk,
  pickHeatmapTextureEvictions,
  readHeatmapTextureBar,
  type HeatmapTextureCellSource,
} from "../gpu/heatmapTextureChunks.js";

/** Default byte budget (cell values plus level bitmaps) for one chart. */
export const HEATMAP_CELL_RASTER_BUDGET_BYTES = 64 * 1024 * 1024;
/** Most price rows one chunk may hold; keeps every bitmap inside browser limits. */
export const HEATMAP_CELL_RASTER_MAX_ROWS = 8192;
/** Deepest pyramid level per axis (2^9 = one chunk width). */
const MAX_LEVEL_X = 9;
const MAX_LEVEL_Y = 13;

/** The 2D context calls this cache makes on a level bitmap. */
export interface HeatmapCellRasterBitmapContext {
  createImageData(width: number, height: number): ImageData;
  putImageData(data: ImageData, dx: number, dy: number): void;
}

/** A level bitmap: an OffscreenCanvas, a canvas element, or a test double. */
export interface HeatmapCellRasterBitmap {
  width: number;
  height: number;
  getContext(kind: "2d"): HeatmapCellRasterBitmapContext | null;
}

export type HeatmapCellRasterBitmapFactory = (width: number, height: number) => HeatmapCellRasterBitmap | null;

/** The screen context calls this cache makes. */
export interface HeatmapCellRasterTarget {
  imageSmoothingEnabled: boolean;
  save(): void;
  restore(): void;
  beginPath(): void;
  rect(x: number, y: number, w: number, h: number): void;
  clip(): void;
  drawImage(
    image: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

export interface HeatmapCellRasterPlot {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export type HeatmapCellRasterResult = "drawn" | "skipped";

export interface HeatmapCellRasterStats {
  readonly frames: number;
  readonly drawImages: number;
  readonly chunkBuilds: number;
  readonly levelBuilds: number;
  readonly recolors: number;
  readonly columnUpdates: number;
  readonly columnPaints?: number;
  readonly prepCells: number;
  readonly evictions: number;
  readonly residentChunks: number;
  readonly residentBytes: number;
  readonly lastSkipReason: string | null;
  readonly lastLevel: readonly [number, number] | null;
}

interface LevelState {
  readonly lx: number;
  readonly ly: number;
  readonly width: number;
  readonly height: number;
  readonly values: Float32Array;
  readonly bitmap: HeatmapCellRasterBitmap;
  readonly ctx: HeatmapCellRasterBitmapContext;
  colorKey: string;
}

interface ChunkState {
  readonly index: number;
  readonly startBar: number;
  filledColumns: number;
  readonly rowBase: number;
  readonly rowCount: number;
  /** Level-0 values, row-major, HEATMAP_TEXTURE_CHUNK_BARS wide; row 0 is the lowest bucket. */
  readonly values: Float32Array | null;
  readonly levels: Map<string, LevelState>;
  bytes: number;
  lastUsed: number;
}

/** Smallest level l with `size * 2^l >= 1`, or -1 past `maxLevel`. */
export function heatmapCellRasterLevel(size: number, maxLevel: number): number {
  if (!(size > 0)) return -1;
  let level = 0;
  while (size * 2 ** level < 1) {
    level++;
    if (level > maxLevel) return -1;
  }
  return level;
}

/**
 * Max-reduces level-0 values into level (lx, ly): texel (i, j) holds the max of
 * columns [i*2^lx, (i+1)*2^lx) and rows [j*2^ly, (j+1)*2^ly), or ABSENT.
 * Only columns [colFrom, colTo) of the level are written.
 */
export function reduceHeatmapCellLevel(
  level0: Float32Array,
  filledColumns: number,
  rowCount: number,
  lx: number,
  ly: number,
  out: Float32Array,
  colFrom = 0,
  colTo = HEATMAP_TEXTURE_CHUNK_BARS >> lx,
): void {
  const width = HEATMAP_TEXTURE_CHUNK_BARS >> lx;
  const height = Math.ceil(rowCount / 2 ** ly);
  const bw = 1 << lx;
  const bh = 2 ** ly;
  for (let i = colFrom; i < colTo; i++) {
    const c0 = i * bw;
    const c1 = Math.min(c0 + bw, filledColumns);
    for (let j = 0; j < height; j++) {
      let best = HEATMAP_TEXTURE_ABSENT;
      if (c0 < c1) {
        const r0 = j * bh;
        const r1 = Math.min(r0 + bh, rowCount);
        for (let r = r0; r < r1; r++) {
          const rowOffset = r * HEATMAP_TEXTURE_CHUNK_BARS;
          for (let c = c0; c < c1; c++) {
            const v = level0[rowOffset + c];
            if (v > best) best = v;
          }
        }
      }
      out[j * width + i] = best;
    }
  }
}

/** Packed RGBA for one cell value; 0 (transparent) for absent or below-threshold cells. */
export function heatmapCellRasterColor(
  value: number,
  lut: Uint32Array,
  floor: number,
  ceiling: number,
  threshold: number,
): number {
  if (!(value >= 0) || (threshold > 0 && value < threshold)) return 0;
  return lut[Math.round(heatmapIntensity(value, floor, ceiling) * 1000)];
}

export class HeatmapCellRasterCache {
  private readonly chunks = new Map<number, ChunkState>();
  /** Value bytes of the chunks the budget refused, by chunk index. */
  private readonly refusedChunkBytes = new Map<number, number>();
  private syncKey = "";
  private syncedTailRevision = -1;
  private syncedBarCount = -1;
  private syncedLiveBarIndex = -1;
  private residentBytes = 0;
  private frameCounter = 0;
  private budgetBytes = HEATMAP_CELL_RASTER_BUDGET_BYTES;
  private stats = {
    frames: 0,
    drawImages: 0,
    chunkBuilds: 0,
    levelBuilds: 0,
    recolors: 0,
    columnUpdates: 0,
    columnPaints: 0,
    prepCells: 0,
    evictions: 0,
  };
  private lastSkipReason: string | null = null;
  private lastLevel: readonly [number, number] | null = null;

  constructor(private readonly createBitmap: HeatmapCellRasterBitmapFactory) {}

  /** Test hook: the cache byte budget. */
  setBudgetBytesForTest(bytes: number): void {
    this.budgetBytes = bytes;
  }

  /** Bytes held by cell values and level bitmaps. */
  reservedBytes(): number {
    return this.residentBytes;
  }

  getStats(): HeatmapCellRasterStats {
    return {
      ...this.stats,
      residentChunks: this.chunks.size,
      residentBytes: this.residentBytes,
      lastSkipReason: this.lastSkipReason,
      lastLevel: this.lastLevel,
    };
  }

  /** Drops every chunk and bitmap. */
  release(): void {
    for (const chunk of this.chunks.values()) this.freeChunk(chunk);
    this.chunks.clear();
    this.residentBytes = 0;
    CHART_RASTER_BUDGET.report(this, 0);
    this.refusedChunkBytes.clear();
    this.syncKey = "";
    this.syncedTailRevision = -1;
    this.syncedBarCount = -1;
    this.syncedLiveBarIndex = -1;
  }

  draw(target: HeatmapCellRasterTarget, frame: GpuNativeHeatmapResidentFrame, plot: HeatmapCellRasterPlot): HeatmapCellRasterResult {
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      return this.submit(target, frame, plot);
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.cpu.heatmap.cellRaster.draw.ms", performance.now() - startedAt);
    }
  }

  private skip(reason: string): HeatmapCellRasterResult {
    this.lastSkipReason = reason;
    incrementPerformanceCounter(`chart.cpu.heatmap.cellRaster.skip.${reason}`);
    return "skipped";
  }

  private submit(target: HeatmapCellRasterTarget, frame: GpuNativeHeatmapResidentFrame, plot: HeatmapCellRasterPlot): HeatmapCellRasterResult {
    const view = frame.view;
    const finite = Number.isFinite;
    if (!Number.isInteger(frame.barCount) || frame.barCount < 0) return this.skip("invalid");
    if (!finite(frame.priceOrigin) || !(frame.bucketStep > 0) || !finite(frame.bucketStep)) return this.skip("invalid");
    if (!finite(view.offsetX) || !(view.colWidth > 0) || !finite(view.colWidth)) return this.skip("invalid");
    if (!finite(view.priceTop) || !(view.pricePerPx > 0) || !finite(view.pricePerPx)) return this.skip("invalid");
    if (!finite(frame.floor) || !finite(frame.ceiling) || !finite(frame.threshold)) return this.skip("invalid");
    if (!(plot.width > 0) || !(plot.height > 0)) return this.skip("invalid");
    const forEachBarCell = frame.forEachBarCell;
    if (typeof forEachBarCell !== "function") return this.skip("invalid");
    const lx = heatmapCellRasterLevel(view.colWidth, MAX_LEVEL_X);
    if (lx < 0) return this.skip("barsPerPixel");
    const rowHeight = frame.bucketStep / view.pricePerPx;
    const ly = heatmapCellRasterLevel(rowHeight, MAX_LEVEL_Y);
    if (ly < 0) return this.skip("rowsPerPixel");
    const source: HeatmapTextureCellSource = {
      forEachBarCell: (barIndex, visit) => forEachBarCell(barIndex, (priceStart, value) => visit(priceStart, value)),
    };

    this.frameCounter++;
    this.syncTail(frame, source);
    this.lastLevel = [lx, ly];

    const texW = view.colWidth * (1 << lx);
    const base = plot.left + view.offsetX;
    const right = plot.left + plot.width;
    const bottom = plot.top + plot.height;
    const done = (): HeatmapCellRasterResult => {
      this.stats.frames++;
      incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.frames");
      this.lastSkipReason = null;
      return "drawn";
    };
    if (frame.barCount === 0) return done();
    const firstBar = Math.max(0, Math.floor((plot.left - base) / view.colWidth) - (1 << lx));
    const lastBar = Math.min(frame.barCount - 1, Math.floor((right - base) / view.colWidth));
    if (lastBar < firstBar) return done();
    const firstChunk = Math.floor(firstBar / HEATMAP_TEXTURE_CHUNK_BARS);
    const lastChunk = Math.floor(lastBar / HEATMAP_TEXTURE_CHUNK_BARS);
    const needed = new Set<number>();
    for (let c = firstChunk; c <= lastChunk; c++) needed.add(c);
    for (const index of needed) {
      const ready = this.ensureChunk(index, frame, source, needed);
      if (ready !== true) return this.skip(ready);
    }

    const floor = frame.floor;
    const ceiling = frame.ceiling;
    const threshold = frame.threshold;
    const opacity = frame.opacity;
    const colorKey = `${floor}|${ceiling}|${threshold}|${opacity}|${heatmapPaletteKey(frame.palette)}`;
    const lut = getHeatmapPackedRgbaLut(1, opacity, frame.palette);
    const draws: Array<{ level: LevelState; sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number }> = [];
    for (let index = firstChunk; index <= lastChunk; index++) {
      const chunk = this.chunks.get(index);
      if (!chunk || !chunk.values || chunk.rowCount === 0) continue;
      const levelY = Math.min(ly, Math.ceil(Math.log2(Math.max(1, chunk.rowCount))));
      const texH = rowHeight * 2 ** levelY;
      const level = this.ensureLevel(chunk, lx, levelY, colorKey, lut, floor, ceiling, threshold, needed);
      if (typeof level === "string") return this.skip(level);
      const x0 = base + chunk.startBar * view.colWidth;
      const filledTexels = Math.ceil(chunk.filledColumns / (1 << lx));
      if (filledTexels <= 0) continue;
      const i0 = Math.max(0, Math.floor((plot.left - x0) / texW));
      const i1 = Math.min(filledTexels - 1, Math.floor((right - x0) / texW));
      if (i1 < i0) continue;
      const topPrice = frame.priceOrigin + (chunk.rowBase + level.height * 2 ** levelY) * frame.bucketStep;
      const yTop = plot.top + (view.priceTop - topPrice) / view.pricePerPx;
      const j0 = Math.max(0, Math.floor((plot.top - yTop) / texH));
      const j1 = Math.min(level.height - 1, Math.floor((bottom - yTop) / texH));
      if (j1 < j0) continue;
      const sw = i1 - i0 + 1;
      const sh = j1 - j0 + 1;
      draws.push({ level, sx: i0, sy: j0, sw, sh, dx: x0 + i0 * texW, dy: yTop + j0 * texH, dw: sw * texW, dh: sh * texH });
    }
    if (draws.length > 0) {
      target.save();
      try {
        target.beginPath();
        target.rect(plot.left, plot.top, plot.width, plot.height);
        target.clip();
        target.imageSmoothingEnabled = false;
        for (const d of draws) {
          target.drawImage(d.level.bitmap as unknown as CanvasImageSource, d.sx, d.sy, d.sw, d.sh, d.dx, d.dy, d.dw, d.dh);
          this.stats.drawImages++;
          incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.drawImages");
        }
      } finally {
        target.restore();
      }
    }
    return done();
  }

  /** Same change detection as the WebGL2 texture scene: whole reset, or changed bar columns. */
  private syncTail(frame: GpuNativeHeatmapResidentFrame, source: HeatmapTextureCellSource): void {
    const key = `${frame.syncGeneration}|${frame.dataKey}|${frame.priceOrigin}|${frame.bucketStep}`;
    const resync = (): void => {
      this.release();
      this.syncKey = key;
      this.syncedTailRevision = frame.tailSyncRevision;
      this.syncedBarCount = frame.barCount;
      this.syncedLiveBarIndex = frame.liveBarIndex;
    };
    if (key !== this.syncKey || frame.barCount < this.syncedBarCount) {
      resync();
      return;
    }
    const changed = frame.tailSyncRevision !== this.syncedTailRevision
      || frame.barCount !== this.syncedBarCount
      || frame.liveBarIndex !== this.syncedLiveBarIndex;
    if (!changed) return;
    let dirtyFrom = Number.POSITIVE_INFINITY;
    if (frame.dirtyFromBarIndex !== undefined) dirtyFrom = Math.min(dirtyFrom, frame.dirtyFromBarIndex);
    if (this.syncedLiveBarIndex >= 0) dirtyFrom = Math.min(dirtyFrom, this.syncedLiveBarIndex);
    if (frame.liveBarIndex >= 0) dirtyFrom = Math.min(dirtyFrom, frame.liveBarIndex);
    if (frame.barCount !== this.syncedBarCount) dirtyFrom = Math.min(dirtyFrom, Math.max(0, this.syncedBarCount - 1));
    this.syncedTailRevision = frame.tailSyncRevision;
    this.syncedBarCount = frame.barCount;
    this.syncedLiveBarIndex = frame.liveBarIndex;
    if (!Number.isFinite(dirtyFrom)) {
      resync();
      return;
    }
    for (const chunk of [...this.chunks.values()]) {
      const from = Math.max(dirtyFrom, chunk.startBar);
      const to = Math.min(frame.barCount, chunk.startBar + HEATMAP_TEXTURE_CHUNK_BARS);
      if (from >= to) continue;
      if (!this.updateColumns(chunk, from, to, frame, source)) this.deleteChunk(chunk);
    }
  }

  /** Rewrites bars [from, to) of a chunk: values, then one ranged bitmap write per built level. */
  private updateColumns(
    chunk: ChunkState,
    from: number,
    to: number,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
  ): boolean {
    const values = chunk.values;
    if (!values || chunk.rowCount === 0) return false;
    for (let bar = from; bar < to; bar++) {
      const cells = readHeatmapTextureBar(source, bar, frame.priceOrigin, frame.bucketStep);
      if (!cells) return false;
      const col = bar - chunk.startBar;
      for (let r = 0; r < chunk.rowCount; r++) values[r * HEATMAP_TEXTURE_CHUNK_BARS + col] = HEATMAP_TEXTURE_ABSENT;
      for (let i = 0; i < cells.buckets.length; i++) {
        const row = cells.buckets[i] - chunk.rowBase;
        if (row < 0 || row >= chunk.rowCount) return false;
        const v = Math.fround(cells.values[i]);
        const at = row * HEATMAP_TEXTURE_CHUNK_BARS + col;
        if (v > values[at]) values[at] = v;
      }
      this.stats.prepCells += cells.buckets.length;
      incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.prepCells", cells.buckets.length);
    }
    chunk.filledColumns = Math.max(chunk.filledColumns, to - chunk.startBar);
    for (const level of chunk.levels.values()) {
      const texFrom = (from - chunk.startBar) >> level.lx;
      const texTo = ((to - 1 - chunk.startBar) >> level.lx) + 1;
      reduceHeatmapCellLevel(values, chunk.filledColumns, chunk.rowCount, level.lx, level.ly, level.values, texFrom, texTo);
      if (level.colorKey === "") continue;
      const texCols = texTo - texFrom;
      if (texCols <= 0) continue;
      const [floor, ceiling, threshold, lut] = this.colorParams(level.colorKey, frame);
      this.paint(level, texFrom, texTo, lut, floor, ceiling, threshold);
      this.stats.columnUpdates += texCols;
      this.stats.columnPaints++;
      incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.columnUpdates", texCols);
      incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.columnPaints");
    }
    return true;
  }

  /** Color inputs a level was last painted with; it keeps them until the next draw recolors it. */
  private colorParams(colorKey: string, frame: GpuNativeHeatmapResidentFrame): [number, number, number, Uint32Array] {
    const [floor, ceiling, threshold, opacity] = colorKey.split("|", 4).map(Number);
    return [floor, ceiling, threshold, getHeatmapPackedRgbaLut(1, opacity, frame.palette)];
  }

  private freeChunk(chunk: ChunkState): void {
    for (const level of chunk.levels.values()) {
      try {
        level.bitmap.width = 0;
        level.bitmap.height = 0;
      } catch {
        // Test doubles may keep fixed dimensions.
      }
    }
    chunk.levels.clear();
  }

  private deleteChunk(chunk: ChunkState): void {
    this.freeChunk(chunk);
    this.residentBytes -= chunk.bytes;
    CHART_RASTER_BUDGET.report(this, this.residentBytes);
    this.chunks.delete(chunk.index);
  }

  private makeRoom(bytes: number, needed: ReadonlySet<number>): boolean {
    const budget = CHART_RASTER_BUDGET.allowance(this, this.budgetBytes);
    if (bytes > budget) return false;
    const evict = pickHeatmapTextureEvictions(
      [...this.chunks.values()].map((c) => ({ key: c.index, bytes: c.bytes, lastUsed: c.lastUsed })),
      needed,
      this.residentBytes,
      bytes,
      budget,
    );
    if (evict === null) return false;
    for (const key of evict) {
      const victim = this.chunks.get(key);
      if (!victim) continue;
      this.deleteChunk(victim);
      this.stats.evictions++;
      incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.evictions");
    }
    return true;
  }

  private ensureChunk(
    index: number,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
    needed: ReadonlySet<number>,
  ): true | string {
    const existing = this.chunks.get(index);
    if (existing) {
      existing.lastUsed = this.frameCounter;
      return true;
    }
    // A chunk the budget refused is not packed again on every frame only to be refused again.
    const refusedBytes = this.refusedChunkBytes.get(index);
    if (refusedBytes !== undefined && !this.makeRoom(refusedBytes, needed)) return "budget";
    this.refusedChunkBytes.delete(index);
    const startBar = index * HEATMAP_TEXTURE_CHUNK_BARS;
    const holdsLiveTail = frame.barCount - 1 < startBar + HEATMAP_TEXTURE_CHUNK_BARS;
    const packed = packHeatmapTextureChunk(
      source,
      startBar,
      frame.barCount,
      frame.priceOrigin,
      frame.bucketStep,
      heatmapTextureAtlasRows(HEATMAP_CELL_RASTER_MAX_ROWS),
      holdsLiveTail ? HEATMAP_TEXTURE_LIVE_ROW_PAD : 0,
    );
    if (packed === "off-grid") return "offGrid";
    if (packed === "too-tall" || packed.rowCount > HEATMAP_CELL_RASTER_MAX_ROWS) return "rows";
    this.stats.prepCells += packed.cells;
    incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.prepCells", packed.cells);
    const values = packed.texels ? packed.texels.slice(0, HEATMAP_TEXTURE_CHUNK_BARS * packed.rowCount) : null;
    const bytes = values ? values.byteLength : 0;
    if (!this.makeRoom(bytes, needed)) {
      this.refusedChunkBytes.set(index, bytes);
      return "budget";
    }
    this.chunks.set(index, {
      index,
      startBar,
      filledColumns: packed.filledColumns,
      rowBase: packed.rowBase,
      rowCount: packed.rowCount,
      values,
      levels: new Map(),
      bytes,
      lastUsed: this.frameCounter,
    });
    this.residentBytes += bytes;
    CHART_RASTER_BUDGET.report(this, this.residentBytes);
    this.stats.chunkBuilds++;
    incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.chunkBuilds");
    return true;
  }

  /** The level bitmap for (lx, ly), built or recolored only when needed. */
  private ensureLevel(
    chunk: ChunkState,
    lx: number,
    ly: number,
    colorKey: string,
    lut: Uint32Array,
    floor: number,
    ceiling: number,
    threshold: number,
    needed: ReadonlySet<number>,
  ): LevelState | string {
    const values = chunk.values;
    if (!values) return "invalid";
    const key = `${lx},${ly}`;
    let level = chunk.levels.get(key);
    if (!level) {
      const width = HEATMAP_TEXTURE_CHUNK_BARS >> lx;
      const height = Math.ceil(chunk.rowCount / 2 ** ly);
      // Bitmap pixels plus the level's values.
      const levelBytes = width * height * 8;
      if (!this.makeRoom(levelBytes, needed)) return "budget";
      const bitmap = this.createBitmap(width, height);
      const ctx = bitmap?.getContext("2d") ?? null;
      if (!bitmap || !ctx) return "canvas";
      const levelValues = new Float32Array(width * height);
      reduceHeatmapCellLevel(values, chunk.filledColumns, chunk.rowCount, lx, ly, levelValues);
      level = { lx, ly, width, height, values: levelValues, bitmap, ctx, colorKey: "" };
      chunk.levels.set(key, level);
      chunk.bytes += levelBytes;
      this.residentBytes += levelBytes;
      CHART_RASTER_BUDGET.report(this, this.residentBytes);
      this.stats.levelBuilds++;
      incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.levelBuilds");
    }
    if (level.colorKey !== colorKey) {
      this.paint(level, 0, level.width, lut, floor, ceiling, threshold);
      if (level.colorKey !== "") {
        this.stats.recolors++;
        incrementPerformanceCounter("chart.cpu.heatmap.cellRaster.recolors");
      }
      level.colorKey = colorKey;
    }
    return level;
  }

  /** Colors texel columns [from, to) of a level into its bitmap (row 0 of the values is the bottom row). */
  private paint(level: LevelState, from: number, to: number, lut: Uint32Array, floor: number, ceiling: number, threshold: number): void {
    const w = to - from;
    if (w <= 0 || level.height <= 0) return;
    const image = level.ctx.createImageData(w, level.height);
    const u32 = new Uint32Array(image.data.buffer, image.data.byteOffset, w * level.height);
    for (let j = 0; j < level.height; j++) {
      const y = level.height - 1 - j;
      const src = j * level.width;
      for (let i = from; i < to; i++) {
        u32[y * w + (i - from)] = heatmapCellRasterColor(level.values[src + i], lut, floor, ceiling, threshold);
      }
    }
    level.ctx.putImageData(image, from, 0);
  }
}
