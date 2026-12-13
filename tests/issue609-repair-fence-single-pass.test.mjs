import test from "node:test";
import assert from "node:assert/strict";
import { FootprintSeries } from "../dist/core/model/footprint.js";

const INTERVAL_MS = 60_000;
const T0 = Date.UTC(2024, 0, 1);
const MARKET = "BINANCE_FUTURES:btcusdt";

function makeBaseBar(startTime) {
  return {
    startTime,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 1,
    delta: 0,
    count: 1,
    cells: new Map(),
    hasRef: true,
  };
}

function makeTrade(id, time, overrides = {}) {
  return {
    id: String(id),
    time,
    price: 101,
    qty: 2,
    isBuy: true,
    market: MARKET,
    tradeCount: 1,
    ...overrides,
  };
}

test("CE#609 beginRepairFence and commitRepairOwnership visit blockedTail in single O(T) pass across B=1/4/16/32/64", () => {
  const tradeCount = 2_000;
  for (const bucketCount of [1, 4, 16, 32, 64]) {
    const s = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 1, referenceMarket: MARKET });
    const buckets = Array.from({ length: bucketCount }, (_, i) => T0 + i * INTERVAL_MS);
    const rawTail = Array.from({ length: tradeCount }, (_, i) =>
      makeTrade(10_000n + BigInt(i + 1), T0 + (i % bucketCount) * INTERVAL_MS + 1_000),
    );

    let elementReads = 0;
    const countedTail = new Proxy(rawTail, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    s.beginRepairFence(buckets, 10_000n, countedTail);
    assert.equal(elementReads, tradeCount, `beginRepairFence B=${bucketCount} must visit tail once (O(T))`);

    elementReads = 0;
    s.commitRepairOwnership(buckets, 10_000n, countedTail);
    assert.equal(elementReads, tradeCount, `commitRepairOwnership B=${bucketCount} must visit tail once (O(T))`);
  }
});

test("CE#609 preserves watermark bounds, large decimal IDs, duplicates, liquidation bypass, split components, empty buckets, release, and 32-bucket ownership eviction", () => {
  const s = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: 1, referenceMarket: MARKET });
  const b0 = T0;
  const b1 = T0 + INTERVAL_MS;
  const bEmpty = T0 + 2 * INTERVAL_MS;
  s.loadBars([makeBaseBar(b0), makeBaseBar(b1), makeBaseBar(bEmpty)]);

  const watermark = 9007199254740993000n;
  const idBelow = "9007199254740992999";
  const idExact = "9007199254740993000";
  const idBlocked1 = "9007199254740993100";
  const idBlocked2 = "9007199254740993200";
  const idFresh = "9007199254740993500";
  const idLiq = "9007199254740993001";

  const blockedTail = [
    makeTrade(idBlocked1, b0 + 500, { qty: 3 }),
    makeTrade(idBlocked1, b0 + 500, { qty: 3 }), // duplicate in blockedTail
    makeTrade(idBlocked2, b1 + 500, { qty: 4 }),
    makeTrade(idBelow, b0 + 200, { qty: 5 }), // <= watermark (still blocked by fence <= W check)
    makeTrade(idLiq, b0 + 600, { qty: 10, liquidation: true }), // liquidations bypass fence
  ];

  s.beginRepairFence([b0, b1, bEmpty, b0], watermark, blockedTail);

  // Blocked IDs and <= watermark IDs must be rejected for both candle and footprint components
  s.addCandleTrades([
    makeTrade(idBelow, b0 + 200, { qty: 5 }),
    makeTrade(idExact, b0 + 200, { qty: 5 }),
    makeTrade(idBlocked1, b0 + 500, { qty: 3 }),
    makeTrade(idBlocked2, b1 + 500, { qty: 4 }),
  ]);
  s.addFootprintTrades([
    makeTrade(idBelow, b0 + 200, { qty: 5 }),
    makeTrade(idExact, b0 + 200, { qty: 5 }),
    makeTrade(idBlocked1, b0 + 500, { qty: 3 }),
    makeTrade(idBlocked2, b1 + 500, { qty: 4 }),
  ]);
  assert.equal(s.get(b0).volume, 1);
  assert.equal(s.get(b0).cells.size, 0);
  assert.equal(s.get(b1).volume, 1);
  assert.equal(s.get(bEmpty).volume, 1);

  // Liquidations always pass the fence (footprint liquidation path records liquidationVol)
  s.addFootprintTrades([makeTrade(idLiq, b0 + 600, { qty: 10, liquidation: true })]);
  assert.equal(s.get(b0).cells.get(101)?.liquidationBuyVol, 10);

  // Fresh trade above watermark passes once for candle and once for footprint separately
  const freshTrade = makeTrade(idFresh, b0 + 700, { price: 105, qty: 7 });
  s.addCandleTrades([freshTrade, freshTrade]);
  assert.equal(s.get(b0).volume, 8);
  assert.equal(s.get(b0).cells.get(105), undefined);

  s.addFootprintTrades([freshTrade, freshTrade]);
  assert.equal(s.get(b0).cells.get(105)?.buyVol, 7);
  assert.equal(s.get(b0).volume, 8);

  // Empty bucket remains fenced and blocks stale <= watermark trade until fence is released
  s.addCandleTrades([makeTrade(idBelow, bEmpty + 100, { qty: 9 })]);
  assert.equal(s.get(bEmpty).volume, 1);
  s.releaseRepairFence([bEmpty]);
  s.addCandleTrades([makeTrade(idBelow, bEmpty + 100, { qty: 9 })]);
  assert.equal(s.get(bEmpty).volume, 10);

  // 32-bucket ownership eviction keeps exactly the newest 32 buckets after bulk commit
  s.releaseRepairFence();
  const manyBuckets = Array.from({ length: 48 }, (_, i) => T0 + (i + 10) * INTERVAL_MS);
  s.commitRepairOwnership(manyBuckets, watermark, [makeTrade(idBlocked1, manyBuckets[40] + 100)]);
  for (let i = 0; i < 16; i++) {
    assert.equal(s.isRepairOwned(manyBuckets[i]), false, `oldest bucket index ${i} must be evicted`);
  }
  for (let i = 16; i < 48; i++) {
    assert.equal(s.isRepairOwned(manyBuckets[i]), true, `newest bucket index ${i} must remain owned`);
  }
});
