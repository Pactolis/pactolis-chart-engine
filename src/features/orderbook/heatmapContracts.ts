// Orderbook heatmap request and response shapes read by the heatmap overlay.
// The app's orderbook contracts re-export them.

export type OrderbookResolution = "auto" | "1m" | "5m" | "15m" | "30m" | "1h" | "2h" | "4h" | "1d";

/** Which book the chart heatmap reads: single venue, every book summed, or explicit custom sources. */
export type OrderbookHeatmapSource = "single" | "aggregated" | "custom";

export type OrderbookHeatmapBucketStep = number;

export interface OrderbookHeatmapRequest {
  source: OrderbookHeatmapSource;
  sources?: readonly string[];
  resolution: Exclude<OrderbookResolution, "auto">;
  from: number;
  to: number;
  bucketStep: OrderbookHeatmapBucketStep;
  /** Exactly one threshold, or neither with a price window of at most 64 buckets. */
  minUsd?: number;
  minBtc?: number;
  priceFrom?: number;
  priceTo?: number;
}

/** `[bucket start price, bid USD, ask USD]`. */
export type OrderbookHeatmapCell = [number, number, number];

export interface OrderbookHeatmapBar {
  t: number;
  cells: OrderbookHeatmapCell[];
}

export interface OrderbookHeatmapResponse {
  schemaVersion: number;
  generatedAt: number;
  base: string;
  source: OrderbookHeatmapSource;
  resolution: Exclude<OrderbookResolution, "auto">;
  bucketStep: number;
  from: number;
  to: number;
  bars: OrderbookHeatmapBar[];
  requestedSources?: readonly string[];
  observedSources?: readonly string[];
  missingSources?: readonly string[];
}

/** `[sourceIndex, bidUsd, askUsd]` contribution into `CanonicalHeatmapTailBar.sources`. */
export type CanonicalHeatmapTailSourceEntry = readonly [number, number, number];

/** `[bucketStartPrice, contributions]` at canonical `$25` resolution. */
export type CanonicalHeatmapTailCell = readonly [number, readonly CanonicalHeatmapTailSourceEntry[]];

/**
 * Canonical per-source `$25`-bucket tail snapshot bar projected on the client.
 * BE WS delta frames (`{ t, closed, sources, upserts, deletes }`) are merged into
 * snapshot `CanonicalHeatmapTailBar` objects in the frontend WS transport layer
 * before being passed to the chart engine.
 */
export interface CanonicalHeatmapTailBar {
  t: number;
  closed?: boolean;
  sources: readonly string[];
  cells: readonly CanonicalHeatmapTailCell[];
}

/** Live-tail invalidation or push event payload from an external transport (e.g. WebSocket). */
export interface LiveHeatmapTailEvent {
  market?: string;
  timestamp?: number;
  bars?: OrderbookHeatmapBar[];
  canonicalBars?: CanonicalHeatmapTailBar[];
}

/** Subscription parameters describing which market and server-side tail filter to stream. */
export interface LiveHeatmapTailRequest {
  market: string;
  panelId?: string;
  base?: string;
  source?: "single" | "aggregated" | "canonical";
  minQuantityUsd?: number;
  priceStepPct?: number;
  bucketStep?: OrderbookHeatmapBucketStep;
}

/** Stored bar resolution provenance reported for rebucket transparency. */
export type OrderbookHeatmapStoredResolutionKind =
  | "empty"
  | "raw-lossless"
  | "canonical-25"
  | "stored-bucketed"
  | "mixed";

/** Breakdown of retained bars, stored bucket resolution, and raw-copy RAM budget usage. */
export interface OrderbookHeatmapStoredResolutionProvenance {
  readonly kind: OrderbookHeatmapStoredResolutionKind;
  readonly losslessRebucket: boolean;
  readonly hasNonRawBars: boolean;
  readonly storedBucketStep: number | null;
  readonly totalBars: number;
  readonly rawLiveBars: number;
  readonly canonicalTailBars: number;
  readonly workerChunkBars: number;
  readonly restChunkBars: number;
  readonly nonRawBars: number;
  readonly rawLiveCells: number;
  readonly barsCells: number;
  readonly totalLiveBudgetCells: number;
  readonly maxLiveTailCells: number;
  readonly rawEstimatedBytes: number;
}

/** Read-only runtime status for one chart panel's orderbook heatmap overlay. */
export interface OrderbookHeatmapRuntimeStatus {
  readonly state: "idle" | "loading" | "ready" | "error";
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly requestedSources: readonly string[];
  readonly observedSources: readonly string[];
  readonly missingSources: readonly string[];
  readonly hasBars: boolean;
  readonly sourceKind?: "history" | "browser";
  readonly sourceLabel?: string;
  readonly storedResolution?: OrderbookHeatmapStoredResolutionProvenance;
  /** True when hard CPU budget limits caused LOD compaction, per-bar cell trimming, or chunk eviction. */
  readonly coverageDegraded?: boolean;
  /** True while stride LOD bar compaction is active on retained bars or pending refetch. */
  readonly lodActive?: boolean;
  /** True when excess cells per bar were trimmed under the `top-usd-per-bar` retention policy. */
  readonly cellsTrimmed?: boolean;
}

export type OrderbookHeatmapFetch = (
  request: OrderbookHeatmapRequest,
  signal?: AbortSignal,
) => Promise<OrderbookHeatmapResponse>;

/** Tells the chart whether the host provides stored heatmap history for `market`. */
export type OrderbookHeatmapHistoryPredicate = (market: string) => boolean;

/** App-computed event marker drawn on top of the orderbook heatmap overlay (draw-only). */
export interface HeatmapEventMarker {
  id: string;
  kind: "ghost" | "refill";
  side: "bid" | "ask";
  price: number;
  fromMs: number;
  toMs: number;
}
