// #744: the opening candle prefetch must not keep its bars once the load has them.
import test from "node:test";
import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const { chartDataSource, configureChartDataSource } = await import("../dist/features/chart/chartDataSource.js");
const { InitialCandlePrefetch } = await import("../dist/features/chart/pipeline/initialCandlePrefetch.js");

setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc");
const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL = 900_000;

// Test files share one process: put back whatever source another file configured.
function useSource(t, source) {
  let previous = null;
  try { previous = chartDataSource(); } catch { /* not configured yet */ }
  configureChartDataSource(source);
  t.after(() => { if (previous !== null) configureChartDataSource(previous); });
}

/** Start a prefetch whose response is only reachable through it, plus a weak handle on that response. */
function start(t) {
  const state = { calls: 0, signal: null, bars: null };
  useSource(t, {
    initialHistoryBars: 10,
    fetchHistory: async (query) => {
      state.calls++;
      state.signal = query.signal;
      query.onMeta?.({ source: "test" });
      const bars = [{ startTime: 0, cells: new Map() }];
      state.bars = new WeakRef(bars);
      return bars;
    },
  });
  const prefetch = InitialCandlePrefetch.start(MARKET, INTERVAL, 10, 100 * INTERVAL);
  assert.ok(prefetch);
  return { prefetch, state };
}

async function collected(ref) {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
    if (ref.deref() === undefined) return true;
  }
  return false;
}

test("a taken prefetch hands over the bars and metadata once and does not keep them", async (t) => {
  const { prefetch, state } = start(t);
  const metas = [];
  assert.equal((await prefetch.take(new AbortController().signal, (meta) => metas.push(meta))).length, 1);
  assert.deepEqual(metas, [{ source: "test" }]);
  assert.equal(state.calls, 1);
  await assert.rejects(prefetch.take(new AbortController().signal, () => {}), /already taken or released/);
  assert.equal(await collected(state.bars), true);
  assert.equal(prefetch.aborted, false);
});

test("an unused prefetch drops its bars when it is released", async (t) => {
  const { prefetch, state } = start(t);
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  assert.ok(state.bars.deref(), "kept until the load had its chance to take it");
  prefetch.abort();
  assert.equal(state.signal.aborted, true);
  assert.equal(await collected(state.bars), true);
});

test("aborting the load still cancels a running prefetch", async (t) => {
  let signal;
  useSource(t, {
    initialHistoryBars: 10,
    fetchHistory: (query) => new Promise((_, reject) => {
      signal = query.signal;
      signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")));
    }),
  });
  const prefetch = InitialCandlePrefetch.start(MARKET, INTERVAL, 10, 100 * INTERVAL);
  const load = new AbortController();
  const taken = prefetch.take(load.signal, () => {});
  load.abort();
  await assert.rejects(taken, { name: "AbortError" });
  assert.equal(signal.aborted, true);
});
