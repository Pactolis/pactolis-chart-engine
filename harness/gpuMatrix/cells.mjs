// Deterministic order book cells for the #649 storage experiments: a drifting
// price, a band of levels around it and a few walls that stay for many bars.
export const BARS = 4000;
export const ROWS = 900;
export const STEP = 25;
export const ORIGIN = 50000;
export const FLOOR = 100;
export const CEILING = 1000;

function random(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
}

/** Columns of [row, value] pairs sorted by row; `cells` levels per bar. */
export function buildCells(cells, bars = BARS) {
  const rand = random(649);
  const walls = Array.from({ length: Math.max(1, cells >> 3) }, () => ({ row: Math.floor(rand() * ROWS), value: 200 + rand() * 1500, until: rand() * 400 }));
  let price = ROWS / 2;
  return Array.from({ length: bars }, (_, bar) => {
    price = Math.min(ROWS - 200, Math.max(200, price + (rand() - 0.5) * 12));
    const column = new Map();
    for (const wall of walls) {
      if (bar > wall.until) Object.assign(wall, { row: Math.floor(price + (rand() - 0.5) * 380), value: 200 + rand() * 1500, until: bar + rand() * 400 });
      column.set(wall.row, wall.value);
    }
    for (let i = 0; column.size < cells && i < cells * 4; i++) {
      column.set(Math.floor(price + (rand() + rand() - 1) * 199), FLOOR + rand() * rand() * 500);
    }
    return [...column].sort((a, b) => a[0] - b[0]);
  });
}

/** The engine's resident frame over the same cells. */
export function residentFrame(columns, view) {
  const read = columns.map(column => column.map(([row, value]) => ({ priceStart: ORIGIN + row * STEP, value, liveEligible: false })));
  return {
    syncGeneration: 1, tailSyncRevision: 1, barCount: columns.length, liveBarIndex: -1,
    priceOrigin: ORIGIN, bucketStep: STEP, dataKey: "cells", view,
    visibleRange: [0, columns.length - 1], readBarCells: i => read[i],
    forEachBarCell: (i, visit) => { for (const c of read[i]) visit(c.priceStart, c.value, false); return read[i].length; },
    floor: FLOOR, threshold: FLOOR, ceiling: CEILING, opacity: 0.85, palette: "viridis",
  };
}

/** The view of frame `i`: a slow pan that keeps the newest bar near the right edge. */
export function viewAt(row, i, width, height) {
  const rowsPerPx = row.width >= 4 ? 0.4 : ROWS / height;
  return {
    offsetX: width - BARS * row.width - 0.25 - (i % 32) * 0.375 + (row.width >= 4 ? 1200 : 0),
    colWidth: row.width, priceTop: ORIGIN + (rowsPerPx < 1 ? 0.7 : 1) * ROWS * STEP, pricePerPx: rowsPerPx * STEP,
  };
}
