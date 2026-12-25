// The WebGL2 heatmap shader's coverage and max rule, written in JS (CE #542).
//
// The shader runs only on the GPU, so unit tests read the packed chunk textures
// through this copy and compare the result with every cell rectangle.
import { HEATMAP_TEXTURE_ABSENT, HEATMAP_TEXTURE_CHUNK_BARS } from "../../dist/features/chart/heatmap/gpu/heatmapTextureChunks.js";

/**
 * Local bar range [first, last] whose drawn rectangle (width max(1, colWidth))
 * contains the point x, relative to a chunk starting at x0.
 */
function heatmapTextureBarRange(x, x0, colWidth) {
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
function heatmapTextureRowRange(y, yTopRow, rowsPerPx, rowCount) {
  const t = rowCount - (y - yTopRow) * rowsPerPx;
  const first = Math.ceil(t - 1);
  // At most one bucket per pixel the rectangles tile the axis: exactly one row.
  if (rowsPerPx <= 1) return [first, first];
  const last = Math.ceil(t - 1 + rowsPerPx) - 1;
  return [first, last];
}

/** Max over level-0 rows [first, last] of one column, through the pyramid. */
export function heatmapTextureColumnMax(read, column, rowCount, first, last) {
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

/**
 * The shader's rule for the pixel whose center is (x, y): the max value of
 * every cell whose drawn rectangle contains the center, or
 * HEATMAP_TEXTURE_ABSENT. `previous` is the chunk to the left, read for bars
 * left of `current` when a pixel straddles the chunk edge. A chunk is
 * `{ geometry, rowCount, filledColumns, read(column, atlasRow) }`.
 */
export function sampleHeatmapTextureMax(current, previous, x, y) {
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
