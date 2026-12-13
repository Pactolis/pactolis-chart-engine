import test from "node:test";
import assert from "node:assert/strict";

const {
  alignVenueSeriesToHourEnd,
  buildHourlyFundingTimeline,
} = await import("../dist/features/indicators/builtins/fundingRegime.js");

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

function referenceHourlyTimeline(response, selectedVenues, zSource, fromMs, toMs, asOfTime) {
  if (!(toMs > fromMs)) return [];
  const startHourEnd = Math.floor(fromMs / HOUR_MS) * HOUR_MS;
  const endHourEnd = Math.ceil(toMs / HOUR_MS) * HOUR_MS;
  const venueSet = new Set(selectedVenues);
  const activeSeries = response.series.filter((s) => venueSet.has(s.venue));
  if (!activeSeries.length || zSource === "aggregate") {
    return buildHourlyFundingTimeline(response, selectedVenues, zSource, fromMs, toMs, asOfTime);
  }
  const out = [];
  for (let hourEnd = startHourEnd; hourEnd <= endHourEnd; hourEnd += HOUR_MS) {
    let rateSum = 0;
    let rateCount = 0;
    let settledSum = 0;
    let settledCount = 0;
    let predSum = 0;
    let predCount = 0;
    let hasEvent = false;
    let hasSettledRow = false;
    let minIntervalHours = 8;
    for (const venueSeries of activeSeries) {
      const aligned = alignVenueSeriesToHourEnd(venueSeries, hourEnd, asOfTime);
      if (!aligned) continue;
      if (aligned.isExactSettlement) hasEvent = true;
      if (!aligned.isCurrent) hasSettledRow = true;
      if (aligned.intervalHours !== undefined && aligned.intervalHours < minIntervalHours) {
        minIntervalHours = aligned.intervalHours;
      }
      if (Number.isFinite(aligned.rate8h)) { rateSum += aligned.rate8h; rateCount += 1; }
      if (Number.isFinite(aligned.settledRate8h)) { settledSum += aligned.settledRate8h; settledCount += 1; }
      if (Number.isFinite(aligned.currentRate8h)) { predSum += aligned.currentRate8h; predCount += 1; }
    }
    if (rateCount === 0 && predCount === 0) continue;
    const fundingRate = rateCount > 0 ? rateSum / rateCount : Number.NaN;
    const settledRate = settledCount > 0 ? settledSum / settledCount : Number.NaN;
    const predictedFundingRate = predCount > 0 ? predSum / predCount : Number.NaN;
    const spread = Number.isFinite(predictedFundingRate) && Number.isFinite(settledRate)
      ? predictedFundingRate - settledRate
      : Number.NaN;
    out.push({
      t: hourEnd,
      fundingRate,
      predictedFundingRate,
      spread,
      isEvent: hasEvent && Number.isFinite(fundingRate),
      isLiveOnly: !hasSettledRow && predCount > 0,
      eventDurationMs: minIntervalHours * HOUR_MS,
    });
  }
  return out;
}

function buildVenueSettledData(days, opts = {}) {
  const fromMs = T0;
  const toMs = fromMs + days * DAY_MS;
  const venues = ["binancef", "bybitf", "okxf", "hyperliquid"];
  const reads = { count: 0 };
  const series = venues.map((venue, vIdx) => {
    const stepHours = opts.variableIntervals && vIdx === 3 ? 1 : vIdx === 2 ? 4 : 8;
    const raw = [];
    let j = 0;
    for (let t = fromMs; t <= toMs; t += stepHours * HOUR_MS) {
      const item = {
        t,
        rate8h: Math.cos(j + vIdx) * 0.0001,
        intervalHours: stepHours,
      };
      raw.push(item);
      if (opts.equalTimestamps && j % 11 === 5) {
        raw.push({ t, rate8h: Math.sin(j + vIdx) * 0.0002, intervalHours: stepHours });
      }
      j++;
    }
    if (opts.unsorted && vIdx === 1 && raw.length >= 6) {
      const tmp = raw[2];
      raw[2] = raw[4];
      raw[4] = tmp;
    }
    const settled = new Proxy(raw, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          reads.count += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return {
      venue,
      intervalHours: stepHours,
      settled,
      current: opts.current === false ? undefined : { t: toMs + 30 * 60_000, rate8h: 0.00025 + vIdx * 0.00001 },
    };
  });
  return {
    reads,
    response: {
      market: "BTCUSDT",
      from: fromMs,
      to: toMs + HOUR_MS,
      venues,
      series,
      aggregate: opts.aggregate ?? undefined,
    },
    fromMs,
    toMs: toMs + HOUR_MS,
  };
}

test("#606: linear O(S + H*V) read scaling when history doubles from 30d to 240d", () => {
  const counts = [];
  for (const days of [30, 60, 120, 240]) {
    const { reads, response, fromMs, toMs } = buildVenueSettledData(days);
    const timeline = buildHourlyFundingTimeline(
      response,
      ["binancef", "bybitf", "okxf", "hyperliquid"],
      "venues",
      fromMs,
      toMs,
    );
    assert.ok(timeline.length > days * 20);
    counts.push({ days, reads: reads.count });
  }
  for (let i = 1; i < counts.length; i++) {
    const ratio = counts[i].reads / counts[i - 1].reads;
    assert.ok(
      ratio >= 1.5 && ratio <= 2.3,
      `doubling history ${counts[i - 1].days}d->${counts[i].days}d must scale ~2x linearly, got ${ratio.toFixed(2)}x (${counts[i - 1].reads} -> ${counts[i].reads})`,
    );
  }
});

test("#606: cursor alignment matches brute-force reference across asOfTime, ties, carry limits, live current, unsorted fallback, empty data, and aggregate fallback", () => {
  // 1. Mixed variable intervals + equal timestamps + live prediction + asOfTime cutoff
  const mixed = buildVenueSettledData(45, { variableIntervals: true, equalTimestamps: true });
  const asOf = mixed.fromMs + 22 * DAY_MS + 1_200_000;
  const cursorOut = buildHourlyFundingTimeline(
    mixed.response,
    ["binancef", "bybitf", "okxf", "hyperliquid"],
    "venues",
    mixed.fromMs,
    mixed.toMs,
    asOf,
  );
  const refOut = referenceHourlyTimeline(
    mixed.response,
    ["binancef", "bybitf", "okxf", "hyperliquid"],
    "venues",
    mixed.fromMs,
    mixed.toMs,
    asOf,
  );
  assert.deepEqual(cursorOut, refOut);

  // 2. Carry expiry gap + empty series
  const sparseResponse = {
    market: "BTCUSDT",
    from: T0,
    to: T0 + 30 * HOUR_MS,
    venues: ["binancef", "bybitf"],
    series: [
      {
        venue: "binancef",
        intervalHours: 8,
        settled: [
          { t: T0 + 1 * HOUR_MS, rate8h: 0.0001, intervalHours: 4 },
          { t: T0 + 1 * HOUR_MS, rate8h: 0.0002, intervalHours: 8 },
          { t: T0 + 24 * HOUR_MS, rate8h: -0.0003, intervalHours: 8 },
        ],
        current: { t: T0 + 25 * HOUR_MS + 600_000, rate8h: 0.0004 },
      },
      { venue: "bybitf", intervalHours: 8, settled: [] },
    ],
  };
  assert.deepEqual(
    buildHourlyFundingTimeline(sparseResponse, ["binancef", "bybitf"], "venues", T0, T0 + 30 * HOUR_MS),
    referenceHourlyTimeline(sparseResponse, ["binancef", "bybitf"], "venues", T0, T0 + 30 * HOUR_MS),
  );

  // 3. Unsorted fallback matches reference safely
  const unsorted = buildVenueSettledData(14, { unsorted: true });
  assert.deepEqual(
    buildHourlyFundingTimeline(unsorted.response, ["binancef", "bybitf", "okxf", "hyperliquid"], "venues", unsorted.fromMs, unsorted.toMs),
    referenceHourlyTimeline(unsorted.response, ["binancef", "bybitf", "okxf", "hyperliquid"], "venues", unsorted.fromMs, unsorted.toMs),
  );

  // 4. Short aggregate fallback to venues uses cursor alignment cleanly
  const withShortAgg = {
    ...mixed.response,
    aggregate: {
      points: [{ t: mixed.fromMs + HOUR_MS, rate8h: 0.0001 }],
      excludedVenues: [],
      source: "backend-oi",
    },
  };
  assert.deepEqual(
    buildHourlyFundingTimeline(withShortAgg, ["binancef", "bybitf", "okxf", "hyperliquid"], "aggregate", mixed.fromMs, mixed.toMs),
    buildHourlyFundingTimeline(withShortAgg, ["binancef", "bybitf", "okxf", "hyperliquid"], "venues", mixed.fromMs, mixed.toMs),
  );
});
