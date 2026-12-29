/**
 * Binary-searches a point array sorted in ascending `point.index` order.
 */
export function findPointByIndex<T extends { index: number }>(
  points: readonly T[],
  targetIndex: number,
): T | null {
  let lo = 0;
  let hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const point = points[mid];
    const pointIndex = point.index;
    if (pointIndex === targetIndex) return point;
    if (pointIndex < targetIndex) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

/**
 * Returns the last point with `hasData === true` by scanning backwards without copying,
 * falling back to the last point or `null` when empty.
 */
export function findLastPointWithData<T extends { hasData: boolean }>(
  points: readonly T[],
): T | null {
  if (points.length === 0) return null;
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].hasData) return points[i];
  }
  return points[points.length - 1] ?? null;
}

/**
 * Resolves the hovered point by index, or falls back to the last point with data.
 */
export function focusIndicatorPoint<T extends { index: number; hasData: boolean }>(
  points: readonly T[],
  index: number | null,
): T | null {
  if (!points.length) return null;
  if (index !== null) return findPointByIndex(points, index);
  return findLastPointWithData(points);
}

const sourceObjectIds = new WeakMap<object, number>();
let nextSourceObjectId = 1;

function sourceObjectId(value: object): number {
  let id = sourceObjectIds.get(value);
  if (id === undefined) {
    id = nextSourceObjectId++;
    sourceObjectIds.set(value, id);
  }
  return id;
}

/**
 * Builds a cache version key from a source series revision or object identity plus boundary point signatures.
 */
export function buildPointSeriesVersionKey<TPoint>(
  data: { revision?: string | number; points?: readonly TPoint[] },
  pointSignature: (point: TPoint) => string,
): string {
  const pts = data.points ?? [];
  const len = pts.length;
  const bounds = len === 0
    ? "0"
    : `${len}:${pointSignature(pts[0]!)}:${pointSignature(pts[len - 1]!)}`;
  if (data.revision !== undefined) {
    return `rev:${data.revision}:${bounds}`;
  }
  const objId = sourceObjectId(data);
  const ptsId = sourceObjectId(pts);
  if (len === 0) return `obj:${objId}:${ptsId}:0`;
  const mid = len >> 1;
  return `obj:${objId}:${ptsId}:${len}:${pointSignature(pts[0]!)}:${pointSignature(pts[mid]!)}:${pointSignature(pts[len - 1]!)}`;
}
