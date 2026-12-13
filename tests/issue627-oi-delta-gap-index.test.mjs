import test from "node:test";
import assert from "node:assert/strict";

const { computeBarOiDeltas } = await import("../dist/core/analysis/oiDeltaProfile.js");

const MIN_5 = 5 * 60_000;
const T0 = Date.UTC(2026, 3, 1, 0, 0, 0);

function makeBars(count = 1000) {
  const bars = new Array(count);
  for (let i = 0; i < count; i++) {
    bars[i] = {
      startTime: T0 + i * MIN_5,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 100,
      delta: 0,
      count: 1,
      cells: new Map(),
      hasRef: true,
      cellRevision: 0,
    };
  }
  return bars;
}

function makeSparseGapDataset(gapCountPerVenue) {
  let gapFromReads = 0;
  const rawGaps = [];
  const venues = ["binance", "bybit", "okx", "hyperliquid"].map((venue) => {
    const skipIndices = new Set();
    const gaps = [];
    for (let j = 0; j < gapCountPerVenue; j++) {
      const i = 4 * j + 1;
      skipIndices.add(i);
      const fromVal = T0 + i * MIN_5;
      const toVal = T0 + (i + 1) * MIN_5;
      rawGaps.push({ from: fromVal, to: toVal });
      const g = {};
      Object.defineProperty(g, "from", {
        enumerable: true,
        get() {
          gapFromReads++;
          return fromVal;
        },
      });
      Object.defineProperty(g, "to", {
        enumerable: true,
        get() {
          return toVal;
        },
      });
      gaps.push(g);
    }
    const points = [];
    for (let i = 0; i < 1001; i++) {
      if (skipIndices.has(i)) continue;
      points.push({ time: T0 + i * MIN_5, value: 1000 + i * 2 });
    }
    return { venue, points, gaps };
  });
  return {
    resp: {
      status: "ok",
      unit: "base",
      resolution: "5m",
      venues,
      source: "backend",
    },
    getGapFromReads: () => gapFromReads,
    rawGapsPerVenue: rawGaps.slice(0, gapCountPerVenue),
  };
}

function linearReferenceDeltas(bars, resp) {
  const inGap = (time, gaps, allowAt) => {
    if (!gaps) return false;
    for (const g of gaps) {
      if (time >= g.from && time < g.to) {
        if (allowAt !== undefined && time === allowAt && time === g.from) continue;
        return true;
      }
    }
    return false;
  };
  const overlapsGap = (start, end, gaps) => {
    if (!gaps) return false;
    for (const g of gaps) {
      if (g.from < end && g.to > start) return true;
    }
    return false;
  };
  const latestValid = (pts, minExcl, maxIncl, vGaps, rGaps) => {
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      if (p.time > maxIncl) continue;
      if (p.time <= minExcl) return null;
      if (Number.isFinite(p.value) && !inGap(p.time, vGaps, maxIncl) && !inGap(p.time, rGaps, maxIncl)) {
        return p;
      }
    }
    return null;
  };
  return bars.map((bar) => {
    const start = bar.startTime;
    const end = start + MIN_5;
    let sum = 0;
    let covered = 0;
    for (const v of resp.venues) {
      if (overlapsGap(start, end, v.gaps) || overlapsGap(start, end, resp.gaps)) continue;
      const s = latestValid(v.points, start - MIN_5, start, v.gaps, resp.gaps);
      if (!s) continue;
      const e = latestValid(v.points, start, end, v.gaps, resp.gaps);
      if (!e) continue;
      sum += e.value - s.value;
      covered++;
    }
    return covered > 0 ? sum : null;
  });
}

test("#627: indexed gap checks match coverage [1000, 980, 900, 800] with bounded gap.from reads", () => {
  const bars = makeBars(1000);
  const cases = [
    [0, 1000],
    [10, 980],
    [50, 900],
    [100, 800],
  ];

  for (const [gapCount, expectedCovered] of cases) {
    const ds = makeSparseGapDataset(gapCount);
    const result = computeBarOiDeltas(bars, MIN_5, ds.resp, ["binance", "bybit", "okx", "hyperliquid"]);
    const reads = ds.getGapFromReads();

    assert.equal(result.coveredBarCount, expectedCovered, `G=${gapCount} coveredBarCount`);
    if (gapCount === 0) {
      assert.equal(reads, 0);
    } else {
      assert.equal(reads, gapCount * 4, `G=${gapCount} must read each gap.from only once during index build (was up to 1,060,200)`);
    }

    // Compare against plain reference using snapshot raw gaps (without inflating getter counts above)
    const refResp = {
      ...ds.resp,
      venues: ds.resp.venues.map((v) => ({ ...v, gaps: ds.rawGapsPerVenue })),
    };
    const expected = linearReferenceDeltas(bars, refResp);
    assert.deepEqual(result.barDeltas, expected, `G=${gapCount} deltas must match linear reference exactly`);
  }
});

test("#627: handles unsorted, strictly overlapping, adjacent boundary gaps, carry fallback, and venue vs response gaps", () => {
  const bars = makeBars(10);

  // Unsorted + overlapping venue gaps + adjacent [t6, t7) + [t7, t8) + response-level gap
  // Also fallback to an older valid point inside (start - res, start] when sample at exact start falls in gap or is NaN
  const resp = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    gaps: [
      { from: T0 + 8 * MIN_5, to: T0 + 9 * MIN_5 },
    ],
    venues: [
      {
        venue: "binance",
        gaps: [
          { from: T0 + 7 * MIN_5, to: T0 + 8 * MIN_5 }, // adjacent to [t6, t7)
          { from: T0 + 6 * MIN_5, to: T0 + 7 * MIN_5 }, // unsorted order; sample at t6 is allowed as endSample for bar 5 [t5, t6)? wait maxIncl=t6 allows gap.from===t6!
          { from: T0 + 3 * MIN_5, to: T0 + 4 * MIN_5 },
          { from: T0 + 2 * MIN_5 + 60_000, to: T0 + 3 * MIN_5 + 60_000 }, // strictly overlaps [3m, 4m)
        ],
        points: [
          { time: T0 + 0 * MIN_5, value: 100 },
          { time: T0 + 0 * MIN_5 + 60_000, value: 105 },
          { time: T0 + 1 * MIN_5, value: 120 },
          { time: T0 + 2 * MIN_5, value: 140 },
          { time: T0 + 5 * MIN_5, value: 200 },
          { time: T0 + 6 * MIN_5, value: 230 },
          { time: T0 + 7 * MIN_5, value: 250 },
          { time: T0 + 8 * MIN_5, value: 270 },
          { time: T0 + 9 * MIN_5, value: 300 },
          { time: T0 + 10 * MIN_5, value: 330 },
        ],
      },
    ],
    source: "backend",
  };

  const actual = computeBarOiDeltas(bars, MIN_5, resp, ["binance"]);
  const expected = linearReferenceDeltas(bars, resp);
  assert.deepEqual(actual.barDeltas, expected);

  // Specifically verify adjacent boundary allowance at t6 (end of bar 5) and exclusion of gap bars 6, 7, 8
  assert.equal(actual.barDeltas[5], 30);
  assert.equal(actual.barDeltas[6], null);
  assert.equal(actual.barDeltas[7], null);
  assert.equal(actual.barDeltas[8], null);
  assert.equal(actual.barDeltas[9], 30);
});

test("#627 rework: open-ended gaps { from: T, to: Infinity } are retained and null subsequent deltas", () => {
  const bars = makeBars(8);
  const points = Array.from({ length: 9 }, (_, i) => ({
    time: T0 + i * MIN_5,
    value: 100 + i * 10,
  }));

  const respOpenVenueGap = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    venues: [{
      venue: "binance",
      gaps: [{ from: T0 + 4 * MIN_5, to: Number.POSITIVE_INFINITY }],
      points,
    }],
    source: "backend",
  };
  const venueResult = computeBarOiDeltas(bars, MIN_5, respOpenVenueGap, ["binance"]);
  assert.deepEqual(venueResult.barDeltas, linearReferenceDeltas(bars, respOpenVenueGap));
  assert.equal(venueResult.barDeltas[3], 10);
  assert.equal(venueResult.barDeltas[4], null);
  assert.equal(venueResult.barDeltas[7], null);

  const respOpenGlobalGap = {
    status: "ok",
    unit: "base",
    resolution: "5m",
    gaps: [{ from: T0 + 5 * MIN_5, to: Number.POSITIVE_INFINITY }],
    venues: [{ venue: "binance", points }],
    source: "backend",
  };
  const globalResult = computeBarOiDeltas(bars, MIN_5, respOpenGlobalGap, ["binance"]);
  assert.deepEqual(globalResult.barDeltas, linearReferenceDeltas(bars, respOpenGlobalGap));
  assert.equal(globalResult.barDeltas[4], 10);
  assert.equal(globalResult.barDeltas[5], null);
  assert.equal(globalResult.barDeltas[7], null);
});
