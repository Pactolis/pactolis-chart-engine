import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

globalThis.$state ??= (value) => value;

const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} = await import("../dist/core/performanceTelemetry.js");
const { indicatorSeriesMutation } = await import("../dist/features/indicators/seriesMutationSummary.js");
const { cvdIndicatorDefinition } = await import("../dist/features/indicators/builtins/cvd.js");

const MINUTE_MS = 60_000;
const T0 = Date.UTC(2026, 2, 1, 0, 0, 0);

function makeBar(index, delta, deltaBySize = undefined) {
  return {
    startTime: T0 + index * MINUTE_MS,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 50,
    delta,
    count: 4,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
    ...(deltaBySize ? { deltaBySize } : {}),
  };
}

function makeCtx(series, settingsOverrides = {}, range = [0, series.length], instanceId = "cvd-test") {
  const settings = { ...cvdIndicatorDefinition.defaultSettings(), ...settingsOverrides };
  const view = new View();
  view.area = { left: 0, top: 0, width: 1000, height: 120 };
  view.colWidth = 10;
  view.offsetX = 0;
  return {
    ctx: {},
    view,
    series,
    rect: { top: 0, height: 120 },
    range,
    instance: {
      id: instanceId,
      type: "cvd",
      title: "CVD",
      visible: true,
      paneId: "pane-cvd",
      order: 0,
      settings,
    },
    settings,
    chart: {
      market: "BINANCE_FUTURES:btcusdt",
      timeframe: "1m",
      intervalMs: MINUTE_MS,
    },
    requestRefresh() {},
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

test("#456: preset & custom CVD do NOT duplicate total bar.delta when size-bucket data is missing or partial", () => {
  // 1. 0% coverage: delta = +100 on all bars, deltaBySize missing -> Retail/Mid/Whale MUST NOT copy +100!
  const missingSeries = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1 });
  missingSeries.loadBars([makeBar(0, 100), makeBar(1, 100), makeBar(2, 100)]);
  const missingPreset = cvdIndicatorDefinition.prepareData(
    makeCtx(missingSeries, { bucketMode: "preset" }, [0, 3], "cvd-456-missing-preset"),
  );
  assert.equal(missingPreset.status, "no-data");
  assert.equal(missingPreset.meta?.sizeBucketAvailability, "unavailable");
  assert.equal(missingPreset.meta?.sizeBucketCoveredBars, 0);
  assert.equal(missingPreset.meta?.sizeBucketMissingBars, 3);
  for (const s of missingPreset.meta?.series ?? []) {
    assert.equal(
      s.points.every((pt) => pt.value === null),
      true,
      `series ${s.key} must not fabricate +100 fallback points`,
    );
  }

  const missingCustom = cvdIndicatorDefinition.prepareData(
    makeCtx(missingSeries, { bucketMode: "custom", customBuckets: "1,2" }, [0, 3], "cvd-456-missing-custom"),
  );
  assert.equal(missingCustom.status, "no-data");
  assert.equal(missingCustom.meta?.sizeBucketAvailability, "unavailable");

  // Total mode continues working identically without size buckets
  const totalOnly = cvdIndicatorDefinition.prepareData(
    makeCtx(missingSeries, { bucketMode: "total" }, [0, 3], "cvd-456-total-ok"),
  );
  assert.equal(totalOnly.status, "ok");
  assert.equal(totalOnly.meta?.sizeBucketAvailability, "not-required");
  assert.deepEqual(totalOnly.meta.series[0].points.map((pt) => pt.value), [100, 200, 300]);

  // 2. Partial coverage: first 2 bars miss deltaBySize (+100 total), next 2 bars have exact size buckets (+10 retail, +20 mid, +30 whale)
  const partialSeries = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1 });
  partialSeries.loadBars([
    makeBar(0, 100),
    makeBar(1, 100),
    makeBar(2, 60, [4, 6, 5, 5, 10, 10, 20, 0, 0, 0]),
    makeBar(3, 60, [5, 5, 10, 5, 5, 5, 5, 5, 5, 10]),
  ]);
  const partialPreset = cvdIndicatorDefinition.prepareData(
    makeCtx(partialSeries, { bucketMode: "preset" }, [0, 4], "cvd-456-partial"),
  );
  assert.equal(partialPreset.status, "ok");
  assert.equal(partialPreset.meta?.sizeBucketAvailability, "partial");
  assert.equal(partialPreset.meta?.sizeBucketTotalBars, 4);
  assert.equal(partialPreset.meta?.sizeBucketCoveredBars, 2);
  assert.equal(partialPreset.meta?.sizeBucketMissingBars, 2);

  const retail = partialPreset.meta.series.find((s) => s.key === "retail");
  const mid = partialPreset.meta.series.find((s) => s.key === "mid");
  const whale = partialPreset.meta.series.find((s) => s.key === "whale");
  assert.ok(retail && mid && whale);
  assert.deepEqual(retail.points.map((p) => p.value), [null, null, 10, 20]);
  assert.deepEqual(mid.points.map((p) => p.value), [null, null, 20, 40]);
  assert.deepEqual(whale.points.map((p) => p.value), [null, null, 30, 60]);
  const finalGroupSum = (retail.points[3].value ?? 0) + (mid.points[3].value ?? 0) + (whale.points[3].value ?? 0);
  assert.equal(finalGroupSum, 120, "Retail + Mid + Whale sum must equal covered bucket sum (120), not include fabricated 200");
});

test("#461: indicatorSeriesMutation and CVD detect candle-only delta/volume/count mutations when close & cellRevision stay unchanged", () => {
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1 });
  series.loadBars(Array.from({ length: 12 }, (_, i) => makeBar(i, 10)));

  // Prime mutation tracker and CVD cache in total mode
  assert.equal(indicatorSeriesMutation(series).kind, "initial");
  const firstPrep = cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "total" }, [0, 12], "cvd-461-cache"),
  );
  assert.equal(firstPrep.meta.series[0].points.at(-1)?.value, 120);

  // Measure listReadonly index reads on tail candle-only mutation (#288 invariant <= 2)
  series.addCandleTrades([
    {
      id: "t-tail-1",
      price: 100, // identical to bar.close!
      qty: 25,
      isBuy: true,
      time: T0 + 11 * MINUTE_MS + 5_000,
    },
  ]);

  let indexReads = 0;
  const origListReadonly = series.listReadonly.bind(series);
  series.listReadonly = () => {
    const bars = origListReadonly();
    return new Proxy(bars, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) indexReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  const tailMutation = indicatorSeriesMutation(series);
  series.listReadonly = origListReadonly;

  assert.equal(tailMutation.kind, "tail", "same-price candle-only tail trade must report 'tail', not 'metadata'");
  assert.ok(indexReads <= 2, `tail fast path must keep indexReads <= 2, got ${indexReads}`);

  const afterTailPrep = cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "total" }, [0, 12], "cvd-461-cache"),
  );
  assert.equal(afterTailPrep.meta.series[0].points.at(-1)?.value, 145);

  // Non-tail candle-only trade at identical close price
  series.addCandleTrades([
    {
      id: "t-hist-1",
      price: 100, // identical to bar.close!
      qty: 15,
      isBuy: false,
      time: T0 + 4 * MINUTE_MS + 5_000,
    },
  ]);
  const nonTailMutation = indicatorSeriesMutation(series);
  assert.equal(nonTailMutation.kind, "non-tail", "same-price candle-only non-tail trade must report 'non-tail'");

  const afterNonTailPrep = cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "total" }, [0, 12], "cvd-461-cache"),
  );
  const freshOracle = cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "total" }, [0, 12], "cvd-461-oracle"),
  );
  assert.deepEqual(
    afterNonTailPrep.meta.series[0].points.map((p) => p.value),
    freshOracle.meta.series[0].points.map((p) => p.value),
  );
  assert.equal(afterNonTailPrep.meta.series[0].points.at(-1)?.value, 130);

  // Pure metadata change (setPricePrecision) still stays 'metadata'
  series.setPricePrecision(0.5);
  assert.equal(indicatorSeriesMutation(series).kind, "metadata");
});

test("#462: CVD pan uses bounded prefix checkpoints with 0 full rebuilds, full parity, and benchmark comparison", () => {
  const N = 15_000;
  const WIN = 240;
  const series = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1 });
  const bars = [];
  for (let i = 0; i < N; i += 1) {
    const sign = i % 3 === 0 ? -1 : 1;
    const dbs = [
      sign * 2, sign * 3,
      sign * 4, sign * 5, sign * 6,
      sign * 7, sign * 8, sign * 9, sign * 10, sign * 11,
    ];
    bars.push(makeBar(i, sign * 65, dbs));
  }
  series.loadBars(bars);

  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();

  const panStarts = Array.from({ length: 40 }, (_, k) => 12_000 - k * 250);
  // Warm initial cache on preset mode
  cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "preset" }, [panStarts[0], panStarts[0] + WIN], "cvd-462-pan"),
  );
  const countersBeforePan = snapshotPerformanceTelemetry().counters;
  const fullBefore = countersBeforePan["indicator.incremental.full.cvd"] ?? 0;
  const hitBefore = countersBeforePan["indicator.incremental.hit.cvd"] ?? 0;

  const afterTimes = [];
  const panOutputs = [];
  for (const s of panStarts.slice(1)) {
    const t0 = performance.now();
    const prep = cvdIndicatorDefinition.prepareData(
      makeCtx(series, { bucketMode: "preset" }, [s, s + WIN], "cvd-462-pan"),
    );
    afterTimes.push(performance.now() - t0);
    panOutputs.push({ s, values: prep.meta.series.map((sr) => sr.points.map((pt) => pt.value)) });
  }

  const countersAfterPan = snapshotPerformanceTelemetry().counters;
  assert.equal(
    (countersAfterPan["indicator.incremental.full.cvd"] ?? 0) - fullBefore,
    0,
    "panning must NOT trigger full CVD prefix rebuilds",
  );
  assert.equal(
    (countersAfterPan["indicator.incremental.hit.cvd"] ?? 0) - hitBefore,
    panStarts.length - 1,
    "every pan frame must hit checkpointed incremental CVD path",
  );

  for (const { s, values } of panOutputs) {
    const oracle = cvdIndicatorDefinition.prepareData(
      makeCtx(series, { bucketMode: "preset" }, [s, s + WIN], `cvd-462-oracle-${s}`),
    );
    assert.deepEqual(
      values,
      oracle.meta.series.map((sr) => sr.points.map((pt) => pt.value)),
    );
  }

  // Measure naive before baseline (0..start rescan across 3 preset groups) for reporting
  const readonlyBars = series.listReadonly();
  const naiveTimes = [];
  for (const s of panStarts.slice(1)) {
    const t0 = performance.now();
    for (const grp of [[0, 1], [2, 3, 4], [5, 6, 7, 8, 9]]) {
      let acc = 0;
      for (let i = 0; i < s + WIN; i += 1) {
        const dbs = readonlyBars[i].deltaBySize;
        for (const idx of grp) acc += dbs[idx];
      }
      if (!Number.isFinite(acc)) throw new Error("unreachable");
    }
    naiveTimes.push(performance.now() - t0);
  }
  console.log(
    `#462 bench ${N} bars preset pan: naive_p50=${median(naiveTimes).toFixed(3)}ms p95=${p95(naiveTimes).toFixed(3)}ms | checkpoint_p50=${median(afterTimes).toFixed(3)}ms p95=${p95(afterTimes).toFixed(3)}ms`,
  );

  // Verify clean tail append increments hits and preserves exact parity on new bar
  series.upsertBar(makeBar(N, 65, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
  const appendPrep = cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "preset" }, [N + 1 - WIN, N + 1], "cvd-462-pan"),
  );
  const appendOracle = cvdIndicatorDefinition.prepareData(
    makeCtx(series, { bucketMode: "preset" }, [N + 1 - WIN, N + 1], "cvd-462-append-oracle"),
  );
  assert.deepEqual(
    appendPrep.meta.series.map((sr) => sr.points.map((pt) => pt.value)),
    appendOracle.meta.series.map((sr) => sr.points.map((pt) => pt.value)),
  );

  // 100k bar pan benchmark (bounded checkpoints <= 2048)
  const N100 = 100_000;
  const series100 = new FootprintSeries({ intervalMs: MINUTE_MS, priceStep: 1 });
  const bars100 = Array.from({ length: N100 }, (_, i) => {
    const sign = i % 2 === 0 ? 1 : -1;
    return makeBar(i, sign * 65, [sign * 2, sign * 3, sign * 4, sign * 5, sign * 6, sign * 7, sign * 8, sign * 9, sign * 10, sign * 11]);
  });
  series100.loadBars(bars100);
  const pan100Starts = Array.from({ length: 20 }, (_, k) => 95_000 - k * 4_500);
  cvdIndicatorDefinition.prepareData(makeCtx(series100, { bucketMode: "preset" }, [pan100Starts[0], pan100Starts[0] + WIN], "cvd-462-100k"));
  const counters100Before = snapshotPerformanceTelemetry().counters;
  const full100Before = counters100Before["indicator.incremental.full.cvd"] ?? 0;
  const after100 = [];
  for (const s of pan100Starts.slice(1)) {
    const t0 = performance.now();
    const prep = cvdIndicatorDefinition.prepareData(makeCtx(series100, { bucketMode: "preset" }, [s, s + WIN], "cvd-462-100k"));
    after100.push(performance.now() - t0);
    assert.equal(prep.meta.series[0].points.length, WIN);
  }
  assert.equal((snapshotPerformanceTelemetry().counters["indicator.incremental.full.cvd"] ?? 0) - full100Before, 0);
  const readonly100 = series100.listReadonly();
  const naive100 = [];
  for (const s of pan100Starts.slice(1)) {
    const t0 = performance.now();
    for (const grp of [[0, 1], [2, 3, 4], [5, 6, 7, 8, 9]]) {
      let acc = 0;
      for (let i = 0; i < s + WIN; i += 1) {
        const dbs = readonly100[i].deltaBySize;
        for (const idx of grp) acc += dbs[idx];
      }
      if (!Number.isFinite(acc)) throw new Error("unreachable");
    }
    naive100.push(performance.now() - t0);
  }
  console.log(
    `#462 bench ${N100} bars preset pan: naive_p50=${median(naive100).toFixed(3)}ms p95=${p95(naive100).toFixed(3)}ms | checkpoint_p50=${median(after100).toFixed(3)}ms p95=${p95(after100).toFixed(3)}ms`,
  );
});
