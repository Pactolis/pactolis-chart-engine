import test from "node:test";
import assert from "node:assert/strict";

import {
  parseTimeframeInputResult,
  resolveTimeframeSpec,
  selectBaseTimeframe,
} from "../dist/core/timeframes.js";
import { nextTimeframeInputState, parseTimeframeInput } from "../dist/features/chart/parseTimeframeInput.js";
import { DAY_MS, MONTH_TOKEN_MS, bucketEnd, bucketStart } from "../dist/core/time.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { ChartDataPipeline } from "../dist/features/chart/ChartDataPipeline.js";
import { historyBar, useFakeChartDataSource } from "./support/fakeChartDataSource.mjs";

function runKeys(text) {
  let state = { buffer: "", invalid: false };
  let submission = null;
  for (const ch of text) {
    const t = nextTimeframeInputState(state, { key: ch });
    state = t.state;
    if (t.submission) submission = t.submission;
  }
  const enter = nextTimeframeInputState(state, { key: "Enter" });
  return enter.submission ?? submission;
}

function makeServices() {
  const subscribers = new Map();
  return {
    subscribeToTrades(market, cb) {
      if (!subscribers.has(market)) subscribers.set(market, new Set());
      subscribers.get(market).add(cb);
      return () => subscribers.get(market)?.delete(cb);
    },
    fetchPriceStep: async () => 1,
    fetchPricePrecision: async () => 2,
    triggerAutoSync: () => {},
    _emit(market, trade) {
      for (const cb of subscribers.get(market) ?? []) cb(trade);
    },
  };
}

test("#655: fixed-day/hour/minute inputs colliding with month tokens are rejected instead of converting to 1M/2M/...", () => {
  const collisions = [
    ["30d", "1M"],
    ["30D", "1M"],
    ["60d", "2M"],
    ["90d", "3M"],
    ["180d", "6M"],
    ["360d", "12M"],
    ["720h", "1M"],
    ["720H", "1M"],
    ["43200m", "1M"],
    ["43200", "1M"],
    ["1440h", "2M"],
    ["86400m", "2M"],
  ];

  for (const [raw, expectedCalendarHint] of collisions) {
    assert.equal(parseTimeframeInput(raw), null, `parseTimeframeInput("${raw}") must reject`);
    assert.equal(resolveTimeframeSpec(raw), null, `resolveTimeframeSpec("${raw}") must reject`);

    const result = parseTimeframeInputResult(raw);
    assert.equal(result.ok, false, `parseTimeframeInputResult("${raw}") must fail`);
    assert.equal(result.code, "UNSUPPORTED_MONTH_MULTIPLE");
    assert.ok(result.message.includes(expectedCalendarHint), `expected "${expectedCalendarHint}" guidance in: ${result.message}`);

    const submission = runKeys(raw);
    assert.equal(submission?.label, null, `keyboard "${raw}" must not silently switch timeframe`);
    assert.ok((submission?.message?.length ?? 0) > 0, `keyboard "${raw}" must expose explicit message`);
  }
});

test("#655: 29d, 31d, and explicit 1M/2M/3M/6M/12M continue to resolve cleanly", () => {
  for (const [raw, expectedLabel, expectedMs, expectedCustom] of [
    ["29d", "29d", 29 * DAY_MS, true],
    ["31d", "31d", 31 * DAY_MS, true],
    ["1M", "1M", MONTH_TOKEN_MS, false],
    ["2M", "2M", 2 * MONTH_TOKEN_MS, false],
    ["3M", "3M", 3 * MONTH_TOKEN_MS, false],
    ["6M", "6M", 6 * MONTH_TOKEN_MS, false],
    ["12M", "12M", 12 * MONTH_TOKEN_MS, false],
  ]) {
    assert.equal(parseTimeframeInput(raw), expectedLabel);
    const result = parseTimeframeInputResult(raw);
    assert.equal(result.ok, true);
    assert.equal(result.label, expectedLabel);
    assert.equal(result.ms, expectedMs);
    assert.equal(result.spec.isCustom, expectedCustom);

    const submission = runKeys(raw);
    assert.deepEqual(submission, { raw, label: expectedLabel });
  }

  // Internal intervalMs -> spec mapping remains unchanged for serialized chart state
  assert.equal(selectBaseTimeframe(MONTH_TOKEN_MS)?.label, "1M");
  assert.equal(selectBaseTimeframe(2 * MONTH_TOKEN_MS)?.label, "2M");
});

test("#655: Feb, leap-year Feb, and 31-day month boundaries match across keyboard, chart state, history, and live candles", async (t) => {
  // 1) Explicit 1M and 2M use UTC calendar boundaries across 28d/29d/31d months
  const feb2024Start = Date.UTC(2024, 1, 1); // leap Feb: 29 days
  const feb2025Start = Date.UTC(2025, 1, 1); // non-leap Feb: 28 days
  const mar2026Start = Date.UTC(2026, 2, 1); // Mar: 31 days

  assert.equal(bucketStart(Date.UTC(2024, 1, 29, 12), MONTH_TOKEN_MS), feb2024Start);
  assert.equal(bucketEnd(feb2024Start, MONTH_TOKEN_MS), Date.UTC(2024, 2, 1));
  assert.equal(bucketEnd(feb2024Start, MONTH_TOKEN_MS) - feb2024Start, 29 * DAY_MS);

  assert.equal(bucketStart(Date.UTC(2025, 1, 28, 12), MONTH_TOKEN_MS), feb2025Start);
  assert.equal(bucketEnd(feb2025Start, MONTH_TOKEN_MS), Date.UTC(2025, 2, 1));
  assert.equal(bucketEnd(feb2025Start, MONTH_TOKEN_MS) - feb2025Start, 28 * DAY_MS);

  assert.equal(bucketStart(Date.UTC(2026, 2, 31, 12), MONTH_TOKEN_MS), mar2026Start);
  assert.equal(bucketEnd(mar2026Start, MONTH_TOKEN_MS), Date.UTC(2026, 3, 1));
  assert.equal(bucketEnd(mar2026Start, MONTH_TOKEN_MS) - mar2026Start, 31 * DAY_MS);

  assert.equal(bucketStart(Date.UTC(2024, 1, 29, 12), 2 * MONTH_TOKEN_MS), Date.UTC(2024, 0, 1));
  assert.equal(bucketEnd(Date.UTC(2024, 0, 1), 2 * MONTH_TOKEN_MS), Date.UTC(2024, 2, 1));

  // 2) Fixed 29d and 31d keep exact fixed durations (not calendar month lengths)
  const spec29 = resolveTimeframeSpec("29d");
  const spec31 = resolveTimeframeSpec("31d");
  assert.ok(spec29 && spec31);

  const feb1Bucket29 = bucketStart(feb2025Start, spec29.ms);
  assert.equal(bucketEnd(feb1Bucket29, spec29.ms) - feb1Bucket29, 29 * DAY_MS);

  const feb1Bucket31 = bucketStart(feb2024Start, spec31.ms);
  assert.equal(bucketEnd(feb1Bucket31, spec31.ms) - feb1Bucket31, 31 * DAY_MS);

  // 3) Keyboard -> ChartDataPipeline history aggregation + live trades use identical boundaries
  const market = "BINANCE_FUTURES:btcusdt";
  const parsed29 = runKeys("29d");
  assert.equal(parsed29?.label, "29d");
  const resolved29 = resolveTimeframeSpec(parsed29.label);
  assert.ok(resolved29);

  const bucket0 = bucketStart(Date.UTC(2026, 0, 1), resolved29.ms);
  const dailySourceBars = [];
  for (let i = 0; i < 30; i++) {
    dailySourceBars.push(historyBar(bucket0 + i * DAY_MS, {
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
      volume: 10,
      delta: 2,
      count: 1,
    }));
  }

  useFakeChartDataSource(t, {
    history: (q) => dailySourceBars.filter((b) => b.startTime >= q.from && b.startTime <= q.to),
  });

  const svc = makeServices();
  const pipeline = new ChartDataPipeline({
    market,
    intervalMs: resolved29.ms,
    priceStep: 1,
    services: svc,
    scheduler: { request: (cb) => { cb(); return 0; }, cancel: () => undefined },
  });
  t.after(() => pipeline.dispose());

  await pipeline.loadHistory({ from: bucket0, to: bucket0 + 30 * DAY_MS - 1 });
  assert.equal(pipeline.series.length, 2, "30 daily bars must form 1 full 29d bucket + 1 second 29d bucket");
  assert.equal(pipeline.series.at(0)?.startTime, bucket0);
  assert.equal(pipeline.series.at(1)?.startTime, bucket0 + 29 * DAY_MS);

  // Live trade on day 29 lands in the second 29d bucket, matching FootprintSeries
  // (keep price within MAX_TICK_DEV = 0.003 of previous close 130 so OHLC updates)
  svc._emit(market, {
    id: "live-29d-1",
    time: bucket0 + 29 * DAY_MS + 1000,
    price: 130.2,
    qty: 5,
    isBuy: true,
    market,
    source: "live",
  });
  assert.equal(pipeline.series.at(1)?.close, 130.2);

  // Explicit 1M series buckets leap Feb 29 into Feb 1 and Mar 1 into Mar 1
  const series1M = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1, referenceMarket: market });
  series1M.addTrade({ id: "m1", time: Date.UTC(2024, 1, 29, 23, 59), price: 110, qty: 1, isBuy: true, market });
  series1M.addTrade({ id: "m2", time: Date.UTC(2024, 2, 1, 0, 0), price: 120, qty: 1, isBuy: true, market });
  assert.deepEqual(series1M.listReadonly().map((b) => b.startTime), [Date.UTC(2024, 1, 1), Date.UTC(2024, 2, 1)]);
});
