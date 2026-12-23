// Loads tick, volume and range bar history page by page (CE #533).
//
// The backend serves at most 3 UTC days and 5000 bars per request, and a full BTC
// day of tick:1000 bars is about 20 MB of JSON. So the first load asks only for a
// short window and widens it until the visible bars plus a margin are on the chart;
// older bars come as the user scrolls. A 404 TRADE_BARS_DISABLED or 403 answer stops
// loading for good ("unsupported"), a 429 waits for Retry-After and backs off.
import type { TradeBarGap } from "../model/footprint.js";
import type { FootprintBar } from "../types.js";
import {
  TRADE_BARS_MAX_DAYS,
  classifyTradeBarsAnswer,
  tradeBarFromWire,
  type TradeBarWire,
  type TradeBarsHttpResult,
  type TradeBarsPage,
  type TradeBarsQuery,
} from "./tradeBarContract.js";
import { DAY_MS, utcDayStart } from "./tradeBarBuilder.js";

/** First window the initial load asks for. */
export const TRADE_BAR_INITIAL_WINDOW_MS = 60 * 60_000;
/** Shortest window any request asks for. */
export const TRADE_BAR_MIN_WINDOW_MS = 5 * 60_000;
/** Longest wait between 429 retries. */
export const TRADE_BAR_MAX_BACKOFF_MS = 60_000;
/** 429 answers in a row before a load gives up until the next load is asked for. */
export const TRADE_BAR_MAX_RATE_LIMIT_RETRIES = 6;
/** 5xx/transport failures in a row before a load gives up. */
export const TRADE_BAR_MAX_ERROR_RETRIES = 2;
/** Empty time a load walks back through before it decides there is no older history. */
export const TRADE_BAR_EMPTY_LOOKBACK_MS = TRADE_BARS_MAX_DAYS * DAY_MS;

/** Bars on screen plus this share, and at least `TRADE_BAR_MIN_MARGIN_BARS` more, make one load's target. */
export const TRADE_BAR_MARGIN_RATIO = 0.5;
export const TRADE_BAR_MIN_MARGIN_BARS = 50;

/** Waits before each try to load trades the live stream lost; a gap still open after the last one stays reported. */
export const TRADE_BAR_REPAIR_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 30_000, 60_000, 60_000];
/** Pages one repair may load before the whole series is loaded again instead. */
export const TRADE_BAR_REPAIR_MAX_PAGES = 3;

export function tradeBarLoadTarget(visibleBars: number): number {
  const visible = Number.isFinite(visibleBars) && visibleBars > 0 ? Math.ceil(visibleBars) : 100;
  return visible + Math.max(TRADE_BAR_MIN_MARGIN_BARS, Math.ceil(visible * TRADE_BAR_MARGIN_RATIO));
}

/** The earliest `from` one request may use with this `to`: 3 UTC days at most. */
export function earliestTradeBarFrom(to: number): number {
  return utcDayStart(to - 1) - (TRADE_BARS_MAX_DAYS - 1) * DAY_MS;
}

/**
 * The window ending at `to` that should hold about `wantedBars`, given bars per ms
 * seen so far (null when nothing is known yet).
 */
export function planTradeBarWindow(to: number, wantedBars: number, barsPerMs: number | null, fallbackMs: number): { from: number; to: number } {
  let span = barsPerMs !== null && barsPerMs > 0 ? Math.ceil((wantedBars / barsPerMs) * 1.25) : fallbackMs;
  if (!Number.isFinite(span) || span < TRADE_BAR_MIN_WINDOW_MS) span = Math.max(TRADE_BAR_MIN_WINDOW_MS, Number.isFinite(span) ? span : fallbackMs);
  const from = Math.max(earliestTradeBarFrom(to), to - span);
  return { from, to };
}

export type TradeBarHistoryState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "ready"; exhausted: boolean; degraded: boolean }
  | { state: "unsupported"; code: string; message: string }
  | { state: "rate-limited"; retryAt: number; message: string }
  | { state: "error"; code: string; message: string };

export interface TradeBarHistoryDeps {
  fetch(query: TradeBarsQuery): Promise<TradeBarsHttpResult>;
  now(): number;
  /** Waits `ms`; rejects or resolves early when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface TradeBarHistoryOptions {
  market: string;
  barType: string;
  priceStep: number;
  /** Bars of one page, oldest first. `latest` replaces what the chart holds; `older` goes in front. */
  onPage(bars: FootprintBar[], placement: "latest" | "older", page: TradeBarsPage): void;
  onState(state: TradeBarHistoryState): void;
}

export class TradeBarHistoryLoader {
  private readonly controller = new AbortController();
  private running: Promise<void> | null = null;
  private exhausted = false;
  private unsupported = false;
  private degraded = false;
  private oldestTo: number | null = null;
  private densityBars = 0;
  private densitySpanMs = 0;
  private stateValue: TradeBarHistoryState = { state: "idle" };

  constructor(private readonly deps: TradeBarHistoryDeps, private readonly options: TradeBarHistoryOptions) {}

  get state(): TradeBarHistoryState { return this.stateValue; }
  get isLoading(): boolean { return this.running !== null; }
  get isExhausted(): boolean { return this.exhausted; }

  /** First load: the newest bars, about `targetBars` of them. */
  loadLatest(targetBars: number): Promise<void> {
    if (this.running || this.unsupported) return this.running ?? Promise.resolve();
    const to = this.deps.now();
    return this.track(this.walkBack(to, targetBars, "latest"));
  }

  /** Bars before `oldestOpenTime`, about `targetBars` of them. No-op while a load runs or once history ran out. */
  loadOlder(oldestOpenTime: number, targetBars: number): Promise<void> {
    if (this.running || this.unsupported || this.exhausted) return this.running ?? Promise.resolve();
    const to = this.oldestTo !== null ? Math.min(this.oldestTo, oldestOpenTime) : oldestOpenTime;
    return this.track(this.walkBack(to, targetBars, "older"));
  }

  /**
   * Every bar that opened at or after `from`, oldest first, in the wire shape. Null when the
   * request failed for good, `"too-long"` when the range needs more than
   * `TRADE_BAR_REPAIR_MAX_PAGES` pages. Bars go to the caller, not through `onPage`.
   */
  async loadSince(from: number): Promise<TradeBarWire[] | "too-long" | null> {
    let to = this.deps.now();
    let bars: TradeBarWire[] = [];
    for (let pages = 0; pages < TRADE_BAR_REPAIR_MAX_PAGES; pages++) {
      const windowFrom = Math.max(from, earliestTradeBarFrom(to));
      if (windowFrom >= to) return bars;
      const page = await this.fetchPage(windowFrom, to);
      if (page === null || this.controller.signal.aborted) return null;
      bars = page.bars.concat(bars);
      if (page.truncated && page.nextTo !== null && page.nextTo < to) to = page.nextTo;
      else if (windowFrom > from) to = windowFrom;
      else return bars;
    }
    return "too-long";
  }

  cancel(): void {
    this.controller.abort();
  }

  private track(work: Promise<void>): Promise<void> {
    const running = work.finally(() => {
      if (this.running === running) this.running = null;
    });
    this.running = running;
    return running;
  }

  private setState(state: TradeBarHistoryState): void {
    this.stateValue = state;
    if (!this.controller.signal.aborted) this.options.onState(state);
  }

  private density(): number | null {
    return this.densityBars > 0 && this.densitySpanMs > 0 ? this.densityBars / this.densitySpanMs : null;
  }

  private async walkBack(startTo: number, targetBars: number, firstPlacement: "latest" | "older"): Promise<void> {
    const signal = this.controller.signal;
    let placement = firstPlacement;
    let to = startTo;
    let loaded = 0;
    let emptySpanMs = 0;
    let truncatedFrom: number | null = null;
    this.setState({ state: "loading" });
    while (!signal.aborted && loaded < targetBars) {
      const window: { from: number; to: number } = truncatedFrom !== null
        ? { from: Math.max(truncatedFrom, earliestTradeBarFrom(to)), to }
        : planTradeBarWindow(to, targetBars - loaded, this.density(), emptySpanMs > 0 ? Math.max(TRADE_BAR_INITIAL_WINDOW_MS, emptySpanMs * 2) : TRADE_BAR_INITIAL_WINDOW_MS);
      if (window.from >= window.to) break;
      const page = await this.fetchPage(window.from, window.to);
      if (page === null || signal.aborted) return;
      const bars = page.bars.map((wire) => tradeBarFromWire(wire, this.options.priceStep));
      if (page.degraded) this.degraded = true;
      if (bars.length > 0 || placement === "latest") {
        this.options.onPage(bars, placement, page);
        placement = "older";
      }
      loaded += bars.length;
      if (page.truncated && page.nextTo !== null && page.nextTo < to) {
        this.densityBars += bars.length;
        this.densitySpanMs += to - page.nextTo;
        truncatedFrom = window.from;
        to = page.nextTo;
      } else {
        if (bars.length > 0) {
          this.densityBars += bars.length;
          this.densitySpanMs += window.to - window.from;
          emptySpanMs = 0;
        } else {
          emptySpanMs += window.to - window.from;
        }
        truncatedFrom = null;
        to = window.from;
      }
      this.oldestTo = to;
      if (emptySpanMs >= TRADE_BAR_EMPTY_LOOKBACK_MS) {
        this.exhausted = true;
        break;
      }
    }
    if (!signal.aborted) this.setState({ state: "ready", exhausted: this.exhausted, degraded: this.degraded });
  }

  /** One request with 429 backoff and a short retry for transport/5xx failures. Null when the load stops. */
  private async fetchPage(from: number, to: number): Promise<TradeBarsPage | null> {
    const signal = this.controller.signal;
    let rateLimited = 0;
    let failures = 0;
    for (;;) {
      let result: TradeBarsHttpResult;
      try {
        result = await this.deps.fetch({
          market: this.options.market,
          barType: this.options.barType,
          from,
          to,
          priceStep: this.options.priceStep,
          signal,
        });
      } catch (error) {
        if (signal.aborted) return null;
        result = { status: 0, body: { ok: false, error: { code: "TRANSPORT", message: error instanceof Error ? error.message : String(error) } } };
      }
      if (signal.aborted) return null;
      const answer = classifyTradeBarsAnswer(result);
      if (answer.kind === "page") return answer.page;
      if (answer.kind === "unsupported") {
        this.unsupported = true;
        this.setState({ state: "unsupported", code: answer.code, message: answer.message });
        return null;
      }
      if (answer.kind === "rate-limited") {
        rateLimited++;
        if (rateLimited > TRADE_BAR_MAX_RATE_LIMIT_RETRIES) {
          this.setState({ state: "error", code: "RATE_LIMITED", message: answer.message });
          return null;
        }
        const wait = Math.min(TRADE_BAR_MAX_BACKOFF_MS, answer.retryAfterMs * 2 ** (rateLimited - 1));
        this.setState({ state: "rate-limited", retryAt: this.deps.now() + wait, message: answer.message });
        await this.wait(wait);
        if (signal.aborted) return null;
        this.setState({ state: "loading" });
        continue;
      }
      failures++;
      if (!answer.retryable || failures > TRADE_BAR_MAX_ERROR_RETRIES) {
        this.setState({ state: "error", code: answer.code, message: answer.message });
        return null;
      }
      await this.wait(1000 * 2 ** (failures - 1));
      if (signal.aborted) return null;
    }
  }

  private async wait(ms: number): Promise<void> {
    try {
      await this.deps.sleep(ms, this.controller.signal);
    } catch {
      // An aborted wait ends the load; the caller checks the signal.
    }
  }
}

export interface TradeBarGapRepairOptions {
  market: string;
  barType: string;
  priceStep: number;
  /** The gap still open, or null once a page covered it. Only `from` is read. */
  gap(): Pick<TradeBarGap, "from"> | null;
  /** Puts the bars on the series as a `repair` page. */
  apply(bars: TradeBarWire[]): void;
  /** Loads the newest bars from scratch: the gap is too long, or the series never had history. */
  reload(): Promise<void>;
  /** Called when every try left the gap open. */
  onGaveUp?(): void;
}

/**
 * Loads the bars a trade-bar chart got wrong because live trades never arrived (CE #731): a
 * lost connection, a paused chart or a full queue. Gaps that open while it runs are part of
 * the same run, so repeated disconnects do not multiply requests.
 */
export class TradeBarGapRepair {
  private readonly controller = new AbortController();
  private readonly loader: TradeBarHistoryLoader;
  private running = false;
  private unsupported = false;

  constructor(private readonly deps: TradeBarHistoryDeps, private readonly options: TradeBarGapRepairOptions) {
    this.loader = new TradeBarHistoryLoader(deps, {
      market: options.market,
      barType: options.barType,
      priceStep: options.priceStep,
      onPage: () => undefined,
      onState: (state) => { if (state.state === "unsupported") this.unsupported = true; },
    });
  }

  /** Starts closing the open gap; does nothing while a run is going. */
  start(): void {
    if (this.running || this.unsupported || this.controller.signal.aborted) return;
    this.running = true;
    void this.run().finally(() => { this.running = false; });
  }

  cancel(): void {
    this.controller.abort();
    this.loader.cancel();
  }

  private async run(): Promise<void> {
    const signal = this.controller.signal;
    for (const delay of TRADE_BAR_REPAIR_DELAYS_MS) {
      await this.deps.sleep(delay, signal).catch(() => undefined);
      const gap = signal.aborted ? null : this.options.gap();
      if (gap === null) return;
      const bars = gap.from === null ? "too-long" : await this.loader.loadSince(gap.from);
      if (signal.aborted) return;
      if (bars === "too-long") await this.options.reload();
      else if (bars !== null && bars.length > 0) this.options.apply(bars);
      if (this.unsupported) break;
      if (signal.aborted || this.options.gap() === null) return;
    }
    if (!signal.aborted) this.options.onGaveUp?.();
  }
}
