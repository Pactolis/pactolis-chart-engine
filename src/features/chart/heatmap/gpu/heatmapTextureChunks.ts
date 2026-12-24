// CE #542: CPU side of the WebGL2 heatmap data texture.
//
// The heatmap is a grid: one column per bar, one row per price bucket
// (`priceOrigin + row * bucketStep`). The grid is cut into chunks of
// HEATMAP_TEXTURE_CHUNK_BARS columns; each chunk is one R32F texture whose
// texel holds the cell value, or HEATMAP_TEXTURE_ABSENT where the bar has no
// cell in that bucket (a present zero stays 0, CE #543). Pan and zoom never
// touch these textures: the shader derives everything from uniforms.
//
// Below the level-0 rows the texture stacks a max pyramid over the price axis
// (level l row j = max of level l-1 rows 2j and 2j+1). A pixel that covers
// many price buckets reads at most two texels per level instead of every
// bucket, and the result is still the exact max of the covered cells. The
// pyramid runs along the price axis only, so a column update touches one
// texture column and nothing else.
//
// `sampleHeatmapTextureMax` is the shader's coverage and max rule written in
// TypeScript; unit tests check it against every cell rectangle the old run
// path drew. Nothing here touches WebGL.

/** Bars per chunk texture (its width). */
export const HEATMAP_TEXTURE_CHUNK_BARS = 512;
/** Chunks one frame builds while the chart is in use; the rest wait for the next frames. */
export const HEATMAP_TEXTURE_CHUNKS_PER_FRAME = 1;
/** Texel value of a bucket with no cell; every present value is >= 0. */
export const HEATMAP_TEXTURE_ABSENT = -1;
/**
 * Most bars one device pixel may cover. The default minimum bar spacing
 * (0.05 CSS px) covers at most 21; a narrower spacing uses the run path.
 */
export const HEATMAP_TEXTURE_MAX_BARS_PER_PIXEL = 64;
/** Spare price rows kept above and below the live chunk's cells. */
export const HEATMAP_TEXTURE_LIVE_ROW_PAD = 16;
/** A cell price must sit this close (in buckets) to the bucket grid. */
const GRID_EPSILON = 1e-6;

/** The cells of one bar, as the scene frame exposes them. */
export interface HeatmapTextureCellSource {
  forEachBarCell(barIndex: number, visit: (priceStart: number, value: number) => void): number;
}

/** Rows of every pyramid level for `rows` level-0 rows, level 0 first. */
export function heatmapTextureLevelRows(rows: number): number[] {
  const out: number[] = [];
  if (!(rows > 0)) return out;
  let levelRows = rows;
  for (;;) {
    out.push(levelRows);
    if (levelRows === 1) break;
    levelRows = (levelRows + 1) >> 1;
  }
  return out;
}

/** Texture height holding `rows` level-0 rows and their max pyramid. */
export function heatmapTextureAtlasRows(rows: number): number {
  let total = 0;
  for (const levelRows of heatmapTextureLevelRows(rows)) total += levelRows;
  return total;
}

/** Bucket index of `priceStart`, or null when it is off the bucket grid. */
export function heatmapTextureBucketOf(priceStart: number, priceOrigin: number, bucketStep: number): number | null {
  const exact = (priceStart - priceOrigin) / bucketStep;
  if (!Number.isFinite(exact)) return null;
  const bucket = Math.round(exact);
  if (Math.abs(exact - bucket) > GRID_EPSILON * Math.max(1, Math.abs(bucket))) return null;
  return bucket;
}

/** Rows and size of one chunk, known before any texel is allocated. */
export interface HeatmapTextureChunkExtent {
  readonly startBar: number;
  /** Texture width; HEATMAP_TEXTURE_CHUNK_BARS so new bars fit (a preview has fewer). */
  readonly columns: number;
  /** Bars of this chunk present in the series when measured. */
  readonly filledColumns: number;
  /** Global bucket index of level-0 row 0 (rows grow with price). */
  readonly rowBase: number;
  /** 0 for a chunk without cells: nothing to upload or draw. */
  readonly rowCount: number;
  readonly atlasRows: number;
  /** Cells the chunk holds; the CPU prep work counted by telemetry. */
  readonly cells: number;
}

/** One packed chunk ready for texImage2D (row-major, `columns` wide). */
export interface PackedHeatmapTextureChunk extends HeatmapTextureChunkExtent {
  /** null for a chunk without cells. */
  readonly texels: Float32Array | null;
}

export type HeatmapTexturePackResult = PackedHeatmapTextureChunk | "off-grid" | "too-tall";

/**
 * Reads bars [startBar, min(startBar + CHUNK_BARS, barCount)) and returns the
 * rows they span, without allocating the chunk. `rowPad` spare rows are kept
 * on both sides (the live chunk uses them so a moving price does not force a
 * repack on every update).
 */
export function measureHeatmapTextureChunk(
  source: HeatmapTextureCellSource,
  startBar: number,
  barCount: number,
  priceOrigin: number,
  bucketStep: number,
  maxAtlasRows: number,
  rowPad = 0,
  columns = HEATMAP_TEXTURE_CHUNK_BARS,
): HeatmapTextureChunkExtent | "off-grid" | "too-tall" {
  const filledColumns = Math.max(0, Math.min(columns, barCount - startBar));
  let minBucket = Number.POSITIVE_INFINITY;
  let maxBucket = Number.NEGATIVE_INFINITY;
  let offGrid = false;
  let cells = 0;
  const visit = (priceStart: number, value: number): void => {
    if (offGrid) return;
    const bucket = heatmapTextureBucketOf(priceStart, priceOrigin, bucketStep);
    if (bucket === null || !(value >= 0) || !Number.isFinite(Math.fround(value))) {
      offGrid = true;
      return;
    }
    cells++;
    if (bucket < minBucket) minBucket = bucket;
    if (bucket > maxBucket) maxBucket = bucket;
  };
  for (let col = 0; col < filledColumns && !offGrid; col++) source.forEachBarCell(startBar + col, visit);
  if (offGrid) return "off-grid";
  if (cells === 0) return { startBar, columns, filledColumns, rowBase: 0, rowCount: 0, atlasRows: 0, cells };
  const rowCount = maxBucket - minBucket + 1 + 2 * rowPad;
  const atlasRows = heatmapTextureAtlasRows(rowCount);
  if (atlasRows > maxAtlasRows) return "too-tall";
  return { startBar, columns, filledColumns, rowBase: minBucket - rowPad, rowCount, atlasRows, cells };
}

/** Allocates and fills the texels of a measured chunk; the source must not have changed since. */
export function fillHeatmapTextureChunk(
  source: HeatmapTextureCellSource,
  extent: HeatmapTextureChunkExtent,
  priceOrigin: number,
  bucketStep: number,
): PackedHeatmapTextureChunk {
  const { startBar, columns, filledColumns, rowBase, rowCount, atlasRows } = extent;
  if (rowCount === 0) return { ...extent, texels: null };
  const texels = new Float32Array(columns * atlasRows);
  texels.fill(HEATMAP_TEXTURE_ABSENT);
  let col = 0;
  const visit = (priceStart: number, value: number): void => {
    const at = (Math.round((priceStart - priceOrigin) / bucketStep) - rowBase) * columns + col;
    const texel = Math.fround(value);
    if (texel > texels[at]) texels[at] = texel;
  };
  for (; col < filledColumns; col++) source.forEachBarCell(startBar + col, visit);
  // Pyramid levels row by row, in memory order (see writeHeatmapTextureColumn).
  let src = 0;
  let srcRows = rowCount;
  while (srcRows > 1) {
    const dst = src + srcRows;
    const dstRows = (srcRows + 1) >> 1;
    for (let j = 0; j < dstRows; j++) {
      const a = (src + 2 * j) * columns;
      const b = 2 * j + 1 < srcRows ? a + columns : a;
      const out = (dst + j) * columns;
      for (let c = 0; c < filledColumns; c++) {
        const va = texels[a + c];
        const vb = texels[b + c];
        texels[out + c] = va > vb ? va : vb;
      }
    }
    src = dst;
    srcRows = dstRows;
  }
  return { ...extent, texels };
}

/**
 * The cells of a chunk's preview: one column per `stride` bars, taken from the
 * first of them that has cells. Column 0 is `startBar`.
 */
export function heatmapTexturePreviewSource(
  source: HeatmapTextureCellSource,
  startBar: number,
  barCount: number,
  stride: number,
): HeatmapTextureCellSource {
  return {
    forEachBarCell: (column, visit) => {
      const from = startBar + column * stride;
      for (let bar = from; bar < Math.min(barCount, from + stride); bar++) {
        const count = source.forEachBarCell(bar, visit);
        if (count > 0) return count;
      }
      return 0;
    },
  };
}

/** Measures and fills one chunk (see the two functions above). */
export function packHeatmapTextureChunk(
  source: HeatmapTextureCellSource,
  startBar: number,
  barCount: number,
  priceOrigin: number,
  bucketStep: number,
  maxAtlasRows: number,
  rowPad = 0,
): HeatmapTexturePackResult {
  const extent = measureHeatmapTextureChunk(source, startBar, barCount, priceOrigin, bucketStep, maxAtlasRows, rowPad);
  return typeof extent === "string" ? extent : fillHeatmapTextureChunk(source, extent, priceOrigin, bucketStep);
}

/**
 * Fills one texture column (level 0 and its pyramid) from a bar's cells.
 * Two cells in the same bucket keep the larger value. Returns false when a
 * cell falls outside the chunk's rows (the chunk must be repacked).
 */
export function writeHeatmapTextureColumn(
  out: Float32Array,
  rowBase: number,
  rowCount: number,
  buckets: readonly number[],
  values: readonly number[],
): boolean {
  out.fill(HEATMAP_TEXTURE_ABSENT);
  for (let i = 0; i < buckets.length; i++) {
    const row = buckets[i] - rowBase;
    if (row < 0 || row >= rowCount) return false;
    const value = Math.fround(values[i]);
    if (value > out[row]) out[row] = value;
  }
  let srcOffset = 0;
  let srcRows = rowCount;
  while (srcRows > 1) {
    const dstOffset = srcOffset + srcRows;
    const dstRows = (srcRows + 1) >> 1;
    for (let j = 0; j < dstRows; j++) {
      const a = out[srcOffset + 2 * j];
      const b = 2 * j + 1 < srcRows ? out[srcOffset + 2 * j + 1] : HEATMAP_TEXTURE_ABSENT;
      out[dstOffset + j] = a > b ? a : b;
    }
    srcOffset = dstOffset;
    srcRows = dstRows;
  }
  return true;
}

/** Reads one bar's cells as bucket indices; null when a cell is off the grid. */
export function readHeatmapTextureBar(
  source: HeatmapTextureCellSource,
  barIndex: number,
  priceOrigin: number,
  bucketStep: number,
): { buckets: number[]; values: number[] } | null {
  const buckets: number[] = [];
  const values: number[] = [];
  let offGrid = false;
  source.forEachBarCell(barIndex, (priceStart, value) => {
    if (offGrid) return;
    const bucket = heatmapTextureBucketOf(priceStart, priceOrigin, bucketStep);
    if (bucket === null || !(value >= 0) || !Number.isFinite(Math.fround(value))) {
      offGrid = true;
      return;
    }
    buckets.push(bucket);
    values.push(value);
  });
  return offGrid ? null : { buckets, values };
}

/** Screen geometry of one chunk draw, all in CSS pixels. */
export interface HeatmapTextureChunkGeometry {
  /** x of the chunk's first bar slot: area.left + offsetX + startBar * colWidth. */
  readonly x0: number;
  readonly colWidth: number;
  /** y of the top edge of the chunk's highest row (price rowBase + rowCount). */
  readonly yTopRow: number;
  /** pricePerPx / bucketStep: buckets per CSS pixel. */
  readonly rowsPerPx: number;
}

/** Chunk geometry for a linear view; f64 here, small numbers reach the shader. */
export function heatmapTextureChunkGeometry(
  view: { areaLeft: number; areaTop: number; offsetX: number; colWidth: number; priceTop: number; pricePerPx: number },
  startBar: number,
  rowBase: number,
  rowCount: number,
  priceOrigin: number,
  bucketStep: number,
): HeatmapTextureChunkGeometry {
  const topPrice = priceOrigin + (rowBase + rowCount) * bucketStep;
  return {
    x0: view.areaLeft + view.offsetX + startBar * view.colWidth,
    colWidth: view.colWidth,
    yTopRow: view.areaTop + (view.priceTop - topPrice) / view.pricePerPx,
    rowsPerPx: view.pricePerPx / bucketStep,
  };
}

/**
 * Local bar range [first, last] whose drawn rectangle (width max(1, colWidth))
 * contains the point x, relative to a chunk starting at x0.
 */
export function heatmapTextureBarRange(x: number, x0: number, colWidth: number): [number, number] {
  const last = Math.floor((x - x0) / colWidth);
  // At colWidth >= 1 the rectangles tile the axis: exactly one bar.
  if (colWidth >= 1) return [last, last];
  const first = Math.floor((x - x0 - 1) / colWidth) + 1;
  return [first, last];
}

/**
 * Local row range [first, last] whose drawn rectangle (height
 * max(1, bucketStep / pricePerPx)) contains the point y.
 */
export function heatmapTextureRowRange(y: number, yTopRow: number, rowsPerPx: number, rowCount: number): [number, number] {
  const t = rowCount - (y - yTopRow) * rowsPerPx;
  const first = Math.ceil(t - 1);
  // At most one bucket per pixel the rectangles tile the axis: exactly one row.
  if (rowsPerPx <= 1) return [first, first];
  const last = Math.ceil(t - 1 + rowsPerPx) - 1;
  return [first, last];
}

/** Max over level-0 rows [first, last] of one column, through the pyramid. */
export function heatmapTextureColumnMax(
  read: (column: number, atlasRow: number) => number,
  column: number,
  rowCount: number,
  first: number,
  last: number,
): number {
  let best = HEATMAP_TEXTURE_ABSENT;
  let lo = Math.max(0, first);
  let hi = Math.min(rowCount - 1, last) + 1;
  let offset = 0;
  let levelRows = rowCount;
  while (lo < hi) {
    if (lo & 1) {
      const v = read(column, offset + lo);
      if (v > best) best = v;
      lo++;
    }
    if (hi & 1) {
      hi--;
      const v = read(column, offset + hi);
      if (v > best) best = v;
    }
    lo >>= 1;
    hi >>= 1;
    offset += levelRows;
    levelRows = (levelRows + 1) >> 1;
  }
  return best;
}

/** A chunk as the sampler sees it: geometry plus a texel reader. */
export interface HeatmapTextureSampleChunk {
  readonly geometry: HeatmapTextureChunkGeometry;
  readonly rowCount: number;
  readonly filledColumns: number;
  read(column: number, atlasRow: number): number;
}

/**
 * The shader's rule for the pixel whose center is (x, y): the max value of
 * every cell whose drawn rectangle contains the center, or
 * HEATMAP_TEXTURE_ABSENT. `previous` is the chunk to the left, read for bars
 * left of `current` when a pixel straddles the chunk edge.
 */
export function sampleHeatmapTextureMax(
  current: HeatmapTextureSampleChunk,
  previous: HeatmapTextureSampleChunk | null,
  x: number,
  y: number,
): number {
  const [firstBar, rawLastBar] = heatmapTextureBarRange(x, current.geometry.x0, current.geometry.colWidth);
  const lastBar = Math.min(rawLastBar, current.filledColumns - 1);
  let best = HEATMAP_TEXTURE_ABSENT;
  for (let bar = firstBar; bar <= lastBar; bar++) {
    const chunk = bar >= 0 ? current : previous;
    if (!chunk) continue;
    const column = bar >= 0 ? bar : bar + HEATMAP_TEXTURE_CHUNK_BARS;
    if (column < 0 || column >= chunk.filledColumns || chunk.rowCount === 0) continue;
    const [firstRow, lastRow] = heatmapTextureRowRange(y, chunk.geometry.yTopRow, chunk.geometry.rowsPerPx, chunk.rowCount);
    const v = heatmapTextureColumnMax((c, r) => chunk.read(c, r), column, chunk.rowCount, firstRow, lastRow);
    if (v > best) best = v;
  }
  return best;
}

/** Texture bytes of one chunk (R32F). */
export function heatmapTextureChunkBytes(columns: number, atlasRows: number): number {
  return columns * atlasRows * 4;
}

/**
 * Picks chunks to drop so `needed` more bytes fit in `budget`: oldest use
 * first, never a chunk in `keep`. Returns null when even dropping every
 * other chunk is not enough.
 */
export function pickHeatmapTextureEvictions<K>(
  chunks: ReadonlyArray<{ readonly key: K; readonly bytes: number; readonly lastUsed: number }>,
  keep: ReadonlySet<K>,
  usedBytes: number,
  needed: number,
  budget: number,
): K[] | null {
  if (usedBytes + needed <= budget) return [];
  const candidates = chunks.filter((c) => !keep.has(c.key)).sort((a, b) => a.lastUsed - b.lastUsed);
  const out: K[] = [];
  let used = usedBytes;
  for (const chunk of candidates) {
    if (used + needed <= budget) break;
    out.push(chunk.key);
    used -= chunk.bytes;
  }
  return used + needed <= budget ? out : null;
}
