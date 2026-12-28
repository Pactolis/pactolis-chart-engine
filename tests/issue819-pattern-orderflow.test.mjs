import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadExtendedDrawingTools } from "../dist/features/drawings/drawingManager.js";

// Source: real 15m BTCUSDT footprint bars from tests/fixtures/issue473-btc-real-bars.json
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"));
const INTERVAL = 900_000;
const MARKET = "BINANCE_FUTURES:btcusdt";

function realBars(count = 16) {
  return FIXTURE.bars15m.slice(0, count).map((bar) => ({
    startTime: bar.t,
    open: bar.o,
    high: bar.h,
    low: bar.l,
    close: bar.c,
    volume: bar.v,
    delta: bar.d,
    count: bar.n,
    hasRef: true,
    cells: new Map(
      (bar.cells ?? []).map((cell) => [cell.priceBin, { priceBin: cell.priceBin, buyVol: cell.buyVol, sellVol: cell.sellVol }]),
    ),
  }));
}

function ohlcvOnlyBars(bars) {
  // Plain OHLCV candles carry delta=0 and empty footprint cells: delta MUST be reported unavailable, never 0.
  return bars.map((bar) => ({ ...bar, delta: 0, cells: new Map(), tradeBar: undefined }));
}

test("CE#819: missing delta is reported unavailable while genuine balanced footprint delta=0 is available", async () => {
  const tools = await loadExtendedDrawingTools();
  const real = realBars(1)[0];
  assert.equal(tools.hasMeasuredDelta(real), true);

  const plainOhlcv = { ...real, delta: 0, cells: new Map(), tradeBar: undefined };
  assert.equal(tools.hasMeasuredDelta(plainOhlcv), false);

  const balancedFootprint = {
    ...real,
    delta: 0,
    cells: new Map([[52000, { priceBin: 52000, buyVol: 5, sellVol: 5 }]]),
  };
  assert.equal(tools.hasMeasuredDelta(balancedFootprint), true);

  // Explicit override flag also honored
  assert.equal(tools.hasMeasuredDelta({ ...real, hasDelta: false }), false);
  assert.equal(tools.hasMeasuredDelta({ ...plainOhlcv, hasDelta: true }), true);
});

test("CE#819: Wyckoff Effort vs Result uses closed bars only, reports timeframe, and handles missing volume/delta", async () => {
  const tools = await loadExtendedDrawingTools();
  const bars = realBars(16);
  const scBar = bars[4];
  const stBar = bars[6];
  const sosBar = bars[14];
  const drawing = {
    schemaVersion: 2,
    id: "wyckoff-of",
    type: "wyckoff-accumulation",
    points: [
      { time: scBar.startTime, price: scBar.low },
      { time: stBar.startTime, price: stBar.low },
      { time: sosBar.startTime, price: sosBar.high },
    ],
    pointLabels: ["SC", "ST", "SOS"],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };

  // Cutoff before sosBar closes excludes sosBar
  const opts = { intervalMs: INTERVAL, timeframe: "15m", now: sosBar.startTime + INTERVAL - 1 };
  const summary = tools.wyckoffOrderflowSummary(drawing, bars, opts);
  assert.equal(summary.timeframe, "15m");
  assert.equal(summary.intervalMs, INTERVAL);
  const sc = summary.events.find((e) => e.label === "SC");
  const st = summary.events.find((e) => e.label === "ST");
  const sos = summary.events.find((e) => e.label === "SOS");
  assert.equal(sc.metrics.volume.status, "available");
  assert.equal(sc.metrics.delta.status, "available");
  assert.equal(st.referenceLabel, "SC");
  assert.equal(st.volumeVsReference.status, "available");
  assert.equal(sos.metrics, null, "open/unclosed SOS bar must be excluded");
  assert.equal(sos.note, "unavailable");

  // Cached result returned identically on repeat call
  assert.equal(tools.wyckoffOrderflowSummary(drawing, bars, opts), summary);

  // OHLCV-only input degrades delta to unavailable
  const noDelta = tools.wyckoffOrderflowSummary(drawing, ohlcvOnlyBars(bars), opts);
  assert.equal(noDelta.events.find((e) => e.label === "SC").metrics.delta.status, "unavailable");
  assert.equal(noDelta.events.find((e) => e.label === "SC").metrics.delta.value, null);
});

test("CE#819: Harmonic PRZ summary detects delta divergence and degrades missing delta", async () => {
  const tools = await loadExtendedDrawingTools();
  const base = realBars(16);
  // Modify bar 12 to touch PRZ with positive close & negative measured delta (absorption/divergence)
  const targetLow = 100;
  const targetHigh = 200;
  const targetB = 155;
  const targetC = 182;
  // Bat D target zone sits around [107, 116]
  const bars = base.map((b, i) => ({
    ...b,
    open: i === 12 ? 110 : 120,
    high: i === 12 ? 118 : 125,
    low: i === 12 ? 109 : 117,
    close: i === 12 ? 115 : 122,
    delta: i === 12 ? -25 : b.delta,
  }));
  const drawing = {
    schemaVersion: 2,
    id: "harm-prz",
    type: "harmonic-xabcd",
    harmonicPattern: "bat",
    points: [
      { time: bars[10].startTime, price: targetLow },
      { time: bars[10].startTime + 10, price: targetHigh },
      { time: bars[10].startTime + 20, price: targetB },
      { time: bars[11].startTime, price: targetC },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };

  const opts = { intervalMs: INTERVAL, timeframe: "15m" };
  const res = tools.harmonicPrzOrderflowSummary(drawing, bars, opts);
  assert.equal(res.status, "ok");
  assert.equal(res.barCount, 1);
  assert.equal(res.delta.status, "available");
  assert.equal(res.delta.value, -25);
  assert.equal(res.deltaDivergenceObserved, true);

  // Missing delta degrades cleanly
  const noDelta = tools.harmonicPrzOrderflowSummary(drawing, ohlcvOnlyBars(bars), opts);
  assert.equal(noDelta.delta.status, "unavailable");
  assert.equal(noDelta.deltaDivergenceObserved, null);
});

test("CE#819: PO3 summary projects -1/-2/-2.5/-4 SD levels and detects sweep-extreme close invalidation", async () => {
  const tools = await loadExtendedDrawingTools();
  const bars = realBars(16).map((b, i) => ({
    ...b,
    close: i === 13 ? 180 : 210, // bar 13 closes below sweep extreme (185)
  }));
  const drawing = {
    schemaVersion: 2,
    id: "po3-of",
    type: "power-of-three",
    points: [
      { time: bars[10].startTime, price: 200 },
      { time: bars[11].startTime, price: 220 },
      { time: bars[12].startTime, price: 185 }, // downside manipulation sweep
      { time: bars[14].startTime, price: 260 },
    ],
    color: "#fff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: MARKET,
  };
  const opts = { intervalMs: INTERVAL, timeframe: "15m" };
  const res = tools.po3OrderflowSummary(drawing, bars, opts);
  assert.equal(res.direction, "up");
  assert.deepEqual(
    res.levels.map((l) => [l.multiplier, l.price]),
    [[-1, 240], [-2, 260], [-2.5, 270], [-4, 300]],
  );
  assert.equal(res.sweepMetrics.delta.status, "available");
  assert.equal(res.invalidated, true);
  assert.equal(res.invalidationBarTime, bars[13].startTime);
});
