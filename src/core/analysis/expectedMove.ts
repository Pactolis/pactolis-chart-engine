import { DAY_MS } from "../time.js";

export const EXPECTED_MOVE_STALE_MS = 3 * 3_600_000;

export type ExpectedMoveHorizon = "1d" | "1w" | "1m";

export const EXPECTED_MOVE_HORIZON_DAYS: Record<ExpectedMoveHorizon, number> = {
  "1d": 1,
  "1w": 7,
  "1m": 30,
};

const KNOWN_QUOTE_ASSETS = [
  "FDUSD", "USDTM", "USDCM", "USDT", "USDC", "BUSD", "TUSD", "USDP", "DAI", "USD",
  "BTC", "ETH", "BNB", "EUR", "TRY", "GBP", "BRL", "JPY",
] as const;

const XBT_SINGLE_SYMBOL = /^XBT(USDTM|USDCM|USDT|USDC|USD)?$/;

function normalizeBaseAssetAlias(base: string): string {
  return base === "XBT" ? "BTC" : base;
}

export interface OptionsVolTermPoint {
  expiry: string;
  expirationTime: number;
  atmIvPct: number | null;
  rr25Pct: number | null;
  fly25Pct: number | null;
  totalOiContracts: number;
}

export interface OptionsVolTermSnapshot {
  readonly base: "BTC" | "ETH";
  readonly points: readonly OptionsVolTermPoint[];
  readonly updatedAtMs: number;
}

export interface OptionsVolSurfaceInput {
  readonly termStructure: readonly OptionsVolTermPoint[];
  readonly timestamp: number;
}

export interface ExpectedMoveBaseResolution {
  readonly baseAsset: "BTC" | "ETH";
  readonly assetBadge: "BTC" | null;
  readonly isFallback: boolean;
}

export interface ExpectedMoveResult {
  readonly unavailable: boolean;
  readonly stale: boolean;
  readonly movePct: number | null;
  readonly ivHorizonPct: number | null;
  readonly horizonDays: number;
  readonly usedNearestExpiry: boolean;
  readonly nearestExpiryTimeMs: number | null;
  readonly frontExpiryTimeMs: number | null;
  readonly backExpiryTimeMs: number | null;
  readonly timestampMs: number | null;
  readonly interpolated: boolean;
  readonly usedExpiryTs: readonly number[];
  readonly usedExpiries: readonly string[];
  readonly usedDaysToExpiry: readonly number[];
}

export interface ExpectedMoveBand {
  readonly upper: number;
  readonly lower: number;
  readonly movePctScaled: number;
}

/** Base asset of a chart market from its whole symbol: `SOLVUSDT` is SOLV, not SOL. Null without a market. */
export function extractBaseAsset(market: string | null | undefined): string | null {
  if (!market) return null;
  const trimmed = market.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(":");
  const pair = (colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed).toUpperCase();
  const cleaned = pair
    .replace(/[-_](SPOT|SWAP|PERP.*|UMCBL|DMCBL|CMCBL|QUARTERLY|BIQUARTERLY|\d{2}[A-Z]{3}\d{2}|\d{6,8})$/, "")
    .replace(/[-_]?PERP.*$/, "");

  const parts = cleaned.split(/[-_/]/).filter(Boolean);
  if (parts.length >= 2) {
    // A dated contract (`BTCUSDT_261225`) still has its quote on the first part.
    return /^\d+$/.test(parts[1]) ? extractBaseAsset(parts[0]) : normalizeBaseAssetAlias(parts[0]);
  }

  if (XBT_SINGLE_SYMBOL.test(cleaned)) {
    return "BTC";
  }

  for (const quote of KNOWN_QUOTE_ASSETS) {
    if (cleaned.endsWith(quote) && cleaned.length > quote.length) {
      return normalizeBaseAssetAlias(cleaned.slice(0, -quote.length));
    }
  }
  return cleaned ? normalizeBaseAssetAlias(cleaned) : null;
}

/**
 * Resolves the options underlying used for the 1d Expected Move strip.
 * BTC and ETH symbols use their own base; all other symbols fall back to BTC
 * with an explicit `"BTC"` badge.
 */
export function resolveExpectedMoveBaseAsset(
  market: string | null | undefined,
): ExpectedMoveBaseResolution {
  const base = extractBaseAsset(market);
  if (base === "BTC") {
    return { baseAsset: "BTC", assetBadge: null, isFallback: false };
  }
  if (base === "ETH") {
    return { baseAsset: "ETH", assetBadge: null, isFallback: false };
  }
  return { baseAsset: "BTC", assetBadge: "BTC", isFallback: true };
}

/**
 * Strictly resolves `"BTC"` or `"ETH"` from a chart market identifier without
 * falling back unsupported altcoins to BTC.
 */
export function resolveStrictExpectedMoveBaseAsset(
  market: string | null | undefined,
): "BTC" | "ETH" | null {
  const base = extractBaseAsset(market);
  if (base === "BTC" || base === "ETH") {
    return base;
  }
  return null;
}

/** Resolves a horizon token (`"1d" | "1w" | "1m"`) or numeric day count to positive days. */
export function resolveExpectedMoveHorizonDays(horizon: ExpectedMoveHorizon | number): number {
  if (typeof horizon === "number") return horizon;
  return EXPECTED_MOVE_HORIZON_DAYS[horizon];
}

function emptyExpectedMove(
  horizonDays: number,
  stale: boolean,
  timestampMs: number | null,
): ExpectedMoveResult {
  return {
    unavailable: true,
    stale,
    movePct: null,
    ivHorizonPct: null,
    horizonDays,
    usedNearestExpiry: false,
    nearestExpiryTimeMs: null,
    frontExpiryTimeMs: null,
    backExpiryTimeMs: null,
    timestampMs,
    interpolated: false,
    usedExpiryTs: [],
    usedExpiries: [],
    usedDaysToExpiry: [],
  };
}

/**
 * Computes the `horizon` 1-sigma expected move (`ivHorizonPct * sqrt(horizonDays / 365)`)
 * via total-variance linear interpolation between bracketing expiries, falling back to the
 * nearest future expiry when no expiry <= `horizonDays` exists. Never uses a fixed 30d bucket.
 */
export function computeExpectedMovePct(
  termPoints: readonly OptionsVolTermPoint[],
  nowMs: number,
  horizon: number | ExpectedMoveHorizon = 1,
  timestampMs?: number | null,
): ExpectedMoveResult {
  const horizonDays = resolveExpectedMoveHorizonDays(horizon);
  const validTs =
    typeof timestampMs === "number" && Number.isFinite(timestampMs) && timestampMs > 0
      ? timestampMs
      : null;
  const stale =
    validTs === null || !Number.isFinite(nowMs) || nowMs - validTs > EXPECTED_MOVE_STALE_MS;

  if (!Number.isFinite(nowMs) || !Number.isFinite(horizonDays) || horizonDays <= 0) {
    return emptyExpectedMove(horizonDays, true, validTs);
  }

  const valid = termPoints
    .filter(
      (pt): pt is OptionsVolTermPoint & { atmIvPct: number } =>
        typeof pt.expirationTime === "number" &&
        Number.isFinite(pt.expirationTime) &&
        pt.expirationTime > nowMs &&
        typeof pt.atmIvPct === "number" &&
        Number.isFinite(pt.atmIvPct) &&
        pt.atmIvPct > 0,
    )
    .map((pt) => ({
      expiry: typeof pt.expiry === "string" ? pt.expiry : "",
      expirationTime: pt.expirationTime,
      atmIvPct: pt.atmIvPct,
      tDays: (pt.expirationTime - nowMs) / DAY_MS,
    }))
    .filter((pt) => pt.tDays > 0)
    .sort((a, b) => a.tDays - b.tDays);

  if (valid.length === 0) {
    return emptyExpectedMove(horizonDays, stale, validTs);
  }

  let lower: (typeof valid)[number] | null = null;
  let upper: (typeof valid)[number] | null = null;
  for (const pt of valid) {
    if (pt.tDays <= horizonDays) {
      lower = pt;
    }
    if (upper === null && pt.tDays >= horizonDays) {
      upper = pt;
    }
  }

  let ivHorizonPct: number;
  let usedNearestExpiry = false;
  let nearestExpiryTimeMs: number | null = null;
  let frontExpiryTimeMs: number | null = null;
  let backExpiryTimeMs: number | null = null;
  let interpolated = false;
  let usedExpiryTs: number[];
  let usedExpiries: string[];
  let usedDaysToExpiry: number[];

  if (lower && upper) {
    if (Math.abs(upper.tDays - lower.tDays) < 1e-12) {
      ivHorizonPct = lower.atmIvPct;
      usedExpiryTs = [lower.expirationTime];
      usedExpiries = lower.expiry ? [lower.expiry] : [];
      usedDaysToExpiry = [lower.tDays];
    } else {
      const v1 = (lower.atmIvPct / 100) ** 2 * lower.tDays;
      const v2 = (upper.atmIvPct / 100) ** 2 * upper.tDays;
      const weight = (horizonDays - lower.tDays) / (upper.tDays - lower.tDays);
      const vHorizon = v1 + weight * (v2 - v1);
      if (!Number.isFinite(vHorizon) || vHorizon <= 0) {
        return emptyExpectedMove(horizonDays, stale, validTs);
      }
      ivHorizonPct = Math.sqrt(vHorizon / horizonDays) * 100;
      interpolated = true;
      usedExpiryTs = [lower.expirationTime, upper.expirationTime];
      usedExpiries = [lower.expiry, upper.expiry].filter(Boolean);
      usedDaysToExpiry = [lower.tDays, upper.tDays];
    }
    frontExpiryTimeMs = lower.expirationTime;
    backExpiryTimeMs = upper.expirationTime;
  } else {
    const nearest = upper ?? valid[valid.length - 1];
    ivHorizonPct = nearest.atmIvPct;
    usedNearestExpiry = true;
    nearestExpiryTimeMs = nearest.expirationTime;
    frontExpiryTimeMs = nearest.expirationTime;
    usedExpiryTs = [nearest.expirationTime];
    usedExpiries = nearest.expiry ? [nearest.expiry] : [];
    usedDaysToExpiry = [nearest.tDays];
  }

  if (!Number.isFinite(ivHorizonPct) || ivHorizonPct <= 0) {
    return emptyExpectedMove(horizonDays, stale, validTs);
  }

  const movePct = ivHorizonPct * Math.sqrt(horizonDays / 365);
  return {
    unavailable: false,
    stale,
    movePct,
    ivHorizonPct,
    horizonDays,
    usedNearestExpiry,
    nearestExpiryTimeMs,
    frontExpiryTimeMs,
    backExpiryTimeMs,
    timestampMs: validTs,
    interpolated,
    usedExpiryTs,
    usedExpiries,
    usedDaysToExpiry,
  };
}

/**
 * Convenience wrapper computing Expected Move directly from an OptionsVolSurface
 * or OptionsVolTermSnapshot.
 */
export function computeExpectedMoveFromSurface(
  surface: OptionsVolSurfaceInput | OptionsVolTermSnapshot | null | undefined,
  nowMs: number = Date.now(),
  horizon: number | ExpectedMoveHorizon = 1,
): ExpectedMoveResult {
  const horizonDays = resolveExpectedMoveHorizonDays(horizon);
  if (!surface) {
    return emptyExpectedMove(horizonDays, true, null);
  }
  if ("termStructure" in surface) {
    return computeExpectedMovePct(surface.termStructure, nowMs, horizonDays, surface.timestamp);
  }
  return computeExpectedMovePct(surface.points, nowMs, horizonDays, surface.updatedAtMs);
}

/**
 * Applies `sigma` multiplier to a percent-scaled 1-sigma `movePct` around `referencePrice`.
 * `movePct` is percent-scaled (e.g. `2.5` means `±2.5%`).
 */
export function computeExpectedMoveBand(
  referencePrice: number,
  movePct: number,
  sigma: number = 1,
): ExpectedMoveBand | null {
  if (
    !Number.isFinite(referencePrice) || referencePrice <= 0
    || !Number.isFinite(movePct) || movePct <= 0
    || !Number.isFinite(sigma) || sigma <= 0
  ) {
    return null;
  }
  const movePctScaled = movePct * sigma;
  const ratio = movePctScaled / 100;
  return {
    upper: referencePrice * (1 + ratio),
    lower: referencePrice * (1 - ratio),
    movePctScaled,
  };
}
