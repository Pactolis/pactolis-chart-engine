import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  BOOK_PROFILE_WALL_BUCKET_LIMIT,
  BOOK_PROFILE_WALL_NEIGHBOURS,
  groupBookLevels,
  layoutBookProfileBars,
} from "../dist/features/orderbook/bookProfile.js";

// Live books and their source: tests/fixtures/BOOK_PROFILE_847.md.
const readBook = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/bookProfile847/${name}-aggregate.json`, import.meta.url), "utf8"));
const ETH = readBook("eth");
const BTC = readBook("btc");
const BOOKS = [["ETH", ETH, [0.1, 0.25, 0.5, 1, 2]], ["BTC", BTC, [5, 10, 25]]];
const RANGES = [0.5, 1, 2];

/** A 600 px plot that shows `percent` on both sides of the price. */
function viewOf(mid, percent) {
  const top = mid * (1 + percent / 100);
  const pricePerPx = (2 * percent * mid) / 100 / 600;
  return { area: { left: 0, top: 0, width: 900, height: 600 }, yOfPrice: (price) => (top - price) / pricePerPx };
}

function bars(buckets, step, view, which) {
  return layoutBookProfileBars(buckets, step, view, { width: 120, labelTopN: 0, highlightWalls: true }).filter((bar) => bar.side === which);
}

/** Runs of adjacent wall buckets as [first index, length]. */
function wallRuns(side) {
  const runs = [];
  side.forEach((bar, i) => {
    if (!bar.wall) return;
    const last = runs.at(-1);
    if (last && last[0] + last[1] === i) last[1]++;
    else runs.push([i, 1]);
  });
  return runs;
}

/** Walls of a made-up bid side with the given bucket sizes, best price first, as bucket indexes. */
function wallsOf(sizes) {
  const levels = sizes.map((size, i) => [1000 - i, size]);
  const view = { area: { left: 0, top: 0, width: 900, height: 2000 }, yOfPrice: (price) => 1001 - price };
  return bars(groupBookLevels({ bids: levels, asks: [], ts: 1, unit: "base" }, 1, "base", false), 1, view, "bid")
    .flatMap((bar, i) => (bar.wall ? [i] : []));
}

test("CE#847: a wide view of the live ETH and BTC books marks only a few walls per side", () => {
  let marked = 0;
  for (const [name, book, steps] of BOOKS) {
    for (const step of steps) {
      const buckets = groupBookLevels(book, step, "usd", false);
      for (const range of RANGES) {
        for (const which of ["bid", "ask"]) {
          const runs = wallRuns(bars(buckets, step, viewOf(book.mid, range), which));
          const count = runs.reduce((sum, [, length]) => sum + length, 0);
          const context = `${name} step ${step}, ±${range}%, ${which}: ${JSON.stringify(runs)}`;
          assert.ok(count <= 4, context);
          // The limit is passed only to keep adjacent buckets of the last wall together.
          if (count > BOOK_PROFILE_WALL_BUCKET_LIMIT) assert.ok(runs.some(([, length]) => length > 1), context);
          marked += count;
        }
      }
    }
  }
  assert.ok(marked > 0, "and some are found");
});

test("CE#847: the same live ETH wall is marked however far the view is zoomed out", () => {
  // The largest bid near 1,622 USD stands alone among smaller buckets.
  for (const step of [0.1, 0.25, 0.5]) {
    const buckets = groupBookLevels(ETH, step, "usd", false);
    for (const range of [1, 1.25, 1.5, 2]) {
      const near = bars(buckets, step, viewOf(ETH.mid, range), "bid").filter((bar) => Math.abs(bar.price - 1622) <= 0.5);
      const largest = near.reduce((best, bar) => (bar.own > best.own ? bar : best));
      assert.ok(largest.own > 3e6 && largest.wall, `step ${step}, ±${range}%: ${JSON.stringify(largest)}`);
    }
  }
});

test("CE#847: a bucket or a cluster far above its surroundings is marked whole at every place and zoom", () => {
  assert.equal(BOOK_PROFILE_WALL_NEIGHBOURS, 5);
  for (const [name, book, steps] of BOOKS) {
    for (const step of steps) {
      const grouped = groupBookLevels(book, step, "usd", false);
      for (const range of RANGES) {
        const view = viewOf(book.mid, range);
        for (const [which, key] of [["bid", "bids"], ["ask", "asks"]]) {
          const plain = bars(grouped, step, view, which);
          if (plain.length < 2 * BOOK_PROFILE_WALL_NEIGHBOURS + 1) continue;
          const size = Math.max(...plain.map((bar) => bar.own)) * 5;
          for (const length of [1, 2, 3, 5]) {
            const last = plain.length - length;
            for (let start = 0; start <= last; start += Math.max(1, Math.floor(last / 12))) {
              const prices = new Set(plain.slice(start, start + length).map((bar) => bar.price));
              const placed = { ...grouped, [key]: grouped[key].map((bucket) => (prices.has(bucket.price) ? { ...bucket, value: size } : bucket)) };
              const found = bars(placed, step, view, which).slice(start, start + length);
              assert.ok(found.every((bar) => bar.wall), `${name} step ${step}, ±${range}%, ${which}: ${length} at ${start}`);
            }
          }
        }
      }
    }
  }
});

test("CE#847: buckets near the price are ordinary when the book gets thin farther out", () => {
  const near = [10, 12, 9, 11, 10, 13, 9, 10];
  assert.deepEqual(wallsOf([...near, ...Array(40).fill(1)]), []);
  // A real wall among them and one in the thin part are still found.
  assert.deepEqual(wallsOf([10, 12, 9, 60, 10, 13, 9, 10, ...Array(20).fill(1), 8, ...Array(20).fill(1)]), [3, 28]);
});

test("CE#847: walls are taken largest first and a small bucket beside one is left out", () => {
  const sizes = Array(80).fill(10);
  Object.assign(sizes, { 8: 100, 22: 500, 36: 300, 50: 200, 64: 400 });
  assert.equal(BOOK_PROFILE_WALL_BUCKET_LIMIT, 3);
  assert.deepEqual(wallsOf(sizes), [22, 36, 64]);
  // Two buckets are marked before the cluster at 36-38, so the cluster is the last wall and stays whole.
  Object.assign(sizes, { 37: 290, 38: 280 });
  assert.deepEqual(wallsOf(sizes), [22, 36, 37, 38, 64]);
  // 50 is above four times its neighbours, yet only a tenth of the wall it touches.
  Object.assign(sizes, { 21: 50 });
  assert.deepEqual(wallsOf(sizes), [22, 36, 37, 38, 64]);
});

test("CE#847: a run longer than the compared neighbours is ordinary depth", () => {
  const run = (length) => wallsOf(Array.from({ length: 60 }, (_, i) => (i >= 20 && i < 20 + length ? 100 : 10)));
  assert.deepEqual(run(5), [20, 21, 22, 23, 24]);
  assert.deepEqual(run(6), []);
});
