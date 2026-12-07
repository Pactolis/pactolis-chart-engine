import type {
  Drawing,
  PositionEntryLadder,
  PositionLadderSizeBasis,
  PositionLadderSizeMode,
  PositionOrderKind,
  PositionRiskSettings,
} from "../drawingTypes.js";

export type PositionLadderErrorCode =
  | "MISSING_LADDER"
  | "UNSUPPORTED_DRAWING_TYPE"
  | "MISSING_POINTS"
  | "INVALID_PRICES"
  | "INVALID_COUNT"
  | "INVALID_RANGE_END"
  | "INVALID_SIZE_MODE"
  | "INVALID_SIZE_BASIS"
  | "INVALID_FIRST_ORDER_USD"
  | "INVALID_STEP_USD"
  | "INVALID_MULTIPLIER"
  | "NON_POSITIVE_ORDER_SIZE"
  | "INVALID_RISK_SCALE";

export interface PositionLadderOrder {
  index: number;
  price: number;
  usd: number;
  qty: number;
  entryFee: number;
  stopFee: number;
  targetFee: number;
  stopLoss: number;
  grossReward: number;
  netReward: number;
}

export interface PositionLadderCumulativeFill {
  filledCount: number;
  orderPrice: number;
  orderUsd: number;
  orderQty: number;
  cumulativeUsd: number;
  cumulativeQty: number;
  avgEntry: number;
  stopLoss: number;
}

export interface PositionLadderValidResult {
  valid: true;
  side: "long" | "short";
  entry: number;
  stop: number;
  target: number;
  rangeEnd: number;
  count: number;
  sizeMode: PositionLadderSizeMode;
  sizeBasis: PositionLadderSizeBasis;
  avgEntry: number;
  totalUsd: number;
  totalQty: number;
  totalEntryFee: number;
  totalStopFee: number;
  totalTargetFee: number;
  totalStopLoss: number;
  grossReward: number;
  netReward: number;
  riskReward: number;
  netRiskReward: number;
  riskBudget: number;
  scaleFactor: number;
  orders: PositionLadderOrder[];
  cumulativeFills: PositionLadderCumulativeFill[];
}

export interface PositionLadderInvalidResult {
  valid: false;
  errorCode: PositionLadderErrorCode;
  errorMessage: string;
}

export type PositionLadderResult = PositionLadderValidResult | PositionLadderInvalidResult;

export interface FormatLadderOrdersOptions {
  priceDecimals?: number;
  usdDecimals?: number;
  qtyDecimals?: number;
  includeHeader?: boolean;
  separator?: string;
}

export type PositionLadderInput = Pick<
  Drawing,
  "type" | "points" | "ladder" | "riskPercent" | "entryOrderType" | "stopOrderType" | "targetOrderType"
>;

const DEFAULT_ACCOUNT_BALANCE = 1_000;
const DEFAULT_RISK_PERCENT = 1;
const DEFAULT_MAKER_FEE_RATE = 0.0002;
const DEFAULT_TAKER_FEE_RATE = 0.0004;

function fail(errorCode: PositionLadderErrorCode, errorMessage: string): PositionLadderInvalidResult {
  return { valid: false, errorCode, errorMessage };
}

function normalizeOrderKind(value: unknown, fallback: PositionOrderKind): PositionOrderKind {
  return value === "market" || value === "limit" ? value : fallback;
}

function feeRateFor(kind: PositionOrderKind, makerFeeRate: number, takerFeeRate: number): number {
  return kind === "market" ? takerFeeRate : makerFeeRate;
}

function normalizePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizePercent(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0.01, Math.min(100, value));
}

function normalizeFeeRate(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(0.02, value));
}

/** Clones ladder configuration without clamping invalid numeric fields so validation flags them. */
export function normalizePositionEntryLadder(ladder: PositionEntryLadder): PositionEntryLadder {
  return {
    count: ladder.count,
    rangeEnd: ladder.rangeEnd,
    sizeMode: ladder.sizeMode ?? "fixed",
    firstOrderUsd: ladder.firstOrderUsd,
    stepUsd: ladder.stepUsd ?? 0,
    multiplier: ladder.multiplier ?? 1,
    sizeBasis: ladder.sizeBasis ?? "amount",
  };
}

export function calculatePositionEntryLadder(
  drawing: PositionLadderInput,
  settings?: Partial<PositionRiskSettings>,
): PositionLadderResult {
  if (drawing.type !== "long-position" && drawing.type !== "short-position") {
    return fail("UNSUPPORTED_DRAWING_TYPE", "Entry ladder is only supported for long-position and short-position drawings.");
  }
  const ladder = drawing.ladder;
  if (!ladder) {
    return fail("MISSING_LADDER", "Position drawing has no ladder configuration.");
  }
  if (!Array.isArray(drawing.points) || drawing.points.length < 2) {
    return fail("MISSING_POINTS", "Position drawing requires entry and stop points.");
  }

  const isLong = drawing.type === "long-position";
  const side: "long" | "short" = isLong ? "long" : "short";
  const entry = drawing.points[0]?.price;
  const stop = drawing.points[1]?.price;
  const direction = isLong ? 1 : -1;
  const riskSpan = Number.isFinite(entry) && Number.isFinite(stop) ? Math.abs(entry - stop) : 0;
  const target = drawing.points[2]?.price ?? (entry + direction * riskSpan * 2);

  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(stop) || stop <= 0 || !Number.isFinite(target) || target <= 0) {
    return fail("INVALID_PRICES", "Position entry, stop, and target prices must be positive finite numbers.");
  }

  const count = ladder.count;
  if (!Number.isInteger(count) || count < 2 || count > 20) {
    return fail("INVALID_COUNT", "Ladder order count must be an integer between 2 and 20.");
  }

  const rangeEnd = ladder.rangeEnd;
  if (!Number.isFinite(rangeEnd) || rangeEnd <= 0) {
    return fail("INVALID_RANGE_END", "Ladder range end must be a positive finite price.");
  }
  if (isLong ? !(stop < rangeEnd && rangeEnd < entry) : !(entry < rangeEnd && rangeEnd < stop)) {
    return fail(
      "INVALID_RANGE_END",
      isLong
        ? "Invalid ladder rangeEnd: for long positions, stop < rangeEnd < entry is required."
        : "Invalid ladder rangeEnd: for short positions, entry < rangeEnd < stop is required.",
    );
  }

  const sizeMode = ladder.sizeMode;
  if (sizeMode !== "fixed" && sizeMode !== "step" && sizeMode !== "multiplier") {
    return fail("INVALID_SIZE_MODE", "Ladder sizeMode must be 'fixed', 'step', or 'multiplier'.");
  }
  const sizeBasis = ladder.sizeBasis;
  if (sizeBasis !== "amount" && sizeBasis !== "risk") {
    return fail("INVALID_SIZE_BASIS", "Ladder sizeBasis must be 'amount' or 'risk'.");
  }

  const firstOrderUsd = ladder.firstOrderUsd;
  if (!Number.isFinite(firstOrderUsd) || firstOrderUsd <= 0) {
    return fail("INVALID_FIRST_ORDER_USD", "First order USD size must be a positive finite number.");
  }

  const stepUsd = ladder.stepUsd;
  if (sizeMode === "step" && !Number.isFinite(stepUsd)) {
    return fail("INVALID_STEP_USD", "Step USD size must be a finite number.");
  }

  const multiplier = ladder.multiplier;
  if (sizeMode === "multiplier" && (!Number.isFinite(multiplier) || multiplier <= 0)) {
    return fail("INVALID_MULTIPLIER", "Ladder multiplier must be a positive finite number.");
  }

  const prices: number[] = new Array(count);
  const rawSizes: number[] = new Array(count);
  const denom = count - 1;
  for (let i = 0; i < count; i++) {
    const price = i === denom ? rangeEnd : entry + (i * (rangeEnd - entry)) / denom;
    if (!Number.isFinite(price) || price <= 0) {
      return fail("INVALID_PRICES", "All ladder rung prices must be positive finite numbers.");
    }
    prices[i] = price;

    let rawSize: number;
    if (sizeMode === "fixed") rawSize = firstOrderUsd;
    else if (sizeMode === "step") rawSize = firstOrderUsd + i * stepUsd;
    else rawSize = firstOrderUsd * Math.pow(multiplier, i);

    if (!Number.isFinite(rawSize) || rawSize <= 0) {
      return fail("NON_POSITIVE_ORDER_SIZE", `Order #${i + 1} USD size must be strictly positive.`);
    }
    rawSizes[i] = rawSize;
  }

  const accountBalance = normalizePositive(settings?.accountBalance, DEFAULT_ACCOUNT_BALANCE);
  const baseRiskPercent = normalizePercent(settings?.riskPercent, DEFAULT_RISK_PERCENT);
  const riskPercent = normalizePercent(drawing.riskPercent, baseRiskPercent);
  const makerFeeRate = normalizeFeeRate(settings?.makerFeeRate, DEFAULT_MAKER_FEE_RATE);
  const takerFeeRate = normalizeFeeRate(settings?.takerFeeRate, DEFAULT_TAKER_FEE_RATE);

  const entryOrderType = normalizeOrderKind(drawing.entryOrderType, "limit");
  const stopOrderType = normalizeOrderKind(drawing.stopOrderType, "market");
  const targetOrderType = normalizeOrderKind(drawing.targetOrderType, "limit");

  const entryFeeRate = feeRateFor(entryOrderType, makerFeeRate, takerFeeRate);
  const stopFeeRate = feeRateFor(stopOrderType, makerFeeRate, takerFeeRate);
  const targetFeeRate = feeRateFor(targetOrderType, makerFeeRate, takerFeeRate);
  const riskBudget = (accountBalance * riskPercent) / 100;

  let scaleFactor = 1;
  if (sizeBasis === "risk") {
    let rawTotalStopLoss = 0;
    for (let i = 0; i < count; i++) {
      const p = prices[i];
      const priceLossRatio = isLong ? (p - stop) / p : (stop - p) / p;
      const lossPerUsd = priceLossRatio + entryFeeRate + (stop / p) * stopFeeRate;
      rawTotalStopLoss += rawSizes[i] * lossPerUsd;
    }
    if (!Number.isFinite(rawTotalStopLoss) || rawTotalStopLoss <= 0) {
      return fail("INVALID_RISK_SCALE", "Unable to solve risk budget scale factor for ladder.");
    }
    scaleFactor = riskBudget / rawTotalStopLoss;
    if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
      return fail("INVALID_RISK_SCALE", "Risk budget scale factor must be positive and finite.");
    }
  }

  const orders: PositionLadderOrder[] = new Array(count);
  const cumulativeFills: PositionLadderCumulativeFill[] = new Array(count);

  let totalUsd = 0;
  let totalQty = 0;
  let totalEntryFee = 0;
  let totalStopFee = 0;
  let totalTargetFee = 0;
  let totalStopLoss = 0;

  for (let i = 0; i < count; i++) {
    const price = prices[i];
    const usd = rawSizes[i] * scaleFactor;
    const qty = usd / price;
    const entryFee = usd * entryFeeRate;
    const stopFee = qty * stop * stopFeeRate;
    const targetFee = qty * target * targetFeeRate;
    const stopLoss = qty * (isLong ? price - stop : stop - price) + entryFee + stopFee;
    const grossOrderReward = qty * Math.abs(target - price);
    const netOrderReward = grossOrderReward - entryFee - targetFee;

    orders[i] = {
      index: i,
      price,
      usd,
      qty,
      entryFee,
      stopFee,
      targetFee,
      stopLoss,
      grossReward: grossOrderReward,
      netReward: netOrderReward,
    };

    totalUsd += usd;
    totalQty += qty;
    totalEntryFee += entryFee;
    totalStopFee += stopFee;
    totalTargetFee += targetFee;
    totalStopLoss += stopLoss;

    cumulativeFills[i] = {
      filledCount: i + 1,
      orderPrice: price,
      orderUsd: usd,
      orderQty: qty,
      cumulativeUsd: totalUsd,
      cumulativeQty: totalQty,
      avgEntry: totalUsd / totalQty,
      stopLoss: totalStopLoss,
    };
  }

  const avgEntry = totalUsd / totalQty;
  const grossReward = totalQty * Math.abs(target - avgEntry);
  const netReward = grossReward - totalEntryFee - totalTargetFee;
  const grossRisk = totalQty * Math.abs(avgEntry - stop);
  const riskReward = grossRisk > 0 ? grossReward / grossRisk : 0;
  const netRiskReward = totalStopLoss > 0 ? netReward / totalStopLoss : 0;

  return {
    valid: true,
    side,
    entry,
    stop,
    target,
    rangeEnd,
    count,
    sizeMode,
    sizeBasis,
    avgEntry,
    totalUsd,
    totalQty,
    totalEntryFee,
    totalStopFee,
    totalTargetFee,
    totalStopLoss,
    grossReward,
    netReward,
    riskReward,
    netRiskReward,
    riskBudget,
    scaleFactor,
    orders,
    cumulativeFills,
  };
}

function defaultPriceDecimals(price: number): number {
  const abs = Math.abs(price);
  if (abs >= 100) return 2;
  if (abs >= 1) return 4;
  return 6;
}

function defaultQtyDecimals(qty: number): number {
  const abs = Math.abs(qty);
  if (abs >= 100) return 2;
  if (abs >= 1) return 4;
  return 6;
}

/** Pure clipboard formatter using display rounding only (no exchange tick/lot rounding). */
export function formatLadderOrders(
  result: PositionLadderResult,
  options?: FormatLadderOrdersOptions,
): string {
  if (!result.valid) return "";
  const sep = options?.separator ?? " | ";
  const usdDecimals = options?.usdDecimals ?? 2;
  const lines: string[] = [];
  if (options?.includeHeader) {
    lines.push(["#", "Price", "USD", "Qty"].join(sep));
  }
  for (const order of result.orders) {
    const pDec = options?.priceDecimals ?? defaultPriceDecimals(order.price);
    const qDec = options?.qtyDecimals ?? defaultQtyDecimals(order.qty);
    lines.push(
      `${order.index + 1}. ${order.price.toFixed(pDec)}${sep}${order.usd.toFixed(usdDecimals)} USD${sep}${order.qty.toFixed(qDec)}`,
    );
  }
  return lines.join("\n");
}
