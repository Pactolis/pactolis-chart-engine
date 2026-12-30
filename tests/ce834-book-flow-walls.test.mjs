import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { DEFAULT_BOOK_PROFILE_SETTINGS } from "../dist/features/orderbook/bookProfileContracts.js";
import { BookProfileController } from "../dist/features/orderbook/bookProfileController.js";
import {
  BOOK_PROFILE_WALL_MEDIAN_MULTIPLE,
  BOOK_PROFILE_WALL_MIN_BUCKETS,
  BookProfileRenderer,
  bookProfileFlowColumn,
  bookProfileStrip,
  groupBookFlow,
  groupBookLevels,
  layoutBookProfileBars,
  layoutBookProfileLabels,
  normalizeBookProfileSettings,
} from "../dist/features/orderbook/bookProfile.js";
import { uiColor } from "../dist/core/ui/seriesPalette.js";
import { linearView, makeRasterTarget, makeRecordingContext } from "./support/bookProfileCanvas.mjs";

// Order book data and its source: tests/fixtures/BOOK_PROFILE_834.md.
const readFixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/bookProfile834/${name}`, import.meta.url), "utf8"));
const depth = (name) => {
  const raw = readFixture(name);
  const levels = (side) => side.map(([price, size]) => [Number(price), Number(size)]);
  return { bids: levels(raw.bids), asks: levels(raw.asks), ts: raw.E, unit: "base" };
};
const BTC = depth("btcusdt-depth-1000.json");
const ETH = depth("ethusdt-depth-1000.json");
const AGGREGATE = readFixture("btc-aggregate-flow.json");
const STEP = AGGREGATE.step;
const aggregateSnapshot = (extra = {}) => ({ bids: AGGREGATE.bids, asks: AGGREGATE.asks, flow: AGGREGATE.flow, ts: AGGREGATE.ts, unit: "usd", ...extra });
const aggregateView = (extra = {}) => linearView({ priceTop: 49150, pricePerPx: 1, ...extra });

function draw(settings, snapshot = aggregateSnapshot(), view = aggregateView(), step = STEP) {
  const renderer = new BookProfileRenderer();
  renderer.setSettings({ enabled: true, ...settings });
  renderer.setSnapshot(snapshot);
  const ctx = makeRecordingContext();
  renderer.draw(ctx, view, step);
  return { renderer, ctx, ops: ctx.ops };
}

/** Rects of the path that was filled with `color`. */
function filledRects(ops, color) {
  const end = ops.findIndex((op) => op.op === "fill" && op.style === color);
  if (end < 0) return [];
  const start = ops.slice(0, end).findLastIndex((op) => op.op === "beginPath");
  return ops.slice(start, end).filter((op) => op.op === "rect").map((op) => op.args);
}

/** One side with `count` buckets of size 10, with the given sizes at the given positions. */
function side(count, first, direction, sizes = {}) {
  return Array.from({ length: count }, (_, i) => [first + direction * i, sizes[i] ?? 10]);
}

test("CE#834: both layers default to off and only `true` turns them on", () => {
  assert.equal(DEFAULT_BOOK_PROFILE_SETTINGS.showFlow, false);
  assert.equal(DEFAULT_BOOK_PROFILE_SETTINGS.highlightWalls, false);
  const on = normalizeBookProfileSettings({ showFlow: true, highlightWalls: true });
  assert.deepEqual([on.showFlow, on.highlightWalls], [true, true]);
  const bad = normalizeBookProfileSettings({ showFlow: 1, highlightWalls: "yes" });
  assert.deepEqual([bad.showFlow, bad.highlightWalls], [false, false]);
});

test("CE#834: with both layers off the draw calls are those of 0.24.0, with or without flow in the snapshot", () => {
  // Recorded with the 0.24.0 build from the same snapshot, view and recording context.
  for (const expected of readFixture("draw-calls-0.24.0.json")) {
    for (const flow of [undefined, AGGREGATE.flow]) {
      const renderer = new BookProfileRenderer();
      renderer.setSettings({ enabled: true, ...expected.settings });
      renderer.setSnapshot(aggregateSnapshot({ flow }));
      const label = `${JSON.stringify(expected.settings)} ${expected.mode}, flow ${flow ? "present" : "absent"}`;
      if (expected.mode === "raster") {
        const { target, raster } = makeRasterTarget();
        renderer.draw(target, aggregateView(), STEP);
        renderer.draw(target, aggregateView(), STEP);
        assert.deepEqual(target.ops, expected.target, label);
        assert.deepEqual(raster.ops, expected.raster, label);
      } else {
        const ctx = makeRecordingContext();
        renderer.draw(ctx, aggregateView(), STEP);
        assert.deepEqual(ctx.ops, expected.target, label);
      }
    }
  }
});

test("CE#834: a level and its flow land in the same bucket and on the same row, edges and float noise included", () => {
  for (const [book, step] of [[BTC, 5], [BTC, 0.1], [ETH, 0.25], [ETH, 0.01]]) {
    // Every real level price, used as a flow price too.
    const flowOf = (levels) => levels.map(([price, size]) => [price, size, 0]);
    const snapshot = { ...book, flow: { bids: flowOf(book.bids), asks: flowOf(book.asks) } };
    const levels = groupBookLevels(snapshot, step, "base", false);
    const total = new Map();
    for (const bucket of [...levels.bids, ...levels.asks]) total.set(bucket.price, (total.get(bucket.price) ?? 0) + bucket.value);
    const flow = groupBookFlow(snapshot, step, "base");
    assert.deepEqual(flow.map((b) => b.price).sort((a, b) => a - b), [...total.keys()].sort((a, b) => a - b), `step ${step}`);
    for (const bucket of flow) assert.ok(Math.abs(bucket.added - total.get(bucket.price)) < 1e-9);
  }
  const { renderer } = draw({ showFlow: true });
  const rows = new Map(renderer.lastBars().map((bar) => [bar.price, [bar.y, bar.height]]));
  let shared = 0;
  for (const bar of renderer.lastFlowBars()) {
    if (!rows.has(bar.price)) continue;
    assert.deepEqual([bar.y, bar.height], rows.get(bar.price));
    shared++;
  }
  assert.ok(shared >= 10, `${shared} rows carry both`);
});

test("CE#834: flow of both sides adds up per bucket, bad amounts are ignored", () => {
  const snapshot = {
    bids: [], asks: [], ts: 1, unit: "base",
    flow: { bids: [[99.2, 1, 2], [99.7, 3, 0], [98, 0, 0], [Number.NaN, 5, 5], [97.5, -4, 6]], asks: [[99.9, 0.5, 0.25], [101, Number.NaN, 7]] },
  };
  assert.deepEqual(groupBookFlow(snapshot, 1, "base").sort((a, b) => b.price - a.price), [
    { price: 101, added: 0, reduced: 7 },
    { price: 99, added: 4.5, reduced: 2.25 },
    { price: 97, added: 0, reduced: 6 },
  ]);
  assert.deepEqual(groupBookFlow(snapshot, 0, "base"), []);
  assert.deepEqual(groupBookFlow({ ...snapshot, flow: undefined }, 1, "base"), []);
});

test("CE#834: flow converts between base and USD exactly as the levels do", () => {
  for (const [from, to] of [["base", "usd"], ["usd", "base"], ["usd", "usd"]]) {
    const snapshot = { bids: [[100, 4], [100.5, 2]], asks: [], ts: 1, unit: from, flow: { bids: [[100, 4, 0], [100.5, 2, 0]], asks: [] } };
    assert.equal(groupBookFlow(snapshot, 1, to)[0].added, groupBookLevels(snapshot, 1, to, false).bids[0].value, `${from} to ${to}`);
  }
});

test("CE#834: cumulative mode leaves the flow per bucket", () => {
  const plain = draw({ showFlow: true }).renderer.lastFlowBars();
  const cumulative = draw({ showFlow: true, cumulative: true }).renderer.lastFlowBars();
  assert.ok(plain.length > 0);
  assert.deepEqual(cumulative, plain);
});

test("CE#834: flow is scaled to the largest visible amount and does not change the profile bars", () => {
  const off = draw({}).renderer;
  const on = draw({ showFlow: true }).renderer;
  assert.deepEqual(on.lastBars(), off.lastBars());

  const flow = on.lastFlowBars();
  const visibleMax = Math.max(...flow.flatMap((bar) => [bar.added, bar.reduced]));
  const longest = Math.max(...flow.flatMap((bar) => [bar.addedLength, bar.reducedLength]));
  assert.equal(longest, 20, "the largest visible amount fills half of the 40 px column");
  for (const bar of flow) assert.ok(Math.abs(bar.addedLength - (bar.added / visibleMax) * 20) < 1e-9);

  // An off-screen amount a hundred times larger does not shrink the visible ones.
  const far = { bids: [...AGGREGATE.flow.bids, [40_000, visibleMax * 100, 0]], asks: AGGREGATE.flow.asks };
  assert.deepEqual(draw({ showFlow: true }, aggregateSnapshot({ flow: far })).renderer.lastFlowBars(), flow);
});

test("CE#834: added and reduced are two bars on opposite sides of the centre line, mirrored for toolbar", () => {
  const view = aggregateView({ left: 10 });
  const seen = {};
  for (const position of ["price-axis", "toolbar"]) {
    const { ops } = draw({ showFlow: true, position }, aggregateSnapshot(), view);
    const added = filledRects(ops, uiColor.info);
    const reduced = filledRects(ops, uiColor.warn);
    assert.ok(added.length > 5 && reduced.length > 5);
    seen[position] = { added, reduced };
  }
  // price-axis: strip 490..610, column 446..486, centre 466. toolbar: strip 10..130, column 134..174, centre 154.
  for (const [x] of seen["price-axis"].added) assert.equal(x, 466);
  for (const [x, , width] of seen["price-axis"].reduced) assert.equal(x + width, 466);
  for (const [x, , width] of seen.toolbar.added) assert.equal(x + width, 154);
  for (const [x] of seen.toolbar.reduced) assert.equal(x, 154);
  assert.deepEqual(seen.toolbar.added.map((rect) => rect.slice(1)), seen["price-axis"].added.map((rect) => rect.slice(1)));
  assert.deepEqual(seen.toolbar.reduced.map((rect) => rect.slice(1)), seen["price-axis"].reduced.map((rect) => rect.slice(1)));
});

test("CE#834: missing, empty, zero or off-screen flow draws no column and takes no room", () => {
  const without = draw({}).ops;
  for (const flow of [
    undefined,
    { bids: [], asks: [] },
    { bids: [[48_900, 0, 0]], asks: [] },
    { bids: [[10_000, 5, 5]], asks: [] },
  ]) {
    const { ops, renderer } = draw({ showFlow: true }, aggregateSnapshot({ flow }));
    assert.deepEqual(ops, without, JSON.stringify(flow));
    assert.equal(renderer.lastFlowBars().length, 0);
  }
});

test("CE#834: the column stays inside the plot, beside the strip, and is left out when there is no room", () => {
  for (const position of ["price-axis", "toolbar"]) {
    for (const width of [24, 60, 120, 135, 139, 140, 150, 164, 200, 328]) {
      const area = { left: 50, top: 0, width, height: 300 };
      const strip = bookProfileStrip(area, { position, width: 120 });
      const column = bookProfileFlowColumn(area, strip, { position });
      if (width < 140) {
        assert.equal(column, null, `${position} ${width}`);
        continue;
      }
      assert.ok(column.x >= area.left && column.x + column.width <= area.left + area.width, `${position} ${width}: inside the plot`);
      const overlap = Math.min(column.x + column.width, strip.x + strip.width) - Math.max(column.x, strip.x);
      assert.ok(overlap <= 0, `${position} ${width}: beside the strip`);
      assert.equal(strip.width, 120, "the strip keeps its width");
    }
  }
  // A plot as narrow as the strip still draws the profile, only without the column.
  const narrow = draw({ showFlow: true }, aggregateSnapshot(), aggregateView({ width: 110 }));
  assert.deepEqual(narrow.ops, draw({}, aggregateSnapshot(), aggregateView({ width: 110 })).ops);
});

test("CE#834: flow is drawn for a price whose orders are all gone", () => {
  const snapshot = { bids: [], asks: [], ts: 1, unit: "usd", flow: { bids: [[48_900, 0, 500]], asks: [] } };
  const { renderer, ops } = draw({ showFlow: true }, snapshot);
  assert.equal(renderer.lastFlowBars().length, 1);
  assert.equal(filledRects(ops, uiColor.warn).length, 1);
});

test("CE#834: a wall is a bucket above the multiple of its own side's visible median", () => {
  assert.equal(BOOK_PROFILE_WALL_MEDIAN_MULTIPLE, 4);
  // Bids: median 10, one bucket exactly at 40 and one just above. Asks are ten times larger, so
  // a shared median would mark all of them.
  const snapshot = {
    bids: side(10, 99, -1, { 3: 40, 6: 40.1 }), asks: side(10, 101, 1).map(([price, size]) => [price, size * 10]), ts: 1, unit: "base",
  };
  const view = linearView({ priceTop: 115, pricePerPx: 0.1 });
  const bars = layoutBookProfileBars(groupBookLevels(snapshot, 1, "base", false), 1, view, { width: 120, labelTopN: 0, highlightWalls: true });
  assert.deepEqual(bars.filter((bar) => bar.wall).map((bar) => [bar.side, bar.price]), [["bid", 93]]);
  const off = layoutBookProfileBars(groupBookLevels(snapshot, 1, "base", false), 1, view, { width: 120, labelTopN: 0 });
  assert.ok(off.every((bar) => !bar.wall));

  // Only visible buckets count: with the small ones scrolled away the same bucket is ordinary.
  const mixed = { bids: [...side(8, 99, -1, { 7: 50 }), ...side(8, 91, -1).map(([price]) => [price, 45])], asks: [], ts: 1, unit: "base" };
  const wallAt92 = (priceTop) => layoutBookProfileBars(
    groupBookLevels(mixed, 1, "base", false), 1, linearView({ priceTop, pricePerPx: 0.1, height: 90 }), { width: 120, labelTopN: 0, highlightWalls: true },
  ).find((bar) => bar.price === 92).wall;
  assert.equal(wallAt92(100), true);
  assert.equal(wallAt92(93), false);
});

test("CE#834: a side with fewer than 8 visible buckets has no wall", () => {
  assert.equal(BOOK_PROFILE_WALL_MIN_BUCKETS, 8);
  const walls = (count) => layoutBookProfileBars(
    groupBookLevels({ bids: side(count, 99, -1, { 2: 1000 }), asks: [], ts: 1, unit: "base" }, 1, "base", false),
    1, linearView({ priceTop: 100, pricePerPx: 0.1 }), { width: 120, labelTopN: 0, highlightWalls: true },
  ).filter((bar) => bar.wall).length;
  assert.equal(walls(7), 0);
  assert.equal(walls(8), 1);
});

test("CE#834: cumulative mode judges and labels a wall by the bucket's own size", () => {
  const view = linearView({ priceTop: 48_890, pricePerPx: 0.5 });
  const walls = (cumulative) => draw({ highlightWalls: true, labelTopN: 0, cumulative }, BTC, view, 5).renderer.lastBars()
    .filter((bar) => bar.wall).map((bar) => [bar.side, bar.price, bar.own]);
  assert.ok(walls(false).length > 0);
  assert.deepEqual(walls(true), walls(false));

  const plain = draw({ highlightWalls: true, labelTopN: 0 }, BTC, view, 5).ops.filter((op) => op.op === "fillText").map((op) => op.args[0]);
  const running = draw({ highlightWalls: true, labelTopN: 0, cumulative: true }, BTC, view, 5).ops.filter((op) => op.op === "fillText").map((op) => op.args[0]);
  assert.deepEqual(running, plain);
});

test("CE#834: on the real BTC and ETH books at most a few buckets per side are walls", () => {
  // 25 and 50 rows a side are 12 and 6 px rows on a 600 px plot. Counts are in BOOK_PROFILE_834.md.
  let marked = 0;
  for (const [name, book, steps] of [["BTC", BTC, [1, 2, 2.5, 5, 10]], ["ETH", ETH, [0.05, 0.1, 0.2, 0.25, 0.5, 1]]]) {
    for (const step of steps) {
      for (const rows of [25, 50]) {
        const buckets = groupBookLevels(book, step, "usd", false);
        const visible = { bids: buckets.bids.slice(0, rows), asks: buckets.asks.slice(0, rows) };
        const view = linearView({ priceTop: 1e6, pricePerPx: 1000, height: 1000 });
        const bars = layoutBookProfileBars(visible, step, view, { width: 120, labelTopN: 0, highlightWalls: true });
        for (const which of ["bid", "ask"]) {
          const count = bars.filter((bar) => bar.side === which && bar.wall).length;
          assert.ok(count <= 3, `${name} step ${step}, ${rows} rows, ${which}: ${count} walls`);
          marked += count;
        }
      }
    }
  }
  assert.ok(marked > 0, "and some are found");
});

test("CE#834: a wall is opaque and outlined while the rest keeps the profile's opacity", () => {
  const view = linearView({ priceTop: 48_890, pricePerPx: 0.5 });
  const settings = { highlightWalls: true, labelTopN: 0, opacity: 0.4 };
  const direct = draw(settings, BTC, view, 5);
  const wall = direct.renderer.lastBars().find((bar) => bar.wall);
  const fill = direct.ops.find((op) => op.op === "fillRect" && op.style === uiColor.buy);
  assert.deepEqual([fill.alpha, fill.args[1]], [1, wall.y]);
  assert.ok(direct.ops.some((op) => op.op === "strokeRect" && op.alpha === 1));
  assert.ok(direct.ops.filter((op) => op.op === "fill").every((op) => op.alpha === 0.4));
  assert.ok(!filledRects(direct.ops, uiColor.buy).some((rect) => rect[1] === wall.y), "the wall is not drawn twice");

  // With a raster the opacity goes into it, before the walls, and the copy is made at full alpha.
  const renderer = new BookProfileRenderer();
  renderer.setSettings({ enabled: true, ...settings });
  renderer.setSnapshot(BTC);
  const { target, raster } = makeRasterTarget();
  renderer.draw(target, view, 5);
  const fade = raster.ops.findIndex((op) => op.composite === "destination-in");
  assert.equal(raster.ops[fade].alpha, 0.4);
  assert.ok(raster.ops.findIndex((op) => op.op === "strokeRect") > fade);
  assert.equal(raster.ops.findLastIndex((op) => op.op === "fill") < fade, true);
  assert.equal(target.ops.find((op) => op.op === "drawImage").alpha, 1);
});

test("CE#834: rows too thin for an outline still set the wall apart", () => {
  const { ops } = draw({ highlightWalls: true, labelTopN: 0 }, BTC, linearView({ priceTop: 49_300, pricePerPx: 2.5 }), 5);
  assert.ok(ops.some((op) => op.op === "fillRect" && op.style === uiColor.textHeading && op.args[2] === 2));
  assert.ok(ops.some((op) => op.op === "fillText"), "and it keeps its label");
});

test("CE#834: walls are labelled beyond labelTopN and no two labels overlap", () => {
  const strip = { x: 480, width: 120 };
  const box = (label) => {
    const width = label.text.length * 6;
    const x0 = label.align === "right" ? label.x - width : label.x;
    return { x0, x1: x0 + width, y0: label.y - 5.5, y1: label.y + 5.5 };
  };
  const assertApart = (labels, message) => {
    const boxes = labels.map(box);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const [a, b] = [boxes[i], boxes[j]];
        assert.ok(a.x1 <= b.x0 || b.x1 <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0, `${message}: ${labels[i].text} and ${labels[j].text}`);
      }
    }
  };
  // Two walls next to each other in 6 px rows, with labelled ordinary buckets around them.
  const snapshot = { bids: side(20, 99, -1, { 8: 100, 9: 120, 7: 30, 10: 30 }), asks: [], ts: 1, unit: "base" };
  const view = linearView({ priceTop: 100, pricePerPx: 1 / 6 });
  for (const position of ["price-axis", "toolbar"]) {
    for (const labelTopN of [0, 2, 20]) {
      const settings = { position, unit: "base", width: 120, labelTopN, highlightWalls: true };
      const bars = layoutBookProfileBars(groupBookLevels(snapshot, 1, "base", false), 1, view, settings);
      const labels = layoutBookProfileLabels(bars, position === "toolbar" ? { x: 0, width: 120 } : strip, view.area, settings);
      assert.deepEqual(labels.filter((label) => label.wall).map((label) => label.text).sort(), ["100", "120"], `${position} top ${labelTopN}`);
      assertApart(labels, `${position} top ${labelTopN}`);
    }
  }
  for (const [book, step, priceTop, pricePerPx] of [[BTC, 1, 48_960, 0.4], [BTC, 2, 48_990, 0.5], [ETH, 0.1, ETH.bids[0][0] + 5, 0.025]]) {
    const { renderer } = draw({ highlightWalls: true, labelTopN: 20 }, book, linearView({ priceTop, pricePerPx }), step);
    const labels = layoutBookProfileLabels(renderer.lastBars(), strip, { top: 0, height: 400 }, { position: "price-axis", unit: "usd", highlightWalls: true });
    assert.ok(labels.some((label) => label.wall));
    assertApart(labels, `real book, step ${step}`);
    for (const label of labels.filter((entry) => entry.wall)) assert.ok(label.y >= 5.5 && label.y <= 394.5, "inside the plot");
  }
});

/** Rows of `row` px with the best bid in the middle of the 400 px plot. */
const rowsAround = (best, step, row) => linearView({ priceTop: best + (200 / row) * step, pricePerPx: step / row });

test("CE#834: a wall leaves the shorter bar of the other side in its bucket visible", () => {
  // At 100 USD the aggregated book has both sides in the 48,800 bucket: a bid wall and a 4 px ask.
  const settings = { highlightWalls: true, labelTopN: 0, opacity: 0.4 };
  for (const position of ["price-axis", "toolbar"]) {
    for (const row of [3, 12]) {
      const { ops, renderer } = draw({ ...settings, position }, aggregateSnapshot(), rowsAround(48_850, 100, row), 100);
      const bars = renderer.lastBars();
      const [wall] = bars.filter((bar) => bar.wall && bar.price === 48_800);
      const [short] = bars.filter((bar) => !bar.wall && bar.price === 48_800);
      assert.deepEqual([wall.side, short.side], ["bid", "ask"]);
      assert.ok(short.length > 4 && short.length < 5);
      const covering = ops.findIndex((op) => op.op === "fillRect" && op.style === uiColor.buy && op.args[1] === wall.y);
      const onTop = ops.findIndex((op, i) => i > covering && op.op === "fillRect" && op.style === uiColor.sell && op.args[1] === wall.y);
      assert.ok(onTop > covering, `${position}, ${row} px rows: painted after the wall`);
      const [x, , width, height] = ops[onTop].args;
      assert.deepEqual([x, width], [position === "toolbar" ? 0 : 600 - short.length, short.length]);
      assert.equal(height, ops[covering].args[3], "as tall as the wall under it");
      assert.equal(ops[onTop].alpha, 1, "its colour does not mix with the wall's");
      const outline = ops.findIndex((op, i) => i > covering && op.op === "strokeRect");
      if (row === 12) assert.ok(outline > onTop, "and the wall's outline stays whole");
    }
  }
});

test("CE#834: of two walls in one bucket the shorter one stays visible, and a longer ordinary bar is left alone", () => {
  const view = linearView({ priceTop: 115, pricePerPx: 0.1 });
  const sides = (bid, ask) => ({ bids: side(10, 100, -1, { 0: bid }), asks: side(10, 100, 1, { 0: ask }), ts: 1, unit: "base" });
  const fills = (snapshot, settings = {}) => draw({ highlightWalls: true, labelTopN: 0, unit: "base", ...settings }, snapshot, view, 1).ops
    .filter((op) => op.op === "fillRect" && op.args[1] === view.yOfPrice(101)).map((op) => [op.style, Math.round(op.args[2])]);
  assert.deepEqual(fills(sides(100, 400)), [[uiColor.sell, 120], [uiColor.buy, 30]]);
  assert.deepEqual(fills(sides(400, 100)), [[uiColor.buy, 120], [uiColor.sell, 30]]);
  // Cumulative lengths follow the running total: the far side of the wall's bucket may be the longer bar.
  const running = { bids: side(10, 109, -1), asks: side(10, 100, 1, { 0: 45 }), ts: 1, unit: "base" };
  assert.deepEqual(fills(running, { cumulative: true }).map(([style]) => style), [uiColor.sell]);
});

test("CE#834: an ordinary label keeps clear of the walls around it", () => {
  // Real books in 6 px rows with ten labels, where the edge of a label used to end up under a wall.
  let kept = 0;
  let views = 0;
  for (const [book, step] of [[BTC, 1], [BTC, 5]]) {
    const best = book.bids[0][0];
    for (const position of ["price-axis", "toolbar"]) {
      for (const row of [6, 8, 10, 14]) {
        const settings = { position, unit: "usd", width: 120, labelTopN: 10, highlightWalls: true };
        const view = rowsAround(best, step, row);
        const bars = layoutBookProfileBars(groupBookLevels(book, step, "usd", false), step, view, settings);
        const strip = bookProfileStrip(view.area, settings);
        const labels = layoutBookProfileLabels(bars, strip, view.area, settings);
        const walls = bars.filter((bar) => bar.wall);
        if (walls.length > 0) views += 1;
        assert.equal(labels.filter((label) => label.wall).length, walls.length, "every wall keeps its own label");
        for (const label of labels.filter((entry) => !entry.wall)) {
          kept += 1;
          const reach = position === "toolbar" ? label.x : strip.x + strip.width - label.x;
          for (const wall of walls) {
            const apart = reach >= wall.length || label.y + 5.5 <= wall.y || label.y - 5.5 >= wall.y + wall.height - 1;
            assert.ok(apart, `step ${step}, ${row} px rows, ${position}: ${label.text} at ${label.y} and the wall at ${wall.y}`);
          }
          // It may give way by a few pixels, but still sits on its own row.
          assert.ok(bars.some((bar) => bar.label && label.y >= bar.y && label.y <= bar.y + bar.height), `${label.text} left its row`);
        }
      }
    }
  }
  assert.ok(views >= 8, `${views} views with a wall`);
  assert.ok(kept > 20, `${kept} ordinary labels are still drawn`);
});

test("CE#834: each new setting changes the cache key and repaints the raster at once", () => {
  const renderer = new BookProfileRenderer();
  const view = linearView({ priceTop: 49_100, pricePerPx: 1 });
  const { target, raster } = makeRasterTarget();
  renderer.setSnapshot({ ...BTC, flow: AGGREGATE.flow });
  const paints = () => raster.ops.filter((op) => op.op === "clearRect").length;
  const keys = new Set();
  let expected = 0;
  for (const settings of [{}, { showFlow: true }, { showFlow: true, highlightWalls: true }, { showFlow: true, highlightWalls: true, opacity: 0.9 }, { highlightWalls: true }, {}]) {
    renderer.setSettings({ enabled: true, ...settings });
    keys.add(renderer.cacheKey());
    renderer.draw(target, view, 5);
    expected += 1;
    assert.equal(paints(), expected, `repainted for ${JSON.stringify(settings)}`);
    const before = target.ops.length;
    renderer.draw(target, view, 5);
    assert.equal(paints(), expected, "an unchanged frame does not repaint");
    assert.deepEqual(target.ops.slice(before).map((op) => op.op), ["save", "drawImage", "restore"], "it only copies the raster");
  }
  assert.equal(keys.size, 5);
});

test("CE#834: the copied raster covers the column, and only when there is one", () => {
  for (const [position, x] of [["price-axis", 436], ["toolbar", 0]]) {
    const renderer = new BookProfileRenderer();
    renderer.setSettings({ enabled: true, showFlow: true, position });
    renderer.setSnapshot(aggregateSnapshot());
    const { target } = makeRasterTarget();
    renderer.draw(target, aggregateView({ pixelRatio: 2 }), STEP);
    assert.deepEqual(target.ops.find((op) => op.op === "drawImage").args, [0, 0, 328, 800, x, 0, 164, 400]);
  }
});

test("CE#834: both layers stay hidden during replay and return with the newest snapshot", async () => {
  let replay = false;
  let invalidations = 0;
  const controller = new BookProfileController({
    invalidate: () => { invalidations += 1; },
    resolveStep: () => STEP,
    isReplayActive: () => replay,
    load: () => import("../dist/features/orderbook/bookProfile.js"),
  });
  const frame = () => {
    const ctx = makeRecordingContext();
    controller.draw(ctx, aggregateView(), {});
    return ctx.ops;
  };
  controller.setSettings({ enabled: true, highlightWalls: true });
  controller.setSnapshot(aggregateSnapshot());
  await controller.whenReady();
  const keyWithoutFlow = controller.cacheKey();
  const before = invalidations;
  controller.setSettings({ showFlow: true });
  assert.equal(invalidations, before + 1, "turning a layer on redraws");
  assert.notEqual(controller.cacheKey(), keyWithoutFlow);
  assert.ok(filledRects(frame(), uiColor.info).length > 0);

  replay = true;
  controller.syncReplayState();
  controller.setSnapshot(aggregateSnapshot({ flow: { bids: [[48_900, 1, 0]], asks: [] } }));
  assert.deepEqual(frame(), []);
  assert.equal(controller.cacheKey(), "");

  replay = false;
  controller.syncReplayState();
  assert.equal(filledRects(frame(), uiColor.info).length, 1);
  controller.dispose();
});
