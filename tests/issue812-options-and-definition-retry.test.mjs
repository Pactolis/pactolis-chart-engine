import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { extractBaseAsset } from "../dist/core/analysis/expectedMove.js";
import { optionsGexWallIndicatorDefinition as wall } from "../dist/features/indicators/builtins/optionsGexWall.js";
import { optionsExpectedMoveIndicatorDefinition as expectedMove } from "../dist/features/indicators/builtins/optionsExpectedMove.js";
import { configureIndicatorDataSource, indicatorDataSource } from "../dist/features/indicators/indicatorDataSource.js";

// CE#812: the GEX wall only on assets with options, labels in the chosen language, and indicator
// definitions that load again after a failure.
const HOUR = 3_600_000;

function useDataSource(t, overrides) {
  let previous = null;
  try { previous = indicatorDataSource(); } catch { previous = null; }
  t.after(() => { if (previous) configureIndicatorDataSource(previous); });
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    ...overrides,
  });
}

function useLocale(t, tag) {
  const previous = chartLocale();
  t.after(() => configureChartLocale(previous));
  configureChartLocale({ ...previous, locale: () => tag, translate: (key) => key });
}

function recorder() {
  const texts = [];
  const target = { measureText: (text) => ({ width: String(text).length * 6 }), fillText: (text) => { texts.push(String(text)); } };
  const canvas = new Proxy(target, {
    get: (self, key) => (key in self ? self[key] : () => undefined),
    set: (self, key, value) => { self[key] = value; return true; },
  });
  return { canvas, texts };
}

const wallContext = (market, settings = {}) => ({
  ctx: recorder().canvas,
  settings: { ...wall.defaultSettings(), ...settings },
  instance: { id: `gex-${market}`, visible: true },
  view: { area: { left: 0, top: 0, width: 500, height: 240 }, yOfPrice: () => 100 },
  chart: { market, timeframe: "1h", intervalMs: HOUR },
  requestRefresh: () => {},
});

test("CE#812 the GEX wall asks only for assets with options, read from the whole symbol", (t) => {
  useLocale(t, "en-US");
  const asked = [];
  useDataSource(t, { fetchOptionsGexSurface: async ({ base }) => { asked.push(base); return {}; } });
  for (const [symbol, asset] of [["doge", "DOGE"], ["solv", "SOLV"], ["ethfi", "ETHFI"], ["btcdom", "BTCDOM"], ["bnb", "BNB"]]) {
    const ctx = wallContext(`BINANCE_FUTURES:${symbol}usdt`);
    const prepared = wall.prepareData(ctx);
    assert.equal(prepared.status, "no-data", symbol);
    assert.equal(prepared.meta.surface, undefined);
    assert.equal(wall.getHeaderLabel({ settings: ctx.settings, chart: ctx.chart, prepared }), `Options GEX Wall · ${asset} · no data`);
  }
  assert.deepEqual(asked, []);

  for (const market of ["BINANCE_FUTURES:solusdt", "BINANCE_FUTURES:xrpusdt", "BINANCE_FUTURES:btcusdt_261225", "OKX_FUTURES:ETH-USDT-SWAP"]) {
    assert.equal(wall.prepareData(wallContext(market)).status, "loading", market);
  }
  assert.deepEqual(asked, ["SOL", "XRP", "BTC", "ETH"]);
  // An asset the user chose is asked for on any chart.
  assert.equal(wall.prepareData(wallContext("BINANCE_FUTURES:dogeusdt", { base: "HYPE" })).status, "loading");
  assert.deepEqual(asked.at(-1), "HYPE");
});

test("CE#812 extractBaseAsset resolves exchange suffixes, dated contracts, and XBT aliases", () => {
  const cases = [
    ["BYBIT:BTCUSDT-SPOT", "BTC"],
    ["BITGET:BTCUSDC-SPOT", "BTC"],
    ["BYBIT:BTCUSDT-26DEC25", "BTC"],
    ["BITGET:BTCUSDT_UMCBL", "BTC"],
    ["KUCOIN:ETHUSDTM", "ETH"],
    ["KUCOIN:XBTUSDTM", "BTC"],
    ["BITMEX:XBTUSD", "BTC"],
    ["OKEX:BTC-USDT-SWAP", "BTC"],
    ["BINANCE_COINM:BTCUSD_PERP", "BTC"],
    ["BINANCE_FUTURES:BTCUSDT_261225", "BTC"],
    ["HYPERLIQUID:SOL", "SOL"],
    ["BINANCE_FUTURES:SOLVUSDT", "SOLV"],
  ];
  for (const [market, expected] of cases) {
    assert.equal(extractBaseAsset(market), expected, market);
  }
});

test("CE#812 the wall says there is no data in the chosen language", (t) => {
  useLocale(t, "tr-TR");
  const { settings, chart } = wallContext("BINANCE_FUTURES:dogeusdt");
  assert.equal(wall.getHeaderLabel({ settings, chart }), "Options GEX Wall · DOGE · veri yok");
});

test("CE#812 wall labels keep the decimals of a cheap asset", () => {
  const labels = (base, surface) => {
    const queued = [];
    wall.drawPriceOverlay(
      { ...wallContext("BINANCE_FUTURES:xrpusdt", { showStrikeBars: false }), queuePriceLabel: (_price, text) => { queued.push(text); } },
      { status: "ok", points: [], meta: { base, surface } },
    );
    return queued.map((text) => text.split(" ").at(-1));
  };
  assert.deepEqual(labels("XRP", { strikeNetGexCrossing: 2.41372, maxPain: 2.3, callWall: 2.45, putWall: 2.15 }), ["2.414", "2.3", "2.45", "2.15"]);
  assert.deepEqual(labels("BTC", { strikeNetGexCrossing: 60_512.34, maxPain: 60_000, callWall: 64_000, putWall: 58_000 }), ["60512", "60000", "64000", "58000"]);
});

test("CE#812 expected move labels are written in the chosen language", async (t) => {
  useLocale(t, "en-US");
  // Same shape and expiries as the vol-term snapshot in optionsExpectedMoveIndicator.test.mjs.
  const day = Date.UTC(2026, 11, 2);
  const now = day + 12 * HOUR;
  t.mock.timers.enable({ apis: ["Date"], now });
  useDataSource(t, {
    fetchOptionsVolTerm: async () => ({
      base: "BTC",
      // Older than three hours, so the stale note shows too.
      updatedAtMs: now - 4 * HOUR,
      points: [
        { expiry: "3DEC26", expirationTime: now + 12 * HOUR, atmIvPct: 60, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
        { expiry: "4DEC26", expirationTime: now + 48 * HOUR, atmIvPct: 50, rr25Pct: null, fly25Pct: null, totalOiContracts: 120 },
      ],
    }),
  });
  const series = new FootprintSeries({ intervalMs: HOUR, priceStep: 1 });
  series.loadBars([{ startTime: day, open: 100_000, high: 100_600, low: 99_900, close: 100_500, volume: 1, delta: 0, count: 1, cells: new Map() }]);
  const settings = { ...expectedMove.defaultSettings(), show1d: true, show1w: false, show1m: false };
  const { canvas, texts } = recorder();
  const queued = [];
  const ctx = {
    ctx: canvas, series, settings, rect: { top: 20, height: 320 }, range: [0, 1],
    view: { area: { left: 0, top: 20, width: 800, height: 320 }, colWidth: 800, xOfIndex: (index) => index * 800, yOfPrice: (price) => 20 + ((120_000 - price) / 40_000) * 320 },
    instance: { id: "em-812", type: "options-expected-move", visible: true, paneId: "main", order: 0, settings },
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR },
    requestRefresh: () => {},
    queuePriceLabel: (_price, text) => { queued.push(text); },
  };
  const written = () => {
    texts.length = queued.length = 0;
    const prepared = expectedMove.prepareData(ctx);
    expectedMove.drawPriceOverlay(ctx, prepared);
    const readout = expectedMove.getReadout(ctx, prepared, 0);
    return [
      ...texts, ...queued, expectedMove.getHeaderLabel({ settings, chart: ctx.chart, prepared }),
      readout.title, ...readout.items.map((item) => item.label),
      ...expectedMove.analysisExport(ctx, prepared).series.map((item) => item.label),
    ];
  };
  expectedMove.prepareData(ctx);
  await new Promise((resolve) => setImmediate(resolve));

  const english = written();
  assert.ok(english.every((text) => !/Tahmini|eski veri/.test(text)), english.join("\n"));
  assert.ok(english.filter((text) => text.includes("Estimated")).length >= 5);
  assert.ok(english.some((text) => text.includes("stale data")));
  useLocale(t, "tr-TR");
  const turkish = written();
  assert.equal(turkish.length, english.length);
  assert.ok(turkish.every((text) => !/Estimated|stale data/.test(text)), turkish.join("\n"));
  assert.ok(turkish.some((text) => text.includes("Tahmini") && text.includes("eski veri")));
});

const instance = (type) => ({ id: `${type}-1`, type, title: type, visible: true, paneId: "main", order: 0, paneHeight: 96, collapsed: false, settings: {}, style: {} });

let graphs = 0;
/**
 * A copy of the engine modules for one test, so nothing another test loaded is there yet. The module
 * `file` of one definition fails to load the first `failures` times; `load.attempts` counts the tries.
 */
async function freshEngine(t, file, failures) {
  const tag = `?ce812=${++graphs}`;
  const load = { attempts: 0 };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (!context.parentURL?.endsWith(tag)) return next(specifier, context);
      if (specifier.endsWith(`/builtins/${file}`)) {
        load.attempts++;
        if (load.attempts <= failures) throw new Error("network down");
      }
      const resolved = next(specifier, context);
      return resolved.url.includes("/dist/") ? { ...resolved, url: `${resolved.url}${tag}` } : resolved;
    },
  });
  t.after(() => hooks.deregister());
  const { configureChartLocale: configure } = await import(`../dist/core/chartLocale.js${tag}`);
  configure(chartLocale());
  const { IndicatorManager } = await import(`../dist/features/indicators/IndicatorManager.js${tag}`);
  const { getIndicatorDefinition } = await import(`../dist/features/indicators/registry.js${tag}`);
  const mount = (type) => {
    const chart = { layouts: 0 };
    chart.manager = new IndicatorManager({ initial: [instance(type)], onChange: () => {}, onLayoutChange: () => { chart.layouts++; }, onInvalidate: () => {} });
    t.after(() => chart.manager.dispose());
    return chart;
  };
  return { load, mount, getIndicatorDefinition };
}

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("CE#812 an indicator whose first load fails arrives with the next try, on every chart that waits", async (t) => {
  const { load, mount, getIndicatorDefinition } = await freshEngine(t, "whaleVsCrowd.js", 1);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_796_000_000_000 });
  t.mock.method(console, "warn", () => {});
  const first = mount("whale-vs-crowd");
  const second = mount("whale-vs-crowd");
  await settle();
  assert.equal(load.attempts, 1, "both charts share one load");
  assert.equal(getIndicatorDefinition("whale-vs-crowd"), undefined);
  assert.equal(console.warn.mock.callCount(), 1);
  
  // Restoring in the meantime does not hurry the retry.
  first.manager.restore([instance("whale-vs-crowd")]);
  t.mock.timers.tick(1_999);
  await settle();
  assert.equal(load.attempts, 1);
  const before = [first.layouts, second.layouts];
  t.mock.timers.tick(1);
  await settle();
  assert.equal(load.attempts, 2);
  assert.ok(getIndicatorDefinition("whale-vs-crowd"));
  assert.ok(first.layouts > before[0] && second.layouts > before[1], "both charts lay the indicator out");
});

test("CE#812 an indicator that keeps failing is retried a few times, then only once per cooldown on a restore", async (t) => {
  const { load, mount } = await freshEngine(t, "fundingRegime.js", Number.POSITIVE_INFINITY);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_796_100_000_000 });
  t.mock.method(console, "warn", () => {});
  const { manager } = mount("funding-regime");
  await settle();
  for (const [wait, attempts] of [[2_000, 2], [10_000, 3], [30_000, 4], [120_000, 5]]) {
    t.mock.timers.tick(wait - 1);
    await settle();
    assert.equal(load.attempts, attempts - 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(load.attempts, attempts);
  }
  t.mock.timers.tick(299_999);
  await settle();
  for (let i = 0; i < 5; i++) manager.restore([instance("funding-regime")]);
  await settle();
  assert.equal(load.attempts, 5, "no loop and no early try");
  t.mock.timers.tick(1);
  for (let i = 0; i < 5; i++) { manager.restore([instance("funding-regime")]); await settle(); }
  assert.equal(load.attempts, 6);
  assert.equal(console.warn.mock.callCount(), 1);
});

test("CE#812 a disposed chart does not retry", async (t) => {
  const { load, mount } = await freshEngine(t, "fundingRegime.js", Number.POSITIVE_INFINITY);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_796_200_000_000 });
  t.mock.method(console, "warn", () => {});
  const { manager } = mount("funding-regime");
  await settle();
  manager.dispose();
  t.mock.timers.tick(600_000);
  await settle();
  assert.equal(load.attempts, 1);
});
