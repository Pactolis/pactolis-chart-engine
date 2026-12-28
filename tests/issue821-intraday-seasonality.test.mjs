import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  computeIntradaySeasonality,
  INTRADAY_SEASONALITY_DAY_MS,
  INTRADAY_SEASONALITY_HOUR_MS,
} from "../dist/core/analysis/intradaySeasonality.js";

// Source: real 1m BTCUSDT volume rows from Binance Vision futures/um/daily (2026-11-10)
// stored in tests/fixtures/binance-btcusdt-2026-11-10-1m.json, aggregated into 24 canonical UTC hours.
// Multi-day series repeats that real hourly profile across 8 UTC days with deterministic range/volume scaling.
const BINANCE_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/binance-btcusdt-2026-11-10-1m.json", import.meta.url), "utf8"),
);

function realHourlyVolumes() {
  const volumes = new Array(24).fill(0);
  for (const row of BINANCE_FIXTURE.rows) {
    const hour = new Date(row[0]).getUTCHours();
    volumes[hour] += Number(row[1]);
  }
  return volumes;
}

const REAL_HOURLY_VOLUMES = realHourlyVolumes();

function buildMultiDayBars(days, startUtc = Date.UTC(2026, 2, 5, 0, 0, 0)) {
  // Spans US DST spring-forward date (2026-03-08) to guarantee UTC bucketing never shifts.
  const bars = [];
  for (let d = 0; d < days; d++) {
    for (let h = 0; h < 24; h++) {
      const startTime = startUtc + d * INTRADAY_SEASONALITY_DAY_MS + h * INTRADAY_SEASONALITY_HOUR_MS;
      const open = 60000;
      const range = 300 + d * 100 + h * 10;
      bars.push({
        startTime,
        open,
        high: open + range / 2,
        low: open - range / 2,
        close: open + 25,
        volume: REAL_HOURLY_VOLUMES[h] * (1 + d * 0.1),
      });
    }
  }
  return bars;
}

test("CE#821: returns insufficient_history when fewer than 7 UTC days are closed", () => {
  const bars = buildMultiDayBars(6);
  const res = computeIntradaySeasonality(bars);
  assert.equal(res.status, "insufficient_history");
  assert.equal(res.dayCount, 6);
  assert.equal(res.minDays, 7);
  assert.equal(res.latestHour, null);
  assert.equal(res.buckets.length, 24);
});

test("CE#821: buckets into 24 UTC hours, excludes open hour, and excludes latest closed hour from its own percentile", () => {
  const bars = buildMultiDayBars(8);
  // Add an extreme open/incomplete 9th-day bar at hour 23 that must be ignored
  const latestClosed = bars[bars.length - 1];
  const openBar = {
    startTime: latestClosed.startTime + INTRADAY_SEASONALITY_HOUR_MS,
    open: 60000,
    high: 90000,
    low: 30000,
    close: 65000,
    volume: 999_999,
  };
  const now = openBar.startTime + INTRADAY_SEASONALITY_HOUR_MS - 1;
  const res = computeIntradaySeasonality([...bars, openBar], { now });

  assert.equal(res.status, "ok");
  assert.equal(res.dayCount, 8);
  assert.equal(res.totalClosedBars, 8 * 24);
  assert.equal(res.buckets.length, 24);
  assert.ok(res.buckets.every((b) => b.sampleCount === 8));

  // Latest closed bar is day 7, hour 23 (strictly larger range and volume than all 7 prior day 0..6 bars).
  // Excluding itself from its own distribution gives 7 strictly smaller samples => 100th percentile.
  assert.equal(res.latestHour.barTime, latestClosed.startTime);
  assert.equal(res.latestHour.hour, 23);
  assert.equal(res.latestHour.priorSampleCount, 7);
  assert.equal(res.latestHour.rangePctPercentile, 100);
  assert.equal(res.latestHour.volumePercentile, 100);
});

test("CE#821: missing UTC hours stay null/empty instead of being zero-filled", () => {
  const bars = buildMultiDayBars(8).filter((bar) => new Date(bar.startTime).getUTCHours() !== 4);
  const res = computeIntradaySeasonality(bars);
  assert.equal(res.status, "ok");
  const missing = res.buckets[4];
  assert.equal(missing.sampleCount, 0);
  assert.equal(missing.meanRangePct, null);
  assert.equal(missing.medianRangePct, null);
  assert.equal(missing.medianVolume, null);
});

test("CE#821: aggregates closed 15m candles into identical hourly seasonality as pre-aggregated 1h candles", () => {
  const QUARTER_MS = INTRADAY_SEASONALITY_HOUR_MS / 4;
  const VOL_WEIGHTS = [0.1, 0.4, 0.2, 0.3];
  const hourlyBars = buildMultiDayBars(8);
  const bars15m = [];
  const expectedHourly = [];

  for (const hBar of hourlyBars) {
    const quarters = [
      {
        startTime: hBar.startTime,
        open: hBar.open,
        high: hBar.open + 10,
        low: hBar.low + 20,
        close: hBar.open + 5,
        volume: hBar.volume * VOL_WEIGHTS[0],
      },
      {
        startTime: hBar.startTime + QUARTER_MS,
        open: hBar.open + 5,
        high: hBar.high,
        low: hBar.open - 5,
        close: hBar.open + 15,
        volume: hBar.volume * VOL_WEIGHTS[1],
      },
      {
        startTime: hBar.startTime + 2 * QUARTER_MS,
        open: hBar.open + 15,
        high: hBar.open + 20,
        low: hBar.low,
        close: hBar.open - 10,
        volume: hBar.volume * VOL_WEIGHTS[2],
      },
      {
        startTime: hBar.startTime + 3 * QUARTER_MS,
        open: hBar.open - 10,
        high: hBar.open + 30,
        low: hBar.open - 15,
        close: hBar.close,
        volume: hBar.volume * VOL_WEIGHTS[3],
      },
    ];
    // Feed sub-bars out of order inside each hour to verify chronological open/close selection.
    const unordered = [quarters[2], quarters[0], quarters[3], quarters[1]];
    bars15m.push(...unordered);
    expectedHourly.push({
      startTime: hBar.startTime,
      open: quarters[0].open,
      high: Math.max(...quarters.map((q) => q.high)),
      low: Math.min(...quarters.map((q) => q.low)),
      close: quarters[3].close,
      // Match the exact floating-point addition order of the input sub-bars.
      volume: unordered.reduce((sum, q) => sum + q.volume, 0),
    });
  }

  const from15m = computeIntradaySeasonality(bars15m);
  const from1h = computeIntradaySeasonality(expectedHourly);

  assert.equal(from15m.status, "ok");
  assert.equal(from15m.totalClosedBars, hourlyBars.length);
  assert.ok(from15m.buckets.every((b) => b.sampleCount === 8));
  assert.deepEqual(from15m, from1h);
});
