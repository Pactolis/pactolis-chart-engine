/** One order book level: `[price, size]`. */
export type BookProfileLevel = readonly [price: number, size: number];

/**
 * Orders added and reduced at one price since the host started counting: `[price, added, reduced]`,
 * both in `BookProfileSnapshot.unit` and 0 or positive. A reduction can be a cancel or a fill.
 */
export type BookProfileFlowLevel = readonly [price: number, added: number, reduced: number];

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
  /** Unit of the sizes in `bids`, `asks` and `flow`. */
  unit: BookProfileUnit;
  /**
   * Added and reduced amounts per price for the `showFlow` column. The engine draws them as given
   * and never derives them from two snapshots: that needs each venue's own book, which only the
   * host has.
   */
  flow?: { bids: readonly BookProfileFlowLevel[]; asks: readonly BookProfileFlowLevel[] };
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
  /** Adds a narrow column of added and reduced amounts at the strip's inner edge (needs `flow`). */
  showFlow: boolean;
  /** Highlights and labels buckets far larger than the median visible bucket of their side. */
  highlightWalls: boolean;
}

export const DEFAULT_BOOK_PROFILE_SETTINGS: Readonly<BookProfileSettings> = Object.freeze({
  enabled: false,
  position: "price-axis",
  width: 120,
  opacity: 0.6,
  unit: "usd",
  cumulative: false,
  labelTopN: 3,
  showFlow: false,
  highlightWalls: false,
});
