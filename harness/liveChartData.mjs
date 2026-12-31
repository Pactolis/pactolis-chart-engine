// The data of a busy live chart, for the GPU matrix (#643) and the engine worker benchmark (#848).
// Plain JavaScript: Node serves it to one and the page builds it for the other.
export const LIVE_CHART_BARS = 1000;
export const LIVE_CHART_STEP = 25;

const HOUR = 3600000;
/** The engine's trade size buckets, `SIZE_BUCKET_COUNT_V1`; a unit test keeps the two equal. */
export const SIZE_BUCKETS = 10;

/**
 * Hourly footprint bars with every price level filled, and an order book for each. They end at the
 * current hour, so that a trade made now updates the last one.
 */
export function buildLiveChartData() {
  let seed = 7;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const first = Math.floor(Date.now() / HOUR) * HOUR - (LIVE_CHART_BARS - 1) * HOUR;
  const bars = [], books = [];
  let price = 60000;
  for (let i = 0; i < LIVE_CHART_BARS; i++) {
    const t = first + i * HOUR, o = price, c = Math.round(o + (rand() - 0.5) * 500);
    const h = Math.max(o, c) + 100 + Math.round(rand() * 200), l = Math.min(o, c) - 100 - Math.round(rand() * 200);
    const cells = [];
    let v = 0, d = 0;
    for (let row = Math.floor(l / LIVE_CHART_STEP) * LIVE_CHART_STEP; row <= h; row += LIVE_CHART_STEP) {
      const buy = Number((rand() * 40).toFixed(3)), sell = Number((rand() * 40).toFixed(3));
      cells.push([row, buy, sell, 0, 0, 20, 10, 10]);
      v += buy + sell;
      d += buy - sell;
    }
    bars.push({ t, o, h, l, c, v, d, n: cells.length * 20, cells,
      dbs: Array.from({ length: SIZE_BUCKETS }, () => d / SIZE_BUCKETS), completeness: "complete", updatedAt: Date.now() });
    const middle = Math.round(o / LIVE_CHART_STEP) * LIVE_CHART_STEP;
    books.push({ t, cells: Array.from({ length: 120 }, (_, k) => {
      const level = middle + (k - 60) * LIVE_CHART_STEP, usd = Math.round((12 + rand() * 150) * level);
      return k < 60 ? [level, usd, 0] : [level, 0, usd];
    }) });
    price = c + (60000 - c) * 0.01;
  }
  return { bars, books };
}
