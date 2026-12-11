import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state = (value) => value;
const barStats = await import("../dist/features/indicators/builtins/barStats.js");
const { IndicatorManager } = await import("../dist/features/indicators/IndicatorManager.js");
const { createIndicatorPaneHeadersModel } = await import("../dist/features/indicators/indicatorPaneHeaders.js");
const { createIndicatorInstance } = await import("../dist/features/indicators/registry.js");

const {
  barStatsIndicatorDefinition: def,
  barStatsRows,
  barStatsPaneHeight,
  barStatsMetricValue,
  buildPerBarTable,
  BAR_STATS_ROW_SLOTS,
} = barStats;

const EXISTING_KINDS = new Set(["select", "number", "boolean", "color", "text", "exchange-matrix", "line-list"]);

function bar(index, overrides = {}) {
  const open = 100 + index;
  return {
    startTime: 1_700_000_000_000 + index * 60_000,
    open, high: open + 3, low: open - 2, close: open + (index % 2 === 0 ? 1 : -1),
    volume: 10 + index, delta: index % 2 === 0 ? 4 : -6, count: 5 + index,
    liquidationBuyVol: 0, liquidationSellVol: 0,
    cells: new Map(), hasRef: true,
    ...overrides,
  };
}

function series(bars) {
  return { length: bars.length, revision: 1, list: () => [...bars], listReadonly: () => bars };
}

function view(colWidth, left = 0, width = 2000) {
  return {
    colWidth,
    area: { left, top: 0, width, height: 300 },
    xOfIndex: (index) => left + index * colWidth,
    indexOfX: (x) => (x - left) / colWidth,
  };
}

function settings(overrides = {}) {
  return { ...def.defaultSettings(), ...overrides };
}

function prepareCtx(bars, overrides = {}, range = [0, bars.length], instance = { visible: true }) {
  return {
    range,
    series: series(bars),
    instance,
    settings: settings(overrides),
    view: view(20),
  };
}

function recordingCanvas() {
  const calls = { fillRect: [], fillText: [], clip: 0 };
  const canvas = {
    globalAlpha: 1, fillStyle: "", font: "", textAlign: "", textBaseline: "",
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() { calls.clip++; },
    fillRect(x, y, w, h) { calls.fillRect.push({ x, y, w, h, style: canvas.fillStyle }); },
    fillText(text, x, y) { calls.fillText.push({ text, x, y }); },
    measureText: (text) => ({ width: text.length * 6 }),
    strokeRect() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {},
  };
  return { canvas, calls };
}

test("#538: row slots give the order, skip none and repeats", () => {
  assert.equal(BAR_STATS_ROW_SLOTS, 6);
  assert.deepEqual(barStatsRows(def.defaultSettings()), ["volume", "delta", "deltaPercent", "trades", "liquidations"]);
  assert.deepEqual(
    barStatsRows({ perBarRow1: "trades", perBarRow2: "none", perBarRow3: "volume", perBarRow4: "trades", perBarRow5: "bogus", perBarRow6: "range" }),
    ["trades", "volume", "range"],
  );
});

test("#538: metric values per bar", () => {
  const b = bar(2, { volume: 20, delta: -4, count: 7, high: 110, low: 100, open: 103, close: 101 });
  assert.equal(barStatsMetricValue(b, "volume"), 20);
  assert.equal(barStatsMetricValue(b, "delta"), -4);
  assert.equal(barStatsMetricValue(b, "deltaPercent"), -20);
  assert.equal(barStatsMetricValue(b, "buyVolume"), 8);
  assert.equal(barStatsMetricValue(b, "sellVolume"), 12);
  assert.equal(barStatsMetricValue(b, "trades"), 7);
  assert.equal(barStatsMetricValue(b, "range"), 10);
  assert.equal(barStatsMetricValue(b, "change"), -2);
  assert.ok(Number.isNaN(barStatsMetricValue(bar(0, { volume: 0, delta: 0 }), "deltaPercent")));
});

test("#538: liquidations keep the measured rule per bar", () => {
  const bars = [
    bar(0, { sources: ["history"], liquidationBuyVol: 0, liquidationSellVol: 0 }),
    bar(1, { sources: ["live"], liquidationBuyVol: 3, liquidationSellVol: 1 }),
    bar(2, { sources: ["live"], liquidationBuyVol: 1, liquidationSellVol: 5 }),
    bar(3, {}),
  ];
  const table = buildPerBarTable(bars, 0, bars.length, ["liquidations"]);
  const row = table.rows[0];
  assert.ok(Number.isNaN(row.values[0]), "history-only bar has no measured liquidations");
  assert.equal(row.values[1], 4);
  assert.equal(row.values[2], 6);
  assert.ok(Number.isNaN(row.values[3]), "a bar with no sources is not measured");
  assert.deepEqual([...row.measured], [0, 1, 1, 0]);
  assert.deepEqual([...row.buyDominant].slice(1, 3), [1, 0]);
  assert.equal(row.maxAbs, 6);
});

test("#538: per-bar prepare keeps latest-bar meta and adds the visible table", () => {
  const bars = Array.from({ length: 40 }, (_, index) => bar(index, { sources: ["live"] }));
  const range = [10, 30];
  const latest = def.prepareData(prepareCtx(bars, { mode: "latest" }, range));
  const perBar = def.prepareData(prepareCtx(bars, { mode: "per-bar" }, range));
  assert.equal(perBar.status, "ok");
  for (const key of ["open", "high", "low", "close", "volume", "delta", "deltaPercent", "count", "liquidationBuyVol", "liquidationSellVol", "liquidationsMeasured"]) {
    assert.deepEqual(perBar.meta[key], latest.meta[key], key);
  }
  assert.equal(latest.meta.perBar, undefined);
  const table = perBar.meta.perBar;
  assert.equal(table.start, 10);
  assert.equal(table.end, 30);
  assert.deepEqual(table.rows.map((row) => row.metric), ["volume", "delta", "deltaPercent", "trades", "liquidations"]);
  assert.equal(table.rows[0].values.length, 20);
  assert.equal(table.rows[0].values[0], bars[10].volume);
  assert.equal(table.rows[0].maxAbs, Math.max(...bars.slice(10, 30).map((b) => b.volume)));
  // The prepared table survives structured cloning, which is how it would cross to the worker.
  assert.deepEqual(structuredClone(perBar), perBar);
});

test("#538: per-bar prepare is cached for the same range and rebuilt on pan", () => {
  const bars = Array.from({ length: 30 }, (_, index) => bar(index));
  const instance = { visible: true };
  const s = series(bars);
  const ctx = (range) => ({ range, series: s, instance, settings: settings({ mode: "per-bar" }), view: view(20) });
  const first = def.prepareData(ctx([0, 20]));
  assert.equal(def.prepareData(ctx([0, 20])), first);
  const panned = def.prepareData(ctx([5, 25]));
  assert.notEqual(panned, first);
  assert.equal(panned.meta.perBar.start, 5);
  s.revision++;
  assert.notEqual(def.prepareData(ctx([5, 25])), panned);
});

test("#538: the three existing modes are unchanged and carry no table", () => {
  const bars = Array.from({ length: 12 }, (_, index) => bar(index));
  assert.equal(def.defaultSettings().mode, "latest");
  for (const mode of ["latest", "crosshair", "visible-sum"]) {
    const prepared = def.prepareData(prepareCtx(bars, { mode }));
    assert.equal(prepared.status, "ok", mode);
    assert.equal(prepared.meta.perBar, undefined, mode);
  }
  const sum = def.prepareData(prepareCtx(bars, { mode: "visible-sum" }));
  assert.equal(sum.meta.volume, bars.reduce((total, b) => total + b.volume, 0));
  assert.equal(sum.meta.delta, bars.reduce((total, b) => total + b.delta, 0));
});

test("#538: pane height follows the row count only in per-bar mode", () => {
  assert.equal(def.paneHeight, 52);
  assert.equal(barStatsPaneHeight(def.defaultSettings()), 52);
  assert.equal(barStatsPaneHeight(settings({ mode: "visible-sum" })), 52);
  assert.equal(barStatsPaneHeight(settings({ mode: "per-bar" })), 18 + 5 * 16 + 4);
  assert.equal(barStatsPaneHeight(settings({ mode: "per-bar", perBarRow3: "none", perBarRow4: "none", perBarRow5: "none" })), 18 + 2 * 16 + 4);
  assert.equal(barStatsPaneHeight(settings({ mode: "per-bar", perBarRowHeight: 20 })), 18 + 5 * 20 + 4);
  assert.equal(barStatsPaneHeight(settings({ mode: "per-bar", perBarRowHeight: 999 })), 18 + 5 * 28 + 4, "row height is clamped");
  assert.equal(createIndicatorInstance("bar-stats", 0).paneHeight, 52, "a new instance keeps the old default");
});

function managerWith(instance) {
  const changes = [];
  const manager = new IndicatorManager({
    ownerDocument: {},
    root: {},
    initial: [instance],
    onChange(serialized) { changes.push(serialized); },
    onLayoutChange() {},
    onInvalidate() {},
    headers: createIndicatorPaneHeadersModel(),
  });
  return { manager, changes };
}

function barStatsInstance(overrides = {}) {
  return {
    id: "stats-1", type: "bar-stats", title: "Bar Stats", visible: true, paneId: "p-stats", order: 0,
    paneHeight: 52, collapsed: false, placement: "separate-pane", settings: settings(), style: {},
    ...overrides,
  };
}

test("#538: a settings change resizes the pane to the table and back", () => {
  const { manager } = managerWith(barStatsInstance());
  try {
    const height = () => manager.serialize()[0].paneHeight;
    // The engine's minimum pane height (60 px) applies on top of the 52 px default.
    assert.equal(height(), 60);
    // The settings modal's preview and save both go through this method.
    manager.updateSettings("stats-1", settings({ mode: "per-bar" }));
    assert.equal(height(), 102);
    manager.updateSettings("stats-1", settings({ mode: "per-bar", perBarRow5: "none", perBarRow4: "none" }));
    assert.equal(height(), 18 + 3 * 16 + 4);
    manager.updateSettings("stats-1", settings({ mode: "per-bar", perBarRow5: "none", perBarRow4: "none", perBarRow3: "none", perBarRow2: "none" }));
    assert.equal(height(), 60, "one row is held at the minimum pane height");
    manager.updateSettings("stats-1", settings({ mode: "latest" }));
    assert.equal(height(), 60);
  } finally {
    manager.dispose?.();
  }
});

test("#538: a setting that does not move the auto height keeps a dragged pane height", () => {
  const { manager } = managerWith(barStatsInstance({ paneHeight: 140, settings: settings({ mode: "per-bar" }) }));
  try {
    manager.updateSettings("stats-1", settings({ mode: "per-bar", textColor: "#ffffff" }));
    assert.equal(manager.serialize()[0].paneHeight, 140);
  } finally {
    manager.dispose?.();
  }
});

test("#538: saved layouts open unchanged; a per-bar layout without a height gets the table height", () => {
  const legacySettings = { mode: "visible-sum", fontSize: 12, showPlotLabel: true };
  const { manager } = managerWith(barStatsInstance({ paneHeight: 64, settings: legacySettings }));
  try {
    const restored = manager.serialize()[0];
    assert.equal(restored.paneHeight, 64);
    assert.equal(restored.settings.mode, "visible-sum");
  } finally {
    manager.dispose?.();
  }
  const { manager: second } = managerWith(barStatsInstance({ paneHeight: undefined, settings: { mode: "per-bar" } }));
  try {
    assert.equal(second.serialize()[0].paneHeight, 102);
  } finally {
    second.dispose?.();
  }
});

function drawTable(bars, colWidth, overrides = {}) {
  const ctx = prepareCtx(bars, { mode: "per-bar", ...overrides });
  ctx.view = view(colWidth);
  const prepared = def.prepareData(ctx);
  const { canvas, calls } = recordingCanvas();
  def.drawSubPane({ ...ctx, ctx: canvas, rect: { top: 400, height: 102 }, requestRefresh() {} }, prepared);
  return calls;
}

test("#538: wide bars get colour cells and text, one row per selected metric", () => {
  const bars = Array.from({ length: 10 }, (_, index) => bar(index, { sources: ["live"], volume: 5 }));
  const calls = drawTable(bars, 60, { perBarShowRowLabels: false });
  const cells = calls.fillRect;
  assert.equal(cells.length, 10 * 5, "one cell per bar per row");
  const rowTops = [...new Set(cells.map((cell) => cell.y))].sort((a, b) => a - b);
  assert.deepEqual(rowTops, [400 + 18.5, 400 + 34.5, 400 + 50.5, 400 + 66.5, 400 + 82.5]);
  assert.ok(calls.fillText.some((call) => call.text === "5"), "volume text is drawn");
  assert.ok(calls.fillText.some((call) => call.text.endsWith("%")), "delta % text is drawn");
  assert.ok(calls.clip >= 1, "the table is clipped to its pane");
});

test("#538: narrow bars get colour only, no text", () => {
  const bars = Array.from({ length: 300 }, (_, index) => bar(index, { sources: index % 3 ? ["live"] : ["history"] }));
  const calls = drawTable(bars, 4, { perBarShowRowLabels: false });
  assert.ok(calls.fillRect.length > 0);
  assert.equal(calls.fillText.length, 0);
});

test("#538: an unmeasured liquidation cell shows a dash, never a coloured zero", () => {
  const bars = [bar(0, { sources: ["history"] }), bar(1, { sources: ["live"], liquidationBuyVol: 2 })];
  const calls = drawTable(bars, 60, { perBarShowRowLabels: false, perBarRow1: "liquidations", perBarRow2: "none", perBarRow3: "none", perBarRow4: "none", perBarRow5: "none" });
  assert.equal(calls.fillRect.length, 1, "only the measured bar is coloured");
  assert.deepEqual(calls.fillText.map((call) => call.text).sort(), ["2", "—"]);
});

test("#538: row labels are drawn at the left edge", () => {
  const bars = Array.from({ length: 5 }, (_, index) => bar(index));
  const calls = drawTable(bars, 60, { perBarRow1: "trades", perBarRow2: "none", perBarRow3: "none", perBarRow4: "none", perBarRow5: "none" });
  assert.ok(calls.fillText.some((call) => call.x === 4), "label text sits at the pane's left edge");
});

test("#538: per-bar mode skips the inline readout and keeps the header to the title", () => {
  const bars = Array.from({ length: 5 }, (_, index) => bar(index));
  const ctx = prepareCtx(bars, { mode: "per-bar" });
  const prepared = def.prepareData(ctx);
  const { canvas, calls } = recordingCanvas();
  def.drawInteraction({ ...ctx, ctx: canvas, rect: { top: 0, height: 102 }, requestRefresh() {} }, prepared);
  assert.equal(calls.fillText.length + calls.fillRect.length, 0);
  const header = def.getHeaderLabel({ settings: ctx.settings, prepared });
  assert.ok(!header.includes("·"), header);
  const latestCtx = prepareCtx(bars, { mode: "latest" });
  assert.ok(def.getHeaderLabel({ settings: latestCtx.settings, prepared: def.prepareData(latestCtx) }).includes("·"));
});

test("#538: settings use only kinds the host modal already draws, and table fields show only in per-bar mode", () => {
  const defaults = def.defaultSettings();
  const modeField = def.settingsSchema.sections.flatMap((section) => section.fields).find((field) => field.key === "mode");
  assert.ok(modeField.options.some((option) => option.value === "per-bar"));
  for (const section of def.settingsSchema.sections) {
    for (const field of section.fields) {
      assert.ok(EXISTING_KINDS.has(field.kind), `${field.key}: ${field.kind}`);
      assert.ok(field.key in defaults, `${field.key} has a default`);
      if (field.key.startsWith("perBar") || field.key === "neutralColor") {
        assert.deepEqual(field.visibleWhen, { key: "mode", values: ["per-bar"] }, field.key);
      }
    }
  }
  const rowFields = def.settingsSchema.sections.flatMap((section) => section.fields).filter((field) => /^perBarRow\d$/.test(field.key));
  assert.equal(rowFields.length, 6);
  for (const field of rowFields) {
    assert.ok(field.options.some((option) => option.value === "none"));
    assert.ok(field.options.some((option) => option.value === "liquidations"));
  }
});

test("#538: row labels fall back to built-in Turkish and English text when the host has no key", async () => {
  const { configureChartLocale, chartLocale } = await import("../dist/core/chartLocale.js");
  const previous = chartLocale();
  const bars = Array.from({ length: 5 }, (_, index) => bar(index));
  const labelsFor = (locale) => {
    configureChartLocale({ locale: () => locale, translate: (key) => key });
    const calls = drawTable(bars, 60, { perBarRow1: "trades", perBarRow2: "none", perBarRow3: "none", perBarRow4: "none", perBarRow5: "none" });
    return calls.fillText.filter((call) => call.x === 4).map((call) => call.text);
  };
  try {
    assert.deepEqual(labelsFor("tr"), ["İşlem"]);
    assert.deepEqual(labelsFor("en"), ["Trades"]);
    configureChartLocale({ locale: () => "en", translate: (key) => (key === "indicator.barStats.row.trades" ? "Txns" : key) });
    const calls = drawTable(bars, 60, { perBarRow1: "trades", perBarRow2: "none", perBarRow3: "none", perBarRow4: "none", perBarRow5: "none" });
    assert.deepEqual(calls.fillText.filter((call) => call.x === 4).map((call) => call.text), ["Txns"], "the host catalog wins");
  } finally {
    configureChartLocale(previous);
  }
});
