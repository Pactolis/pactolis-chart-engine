import { createScratchCanvas, getCanvasOwnerDocument, getScratch2dContext, type CanvasTarget } from "../../core/gpu/canvasTarget.js";
import { incrementPerformanceCounter } from "../../core/performanceTelemetry.js";
import { uiColor } from "../../core/ui/seriesPalette.js";
import {
  DEFAULT_BOOK_PROFILE_SETTINGS,
  type BookProfileLevel,
  type BookProfileSettings,
  type BookProfileSnapshot,
  type BookProfileUnit,
} from "./bookProfileContracts.js";

// Loaded on demand: only when a chart turns the order book profile on.

/**
 * A bucket is a wall when its own size is more than this many times the median of the buckets
 * around it. Measured on live BTC and ETH books, see tests/fixtures/BOOK_PROFILE_847.md.
 */
export const BOOK_PROFILE_WALL_MEDIAN_MULTIPLE = 4;
/**
 * Buckets compared on each side of a bucket. As many adjacent buckets can form one wall; a longer
 * run of large buckets is the ordinary depth of its price range.
 */
export const BOOK_PROFILE_WALL_NEIGHBOURS = 5;
/**
 * Walls are marked largest first until this many buckets are marked on a side. Adjacent wall
 * buckets are one wall and stay together, so the last wall may take a side past the limit.
 */
export const BOOK_PROFILE_WALL_BUCKET_LIMIT = 3;
/** With fewer visible buckets on a side the median says too little, so none is a wall. */
export const BOOK_PROFILE_WALL_MIN_BUCKETS = 8;

/** Width of the added/reduced column in CSS px, its gap to the strip and the least useful width. */
const FLOW_COLUMN_WIDTH = 40;
const FLOW_COLUMN_GAP = 4;
const FLOW_COLUMN_MIN_WIDTH = 16;

const LABEL_CHAR_WIDTH = 6;
/** Height one label takes; labels closer than this would touch. */
const LABEL_HEIGHT = 11;
/** How far an ordinary label may give way to a wall beside it without leaving its own row. */
const LABEL_MAX_NUDGE = 3;

export interface BookProfileBucket {
  /** Bucket start price (bucket covers [price, price + step)). */
  price: number;
  /** Size in the display unit; the running total when the profile is cumulative. */
  value: number;
  /** The bucket's own size, set only when `value` is a running total. */
  own?: number;
}

/** Added and reduced amounts of one bucket in the display unit, bids and asks together. */
export interface BookProfileFlowBucket {
  price: number;
  added: number;
  reduced: number;
}

export interface BookProfileBuckets {
  /** Best (highest) bid bucket first. */
  bids: BookProfileBucket[];
  /** Best (lowest) ask bucket first. */
  asks: BookProfileBucket[];
}

export interface BookProfileBar {
  side: "bid" | "ask";
  price: number;
  value: number;
  /** Top edge and height in CSS px, in chart coordinates. */
  y: number;
  height: number;
  /** Bar length in CSS px, from the strip's outer edge. */
  length: number;
  label: boolean;
  /** Far larger than the buckets around it (`highlightWalls`). */
  wall: boolean;
  /** The bucket's own size; differs from `value` when the profile is cumulative. */
  own: number;
}

/** One row of the added/reduced column; lengths are in CSS px from the column's centre line. */
export interface BookProfileFlowBar {
  price: number;
  y: number;
  height: number;
  added: number;
  reduced: number;
  addedLength: number;
  reducedLength: number;
}

/** A value label; `y` is its vertical centre. */
export interface BookProfileLabel {
  text: string;
  x: number;
  y: number;
  align: "left" | "right";
  wall: boolean;
}

/** Fills in defaults and clamps every field to its allowed range. */
export function normalizeBookProfileSettings(partial: Partial<BookProfileSettings> | null | undefined): BookProfileSettings {
  const source = partial ?? {};
  const number = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  return {
    enabled: source.enabled === true,
    position: source.position === "toolbar" ? "toolbar" : DEFAULT_BOOK_PROFILE_SETTINGS.position,
    width: Math.round(number(source.width, DEFAULT_BOOK_PROFILE_SETTINGS.width, 24, 400)),
    opacity: number(source.opacity, DEFAULT_BOOK_PROFILE_SETTINGS.opacity, 0.05, 1),
    unit: source.unit === "base" || source.unit === "usd" ? source.unit : DEFAULT_BOOK_PROFILE_SETTINGS.unit,
    cumulative: source.cumulative === true,
    labelTopN: Math.round(number(source.labelTopN, DEFAULT_BOOK_PROFILE_SETTINGS.labelTopN, 0, 20)),
    showFlow: source.showFlow === true,
    highlightWalls: source.highlightWalls === true,
  };
}

function convertSize(size: number, price: number, from: BookProfileUnit, to: BookProfileUnit): number {
  if (from === to) return size;
  if (from === "base") return size * price;
  return price > 0 ? size / price : 0;
}

/** Index of the bucket that holds `price`; tolerant of float noise at exact bucket edges. */
function bucketIndex(price: number, step: number): number {
  return Math.floor(price / step + 1e-9);
}

function bucketStart(index: number, step: number): number {
  return Number((index * step).toPrecision(12));
}

/** Start price of the bucket that holds `price`. */
export function bookProfileBucketPrice(price: number, step: number): number {
  return bucketStart(bucketIndex(price, step), step);
}

function groupSide(levels: readonly BookProfileLevel[], step: number, from: BookProfileUnit, to: BookProfileUnit, descending: boolean): BookProfileBucket[] {
  const sums = new Map<number, number>();
  for (const level of levels) {
    const price = level[0];
    const size = level[1];
    if (!Number.isFinite(price) || !Number.isFinite(size) || price <= 0 || size <= 0) continue;
    const index = bucketIndex(price, step);
    sums.set(index, (sums.get(index) ?? 0) + convertSize(size, price, from, to));
  }
  const buckets = Array.from(sums, ([index, value]) => ({
    price: bucketStart(index, step),
    value,
  }));
  buckets.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  return buckets;
}

/**
 * Groups the snapshot's levels into buckets of `step` (the heatmap's bucket step), converts
 * sizes to the display unit and, for the cumulative mode, keeps a running total from the best
 * price outward on each side.
 */
export function groupBookLevels(
  snapshot: BookProfileSnapshot,
  step: number,
  displayUnit: BookProfileUnit,
  cumulative: boolean,
): BookProfileBuckets {
  if (!(step > 0) || !Number.isFinite(step)) return { bids: [], asks: [] };
  const sourceUnit: BookProfileUnit = snapshot.unit === "base" ? "base" : "usd";
  const bids = groupSide(snapshot.bids, step, sourceUnit, displayUnit, true);
  const asks = groupSide(snapshot.asks, step, sourceUnit, displayUnit, false);
  if (cumulative) {
    for (const side of [bids, asks]) {
      let running = 0;
      for (const bucket of side) {
        bucket.own = bucket.value;
        running += bucket.value;
        bucket.value = running;
      }
    }
  }
  return { bids, asks };
}

/**
 * Sums the snapshot's flow into the same buckets and unit as `groupBookLevels`, so a level and
 * its flow always share a row. Never cumulative. Bids and asks of one bucket are added up.
 */
export function groupBookFlow(snapshot: BookProfileSnapshot, step: number, displayUnit: BookProfileUnit): BookProfileFlowBucket[] {
  const flow = snapshot.flow;
  if (!flow || !(step > 0) || !Number.isFinite(step)) return [];
  const sourceUnit: BookProfileUnit = snapshot.unit === "base" ? "base" : "usd";
  const amount = (size: number, price: number): number =>
    Number.isFinite(size) && size > 0 ? convertSize(size, price, sourceUnit, displayUnit) : 0;
  const buckets = new Map<number, BookProfileFlowBucket>();
  for (const side of [flow.bids, flow.asks]) {
    for (const level of side) {
      const price = level[0];
      if (!Number.isFinite(price) || price <= 0) continue;
      const added = amount(level[1], price);
      const reduced = amount(level[2], price);
      if (added <= 0 && reduced <= 0) continue;
      const index = bucketIndex(price, step);
      const bucket = buckets.get(index);
      if (bucket) {
        bucket.added += added;
        bucket.reduced += reduced;
      } else {
        buckets.set(index, { price: bucketStart(index, step), added, reduced });
      }
    }
  }
  return Array.from(buckets.values());
}

/** Price-to-y mapping and plot rectangle the profile is laid out against. */
export interface BookProfileViewport {
  area: { left: number; top: number; width: number; height: number };
  yOfPrice(price: number): number;
}

/** Row of the bucket starting at `price`, or null when it is outside the visible price range. */
function bucketRow(price: number, step: number, viewport: BookProfileViewport): { y: number; height: number } | null {
  const top = viewport.area.top;
  const bottom = top + viewport.area.height;
  const yLow = viewport.yOfPrice(price);
  const yHigh = viewport.yOfPrice(price + step);
  const y0 = Math.min(yLow, yHigh);
  const y1 = Math.max(yLow, yHigh);
  if (!Number.isFinite(y0) || !Number.isFinite(y1) || y1 <= top || y0 >= bottom) return null;
  return { y: y0, height: y1 - y0 };
}

/**
 * Marks the walls among one side's visible bars, judged by each bucket's own size. A bucket is
 * compared with its neighbours and not with the whole side: a book whose shallow sources end near
 * the price has a low median over a wide view, and all of its ordinary near buckets exceed that.
 */
function markWalls(bars: readonly BookProfileBar[], side: "bid" | "ask"): void {
  const own = bars.filter((bar) => bar.side === side);
  if (own.length < BOOK_PROFILE_WALL_MIN_BUCKETS) return;
  const span = Math.min(own.length, 2 * BOOK_PROFILE_WALL_NEIGHBOURS + 1);
  const sideMedian = own.map((bar) => bar.own).sort((a, b) => a - b)[own.length >> 1];
  const walls: { size: number; bars: BookProfileBar[] }[] = [];
  let previous = -2;
  for (let i = 0; i < own.length; i++) {
    const size = own[i].own;
    if (size <= sideMedian) continue;
    // At either end of the side the span shifts inward, so it always holds as many buckets.
    const from = Math.max(0, Math.min(own.length - span, i - BOOK_PROFILE_WALL_NEIGHBOURS));
    // Above the multiple of their median means above the multiple of more than half of them.
    let exceeded = 0;
    for (let j = from; j < from + span; j++) if (size > own[j].own * BOOK_PROFILE_WALL_MEDIAN_MULTIPLE) exceeded++;
    if (exceeded * 2 <= span) continue;
    if (i !== previous + 1) walls.push({ size: 0, bars: [] });
    const wall = walls[walls.length - 1];
    wall.size = Math.max(wall.size, size);
    wall.bars.push(own[i]);
    previous = i;
  }
  walls.sort((a, b) => b.size - a.size);
  let marked = 0;
  for (const wall of walls) {
    if (marked >= BOOK_PROFILE_WALL_BUCKET_LIMIT) break;
    for (const bar of wall.bars) {
      // A far smaller bucket beside a wall is not part of it.
      if (bar.own * BOOK_PROFILE_WALL_MEDIAN_MULTIPLE < wall.size) continue;
      bar.wall = true;
      marked++;
    }
  }
}

/**
 * Lays the buckets out against the price axis. Buckets outside the visible price range are
 * dropped, bar lengths are normalised to the largest visible bucket (bids and asks on one
 * scale), and the `labelTopN` largest visible buckets are marked for a label. With
 * `highlightWalls` the walls of each side are marked too.
 */
export function layoutBookProfileBars(
  buckets: BookProfileBuckets,
  step: number,
  viewport: BookProfileViewport,
  settings: Pick<BookProfileSettings, "width" | "labelTopN"> & Partial<Pick<BookProfileSettings, "highlightWalls">>,
): BookProfileBar[] {
  const bars: BookProfileBar[] = [];
  let max = 0;
  const add = (side: "bid" | "ask", bucket: BookProfileBucket) => {
    const row = bucketRow(bucket.price, step, viewport);
    if (!row) return;
    bars.push({
      side, price: bucket.price, value: bucket.value, y: row.y, height: row.height,
      length: 0, label: false, wall: false, own: bucket.own ?? bucket.value,
    });
    if (bucket.value > max) max = bucket.value;
  };
  for (const bucket of buckets.bids) add("bid", bucket);
  for (const bucket of buckets.asks) add("ask", bucket);
  if (max <= 0) return [];
  for (const bar of bars) bar.length = (bar.value / max) * settings.width;
  if (settings.labelTopN > 0) {
    const ranked = bars.slice().sort((a, b) => b.value - a.value || a.price - b.price);
    for (let i = 0; i < Math.min(settings.labelTopN, ranked.length); i++) ranked[i].label = true;
  }
  if (settings.highlightWalls) {
    markWalls(bars, "bid");
    markWalls(bars, "ask");
  }
  return bars;
}

/**
 * Lays the flow out on the same rows as the bars. Both directions share one scale, the largest
 * visible amount, which leaves the profile bars' own scale alone.
 */
export function layoutBookProfileFlow(
  buckets: readonly BookProfileFlowBucket[],
  step: number,
  viewport: BookProfileViewport,
  columnWidth: number,
): BookProfileFlowBar[] {
  const bars: BookProfileFlowBar[] = [];
  let max = 0;
  for (const bucket of buckets) {
    const row = bucketRow(bucket.price, step, viewport);
    if (!row) continue;
    bars.push({ price: bucket.price, y: row.y, height: row.height, added: bucket.added, reduced: bucket.reduced, addedLength: 0, reducedLength: 0 });
    max = Math.max(max, bucket.added, bucket.reduced);
  }
  if (max <= 0) return [];
  for (const bar of bars) {
    bar.addedLength = (bar.added / max) * (columnWidth / 2);
    bar.reducedLength = (bar.reduced / max) * (columnWidth / 2);
  }
  return bars;
}

export function formatBookProfileValue(value: number, unit: BookProfileUnit): string {
  const abs = Math.abs(value);
  const prefix = unit === "usd" ? "$" : "";
  const compact = abs >= 1e9 ? `${(value / 1e9).toFixed(2)}B`
    : abs >= 1e6 ? `${(value / 1e6).toFixed(2)}M`
    : abs >= 1e3 ? `${(value / 1e3).toFixed(1)}K`
    : abs >= 10 ? value.toFixed(0)
    : value.toFixed(2);
  return `${prefix}${compact.replace(/(\.\d*?)0+(?=[KMB]?$)/, "$1").replace(/\.(?=[KMB]?$)/, "")}`;
}

/** Strip rectangle for the position setting: right edge next to the price axis, or left edge. */
export function bookProfileStrip(area: BookProfileViewport["area"], settings: Pick<BookProfileSettings, "position" | "width">): { x: number; width: number } {
  const width = Math.min(settings.width, Math.max(0, area.width));
  return settings.position === "toolbar"
    ? { x: area.left, width }
    : { x: area.left + area.width - width, width };
}

/**
 * Column for the added/reduced amounts, next to the strip's inner edge and outside the strip, so
 * the bars keep their width. Null when the plot has no room for it beside the strip.
 */
export function bookProfileFlowColumn(
  area: BookProfileViewport["area"],
  strip: { x: number; width: number },
  settings: Pick<BookProfileSettings, "position">,
): { x: number; width: number } | null {
  const width = Math.min(FLOW_COLUMN_WIDTH, area.width - strip.width - FLOW_COLUMN_GAP);
  if (width < FLOW_COLUMN_MIN_WIDTH) return null;
  return settings.position === "toolbar"
    ? { x: strip.x + strip.width + FLOW_COLUMN_GAP, width }
    : { x: strip.x - FLOW_COLUMN_GAP - width, width };
}

/**
 * Places the value labels: next to the bar's end when the text fits, otherwise inside the bar
 * near the outer edge. With `highlightWalls` every wall gets a label whatever `labelTopN` says,
 * largest first, and labels never overlap: a wall's label may move by up to one label height,
 * the others by a few pixels where a wall would cover them, and a label that still finds no free
 * place is left out.
 */
export function layoutBookProfileLabels(
  bars: readonly BookProfileBar[],
  strip: { x: number; width: number },
  area: Pick<BookProfileViewport["area"], "top" | "height">,
  settings: Pick<BookProfileSettings, "position" | "unit" | "highlightWalls">,
): BookProfileLabel[] {
  const fromRight = settings.position !== "toolbar";
  const outerEdge = fromRight ? strip.x + strip.width : strip.x;
  const labelOf = (bar: BookProfileBar): BookProfileLabel => {
    // A wall is judged by its own size, so that is what its label says in the cumulative mode too.
    const text = formatBookProfileValue(bar.wall ? bar.own : bar.value, settings.unit);
    const length = Math.min(strip.width, bar.length);
    const outside = strip.width - length >= text.length * LABEL_CHAR_WIDTH + 6;
    const inset = outside ? length + 3 : 3;
    return {
      text,
      x: fromRight ? outerEdge - inset : outerEdge + inset,
      y: bar.y + bar.height / 2,
      align: fromRight ? "right" : "left",
      wall: bar.wall,
    };
  };
  const readable = bars.filter((bar) => bar.label && !bar.wall && bar.height >= 6);
  if (!settings.highlightWalls) return readable.map(labelOf);

  const placed: BookProfileLabel[] = [];
  const span = (label: BookProfileLabel): [number, number] => {
    const width = label.text.length * LABEL_CHAR_WIDTH;
    return label.align === "right" ? [label.x - width, label.x] : [label.x, label.x + width];
  };
  const isFree = (label: BookProfileLabel, y: number): boolean => {
    const [x0, x1] = span(label);
    return placed.every((other) => {
      const [otherX0, otherX1] = span(other);
      return Math.abs(other.y - y) >= LABEL_HEIGHT || otherX0 >= x1 || otherX1 <= x0;
    });
  };
  const minY = area.top + LABEL_HEIGHT / 2;
  const maxY = Math.max(minY, area.top + area.height - LABEL_HEIGHT / 2);
  const walls = bars.filter((bar) => bar.wall).sort((a, b) => b.own - a.own || a.price - b.price);
  for (const bar of walls) {
    const label = labelOf(bar);
    const centre = Math.min(maxY, Math.max(minY, label.y));
    for (let shift = 0; shift <= LABEL_HEIGHT; shift++) {
      const y = [centre - shift, centre + shift].find((at) => at >= minY && at <= maxY && isFree(label, at));
      if (y === undefined) continue;
      placed.push({ ...label, y });
      break;
    }
  }
  // Walls are painted over the ordinary labels, so what a wall takes up is not free for them.
  const isUnderWall = (label: BookProfileLabel, y: number): boolean => {
    const reach = Math.abs(outerEdge - label.x);
    return walls.some((wall) => reach < drawnWallLength(wall, strip.width)
      && y + LABEL_HEIGHT / 2 > wall.y && y - LABEL_HEIGHT / 2 < wall.y + drawnWallHeight(wall));
  };
  readable.sort((a, b) => b.value - a.value || a.price - b.price);
  for (const bar of readable) {
    const label = labelOf(bar);
    const reach = Math.min(LABEL_MAX_NUDGE, bar.height / 2);
    for (let shift = 0; shift <= reach; shift += 0.5) {
      const y = [label.y - shift, label.y + shift].find((at) => !isUnderWall(label, at));
      if (y === undefined) continue;
      if (isFree(label, y)) placed.push({ ...label, y });
      break;
    }
  }
  return placed;
}

type Ctx2d = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** The chart `View` satisfies this; the optional fields only key the raster cache. */
export type BookProfileView = BookProfileViewport & {
  priceTop?: number;
  pricePerPx?: number;
  pixelRatio?: number | null;
  isLogScale?(): boolean;
};

/** Bars get a 1 px gap once the rows are tall enough to show one. */
function drawnHeight(height: number): number {
  return height >= 4 ? height - 1 : Math.max(1, height);
}

function drawnWallLength(bar: BookProfileBar, stripWidth: number): number {
  return Math.min(stripWidth, Math.max(3, bar.length));
}

function drawnWallHeight(bar: BookProfileBar): number {
  return Math.max(2, drawnHeight(bar.height));
}

/**
 * Draws one strip's bars and labels, leaving out the walls. Bars of each side go into one path
 * and one fill. `originX`/`originY` shift the chart coordinates into the target canvas.
 */
export function paintBookProfileBars(
  ctx: Ctx2d,
  bars: readonly BookProfileBar[],
  labels: readonly BookProfileLabel[],
  strip: { x: number; width: number },
  settings: Pick<BookProfileSettings, "position">,
  originX = 0,
  originY = 0,
): void {
  const fromRight = settings.position !== "toolbar";
  const outerEdge = fromRight ? strip.x + strip.width : strip.x;
  for (const side of ["bid", "ask"] as const) {
    let any = false;
    ctx.beginPath();
    for (const bar of bars) {
      if (bar.side !== side || bar.length <= 0 || bar.wall) continue;
      const length = Math.min(strip.width, Math.max(1, bar.length));
      const x = fromRight ? outerEdge - length : outerEdge;
      ctx.rect(x - originX, bar.y - originY, length, drawnHeight(bar.height));
      any = true;
    }
    if (!any) continue;
    ctx.fillStyle = side === "bid" ? uiColor.buy : uiColor.sell;
    ctx.fill();
  }
  ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#e5e7eb";
  for (const label of labels) {
    if (label.wall) continue;
    ctx.textAlign = label.align;
    ctx.fillText(label.text, label.x - originX, label.y - originY);
  }
}

/**
 * Draws the walls over the rest of the strip: filled in the side's colour with a light outline
 * (a light end cap when the row is too thin for one) and an outlined label. A bucket at the mid
 * price can hold both sides; the shorter bar is drawn on top of the wall there, or it would be gone.
 */
export function paintBookProfileWalls(
  ctx: Ctx2d,
  bars: readonly BookProfileBar[],
  labels: readonly BookProfileLabel[],
  strip: { x: number; width: number },
  settings: Pick<BookProfileSettings, "position">,
  originX = 0,
  originY = 0,
): void {
  const fromRight = settings.position !== "toolbar";
  const outerEdge = fromRight ? strip.x + strip.width : strip.x;
  for (const bar of bars) {
    if (!bar.wall) continue;
    const other = bars.find((candidate) => candidate.price === bar.price && candidate.side !== bar.side && candidate.length > 0);
    // Of two walls in one bucket the longer one draws both.
    if (other?.wall && (other.length > bar.length || (other.length === bar.length && bar.side === "bid"))) continue;
    const length = drawnWallLength(bar, strip.width);
    const height = drawnWallHeight(bar);
    const x = (fromRight ? outerEdge - length : outerEdge) - originX;
    const y = bar.y - originY;
    ctx.fillStyle = bar.side === "bid" ? uiColor.buy : uiColor.sell;
    ctx.fillRect(x, y, length, height);
    if (other && other.length < bar.length) {
      const inner = Math.min(length, Math.max(1, other.length));
      ctx.fillStyle = other.side === "bid" ? uiColor.buy : uiColor.sell;
      ctx.fillRect((fromRight ? outerEdge - inner : outerEdge) - originX, y, inner, height);
    }
    if (height >= 4) {
      ctx.strokeStyle = uiColor.textHeading;
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, length - 1, height - 1);
    } else {
      ctx.fillStyle = uiColor.textHeading;
      ctx.fillRect(fromRight ? x : x + length - 2, y, 2, height);
    }
  }
  ctx.font = "bold 10px ui-sans-serif, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 3;
  ctx.strokeStyle = uiColor.bgShade;
  ctx.fillStyle = uiColor.textHeading;
  for (const label of labels) {
    if (!label.wall) continue;
    ctx.textAlign = label.align;
    ctx.strokeText(label.text, label.x - originX, label.y - originY);
    ctx.fillText(label.text, label.x - originX, label.y - originY);
  }
}

/**
 * Draws the added/reduced column around its centre line: added grows toward the profile,
 * reduced away from it, so the two differ by direction as well as by colour.
 */
export function paintBookProfileFlow(
  ctx: Ctx2d,
  bars: readonly BookProfileFlowBar[],
  column: { x: number; width: number },
  area: Pick<BookProfileViewport["area"], "top" | "height">,
  settings: Pick<BookProfileSettings, "position">,
  originX = 0,
  originY = 0,
): void {
  const centre = column.x + column.width / 2 - originX;
  const addedGoesRight = settings.position !== "toolbar";
  for (const kind of ["added", "reduced"] as const) {
    const right = (kind === "added") === addedGoesRight;
    let any = false;
    ctx.beginPath();
    for (const bar of bars) {
      if (bar[kind] <= 0) continue;
      const length = Math.max(1, kind === "added" ? bar.addedLength : bar.reducedLength);
      ctx.rect(right ? centre : centre - length, bar.y - originY, length, drawnHeight(bar.height));
      any = true;
    }
    if (!any) continue;
    ctx.fillStyle = kind === "added" ? uiColor.info : uiColor.warn;
    ctx.fill();
  }
  ctx.fillStyle = uiColor.textMuted;
  ctx.fillRect(centre - 0.5, area.top - originY, 1, area.height);
}

/**
 * Keeps the grouped buckets and a raster of the strip. Grouping runs only for a new snapshot,
 * step or unit; layout and painting run only when the price mapping, plot size or settings
 * change. Every other frame copies the raster (one drawImage). Without a scratch canvas
 * (headless tests) the cached bars are painted straight onto the target.
 */
export class BookProfileRenderer {
  private snapshot: BookProfileSnapshot | null = null;
  private snapshotRevision = 0;
  private settings: BookProfileSettings = normalizeBookProfileSettings(undefined);
  private bucketsKey = "";
  private buckets: BookProfileBuckets = { bids: [], asks: [] };
  private rasterKey = "";
  private flowBuckets: BookProfileFlowBucket[] = [];
  private bars: BookProfileBar[] = [];
  private labels: BookProfileLabel[] = [];
  private hasWalls = false;
  private flowBars: BookProfileFlowBar[] = [];
  private flowColumn: { x: number; width: number } | null = null;
  private raster: CanvasTarget | null = null;
  private rasterSize = { width: 0, height: 0 };
  private rasterFailed = false;

  setSnapshot(snapshot: BookProfileSnapshot | null): void {
    this.snapshot = snapshot;
    this.snapshotRevision++;
  }

  setSettings(partial: Partial<BookProfileSettings>): void {
    this.settings = normalizeBookProfileSettings(partial);
  }

  getSettings(): BookProfileSettings {
    return { ...this.settings };
  }

  isActive(): boolean {
    return this.settings.enabled && this.snapshot !== null;
  }

  /** Changes whenever what is drawn could change apart from the price mapping. */
  cacheKey(): string {
    const s = this.settings;
    return `${this.snapshotRevision}|${s.enabled ? 1 : 0}|${s.position}|${s.width}|${s.opacity}|${s.unit}|${s.cumulative ? 1 : 0}|${s.labelTopN}|${s.showFlow ? 1 : 0}|${s.highlightWalls ? 1 : 0}`;
  }

  /** Bars as last laid out; for tests and diagnostics. */
  lastBars(): readonly BookProfileBar[] {
    return this.bars;
  }

  /** Rows of the added/reduced column as last laid out; empty when the column is not drawn. */
  lastFlowBars(): readonly BookProfileFlowBar[] {
    return this.flowBars;
  }

  draw(ctx: Ctx2d, view: BookProfileView, step: number): boolean {
    const snapshot = this.snapshot;
    if (!this.settings.enabled || !snapshot || !(step > 0)) return false;
    const s = this.settings;
    const bucketsKey = `${this.snapshotRevision}|${step}|${s.unit}|${s.cumulative ? 1 : 0}|${s.showFlow ? 1 : 0}`;
    if (bucketsKey !== this.bucketsKey) {
      this.buckets = groupBookLevels(snapshot, step, s.unit, s.cumulative);
      this.flowBuckets = s.showFlow ? groupBookFlow(snapshot, step, s.unit) : [];
      this.bucketsKey = bucketsKey;
      this.rasterKey = "";
      incrementPerformanceCounter("chart.bookProfile.group");
    }
    const area = view.area;
    const v = view;
    const dpr = v.pixelRatio && v.pixelRatio > 0 ? v.pixelRatio : 1;
    const strip = bookProfileStrip(area, s);
    if (strip.width <= 0 || area.height <= 0) return false;
    const rasterKey = `${bucketsKey}|${v.priceTop}|${v.pricePerPx}|${v.isLogScale?.() ? 1 : 0}|${area.left},${area.top},${area.width},${area.height}|${dpr}|${s.position}|${s.width}|${s.labelTopN}|${s.highlightWalls ? s.opacity : ""}`;
    const rebuild = rasterKey !== this.rasterKey;
    if (rebuild) {
      this.bars = layoutBookProfileBars(this.buckets, step, view, s);
      this.hasWalls = this.bars.some((bar) => bar.wall);
      this.labels = layoutBookProfileLabels(this.bars, strip, area, s);
      const column = this.flowBuckets.length > 0 ? bookProfileFlowColumn(area, strip, s) : null;
      this.flowBars = column ? layoutBookProfileFlow(this.flowBuckets, step, view, column.width) : [];
      this.flowColumn = this.flowBars.length > 0 ? column : null;
      this.rasterKey = rasterKey;
      incrementPerformanceCounter("chart.bookProfile.layout");
    }
    if (this.bars.length === 0 && this.flowBars.length === 0) return false;

    const region = this.region(strip);
    const raster = rebuild ? this.paintRaster(ctx, strip, region, area, dpr) : this.raster;
    ctx.save();
    // With walls the raster already holds the opacity, because the walls themselves stay opaque.
    ctx.globalAlpha = this.hasWalls && raster && !this.rasterFailed ? 1 : s.opacity;
    if (raster && !this.rasterFailed) {
      ctx.drawImage(raster as CanvasImageSource, 0, 0, this.rasterSize.width, this.rasterSize.height, region.x, area.top, region.width, area.height);
      incrementPerformanceCounter("chart.bookProfile.blit");
    } else {
      ctx.beginPath();
      ctx.rect(region.x, area.top, region.width, area.height);
      ctx.clip();
      this.paintLayers(ctx, strip, area, 0, 0);
      if (this.hasWalls) {
        ctx.globalAlpha = 1;
        paintBookProfileWalls(ctx, this.bars, this.labels, strip, s);
      }
      incrementPerformanceCounter("chart.bookProfile.direct");
    }
    ctx.restore();
    return true;
  }

  /** The strip, widened by the added/reduced column when that is drawn. */
  private region(strip: { x: number; width: number }): { x: number; width: number } {
    const column = this.flowColumn;
    if (!column) return strip;
    const x = Math.min(strip.x, column.x);
    return { x, width: Math.max(strip.x + strip.width, column.x + column.width) - x };
  }

  /** Everything that is drawn at the profile's opacity. */
  private paintLayers(ctx: Ctx2d, strip: { x: number; width: number }, area: BookProfileViewport["area"], originX: number, originY: number): void {
    const column = this.flowColumn;
    if (!column) {
      paintBookProfileBars(ctx, this.bars, this.labels, strip, this.settings, originX, originY);
      return;
    }
    paintBookProfileFlow(ctx, this.flowBars, column, area, this.settings, originX, originY);
    // A label wider than a narrow strip must not run into the column.
    ctx.save();
    ctx.beginPath();
    ctx.rect(strip.x - originX, area.top - originY, strip.width, area.height);
    ctx.clip();
    paintBookProfileBars(ctx, this.bars, this.labels, strip, this.settings, originX, originY);
    ctx.restore();
  }

  private paintRaster(
    target: Ctx2d,
    strip: { x: number; width: number },
    region: { x: number; width: number },
    area: BookProfileViewport["area"],
    dpr: number,
  ): CanvasTarget | null {
    if (this.rasterFailed) return null;
    const width = Math.max(1, Math.round(region.width * dpr));
    const height = Math.max(1, Math.round(area.height * dpr));
    if (!this.raster) {
      this.raster = createScratchCanvas(width, height, getCanvasOwnerDocument(target.canvas as CanvasTarget));
      if (!this.raster) {
        this.rasterFailed = true;
        return null;
      }
    }
    if (this.raster.width !== width) this.raster.width = width;
    if (this.raster.height !== height) this.raster.height = height;
    const ctx = getScratch2dContext(this.raster) as Ctx2d | null;
    if (!ctx) {
      this.rasterFailed = true;
      return null;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.paintLayers(ctx, strip, area, region.x, area.top);
    if (this.hasWalls) {
      // Bring what is painted so far down to the profile's opacity, then add the opaque walls.
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = "destination-in";
      ctx.globalAlpha = this.settings.opacity;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
      paintBookProfileWalls(ctx, this.bars, this.labels, strip, this.settings, region.x, area.top);
    }
    this.rasterSize = { width, height };
    incrementPerformanceCounter("chart.bookProfile.paint");
    return this.raster;
  }

  dispose(): void {
    if (this.raster) {
      this.raster.width = 1;
      this.raster.height = 1;
    }
    this.raster = null;
    this.snapshot = null;
    this.bars = [];
    this.labels = [];
    this.hasWalls = false;
    this.flowBuckets = [];
    this.flowBars = [];
    this.flowColumn = null;
  }
}
