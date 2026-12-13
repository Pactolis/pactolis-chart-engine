import test from "node:test";
import assert from "node:assert/strict";

const { createLiquidationModel } = await import("../dist/core/analysis/liquidationModel.js");

function createReferenceModel(state) {
  const { lev, lw, mmr, bw } = state.params;
  let p0 = state.params.p0;
  const lfac = lev.map((l) => 1 - 1 / l + mmr);
  const sfac = lev.map((l) => 1 + 1 / l - mmr);
  let prevLastClose = 1;
  for (let i = (state.seam?.length ?? 0) - 1; i >= 0; i -= 1) {
    if (Number.isFinite(state.seam[i]?.c) && state.seam[i].c > 0) {
      prevLastClose = state.seam[i].c;
      break;
    }
  }
  let longb = Float64Array.from(state.longb, (v) => v / prevLastClose);
  let shortb = Float64Array.from(state.shortb, (v) => v / prevLastClose);
  let lastClose = prevLastClose;
  let lastOi = Number.isFinite(state.lastOi) && state.lastOi > 0 ? state.lastOi : 0;
  const bucketIndex = (price) => Math.floor(Math.log(price / p0) / bw);
  const ensureBucket = (price) => {
    const idx = bucketIndex(price);
    if (idx < 0) {
      const prepend = -idx;
      const nL = new Float64Array(longb.length + prepend);
      nL.set(longb, prepend);
      longb = nL;
      const nS = new Float64Array(shortb.length + prepend);
      nS.set(shortb, prepend);
      shortb = nS;
      p0 *= Math.exp(-prepend * bw);
      return 0;
    }
    if (idx >= longb.length) {
      const nL = new Float64Array(idx + 1);
      nL.set(longb);
      longb = nL;
      const nS = new Float64Array(idx + 1);
      nS.set(shortb);
      shortb = nS;
    }
    return idx;
  };
  const stepWithDoi = (bar, dOi) => {
    if (!(Number.isFinite(bar.c) && bar.c > 0 && Number.isFinite(bar.h) && bar.h > 0 && Number.isFinite(bar.l) && bar.l > 0 && Number.isFinite(bar.v) && bar.v > 0)) {
      return { liqL: 0, liqS: 0, dOi: 0 };
    }
    lastClose = bar.c;
    const nbk = longb.length;
    let liqL = 0;
    const jl = bucketIndex(bar.l);
    if (jl < nbk) {
      for (let i = Math.max(0, jl); i < nbk; i += 1) {
        liqL += longb[i];
        longb[i] = 0;
      }
    }
    let liqS = 0;
    const js = bucketIndex(bar.h) + 1;
    if (js > 0) {
      for (let i = 0; i < Math.min(js, nbk); i += 1) {
        liqS += shortb[i];
        shortb[i] = 0;
      }
    }
    const rawB = bar.tb / bar.v;
    const b = Number.isFinite(rawB) ? Math.min(1, Math.max(0, rawB)) : 0.5;
    if (dOi > 0) {
      const pe = (bar.h + bar.l + bar.c) / 3;
      for (let k = 0; k < lev.length; k += 1) {
        const w = lw[k];
        const lp = pe * lfac[k];
        if (lp > 0 && Number.isFinite(lp)) {
          const idx = ensureBucket(lp);
          longb[idx] += dOi * b * w;
        }
        const sp = pe * sfac[k];
        if (sp > 0 && Number.isFinite(sp)) {
          const idx = ensureBucket(sp);
          shortb[idx] += dOi * (1 - b) * w;
        }
      }
    } else if (dOi < 0) {
      const rem = Math.min(0, dOi + liqL + liqS);
      if (rem < 0) {
        const amtL = -rem * (1 - b);
        let totL = 0;
        for (let i = 0; i < longb.length; i += 1) totL += longb[i];
        if (totL > 0) {
          const s = Math.max(0, 1 - amtL / totL);
          for (let i = 0; i < longb.length; i += 1) longb[i] *= s;
        }
        const amtS = -rem * b;
        let totS = 0;
        for (let i = 0; i < shortb.length; i += 1) totS += shortb[i];
        if (totS > 0) {
          const s = Math.max(0, 1 - amtS / totS);
          for (let i = 0; i < shortb.length; i += 1) shortb[i] *= s;
        }
      }
    }
    return { liqL, liqS, dOi };
  };
  return {
    stepWithDoi,
    book() {
      const n = longb.length;
      const centers = new Array(n);
      const longUsd = new Array(n);
      const shortUsd = new Array(n);
      for (let i = 0; i < n; i += 1) {
        centers[i] = p0 * Math.exp((i + 0.5) * bw);
        longUsd[i] = longb[i] * lastClose;
        shortUsd[i] = shortb[i] * lastClose;
      }
      return { p0, bw, lastClose, centers, longUsd, shortUsd };
    },
    get p0() { return p0; },
    get nbk() { return longb.length; },
  };
}

function assertClose(actual, expected, tol = 1e-11, label = "") {
  const denom = Math.max(1, Math.abs(expected));
  const rel = Math.abs(actual - expected) / denom;
  assert.ok(rel <= tol, `${label}: actual=${actual}, expected=${expected}, rel=${rel}`);
}

function assertBookParity(fast, ref) {
  assert.equal(fast.nbk, ref.nbk);
  assertClose(fast.p0, ref.p0, 1e-12, "p0");
  const fBook = fast.book();
  const rBook = ref.book();
  assert.equal(fBook.centers.length, rBook.centers.length);
  let sumFast = 0;
  let sumRef = 0;
  for (let i = 0; i < rBook.centers.length; i++) {
    assertClose(fBook.centers[i], rBook.centers[i], 1e-12, `centers[${i}]`);
    assertClose(fBook.longUsd[i], rBook.longUsd[i], 1e-11, `longUsd[${i}]`);
    assertClose(fBook.shortUsd[i], rBook.shortUsd[i], 1e-11, `shortUsd[${i}]`);
    sumFast += fBook.longUsd[i] + fBook.shortUsd[i];
    sumRef += rBook.longUsd[i] + rBook.shortUsd[i];
  }
  assertClose(sumFast, sumRef, 1e-11, "totalBookUsd");
}

test("#610: sparse active range and lazy scaling match brute-force reference on positive/alternating dOI, materialization, full wipeout, and bidirectional expansion", () => {
  const nbk = 2048;
  const initialLong = new Array(nbk).fill(0);
  const initialShort = new Array(nbk).fill(0);
  initialLong[600] = 25_000;
  initialLong[720] = 40_000;
  initialShort[1100] = 30_000;
  initialShort[1250] = 15_000;

  const baseState = {
    schemaVersion: 1,
    modelVersion: 1,
    symbol: "BTCUSDT",
    params: { lev: [5, 10, 20, 50], lw: [0.25, 0.25, 0.25, 0.25], mmr: 0.005, bw: 1 / nbk, p0: 30_000, nbk },
    asOf: 1_700_000_000_000,
    lastOi: 1_000,
    longb: initialLong,
    shortb: initialShort,
    v1: { passed: true, tested: true, fallingBp: 10, risingBp: 10, bestPlaceboBp: 2, days: 200 },
    seam: [{ t: 1_700_000_000_000, h: 50_100, l: 49_900, c: 50_000, v: 100, tb: 55, oi: 1_000 }],
  };

  const fast = createLiquidationModel(baseState);
  const ref = createReferenceModel(baseState);

  // 1. Alternating +1/-1 dOI (200 steps) + positive accumulation + liquidations
  for (let i = 0; i < 200; i++) {
    const bar = { t: 1_700_000_000_000 + (i + 1) * 300_000, h: 50_100, l: 49_900, c: 50_000, v: 100, tb: 55, oi: 1_000 };
    const dOi = i % 2 === 0 ? 1.5 : -1.0;
    const fRes = fast.stepWithDoi(bar, dOi);
    const rRes = ref.stepWithDoi(bar, dOi);
    assertClose(fRes.liqL, rRes.liqL, 1e-11, `step ${i} liqL`);
    assertClose(fRes.liqS, rRes.liqS, 1e-11, `step ${i} liqS`);
    assert.equal(fRes.dOi, rRes.dOi);
  }
  assertBookParity(fast, ref);

  // 2. Drive lazy scale below 1e-6 (materialization threshold) via repeated heavy reductions
  for (let i = 0; i < 30; i++) {
    const bar = { t: 1_700_100_000_000 + i * 300_000, h: 50_050, l: 49_950, c: 50_000, v: 100, tb: 50, oi: 1_000 };
    const tot = fast.book().longUsd.reduce((a, b) => a + b, 0) / 50_000;
    const dOi = -(tot * 0.9);
    const fRes = fast.stepWithDoi(bar, dOi);
    const rRes = ref.stepWithDoi(bar, dOi);
    assertClose(fRes.liqL, rRes.liqL, 1e-11);
    assertClose(fRes.liqS, rRes.liqS, 1e-11);
  }
  assertBookParity(fast, ref);

  // 3. Complete book reset (s === 0 via massive negative dOI) then fresh additions + bidirectional bucket expansion
  const wipeBar = { t: 1_700_200_000_000, h: 50_050, l: 49_950, c: 50_000, v: 100, tb: 50, oi: 10 };
  assert.deepEqual(fast.stepWithDoi(wipeBar, -1e9), ref.stepWithDoi(wipeBar, -1e9));
  assertBookParity(fast, ref);

  // Upper expansion then lower expansion below p0
  const highBar = { t: 1_700_200_300_000, h: 250_500, l: 249_500, c: 250_000, v: 100, tb: 60, oi: 500 };
  fast.stepWithDoi(highBar, 400);
  ref.stepWithDoi(highBar, 400);
  assertBookParity(fast, ref);

  const lowBar = { t: 1_700_200_600_000, h: 10_200, l: 9_800, c: 10_000, v: 100, tb: 40, oi: 900 };
  fast.stepWithDoi(lowBar, 400);
  ref.stepWithDoi(lowBar, 400);
  assertBookParity(fast, ref);

  // Sweep wipe of both ends after expansion
  const sweepBar = { t: 1_700_200_900_000, h: 400_000, l: 1_000, c: 200_000, v: 100, tb: 50, oi: 900 };
  const fSweep = fast.stepWithDoi(sweepBar, 0);
  const rSweep = ref.stepWithDoi(sweepBar, 0);
  assertClose(fSweep.liqL, rSweep.liqL, 1e-11, "sweep liqL");
  assertClose(fSweep.liqS, rSweep.liqS, 1e-11, "sweep liqS");
  assertBookParity(fast, ref);
});

test("#610 rework: rawTotL/rawTotS resync prevents drift across 400 small partial liquidations and decays", () => {
  const nbk = 2048;
  const initialLong = new Array(nbk).fill(0);
  const initialShort = new Array(nbk).fill(0);
  for (let i = 600; i <= 900; i += 2) {
    initialLong[i] = 1_000;
    initialShort[i + 200] = 1_000;
  }

  const state = {
    schemaVersion: 1,
    modelVersion: 1,
    symbol: "BTCUSDT",
    params: { lev: [5, 10, 20, 50], lw: [0.25, 0.25, 0.25, 0.25], mmr: 0.005, bw: 1 / nbk, p0: 30_000, nbk },
    asOf: 1_700_000_000_000,
    lastOi: 10_000,
    longb: initialLong,
    shortb: initialShort,
    v1: { passed: true, tested: true, fallingBp: 10, risingBp: 10, bestPlaceboBp: 2, days: 200 },
    seam: [{ t: 1_700_000_000_000, h: 50_050, l: 49_950, c: 50_000, v: 100, tb: 50, oi: 10_000 }],
  };

  const fast = createLiquidationModel(state);
  const ref = createReferenceModel(state);

  for (let i = 0; i < 400; i++) {
    const low = 46_000 - (i % 10) * 150;
    const high = 54_000 + (i % 10) * 150;
    const bar = { t: 1_700_000_000_000 + (i + 1) * 300_000, h: high, l: low, c: 50_000, v: 100, tb: 50, oi: 10_000 };
    const dOi = i % 3 === 0 ? 0.25 : -0.15;
    const fRes = fast.stepWithDoi(bar, dOi);
    const rRes = ref.stepWithDoi(bar, dOi);
    assertClose(fRes.liqL, rRes.liqL, 1e-11, `step ${i} liqL`);
    assertClose(fRes.liqS, rRes.liqS, 1e-11, `step ${i} liqS`);
  }
  assertBookParity(fast, ref);
});
