// Panels of the smaller worker engine and the page's bridges to them in one Node process: ports
// that deliver at once, and a worker frame that runs when a test asks for it.
import { readFileSync } from "node:fs";
import { configureChartLocale } from "../../dist/core/chartLocale.js";
import { ChartWorkerHostPool } from "../../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../../dist/features/chart/worker/workerRuntimeAdapter.js";
import { FakeOffscreenCanvas } from "./engineWorkerLoopback.mjs";

// Real 15m BTCUSDT footprint bars of the /history endpoint.
const { market, priceStep, bars15m } = JSON.parse(
  readFileSync(new URL("../fixtures/issue473-btc-real-bars.json", import.meta.url), "utf8"),
);
export const MARKET = market;
export const LAST = bars15m[bars15m.length - 1];
export const HISTORY = {
  timeframe: "15m",
  bars: bars15m.map((bar) => ({
    time: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c, volume: bar.v, delta: bar.d, count: bar.n,
    cells: bar.cells.map((cell) => [cell.priceBin, cell.buyVol, cell.sellVol]),
  })),
  hasMore: false,
  chunkIndex: 0,
};

/** Two ends of one channel. A listener that throws fails the test, as it would fail the worker. */
export function portPair() {
  const make = () => {
    const listeners = new Set();
    return {
      sent: [],
      peer: null,
      postMessage(message) {
        this.sent.push(message);
        this.peer.deliver(message);
      },
      deliver(data) { for (const listener of [...listeners]) listener({ data, ports: [] }); },
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    };
  };
  const [a, b] = [make(), make()];
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/** One worker with its frame clock; `panel()` adds a chart to it. */
export function createWorkerPanels(t) {
  configureChartLocale({ locale: () => "en-US", timeZone: () => "UTC", translate: (key) => key, onLocaleChange: () => () => {} });
  let frame = null;
  let now = 0;
  const pool = new ChartWorkerHostPool({
    requestAnimationFrame: (callback) => { frame = callback; return 1; },
    cancelAnimationFrame: () => { frame = null; },
    now: () => now,
  });
  t.after(() => pool.disposeAll());
  return {
    pool,
    frameWaits: () => frame !== null,
    runFrame() {
      const run = frame;
      frame = null;
      now += 16;
      run?.(now);
      return run !== null;
    },
    async panel(panelId) {
      const [hostMain, workerMain] = portPair();
      const [ingress, workerIngress] = portPair();
      const [history, workerHistory] = portPair();
      const runtime = pool.createPanel({
        panelId, marketId: MARKET, timeframe: "15m", intervalMs: 900_000, priceStep, backendPreference: "canvas2d",
        createScratchCanvas: () => new FakeOffscreenCanvas(1, 1),
      });
      runtime.attachPorts({ mainPort: workerMain, ingressPort: workerIngress, historyPort: workerHistory });
      const errors = [];
      const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET, onError: (error) => errors.push(error) });
      t.after(() => bridge.dispose());
      bridge.attachPorts({ mainPort: hostMain });
      const offscreenCanvases = {
        "gpu-scene": new FakeOffscreenCanvas(800, 600),
        annotation: new FakeOffscreenCanvas(800, 600),
        interaction: new FakeOffscreenCanvas(800, 600),
      };
      bridge.sendInit([], { width: 800, height: 600, dpr: 1 }, { backendPreference: "canvas2d", offscreenCanvases });
      await runtime.waitUntilReady();
      let seq = 0;
      const send = (port, channel) => (kind, payload, fields = {}) => port.postMessage({
        channel, kind, panelId, marketId: MARKET, generation: bridge.currentGeneration, seq: ++seq, revision: seq, payload, ...fields,
      });
      return {
        runtime, bridge, errors, hostMain, ingress, history,
        sendIngress: send(ingress, "ingress"),
        sendHistory: send(history, "history"),
        stats: () => runtime.getDiagnostics().endpointStats,
      };
    },
  };
}
