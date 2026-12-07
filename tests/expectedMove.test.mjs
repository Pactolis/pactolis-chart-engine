import test from "node:test";
import assert from "node:assert/strict";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

async function loadExpectedMove() {
  try {
    return await import("../dist/core/analysis/expectedMove.js");
  } catch {
    return null;
  }
}

test("#476: expectedMove module exports core symbols and 3h stale threshold", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "core/analysis/expectedMove module must exist");
  assert.equal(mod.EXPECTED_MOVE_STALE_MS, 3 * HOUR_MS);
  assert.equal(typeof mod.computeExpectedMovePct, "function");
  assert.equal(typeof mod.computeExpectedMoveFromSurface, "function");
  assert.equal(typeof mod.resolveExpectedMoveBaseAsset, "function");
  assert.equal(typeof mod.resolveStrictExpectedMoveBaseAsset, "function");
  assert.equal(typeof mod.computeExpectedMoveBand, "function");
});

test("#476: resolveExpectedMoveBaseAsset maps BTC/ETH directly and other symbols to BTC with badge (FE strip compat)", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "expectedMove module must exist");
  const { resolveExpectedMoveBaseAsset } = mod;

  assert.deepEqual(resolveExpectedMoveBaseAsset("BINANCE_FUTURES:btcusdt"), {
    baseAsset: "BTC",
    assetBadge: null,
    isFallback: false,
  });
  assert.deepEqual(resolveExpectedMoveBaseAsset("BTCUSDT"), {
    baseAsset: "BTC",
    assetBadge: null,
    isFallback: false,
  });
  assert.deepEqual(resolveExpectedMoveBaseAsset("BINANCE_FUTURES:ethusdt"), {
    baseAsset: "ETH",
    assetBadge: null,
    isFallback: false,
  });
  assert.deepEqual(resolveExpectedMoveBaseAsset("OKX_FUTURES:ETH-USDT-SWAP"), {
    baseAsset: "ETH",
    assetBadge: null,
    isFallback: false,
  });
  assert.deepEqual(resolveExpectedMoveBaseAsset("BINANCE_FUTURES:solusdt"), {
    baseAsset: "BTC",
    assetBadge: "BTC",
    isFallback: true,
  });
  assert.deepEqual(resolveExpectedMoveBaseAsset("BINANCE_FUTURES:ethwusdt"), {
    baseAsset: "BTC",
    assetBadge: "BTC",
    isFallback: true,
  });
  assert.deepEqual(resolveExpectedMoveBaseAsset(""), {
    baseAsset: "BTC",
    assetBadge: "BTC",
    isFallback: true,
  });
});

test("#476: resolveStrictExpectedMoveBaseAsset only accepts BTC and ETH without altcoin fallback", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "expectedMove module must exist");
  const { resolveStrictExpectedMoveBaseAsset } = mod;

  assert.equal(resolveStrictExpectedMoveBaseAsset("BINANCE_FUTURES:btcusdt"), "BTC");
  assert.equal(resolveStrictExpectedMoveBaseAsset("DERIBIT:BTC-PERPETUAL"), "BTC");
  assert.equal(resolveStrictExpectedMoveBaseAsset("OKX_FUTURES:ETH-USDT-SWAP"), "ETH");
  assert.equal(resolveStrictExpectedMoveBaseAsset("BINANCE:SOLUSDT"), null);
  assert.equal(resolveStrictExpectedMoveBaseAsset("BYBIT:XRPUSDT"), null);
  assert.equal(resolveStrictExpectedMoveBaseAsset("BINANCE_FUTURES:ethwusdt"), null);
  assert.equal(resolveStrictExpectedMoveBaseAsset(""), null);
  assert.equal(resolveStrictExpectedMoveBaseAsset(null), null);
});

test("#476: computeExpectedMovePct linearly interpolates total variance for 1d, 1w, and 1m horizons", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "expectedMove module must exist");
  const { computeExpectedMovePct } = mod;

  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const termPoints = [
    { expiry: "3DEC26", expirationTime: nowMs + 0.5 * DAY_MS, atmIvPct: 60, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
    { expiry: "4DEC26", expirationTime: nowMs + 2.0 * DAY_MS, atmIvPct: 50, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
    { expiry: "12DEC26", expirationTime: nowMs + 10.0 * DAY_MS, atmIvPct: 62, rr25Pct: null, fly25Pct: null, totalOiContracts: 120 },
    { expiry: "15JAN27", expirationTime: nowMs + 44.0 * DAY_MS, atmIvPct: 74, rr25Pct: null, fly25Pct: null, totalOiContracts: 150 },
  ];

  // 1d horizon (bracketing 0.5d and 2.0d)
  const res1d = computeExpectedMovePct(termPoints, nowMs, 1, nowMs - 30 * 60_000);
  assert.equal(res1d.unavailable, false);
  assert.equal(res1d.stale, false);
  assert.equal(res1d.usedNearestExpiry, false);
  assert.equal(res1d.interpolated, true);
  assert.deepEqual(res1d.usedExpiryTs, [nowMs + 0.5 * DAY_MS, nowMs + 2.0 * DAY_MS]);
  assert.deepEqual(res1d.usedExpiries, ["3DEC26", "4DEC26"]);
  assert.equal(res1d.usedDaysToExpiry.length, 2);

  const v1 = (60 / 100) ** 2 * 0.5;
  const v2 = (50 / 100) ** 2 * 2.0;
  const expectedV1d = v1 + ((1 - 0.5) / (2.0 - 0.5)) * (v2 - v1);
  const expectedIv1d = Math.sqrt(expectedV1d / 1) * 100;
  const expectedMove1d = expectedIv1d * Math.sqrt(1 / 365);

  assert.ok(res1d.ivHorizonPct !== null && Math.abs(res1d.ivHorizonPct - expectedIv1d) < 1e-9);
  assert.ok(res1d.movePct !== null && Math.abs(res1d.movePct - expectedMove1d) < 1e-9);

  // 1w horizon via string token "1w" (7 days, bracketing 2.0d and 10.0d)
  const res1w = computeExpectedMovePct(termPoints, nowMs, "1w", nowMs - 10 * 60_000);
  assert.equal(res1w.unavailable, false);
  assert.equal(res1w.horizonDays, 7);
  assert.equal(res1w.interpolated, true);
  assert.deepEqual(res1w.usedExpiries, ["4DEC26", "12DEC26"]);
  const vW1 = (50 / 100) ** 2 * 2.0;
  const vW2 = (62 / 100) ** 2 * 10.0;
  const expectedVW = vW1 + ((7 - 2.0) / (10.0 - 2.0)) * (vW2 - vW1);
  const expectedMove1w = Math.sqrt(expectedVW / 7) * 100 * Math.sqrt(7 / 365);
  assert.ok(res1w.movePct !== null && Math.abs(res1w.movePct - expectedMove1w) < 1e-9);

  // 1m horizon via string token "1m" (30 days, bracketing 10.0d and 44.0d)
  const res1m = computeExpectedMovePct(termPoints, nowMs, "1m", nowMs - 10 * 60_000);
  assert.equal(res1m.unavailable, false);
  assert.equal(res1m.horizonDays, 30);
  assert.equal(res1m.interpolated, true);
  assert.deepEqual(res1m.usedExpiries, ["12DEC26", "15JAN27"]);
  const vM1 = (62 / 100) ** 2 * 10.0;
  const vM2 = (74 / 100) ** 2 * 44.0;
  const expectedVM = vM1 + ((30 - 10.0) / (44.0 - 10.0)) * (vM2 - vM1);
  const expectedMove1m = Math.sqrt(expectedVM / 30) * 100 * Math.sqrt(30 / 365);
  assert.ok(res1m.movePct !== null && Math.abs(res1m.movePct - expectedMove1m) < 1e-9);
});

test("#476: computeExpectedMovePct handles exact expiry boundary and nearest-expiry fallback", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "expectedMove module must exist");
  const { computeExpectedMovePct } = mod;

  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);

  // Exact match on 1.0d boundary
  const exactRes = computeExpectedMovePct(
    [
      { expiry: "3DEC26", expirationTime: nowMs + 1.0 * DAY_MS, atmIvPct: 58, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
      { expiry: "10DEC26", expirationTime: nowMs + 8.0 * DAY_MS, atmIvPct: 64, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
    ],
    nowMs,
    1,
    nowMs,
  );
  assert.equal(exactRes.unavailable, false);
  assert.equal(exactRes.usedNearestExpiry, false);
  assert.equal(exactRes.interpolated, false);
  assert.deepEqual(exactRes.usedExpiries, ["3DEC26"]);
  assert.ok(exactRes.ivHorizonPct !== null && Math.abs(exactRes.ivHorizonPct - 58) < 1e-9);

  // Nearest future expiry > nowMs when no expiry <= horizonDays exists
  const fallbackPts = [
    { expiry: "PAST", expirationTime: nowMs - 2 * HOUR_MS, atmIvPct: 90, rr25Pct: null, fly25Pct: null, totalOiContracts: 10 },
    { expiry: "4DEC26", expirationTime: nowMs + 2.2 * DAY_MS, atmIvPct: 54, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
    { expiry: "1JAN27", expirationTime: nowMs + 30.0 * DAY_MS, atmIvPct: 75, rr25Pct: null, fly25Pct: null, totalOiContracts: 200 },
  ];
  const fallbackRes = computeExpectedMovePct(fallbackPts, nowMs, 1, nowMs - 60_000);
  assert.equal(fallbackRes.unavailable, false);
  assert.equal(fallbackRes.stale, false);
  assert.equal(fallbackRes.usedNearestExpiry, true);
  assert.equal(fallbackRes.interpolated, false);
  assert.equal(fallbackRes.nearestExpiryTimeMs, nowMs + 2.2 * DAY_MS);
  assert.deepEqual(fallbackRes.usedExpiries, ["4DEC26"]);
  assert.ok(fallbackRes.ivHorizonPct !== null && Math.abs(fallbackRes.ivHorizonPct - 54) < 1e-9);
  const expectedMove = 54 * Math.sqrt(1 / 365);
  assert.ok(fallbackRes.movePct !== null && Math.abs(fallbackRes.movePct - expectedMove) < 1e-9);
});

test("#476: computeExpectedMovePct marks stale > 3h or invalid timestamp and unavailable when no valid expiries", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "expectedMove module must exist");
  const { computeExpectedMovePct, computeExpectedMoveFromSurface, EXPECTED_MOVE_STALE_MS } = mod;

  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const validPts = [
    { expiry: "3DEC26", expirationTime: nowMs + 1.0 * DAY_MS, atmIvPct: 55, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
  ];

  const freshBoundary = computeExpectedMovePct(validPts, nowMs, 1, nowMs - EXPECTED_MOVE_STALE_MS);
  assert.equal(freshBoundary.stale, false);

  const staleOld = computeExpectedMovePct(validPts, nowMs, 1, nowMs - EXPECTED_MOVE_STALE_MS - 1);
  assert.equal(staleOld.unavailable, false);
  assert.equal(staleOld.stale, true);

  const staleMissing = computeExpectedMovePct(validPts, nowMs, 1, null);
  assert.equal(staleMissing.unavailable, false);
  assert.equal(staleMissing.stale, true);

  const noValid = computeExpectedMovePct(
    [
      { expiry: "3DEC26", expirationTime: nowMs + DAY_MS, atmIvPct: null, rr25Pct: null, fly25Pct: null, totalOiContracts: 10 },
      { expiry: "OLD", expirationTime: nowMs - HOUR_MS, atmIvPct: 50, rr25Pct: null, fly25Pct: null, totalOiContracts: 10 },
      { expiry: "ZERO", expirationTime: nowMs + DAY_MS, atmIvPct: 0, rr25Pct: null, fly25Pct: null, totalOiContracts: 10 },
    ],
    nowMs,
    1,
    nowMs,
  );
  assert.equal(noValid.unavailable, true);
  assert.equal(noValid.movePct, null);

  assert.equal(computeExpectedMoveFromSurface(null, nowMs).unavailable, true);
});

test("#476: computeExpectedMoveBand applies arbitrary sigma multipliers to percent move", async () => {
  const mod = await loadExpectedMove();
  assert.ok(mod, "expectedMove module must exist");
  const { computeExpectedMoveBand } = mod;

  const band1 = computeExpectedMoveBand(100_000, 2.5, 1);
  assert.ok(band1);
  assert.ok(Math.abs(band1.upper - 102_500) < 1e-6);
  assert.ok(Math.abs(band1.lower - 97_500) < 1e-6);
  assert.equal(band1.movePctScaled, 2.5);

  const band2 = computeExpectedMoveBand(100_000, 2.5, 2);
  assert.ok(band2);
  assert.ok(Math.abs(band2.upper - 105_000) < 1e-6);
  assert.ok(Math.abs(band2.lower - 95_000) < 1e-6);
  assert.equal(band2.movePctScaled, 5);

  assert.equal(computeExpectedMoveBand(0, 2.5, 1), null);
  assert.equal(computeExpectedMoveBand(100_000, Number.NaN, 1), null);
});
