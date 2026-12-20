import test from "node:test";
import assert from "node:assert/strict";
import { DAY_MS, MONTH_TOKEN_MS, WEEK_MS, bucketStart, stepBucketStart } from "../dist/core/time.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TimeScaleModel, continuousTimeScaleCalendar } from "../dist/core/model/timeScale.js";
import { DEFAULT_TIME_SCALE_OPTIONS } from "../dist/core/model/timeScaleOptions.js";
import { crosshairTimeLabel } from "../dist/core/render/timeAxisRenderer.js";
import { tzDateTimeHud, tzDateTimeSeconds } from "../dist/core/tzFormat.js";
import { tradeBarBuilderKit } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { barOpenTime } from "../dist/core/tradeBars/barType.js";

function makeBar(startTime, close = 100) {
  return {
    startTime,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
  };
}

function makeView(barCount, colWidth = 60, offsetBars = 2) {
  return {
    area: { left: 0, top: 0, width: colWidth * (barCount + 12), height: 240 },
    colWidth,
    offsetX: offsetBars * colWidth,
    xOfIndex: (index) => (index + offsetBars) * colWidth,
    indexOfX: (x) => x / colWidth - offsetBars,
    timeScaleOptions: DEFAULT_TIME_SCALE_OPTIONS,
  };
}

test("#660: repro table — 1M whitespace projects 1 Jan 2026 -> 1 Feb 2026 -> 1 Mar 2026", () => {
  const janSeries = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  janSeries.loadBars([makeBar(Date.UTC(2026, 0, 1))]);
  const janModel = TimeScaleModel.fromSeries(janSeries);

  assert.equal(janModel.timeAtIndex(0), Date.UTC(2026, 0, 1));
  assert.equal(janModel.timeAtIndex(1), Date.UTC(2026, 1, 1));
  assert.equal(janModel.timeAtIndex(2), Date.UTC(2026, 2, 1));

  const febSeries = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  febSeries.loadBars([makeBar(Date.UTC(2026, 1, 1))]);
  const febModel = TimeScaleModel.fromSeries(febSeries);

  assert.equal(febModel.timeAtIndex(0), Date.UTC(2026, 1, 1));
  assert.equal(febModel.timeAtIndex(1), Date.UTC(2026, 2, 1));
});

test("#660: 1M, 2M, 3M, 6M, and 12M project forward and backward whitespace using UTC calendar months", () => {
  const cases = [
    {
      label: "1M",
      months: 1,
      anchor: Date.UTC(2026, 0, 1),
      backward: [
        [-1, Date.UTC(2025, 11, 1)],
        [-2, Date.UTC(2025, 10, 1)],
        [-12, Date.UTC(2025, 0, 1)],
        [-13, Date.UTC(2024, 11, 1)],
      ],
      forward: [
        [1, Date.UTC(2026, 1, 1)],
        [2, Date.UTC(2026, 2, 1)],
        [3, Date.UTC(2026, 3, 1)],
        [12, Date.UTC(2027, 0, 1)],
        [14, Date.UTC(2027, 2, 1)],
      ],
    },
    {
      label: "2M",
      months: 2,
      anchor: Date.UTC(2026, 0, 1),
      backward: [
        [-1, Date.UTC(2025, 10, 1)],
        [-2, Date.UTC(2025, 8, 1)],
        [-6, Date.UTC(2025, 0, 1)],
      ],
      forward: [
        [1, Date.UTC(2026, 2, 1)],
        [2, Date.UTC(2026, 4, 1)],
        [6, Date.UTC(2027, 0, 1)],
      ],
    },
    {
      label: "3M",
      months: 3,
      anchor: Date.UTC(2026, 0, 1),
      backward: [
        [-1, Date.UTC(2025, 9, 1)],
        [-4, Date.UTC(2025, 0, 1)],
        [-5, Date.UTC(2024, 9, 1)],
      ],
      forward: [
        [1, Date.UTC(2026, 3, 1)],
        [4, Date.UTC(2027, 0, 1)],
        [5, Date.UTC(2027, 3, 1)],
      ],
    },
    {
      label: "6M",
      months: 6,
      anchor: Date.UTC(2026, 0, 1),
      backward: [
        [-1, Date.UTC(2025, 6, 1)],
        [-2, Date.UTC(2025, 0, 1)],
        [-3, Date.UTC(2024, 6, 1)],
      ],
      forward: [
        [1, Date.UTC(2026, 6, 1)],
        [2, Date.UTC(2027, 0, 1)],
        [3, Date.UTC(2027, 6, 1)],
      ],
    },
    {
      label: "12M",
      months: 12,
      anchor: Date.UTC(2026, 0, 1),
      backward: [
        [-1, Date.UTC(2025, 0, 1)],
        [-2, Date.UTC(2024, 0, 1)],
        [-3, Date.UTC(2023, 0, 1)],
      ],
      forward: [
        [1, Date.UTC(2027, 0, 1)],
        [2, Date.UTC(2028, 0, 1)],
        [3, Date.UTC(2029, 0, 1)],
      ],
    },
  ];

  for (const spec of cases) {
    const intervalMs = spec.months * MONTH_TOKEN_MS;
    const series = new FootprintSeries({ intervalMs, priceStep: 1 });
    series.loadBars([makeBar(spec.anchor)]);
    const model = TimeScaleModel.fromSeries(series);

    assert.equal(stepBucketStart(spec.anchor, 0, intervalMs), spec.anchor, `${spec.label} step 0`);
    for (const [step, expected] of spec.backward) {
      assert.equal(stepBucketStart(spec.anchor, step, intervalMs), expected, `${spec.label} stepBucketStart(${step})`);
      assert.equal(model.timeAtIndex(step), expected, `${spec.label} timeAtIndex(${step})`);
    }
    for (const [step, expected] of spec.forward) {
      assert.equal(stepBucketStart(spec.anchor, step, intervalMs), expected, `${spec.label} stepBucketStart(+${step})`);
      assert.equal(model.timeAtIndex(step), expected, `${spec.label} timeAtIndex(+${step})`);
    }
  }
});

test("#660: leap years (2024 and 2028 Feb) and year rollovers project exact month starts", () => {
  const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  series.loadBars([
    makeBar(Date.UTC(2024, 1, 1)), // Feb 2024 (29 days)
    makeBar(Date.UTC(2024, 2, 1)), // Mar 2024
  ]);
  const model = TimeScaleModel.fromSeries(series);

  // Backward across Jan -> Dec year rollover
  assert.equal(model.timeAtIndex(-1), Date.UTC(2024, 0, 1));
  assert.equal(model.timeAtIndex(-2), Date.UTC(2023, 11, 1));
  assert.equal(model.timeAtIndex(-14), Date.UTC(2022, 11, 1));

  // Forward across 2024 -> 2028 leap Feb
  assert.equal(model.timeAtIndex(2), Date.UTC(2024, 3, 1));
  assert.equal(model.timeAtIndex(11), Date.UTC(2025, 0, 1));
  assert.equal(model.timeAtIndex(48), Date.UTC(2028, 1, 1)); // Feb 2028
  assert.equal(model.timeAtIndex(49), Date.UTC(2028, 2, 1)); // Mar 2028 (29d later, not Mar 2)

  // Direct leap Feb 2024 -> Mar 2024 & Feb 2028 -> Mar 2028
  assert.equal(
    continuousTimeScaleCalendar.timeAtIndex(Date.UTC(2024, 1, 1), 0, 1, MONTH_TOKEN_MS),
    Date.UTC(2024, 2, 1),
  );
  assert.equal(
    continuousTimeScaleCalendar.timeAtIndex(Date.UTC(2028, 1, 1), 0, 1, MONTH_TOKEN_MS),
    Date.UTC(2028, 2, 1),
  );
});

test("#660: crosshairTimeLabel aligns identically with TimeScaleModel marks across leading and trailing whitespace", () => {
  const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  series.loadBars([
    makeBar(Date.UTC(2026, 0, 1)), // index 0: 1 Jan 2026
    makeBar(Date.UTC(2026, 1, 1)), // index 1: 1 Feb 2026
  ]);
  const model = TimeScaleModel.fromSeries(series);
  const marks = model.marks(makeView(series.length, 80, 2), { maxLabelWidth: 40 });

  assert.ok(marks.some((mark) => mark.whitespace && mark.index < 0), "expected leading whitespace mark");
  assert.ok(marks.some((mark) => mark.whitespace && mark.index >= series.length), "expected trailing whitespace mark");

  for (const idx of [-2, -1, 0, 1, 2, 3, 4]) {
    const projectedTime = model.timeAtIndex(idx);
    assert.ok(projectedTime !== null);
    assert.equal(crosshairTimeLabel(series, idx), tzDateTimeHud(projectedTime, MONTH_TOKEN_MS));
  }
  // Specifically verify leading Dec 2025 and trailing Mar 2026 & Apr 2026
  assert.equal(crosshairTimeLabel(series, -1), tzDateTimeHud(Date.UTC(2025, 11, 1), MONTH_TOKEN_MS));
  assert.equal(crosshairTimeLabel(series, 2), tzDateTimeHud(Date.UTC(2026, 2, 1), MONTH_TOKEN_MS));
  assert.equal(crosshairTimeLabel(series, 3), tzDateTimeHud(Date.UTC(2026, 3, 1), MONTH_TOKEN_MS));

  // Marks and model agree at every whitespace index
  for (const mark of marks) {
    assert.equal(mark.time, model.timeAtIndex(mark.index));
  }
});

test("#660: real loaded bar indices are preserved even across missing-month gaps", () => {
  const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  series.loadBars([
    makeBar(Date.UTC(2025, 9, 1)),  // index 0: Oct 2025
    makeBar(Date.UTC(2026, 0, 1)),  // index 1: Jan 2026 (Nov, Dec skipped)
    makeBar(Date.UTC(2026, 4, 1)),  // index 2: May 2026 (Feb, Mar, Apr skipped)
  ]);
  const model = TimeScaleModel.fromSeries(series);

  assert.equal(model.timeAtIndex(0), Date.UTC(2025, 9, 1));
  assert.equal(model.timeAtIndex(1), Date.UTC(2026, 0, 1));
  assert.equal(model.timeAtIndex(2), Date.UTC(2026, 4, 1));
  // Whitespace steps from first (Oct 2025) and last (May 2026) real bars
  assert.equal(model.timeAtIndex(-1), Date.UTC(2025, 8, 1));
  assert.equal(model.timeAtIndex(3), Date.UTC(2026, 5, 1));
  assert.equal(model.timeAtIndex(4), Date.UTC(2026, 6, 1));
});

test("#660: fixed-duration intervals keep linear step projection", () => {
  for (const intervalMs of [60_000, 60 * 60_000, DAY_MS, WEEK_MS, 29 * DAY_MS]) {
    const anchor = bucketStart(Date.UTC(2026, 0, 15, 12, 0, 0), intervalMs);
    assert.equal(stepBucketStart(anchor, -3, intervalMs), anchor - 3 * intervalMs);
    assert.equal(stepBucketStart(anchor, 4, intervalMs), anchor + 4 * intervalMs);

    const series = new FootprintSeries({ intervalMs, priceStep: 1 });
    series.loadBars([makeBar(anchor), makeBar(anchor + intervalMs)]);
    const model = TimeScaleModel.fromSeries(series);
    assert.equal(model.timeAtIndex(-2), anchor - 2 * intervalMs);
    assert.equal(model.timeAtIndex(2), anchor + 2 * intervalMs);
    assert.equal(model.timeAtIndex(5), anchor + 5 * intervalMs);
  }
});

test("#660: custom TimeScaleCalendar provider overrides default calendar cleanly", () => {
  const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
  series.loadBars([makeBar(Date.UTC(2026, 0, 1))]);

  const defaultModel = TimeScaleModel.fromSeries(series);
  const customCalendar = {
    timeAtIndex(anchorTime, anchorIndex, index, _intervalMs) {
      return anchorTime + (index - anchorIndex) * 7 * DAY_MS;
    },
  };
  const customModel = TimeScaleModel.fromSeries(series, customCalendar);

  assert.notEqual(customModel, defaultModel);
  assert.equal(defaultModel.timeAtIndex(1), Date.UTC(2026, 1, 1));
  assert.equal(customModel.timeAtIndex(1), Date.UTC(2026, 0, 1) + 7 * DAY_MS);
  assert.equal(customModel.timeAtIndex(-1), Date.UTC(2026, 0, 1) - 7 * DAY_MS);
});

test("#660: tick, volume, and range bars preserve null whitespace and bar open-time crosshair", () => {
  const market = "BINANCE_FUTURES:btcusdt";
  const baseTime = Date.UTC(2026, 0, 1, 12, 0, 0);

  for (const barType of [
    { kind: "tick", count: 3 },
    { kind: "volume", amount: 5 },
    { kind: "range", amount: 2 },
  ]) {
    const series = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1, referenceMarket: market });
    series.setTradeBarType(barType, tradeBarBuilderKit);
    series.startTradeBarsWithoutHistory();
    for (let i = 0; i < 12; i++) {
      series.addTrade({
        id: String(1000 + i),
        time: baseTime + i * 15_000,
        price: 100 + (i % 5),
        qty: 2,
        isBuy: i % 2 === 0,
        market,
        tradeCount: 1,
      });
    }

    assert.ok(series.length >= 2, `expected >= 2 ${barType.kind} bars`);
    const model = TimeScaleModel.fromSeries(series);
    assert.equal(model.projectsWhitespace, false);
    assert.equal(model.timeAtIndex(-1), null);
    assert.equal(model.timeAtIndex(series.length), null);
    assert.equal(model.timeAtIndex(series.length + 2), null);
    assert.equal(crosshairTimeLabel(series, -1), null);
    assert.equal(crosshairTimeLabel(series, series.length), null);

    const firstBar = series.at(0);
    assert.ok(firstBar);
    assert.equal(model.timeAtIndex(0), barOpenTime(firstBar));
    assert.equal(crosshairTimeLabel(series, 0), tzDateTimeSeconds(barOpenTime(firstBar)));
  }
});
