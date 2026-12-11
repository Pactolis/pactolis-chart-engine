// CE#536: user session windows for TPO ("session" period) and the volume profile
// ("session" mode). The host passes { id, start, end } windows in UTC ms; the engine
// does no calendar math. Without windows the current behaviour stays.
import assert from "node:assert/strict";
import { test } from "node:test";

globalThis.$state ??= (value) => value;

const {
  normalizeSessionWindows,
  sessionWindowsKey,
  sessionWindowIndexAt,
  sessionWindowIndexAtOrBefore,
  sessionWindowBarRange,
} = await import("../dist/core/analysis/sessionWindows.js");
const { buildTpoProfileGroups, calculateTpoProfile, effectiveTpoBracketMs } = await import("../dist/core/analysis/tpoProfile.js");
const { updateTpoProfileCache } = await import("../dist/core/render/overlay/tpoProfileCache.js");
const { drawTpo } = await import("../dist/core/render/overlay/tpoPaintHelpers.js");
const { drawVolumeProfile } = await import("../dist/core/render/overlay/annotationRenderer.js");
const { calculateVolumeProfile, sessionBars } = await import("../dist/core/analysis/volumeProfile.js");
const {
  calculateTpoSessionOrderFlowProfile,
  updateTpoOrderFlowProfileCache,
} = await import("../dist/core/analysis/tpoOrderFlowProfile.js");
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { settings } = await import("../dist/core/settings.js");
const { configurePerformanceTelemetry, snapshotPerformanceTelemetry } = await import("../dist/core/performanceTelemetry.js");
const { ChartWorkerPanelRuntime } = await import("../dist/features/chart/worker/chartWorkerRuntime.js");
const { WorkerChartHostBridge } = await import("../dist/features/chart/worker/workerRuntimeAdapter.js");
const vpMod = await import("../dist/features/indicators/builtins/volumeProfile.js");
const vpDef = Object.values(vpMod).find((v) => v && typeof v.prepareData === "function");
const { mountRuntimeForTest } = await import("./support/mountedChartRuntime.mjs");

const INTERVAL = 30 * 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
// 2026-03-05 00:00 UTC. US daylight saving time starts on Sunday 2026-03-08.
const START = Date.UTC(2026, 2, 5);
const BAR_COUNT = 6 * 48; // 2026-03-05 .. 2026-03-10, bars around the clock
const SPIKE_INDEX = 44; // 2026-03-05 22:00 UTC, after the New York close
const SPIKE_HIGH = 500;

/** UTC offset of New York at `utcMs`, in ms (host-side calendar math, as the FE would do it). */
function newYorkOffsetMs(utcMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return wall - utcMs;
}

/** 09:30-16:00 New York time on the given UTC calendar day. */
function newYorkSession(dayUtc) {
  const noonUtc = dayUtc + 17 * HOUR;
  const offset = newYorkOffsetMs(noonUtc);
  const start = dayUtc + 9.5 * HOUR - offset;
  const end = dayUtc + 16 * HOUR - offset;
  return { id: `ny-${new Date(dayUtc).toISOString().slice(0, 10)}`, start, end };
}

// Thu 03-05 and Fri 03-06 (EST), Mon 03-09 and Tue 03-10 (EDT).
const NY_WINDOWS = [0, 1, 4, 5].map((d) => newYorkSession(START + d * DAY));

function makeBar(startTime, index) {
  const open = 100 + (index % 9);
  const isSpike = index === SPIKE_INDEX;
  const high = isSpike ? SPIKE_HIGH : open + 3;
  const low = open - 2;
  const close = open + 1;
  const cells = new Map();
  for (let p = low; p <= Math.min(high, open + 3); p++) {
    cells.set(p, { priceBin: p, buyVol: 1 + (index % 3), sellVol: 1 + (p % 2), count: 2, buyCount: 1, sellCount: 1 });
  }
  if (isSpike) cells.set(SPIKE_HIGH, { priceBin: SPIKE_HIGH, buyVol: 50, sellVol: 50, count: 2, buyCount: 1, sellCount: 1 });
  let volume = 0;
  let delta = 0;
  for (const cell of cells.values()) { volume += cell.buyVol + cell.sellVol; delta += cell.buyVol - cell.sellVol; }
  return {
    startTime, open, high, low, close, volume, delta, count: cells.size * 2, cells,
    hasRef: true, cellRevision: 1, completeness: "complete", sources: ["history"],
  };
}

function makeBars(count = BAR_COUNT) {
  return Array.from({ length: count }, (_, i) => makeBar(START + i * INTERVAL, i));
}

function makeSeries(count = BAR_COUNT) {
  const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
  series.loadBars(makeBars(count));
  return series;
}

const inWindow = (windows, time) => windows.some((w) => time >= w.start && time < w.end);

function sessionGroups(bars, windows, mergeLeft = new Set(), from = 0, to = bars.length) {
  return buildTpoProfileGroups(bars, from, to, "session", INTERVAL, INTERVAL, 1, 0.7, mergeLeft, windows);
}

test("CE#536 the host builds New York windows across the DST change; the engine takes them as given", () => {
  assert.deepEqual(NY_WINDOWS.map((w) => [w.start, w.end]), [
    [Date.UTC(2026, 2, 5, 14, 30), Date.UTC(2026, 2, 5, 21)],
    [Date.UTC(2026, 2, 6, 14, 30), Date.UTC(2026, 2, 6, 21)],
    [Date.UTC(2026, 2, 9, 13, 30), Date.UTC(2026, 2, 9, 20)],
    [Date.UTC(2026, 2, 10, 13, 30), Date.UTC(2026, 2, 10, 20)],
  ]);
});

test("CE#536 normalizeSessionWindows sorts, drops unusable or overlapping windows and is stable", () => {
  const a = { id: "a", start: 100, end: 200 };
  const b = { id: "b", start: 300, end: 400 };
  const normalized = normalizeSessionWindows([
    b, a,
    { id: "", start: 0, end: 10 },
    { id: "bad", start: 10, end: 10 },
    { id: "nan", start: Number.NaN, end: 10 },
    { id: "overlap", start: 150, end: 250 },
    { id: "a", start: 500, end: 600 },
    null,
  ]);
  assert.deepEqual(normalized, [a, b]);
  assert.ok(Object.isFrozen(normalized));
  assert.equal(normalizeSessionWindows([]), normalizeSessionWindows(null));
  assert.equal(normalizeSessionWindows(null).length, 0);
  assert.equal(sessionWindowsKey(normalized), "2;a@100-200;b@300-400");
  assert.equal(sessionWindowsKey(null), "");
  assert.equal(sessionWindowIndexAt(normalized, 99), -1);
  assert.equal(sessionWindowIndexAt(normalized, 100), 0);
  assert.equal(sessionWindowIndexAt(normalized, 200), -1, "end is exclusive");
  assert.equal(sessionWindowIndexAt(normalized, 399), 1);
  assert.equal(sessionWindowIndexAtOrBefore(normalized, 250), 0);
  assert.equal(sessionWindowIndexAtOrBefore(normalized, 50), -1);
  const bars = [50, 100, 150, 200, 300, 350, 400].map((startTime) => ({ startTime }));
  assert.deepEqual(sessionWindowBarRange(bars, normalized, 160), [1, 3]);
  assert.deepEqual(sessionWindowBarRange(bars, normalized, 250), [1, 3], "between windows: the latest window");
  assert.deepEqual(sessionWindowBarRange(bars, normalized, 10), [0, 0]);
});

test("CE#536 TPO session: New York windows cover the right bars across DST and keep out-of-window bars out", () => {
  const bars = makeBars();
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const set = sessionGroups(bars, windows);
  assert.equal(set.groups.length, 4, "one profile per window");
  for (const [i, group] of set.groups.entries()) {
    const window = windows[i];
    assert.equal(bars[group.firstIdx].startTime, window.start, `window ${window.id} first bar`);
    assert.equal(bars[group.lastIdx].startTime, window.end - INTERVAL, `window ${window.id} last bar`);
    assert.deepEqual(group.sessionStarts, [window.start]);
    assert.equal(group.partial, false);
    const inside = bars.filter((bar) => bar.startTime >= window.start && bar.startTime < window.end);
    assert.equal(inside.length, 13, "6.5 hours of 30m bars");
    const expected = calculateTpoProfile(inside, 1, 0.7);
    assert.deepEqual(group.result.levels, expected.levels);
    assert.equal(group.result.poc, expected.poc);
    assert.equal(group.result.vah, expected.vah);
    assert.equal(group.result.val, expected.val);
    assert.equal(group.result.totalCount, expected.totalCount);
  }
  // EST windows open at 14:30 UTC, EDT windows at 13:30 UTC.
  assert.equal(new Date(bars[set.groups[1].firstIdx].startTime).getUTCHours(), 14);
  assert.equal(new Date(bars[set.groups[2].firstIdx].startTime).getUTCHours(), 13);
  for (const bracket of set.brackets) assert.ok(inWindow(windows, bracket.bar.startTime), "no bracket outside a window");
  const maxLevel = Math.max(...set.groups.flatMap((g) => g.result.levels.map((l) => l.priceBin)));
  assert.ok(maxLevel < SPIKE_HIGH, "the after-hours spike does not enter any profile");
});

test("CE#536 TPO session without windows has no profiles; other periods ignore windows", () => {
  const bars = makeBars();
  assert.equal(sessionGroups(bars, undefined).groups.length, 0);
  assert.equal(sessionGroups(bars, []).groups.length, 0);
  const windows = normalizeSessionWindows(NY_WINDOWS);
  for (const period of ["daily", "weekly", "monthly", "visible"]) {
    const plain = buildTpoProfileGroups(bars, 0, bars.length, period, INTERVAL, INTERVAL, 1, 0.7);
    const withWindows = buildTpoProfileGroups(bars, 0, bars.length, period, INTERVAL, INTERVAL, 1, 0.7, new Set(), windows);
    assert.deepStrictEqual(withWindows, plain, `${period} is unchanged by session windows`);
  }
});

test("CE#536 TPO session: a merged pair of windows leaves the bars between them out", () => {
  const bars = makeBars();
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const merged = sessionGroups(bars, windows, new Set([windows[1].start]));
  assert.equal(merged.groups.length, 3);
  const group = merged.groups[0];
  assert.deepEqual(group.sessionStarts, [windows[0].start, windows[1].start]);
  const inside = bars.filter((bar) => inWindow(windows.slice(0, 2), bar.startTime));
  assert.equal(inside.length, 26);
  const expected = calculateTpoProfile(inside, 1, 0.7);
  assert.deepEqual(group.result.levels, expected.levels);
  assert.equal(group.result.poc, expected.poc);
  assert.ok(group.result.levels.every((l) => l.priceBin < SPIKE_HIGH), "the gap spike stays out of the merged profile");
});

test("CE#536 TPO session: a view that cuts a window still builds the whole window, and partial marks missing bars", () => {
  const bars = makeBars();
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const cutFrom = bars.findIndex((bar) => bar.startTime === windows[1].start + 3 * INTERVAL);
  const set = sessionGroups(bars, windows, new Set(), cutFrom, cutFrom + 2);
  assert.equal(set.groups.length, 1);
  assert.equal(bars[set.groups[0].firstIdx].startTime, windows[1].start);
  assert.equal(bars[set.groups[0].lastIdx].startTime, windows[1].end - INTERVAL);
  assert.equal(set.groups[0].partial, false);

  const missing = bars.filter((bar) => bar.startTime !== windows[1].start + 5 * INTERVAL);
  const gapped = sessionGroups(missing, windows);
  assert.deepEqual(gapped.groups.map((g) => g.partial), [false, true, false, false]);
  const lastBarTime = windows[3].start + 4 * INTERVAL;
  const cutTail = bars.filter((bar) => bar.startTime <= lastBarTime);
  assert.equal(sessionGroups(cutTail, windows).groups.at(-1).partial, true, "an unfinished window is partial");
});

function tpoFixture(windows) {
  const series = makeSeries();
  const view = {
    area: { left: 0, top: 0, width: 800, height: 400 }, colWidth: 8,
    xOfIndex: (index) => index * 8, yOfPrice: (price) => 200 - price * 2, priceOfY: () => 100,
  };
  const host = {
    ctx: { save() {}, restore() {}, fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, setLineDash() {}, fillText() {}, measureText: (s) => ({ width: String(s).length * 6 }) },
    chartConfig: { chartType: "tpo", tpoProfilePeriod: "session", tpoBracketSize: "30m", tpoMode: "blocks", ...(windows ? { sessionWindows: windows } : {}) },
    tpoCache: null,
    tpoMergeLeftSessionStarts: new Set(),
    getProfileSettings: () => ({ valueAreaPercent: 0.7 }),
    pushTpoProfileHitZone() {},
  };
  return {
    series, host,
    draw() {
      drawTpo(host, view, series, [0, series.length]);
      return host.tpoCache;
    },
  };
}

function computedGroups() {
  return snapshotPerformanceTelemetry().counters["chart.tpo.compute.groups"] ?? 0;
}

test("CE#536 TPO session cache: keyed by window id, the overlay matches the oracle and reuses unchanged windows", () => {
  const { enabled } = snapshotPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  try {
    const windows = normalizeSessionWindows(NY_WINDOWS.slice(0, 3));
    const f = tpoFixture(windows);
    const first = f.draw();
    const bars = f.series.listReadonly();
    const oracle = sessionGroups(bars, windows);
    assert.deepStrictEqual(first.groups, oracle.groups);
    assert.deepStrictEqual(first.brackets, oracle.brackets);
    const results = first.groups.map((g) => g.result);

    // Adding a window recomputes only that window's profile.
    let before = computedGroups();
    const added = normalizeSessionWindows(NY_WINDOWS);
    f.host.chartConfig = { ...f.host.chartConfig, sessionWindows: added };
    const second = f.draw();
    assert.equal(computedGroups() - before, 1);
    for (let i = 0; i < 3; i++) assert.strictEqual(second.groups[i].result, results[i], `window ${i} stays cached`);
    assert.deepStrictEqual(second.groups, sessionGroups(bars, added).groups);

    // Moving one window recomputes only that window.
    before = computedGroups();
    const moved = normalizeSessionWindows(added.map((w, i) => i === 1 ? { ...w, end: w.end - 2 * INTERVAL } : w));
    f.host.chartConfig = { ...f.host.chartConfig, sessionWindows: moved };
    const third = f.draw();
    assert.equal(computedGroups() - before, 1);
    assert.strictEqual(third.groups[0].result, results[0]);
    assert.strictEqual(third.groups[2].result, results[2]);
    assert.notStrictEqual(third.groups[1].result, results[1]);
    assert.deepStrictEqual(third.groups, sessionGroups(bars, moved).groups);

    // The same list again is a cache hit.
    before = computedGroups();
    f.host.chartConfig = { ...f.host.chartConfig, sessionWindows: normalizeSessionWindows(moved.map((w) => ({ ...w }))) };
    assert.strictEqual(f.draw(), third);
    assert.equal(computedGroups() - before, 0);
  } finally {
    configurePerformanceTelemetry({ enabled });
  }
});

test("CE#536 TPO session cache: live updates inside the last window recompute only that window", () => {
  const { enabled } = snapshotPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });
  try {
    const lastTime = NY_WINDOWS[3].start + 3 * INTERVAL;
    const count = Math.round((lastTime - START) / INTERVAL) + 1;
    const series = new FootprintSeries({ intervalMs: INTERVAL, priceStep: 1 });
    series.loadBars(makeBars(count));
    const windows = normalizeSessionWindows(NY_WINDOWS);
    const config = { tpoProfilePeriod: "session", tpoBracketSize: "30m" };
    const refresh = (previous) => {
      const state = updateTpoProfileCache(previous, series, [0, series.length], config, 0.7, new Set(), windows);
      assert.deepStrictEqual(state.groups, sessionGroups(series.listReadonly(), windows).groups);
      return state;
    };
    const first = refresh(null);
    assert.equal(first.groups.length, 4);
    const trade = (time, price, id) => series.addTrade({
      id, time, receivedAt: time + 100, price, qty: 1, isBuy: true, liquidation: false, source: "recovery",
    });

    let before = computedGroups();
    trade(lastTime + 60_000, 104, "tick");
    const ticked = refresh(first);
    assert.ok(computedGroups() - before <= 1, "a tail tick touches at most the last window");
    for (let i = 0; i < 3; i++) assert.strictEqual(ticked.groups[i].result, first.groups[i].result);

    before = computedGroups();
    trade(lastTime + INTERVAL + 60_000, 140, "rollover");
    const rolled = refresh(ticked);
    assert.equal(computedGroups() - before, 1, "a new bar recomputes only the last window");
    for (let i = 0; i < 3; i++) assert.strictEqual(rolled.groups[i].result, first.groups[i].result);
    assert.equal(rolled.groups[3].result.levels.at(-1).priceBin, 140);
  } finally {
    configurePerformanceTelemetry({ enabled });
  }
});

test("CE#536 parity: the daily TPO cache and paint are the same with and without windows", () => {
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const series = makeSeries();
  const config = { tpoProfilePeriod: "daily", tpoBracketSize: "30m" };
  const plain = updateTpoProfileCache(null, series, [0, series.length], config, 0.7, new Set());
  const withWindows = updateTpoProfileCache(null, series, [0, series.length], config, 0.7, new Set(), windows);
  assert.deepStrictEqual(withWindows.groups, plain.groups);
  assert.deepStrictEqual(withWindows.brackets, plain.brackets);

  const daily = tpoFixture(windows);
  daily.host.chartConfig = { ...daily.host.chartConfig, tpoProfilePeriod: "daily" };
  const noWindows = tpoFixture(undefined);
  noWindows.host.chartConfig = { ...noWindows.host.chartConfig, tpoProfilePeriod: "daily" };
  assert.deepStrictEqual(daily.draw().groups, noWindows.draw().groups);
});

test("CE#536 TPO order-flow profile in session mode leaves bars between merged windows out", () => {
  const series = makeSeries();
  const bars = series.listReadonly();
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const merged = sessionGroups(bars, windows, new Set([windows[1].start]));
  const getBracket = (index) => merged.brackets[index];
  const ofp = { enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false };
  const cache = updateTpoOrderFlowProfileCache(null, series, merged.groups, getBracket, "session", ofp, 0.7, windows);
  assert.equal(cache.profiles.length, 3);
  const direct = calculateTpoSessionOrderFlowProfile(bars, merged.groups[0], getBracket, {
    metric: "volume", side: "total", priceStep: 1, valueAreaPercent: 0.7, sessionWindows: windows,
  });
  assert.deepStrictEqual(cache.profiles[0].result.levels, direct.result.levels);
  assert.ok(cache.profiles[0].result.levels.every((l) => l.priceBin < SPIKE_HIGH), "the gap spike is not in the order-flow profile");
  const total = cache.profiles[0].result.levels.reduce((sum, l) => sum + l.buyVol + l.sellVol, 0);
  const expected = bars.filter((bar) => inWindow(windows.slice(0, 2), bar.startTime)).reduce((sum, bar) => sum + bar.volume, 0);
  assert.equal(total, expected);

  // Moving the last window keeps the cached profiles of the others.
  const moved = normalizeSessionWindows(windows.map((w, i) => i === 3 ? { ...w, end: w.end - INTERVAL } : w));
  const movedGroups = sessionGroups(bars, moved, new Set([moved[1].start]));
  const next = updateTpoOrderFlowProfileCache(cache, series, movedGroups.groups, (i) => movedGroups.brackets[i], "session", ofp, 0.7, moved);
  assert.strictEqual(next.profiles[0], cache.profiles[0]);
  assert.strictEqual(next.profiles[1], cache.profiles[1]);
  assert.notStrictEqual(next.profiles[2], cache.profiles[2]);
});

test("CE#536 volume profile session mode: sessionBars uses the window, the UTC day without windows", () => {
  const bars = makeBars();
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const anchor = windows[0].start + 4 * INTERVAL;
  const inside = sessionBars(bars, anchor, windows);
  assert.equal(inside.length, 13);
  assert.equal(inside[0].startTime, windows[0].start);
  // After the close the latest window is used, so the spike stays out.
  const afterClose = sessionBars(bars, bars[SPIKE_INDEX].startTime, windows);
  assert.deepEqual(afterClose, inside);
  assert.equal(sessionBars(bars, anchor).length, 48, "without windows: the UTC day");
  assert.ok(sessionBars(bars, anchor).includes(bars[SPIKE_INDEX]));
  assert.equal(sessionBars(bars, START - HOUR, windows).length, 0, "before the first window: empty");
});

function overlayVpHost(windows) {
  return {
    ctx: new Proxy({ measureText: (s) => ({ width: String(s).length * 6 }) }, { get: (t, p) => (p in t ? t[p] : () => {}) }),
    showNotional: false,
    chartConfig: windows ? { sessionWindows: windows } : null,
    profileCache: null,
    cellTextCache: new WeakMap(),
    lineLabels: [],
    getProfileSettings: () => ({ enabled: true, mode: "session", valueAreaPercent: 0.7, showPoc: true, showVah: true, showVal: true }),
    pushIndicatorAxisRect() {},
    pushIndicatorScaleControlRects() {},
    queueLineObject() {},
    queuePriceMarker() {},
  };
}

test("CE#536 overlay volume profile: session mode follows the window; without windows the UTC day is unchanged", () => {
  const prevEnabled = settings.volumeProfile;
  settings.volumeProfile = true;
  try {
    const series = makeSeries();
    const bars = series.listReadonly();
    const windows = normalizeSessionWindows(NY_WINDOWS);
    const view = new View();
    view.area = { left: 0, top: 0, width: 800, height: 400 };
    view.fitPriceRange(90, 120);
    const to = SPIKE_INDEX + 1; // last visible bar is the after-hours spike

    const withWindows = overlayVpHost(windows);
    drawVolumeProfile(withWindows, view, series, [0, to]);
    const windowBars = bars.filter((bar) => bar.startTime >= windows[0].start && bar.startTime < windows[0].end);
    assert.deepEqual(withWindows.profileCache.result.levels, calculateVolumeProfile(windowBars, 0.7).levels);

    const plain = overlayVpHost(undefined);
    drawVolumeProfile(plain, view, series, [0, to]);
    const dayBars = bars.filter((bar) => bar.startTime < START + DAY);
    assert.deepEqual(plain.profileCache.result.levels, calculateVolumeProfile(dayBars, 0.7).levels, "the UTC day, as before");

    // A new window list replaces the cached profile.
    withWindows.chartConfig = { sessionWindows: normalizeSessionWindows(NY_WINDOWS.map((w, i) => i === 0 ? { ...w, end: w.end - 2 * INTERVAL } : w)) };
    drawVolumeProfile(withWindows, view, series, [0, to]);
    assert.deepEqual(withWindows.profileCache.result.levels, calculateVolumeProfile(windowBars.slice(0, -2), 0.7).levels);
  } finally {
    settings.volumeProfile = prevEnabled;
  }
});

let seq = 0;
function vpCtx(series, range, chart) {
  const def = vpDef;
  const settingsValue = { ...def.defaultSettings(), mode: "session" };
  const instance = { id: `vp-536-${++seq}`, type: def.type, title: def.type, visible: true, paneId: "p", order: 0, settings: settingsValue, seq };
  return {
    ctx: {}, view: { colWidth: 6, xOfIndex: (i) => i * 6, indexOfX: (x) => x / 6 }, series, rect: { top: 0, height: 100 },
    range, instance, settings: settingsValue, requestRefresh() {}, ...(chart ? { chart } : {}),
  };
}

test("CE#536 volume profile indicator: session mode uses the chart's windows; without them the UTC day", () => {
  const series = makeSeries();
  const bars = series.listReadonly();
  const windows = normalizeSessionWindows(NY_WINDOWS);
  const range = [0, SPIKE_INDEX + 1];
  const levelPrices = (prepared) => prepared.meta.result.levels.map((l) => l.priceBin);

  const ctx = vpCtx(series, range, { sessionWindows: windows });
  const withWindows = vpDef.prepareData(ctx);
  assert.equal(withWindows.status, "ok");
  assert.ok(Math.max(...levelPrices(withWindows)) < SPIKE_HIGH, "the after-hours spike is outside the window");
  const windowVolume = bars.filter((b) => b.startTime >= windows[0].start && b.startTime < windows[0].end).reduce((s, b) => s + b.volume, 0);
  assert.equal(withWindows.meta.result.levels.reduce((s, l) => s + l.buyVol + l.sellVol, 0), windowVolume);

  const plain = vpDef.prepareData(vpCtx(series, range));
  assert.ok(levelPrices(plain).includes(SPIKE_HIGH), "without windows the UTC day still includes the spike");

  // A changed window list is not served from the old cache.
  ctx.chart = { sessionWindows: normalizeSessionWindows(NY_WINDOWS.map((w, i) => i === 0 ? { ...w, end: w.end - 4 * INTERVAL } : w)) };
  const moved = vpDef.prepareData(ctx);
  const movedVolume = bars.filter((b) => b.startTime >= windows[0].start && b.startTime < windows[0].end - 4 * INTERVAL).reduce((s, b) => s + b.volume, 0);
  assert.equal(moved.meta.result.levels.reduce((s, l) => s + l.buyVol + l.sellVol, 0), movedVolume);
});

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(msg) { for (const fn of listenersB) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
  };
  const portB = {
    postMessage(msg) { for (const fn of listenersA) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
  };
  return { portA, portB };
}

function makeScratchCanvas(width = 640, height = 360) {
  const ctx = new Proxy({
    canvas: null,
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    measureText: (s) => ({ width: String(s).length * 6 }),
  }, { get: (t, p) => (p in t ? t[p] : () => {}), set: (t, p, v) => { t[p] = v; return true; } });
  const canvas = { width, height, getContext: () => ctx };
  ctx.canvas = canvas;
  return canvas;
}

test("CE#536 worker parity: session windows go through the state patch and null clears them", async () => {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const workerRuntime = new ChartWorkerPanelRuntime({
    panelId: "wp-536", marketId: "BINANCE_FUTURES:btcusdt", backendPreference: "canvas2d",
    createScratchCanvas: () => makeScratchCanvas(),
  });
  workerRuntime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId: "wp-536", marketId: "BINANCE_FUTURES:btcusdt" });
  bridge.attachPorts({ mainPort: mainPorts.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  try {
    await workerRuntime.waitUntilReady();
    assert.equal(workerRuntime.getDiagnostics().sessionWindowCount, null, "no windows by default");
    bridge.sendStateUpdate({ chartType: "tpo", tpoProfilePeriod: "session", sessionWindows: [...NY_WINDOWS].reverse() });
    await new Promise((r) => setTimeout(r, 0));
    let diag = workerRuntime.getDiagnostics();
    assert.equal(diag.tpoProfilePeriod, "session");
    assert.equal(diag.sessionWindowCount, 4);
    bridge.sendStateUpdate({ sessionWindows: null });
    await new Promise((r) => setTimeout(r, 0));
    diag = workerRuntime.getDiagnostics();
    assert.equal(diag.sessionWindowCount, null);
    assert.equal(diag.tpoProfilePeriod, "session");
  } finally {
    workerRuntime.dispose();
    bridge.dispose();
  }
});

test("CE#536 ChartRuntime: session windows are a runtime input, not saved in the panel state", async (t) => {
  const market = "BINANCE_FUTURES:btcusdt";
  const mounted = await mountRuntimeForTest(t, {
    market,
    priceStep: 1,
    bars: makeBars(),
    panelState: { market, timeframe: "30m", chartType: "tpo" },
  });
  const { runtime, stateChanges } = mounted;
  assert.equal(runtime.getSessionWindows(), null);
  assert.equal("sessionWindows" in runtime.getState(), false);

  const before = stateChanges.length;
  runtime.setSessionWindows([...NY_WINDOWS].reverse());
  await mounted.settle();
  assert.deepEqual(runtime.getSessionWindows(), normalizeSessionWindows(NY_WINDOWS));
  assert.equal("sessionWindows" in runtime.getState(), false, "windows are not written to the layout");
  assert.ok(stateChanges.slice(before).every((s) => !("sessionWindows" in s)));

  runtime.setTpoProfilePeriod("session");
  await mounted.settle();
  assert.equal(runtime.getState().tpoProfilePeriod, "session");

  runtime.setSessionWindows(null);
  await mounted.settle();
  assert.equal(runtime.getSessionWindows(), null);
});
