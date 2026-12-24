import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const { parseMarket } = await import("../dist/core/domain/market.js");
const { volumeIndicatorDefinition } = await import("../dist/features/indicators/builtins/volume.js");
const { drawMultiSeriesInteraction } = await import("../dist/features/indicators/builtins/taShared.js");

function split(id) {
  const { base, quote } = parseMarket(id);
  return [base, quote];
}

test("CE-773: names with letters outside ASCII split into base and quote", () => {
  assert.deepEqual(split("BINANCE_FUTURES:龙虾usdt"), ["龙虾", "USDT"]);
  assert.deepEqual(split("BINANCE_FUTURES:币安人生USDT"), ["币安人生", "USDT"]);
  assert.deepEqual(split("BINANCE:龙虾-usdt"), ["龙虾", "USDT"]);
  // ASCII letters and digits inside such a name must not become the whole base.
  assert.deepEqual(split("BINANCE_FUTURES:1000龙虾usdt"), ["1000龙虾", "USDT"]);
  assert.deepEqual(split("BINANCE_FUTURES:龙虾xusdc"), ["龙虾X", "USDC"]);
  // A name without a known quote still has neither part.
  assert.deepEqual(split("BINANCE_FUTURES:龙虾"), [undefined, undefined]);
  assert.equal(parseMarket("BINANCE_FUTURES:龙虾usdt").symbol, "龙虾USDT");
  assert.equal(parseMarket("BINANCE_FUTURES:龙虾usdt").venue, "perp");
});

test("CE-773: ASCII markets keep their base and quote", () => {
  const expected = {
    "BINANCE_FUTURES:btcusdt": ["BTC", "USDT"],
    "BINANCE:ethbtc": ["ETH", "BTC"],
    "BINANCE_FUTURES:1000pepeusdt": ["1000PEPE", "USDT"],
    "COINBASE:BTC-USD": ["BTC", "USD"],
    "OKEX:BTC-USDT-SWAP": [undefined, undefined],
    "HYPERLIQUID:BTC": [undefined, undefined],
    "BINANCE:usdt": [undefined, undefined],
    "": [undefined, undefined],
  };
  for (const [id, parts] of Object.entries(expected)) assert.deepEqual(split(id), parts, id);
});

test("CE-773: separators, spaces and invisible characters never enter the base", () => {
  const ascii = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)).filter((char) => !/[A-Za-z0-9]/.test(char));
  for (const char of [...ascii, "\u00a0", "\u200b", "\u202e", "\ufeff", "–", "·"]) {
    assert.deepEqual(split(`X:BTC${char}USDT`), ["BTC", "USDT"], `U+${char.charCodeAt(0).toString(16)}`);
  }
});

function volumeReadout(market) {
  const bars = [{ startTime: 60_000, open: 2, high: 2, low: 2, close: 2, volume: 150, delta: 30, count: 1, cells: new Map(), hasRef: true }];
  const texts = [];
  const canvas = new Proxy({ fillText: (text) => texts.push(String(text)), measureText: (text) => ({ width: String(text).length * 7 }) }, {
    get: (target, key) => (key in target ? target[key] : () => {}),
  });
  const context = {
    ctx: canvas,
    range: [0, 1],
    rect: { left: 0, top: 0, width: 800, height: 104 },
    view: { area: { left: 0, top: 0, width: 800, height: 500 } },
    series: { length: 1, config: { intervalMs: 60_000, priceStep: 1, pricePrecision: 1 }, list: () => bars, listReadonly: () => bars, at: (index) => bars[index] },
    instance: { id: "volume-773", title: "Volume", visible: true },
    settings: volumeIndicatorDefinition.defaultSettings(),
    chart: { market },
  };
  drawMultiSeriesInteraction(context, volumeIndicatorDefinition.prepareData(context));
  return texts.join("\n");
}

test("CE-773: the volume readout names the assets of the market", () => {
  const chinese = volumeReadout("BINANCE_FUTURES:龙虾usdt");
  assert.match(chinese, /龙虾 150\D/);
  assert.match(chinese, /USDT 300/);
  assert.doesNotMatch(chinese, /Base|Quote/);

  const ascii = volumeReadout("BINANCE_FUTURES:btcusdt");
  assert.match(ascii, /BTC 150\D/);
  assert.match(ascii, /USDT 300/);

  // Nothing to name: the generic labels stay.
  assert.match(volumeReadout("HYPERLIQUID:BTC"), /Base 150\D.*Quote 300/);
});
