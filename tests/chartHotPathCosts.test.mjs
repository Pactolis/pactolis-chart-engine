import test from "node:test";
import assert from "node:assert/strict";
import { TickMarkWeight, tickMarkWeight } from "../dist/core/model/timeScale.js";
import { configureGpuSettingsSource, readGpuSettings, resetGpuSettingsForTest } from "../dist/core/gpu/gpuSettings.js";
import { getGpuDiagnostics, recordGpuFallback, resetGpuDiagnosticsForTest } from "../dist/core/gpu/gpuDiagnostics.js";
import { CHART_RASTER_BUDGET, SharedRasterBudget } from "../dist/core/render/sharedRasterBudget.js";
import { AnnotationPassCache, annotationPass } from "../dist/core/render/overlay/annotationPassCache.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import {
  cellTextCacheKey,
  getOrCreateBarCellTextCache,
  getOrFormatBarCellText,
} from "../dist/core/render/overlay/footprintCellText.js";

const MB = 1024 * 1024;

/** The rule as it read before #692: calendar parts from two Date objects. */
function weightFromDates(time, prevTime) {
  const a = new Date(time);
  const b = new Date(prevTime);
  if (a.getUTCFullYear() !== b.getUTCFullYear()) return TickMarkWeight.Year;
  if (a.getUTCMonth() !== b.getUTCMonth()) return TickMarkWeight.Month;
  if (a.getUTCDate() !== b.getUTCDate()) return TickMarkWeight.Day;
  const hour = a.getUTCHours();
  if (hour !== b.getUTCHours()) {
    if (hour % 12 === 0) return TickMarkWeight.Hour12;
    if (hour % 6 === 0) return TickMarkWeight.Hour6;
    return hour % 3 === 0 ? TickMarkWeight.Hour3 : TickMarkWeight.Hour1;
  }
  const minute = a.getUTCMinutes();
  if (minute !== b.getUTCMinutes()) {
    if (minute % 30 === 0) return TickMarkWeight.Minute30;
    return minute % 5 === 0 ? TickMarkWeight.Minute5 : TickMarkWeight.Minute1;
  }
  return TickMarkWeight.Second;
}

test("#692 tick weights equal the calendar rule across day, month, leap day and year edges, also before 1970", () => {
  const starts = [Date.UTC(2026, 11, 31, 20), Date.UTC(2028, 1, 28, 21), Date.UTC(2026, 5, 15, 3, 17, 9), Date.UTC(1969, 11, 31, 20)];
  for (const start of starts) {
    for (const step of [1_000, 60_000, 180_000, 900_000, 3_600_000, 14_400_000, 86_400_000]) {
      for (let i = 1; i < 400; i++) {
        const time = start + i * step;
        assert.equal(tickMarkWeight(time, time - step), weightFromDates(time, time - step), `${new Date(time).toISOString()} step ${step}`);
      }
    }
  }
  assert.equal(tickMarkWeight(starts[0], null), TickMarkWeight.Year);
});

test("#691 URL overrides are parsed once per query string and still follow a changed URL and source", (t) => {
  t.after(resetGpuSettingsForTest);
  resetGpuSettingsForTest();
  const win = { location: { search: "?gpu=webgpu&gpuText=0" } };
  const first = readGpuSettings(win);
  assert.equal(first.backend, "webgpu");
  assert.equal(first.nativeWebGpuText, false);

  const realExec = RegExp.prototype.exec;
  let parses = 0;
  RegExp.prototype.exec = function exec(...args) { parses++; return realExec.apply(this, args); };
  try {
    assert.deepEqual(readGpuSettings(win), first);
  } finally {
    RegExp.prototype.exec = realExec;
  }
  assert.equal(parses, 0, "an unchanged query string is not parsed again");

  win.location.search = "?residentHeatmap=0";
  assert.equal(readGpuSettings(win).backend, "webgl2");
  assert.equal(readGpuSettings(win).residentHeatmap, false);
  configureGpuSettingsSource({
    read: () => ({ backend: "canvas2d", residentHeatmap: true, asyncCapture: true }),
    onChange: () => () => {},
  });
  assert.equal(readGpuSettings(win).backend, "canvas2d", "the host's settings stay under the overrides");
  assert.equal(readGpuSettings(win).residentHeatmap, false);
});

test("#693 the fallback list keeps the most recent records, the counters keep the total", (t) => {
  t.after(resetGpuDiagnosticsForTest);
  resetGpuDiagnosticsForTest();
  for (let i = 0; i < 100; i++) recordGpuFallback("webgpu", "webgl2", i < 99 ? "device_lost" : "last");
  const diagnostics = getGpuDiagnostics();
  assert.equal(diagnostics.fallbacks.length, 32);
  assert.equal(diagnostics.fallbacks.at(-1).reason, "last");
  assert.equal(diagnostics.counters["gpu.fallback.webgpu.device_lost"], 99);
});

test("#678 charts share one raster ceiling: nothing changes below it, a late chart still gets its share above it", () => {
  const budget = new SharedRasterBudget(100);
  const [a, b, c] = [{}, {}, {}];
  assert.equal(budget.allowance(a, 60), 60, "below the ceiling the own budget decides");
  budget.report(a, 60);
  budget.report(b, 40);
  assert.equal(budget.usedBytes, 100);
  assert.equal(budget.allowance(a, 60), 60, "a full cache keeps what it holds");
  assert.equal(budget.allowance(c, 60), 33, "a newcomer may grow to its fair share");
  budget.report(c, 33);
  assert.equal(budget.allowance(a, 60), 33, "over the ceiling the largest has to shrink");
  budget.report(a, 33);
  budget.report(b, 0);
  assert.equal(budget.usedBytes, 66);
  assert.equal(budget.allowance(c, 60), 60, "released bytes are free again");
});

test("#678 an annotation cache returns its bytes to the shared budget when it is cleared", () => {
  const make = () => {
    const canvas = { width: 100, height: 50, ownerDocument: { createElement: () => make().canvas } };
    const ctx = {
      canvas, save() {}, restore() {}, clearRect() {}, setTransform() {}, drawImage() {},
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    };
    canvas.getContext = () => ctx;
    return ctx;
  };
  const before = CHART_RASTER_BUDGET.usedBytes;
  const cache = new AnnotationPassCache();
  cache.begin(ChartChange.All, "k");
  assert.equal(cache.render(make(), annotationPass("axis"), "", ChartChange.All, () => 0, () => {}), "miss");
  assert.equal(CHART_RASTER_BUDGET.usedBytes - before, 100 * 50 * 4);
  cache.clear();
  assert.equal(CHART_RASTER_BUDGET.usedBytes, before);
  assert.ok(CHART_RASTER_BUDGET.limitBytes >= 128 * MB);
});

test("#677 cell text of a history bar is formatted once, and again for a cell that was replaced", () => {
  const cell = (buyVol) => ({ priceBin: 100, buyVol, sellVol: 2, buyCount: 1, sellCount: 1 });
  const bar = { startTime: 0, cells: new Map([[100, cell(3)]]) };
  assert.equal(bar.cellRevision, undefined);
  const cache = new WeakMap();
  const key = cellTextCacheKey("bidask", false, false, 1);
  const read = () => getOrFormatBarCellText(getOrCreateBarCellTextCache(cache, bar, key), bar.cells.get(100), "bidask", false, 1, false);
  const first = read();
  assert.equal(read(), first, "the same formatted object");
  bar.cells.set(100, cell(9));
  const repaired = read();
  assert.notEqual(repaired, first);
  assert.notDeepEqual(repaired, first);
});
