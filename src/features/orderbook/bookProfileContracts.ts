/** One order book level: `[price, size]`. */
export type BookProfileLevel = readonly [price: number, size: number];

/** Unit of a level size: base asset quantity or quote (USD) notional. */
export type BookProfileUnit = "base" | "usd";

/**
 * Where the profile sits on the chart. `price-axis` puts it at the right edge of the plot,
 * next to the price axis; `toolbar` puts it at the left edge, next to the drawing toolbar.
 */
export type BookProfilePosition = "price-axis" | "toolbar";

/** A live order book snapshot, as the host already keeps it for its depth panels. */
export interface BookProfileSnapshot {
  bids: readonly BookProfileLevel[];
  asks: readonly BookProfileLevel[];
  /** Snapshot time in ms. */
  ts: number;
  /** Unit of the sizes in `bids` and `asks`. */
  unit: BookProfileUnit;
}

/** Display settings. The profile is off unless `enabled` is true. */
export interface BookProfileSettings {
  enabled: boolean;
  position: BookProfilePosition;
  /** Width of the profile strip in CSS px. */
  width: number;
  /** 0..1. */
  opacity: number;
  /** Unit the bars and labels are shown in. */
  unit: BookProfileUnit;
  /** Bars show the running total from the best price outward instead of each bucket alone. */
  cumulative: boolean;
  /** Number of largest visible buckets that get a value label; 0 hides labels. */
  labelTopN: number;
}

export const DEFAULT_BOOK_PROFILE_SETTINGS: Readonly<BookProfileSettings> = Object.freeze({
  enabled: false,
  position: "price-axis",
  width: 120,
  opacity: 0.6,
  unit: "usd",
  cumulative: false,
  labelTopN: 3,
});
