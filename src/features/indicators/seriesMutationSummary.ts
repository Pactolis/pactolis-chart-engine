import type { FootprintSeries } from "../../core/model/footprint.js";

export type IndicatorSeriesMutationKind = "initial" | "structure" | "tail" | "non-tail" | "metadata";

export interface IndicatorSeriesMutationSummary {
  kind: IndicatorSeriesMutationKind;
  revision: number;
  structureRevision: number;
  tailIndex: number;
}

interface MutationState {
  revision: number;
  structureRevision: number;
  nonTailRevision: number;
  cellRevisions: Float64Array;
  closes: Float64Array;
  deltas: Float64Array;
  volumes: Float64Array;
  counts: Float64Array;
  summary: IndicatorSeriesMutationSummary;
}

interface PriceMutationState {
  revision: number;
  priceRevision: number;
  structureRevision: number;
  nonTailRevision: number;
  times: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  summary: IndicatorSeriesMutationSummary;
}

const mutationStates = new WeakMap<FootprintSeries, MutationState>();
const priceMutationStates = new WeakMap<FootprintSeries, PriceMutationState>();

export function indicatorSeriesMutation(series: FootprintSeries): IndicatorSeriesMutationSummary {
  const cached = mutationStates.get(series);
  if (
    cached?.revision === series.revision
    && cached.structureRevision === series.structureRevision
    && cached.nonTailRevision === series.nonTailRevision
  ) {
    return cached.summary;
  }

  const bars = series.listReadonly();
  const len = bars.length;
  const tailIndex = len - 1;
  const snapshot = (): MutationState => {
    const cellRevisions = new Float64Array(len);
    const closes = new Float64Array(len);
    const deltas = new Float64Array(len);
    const volumes = new Float64Array(len);
    const counts = new Float64Array(len);
    for (let i = 0; i < len; i++) {
      const bar = bars[i];
      cellRevisions[i] = bar.cellRevision ?? 0;
      closes[i] = bar.close;
      deltas[i] = bar.delta;
      volumes[i] = bar.volume;
      counts[i] = bar.count;
    }
    return {
      revision: series.revision,
      structureRevision: series.structureRevision,
      nonTailRevision: series.nonTailRevision,
      cellRevisions,
      closes,
      deltas,
      volumes,
      counts,
      summary: { kind: cached ? "structure" : "initial", revision: series.revision, structureRevision: series.structureRevision, tailIndex },
    };
  };

  if (
    !cached
    || cached.structureRevision !== series.structureRevision
    || cached.cellRevisions.length !== bars.length
  ) {
    const next = snapshot();
    mutationStates.set(series, next);
    return next.summary;
  }

  if (cached.nonTailRevision === series.nonTailRevision) {
    if (tailIndex < 0) {
      cached.revision = series.revision;
      cached.structureRevision = series.structureRevision;
      cached.nonTailRevision = series.nonTailRevision;
      cached.summary = { kind: "metadata", revision: series.revision, structureRevision: series.structureRevision, tailIndex };
      return cached.summary;
    }
    const tail = bars[tailIndex];
    const cellRevision = tail.cellRevision ?? 0;
    const changed = cellRevision !== cached.cellRevisions[tailIndex]
      || tail.close !== cached.closes[tailIndex]
      || tail.delta !== cached.deltas[tailIndex]
      || tail.volume !== cached.volumes[tailIndex]
      || tail.count !== cached.counts[tailIndex];
    if (changed) {
      cached.cellRevisions[tailIndex] = cellRevision;
      cached.closes[tailIndex] = tail.close;
      cached.deltas[tailIndex] = tail.delta;
      cached.volumes[tailIndex] = tail.volume;
      cached.counts[tailIndex] = tail.count;
    }
    cached.revision = series.revision;
    cached.structureRevision = series.structureRevision;
    cached.nonTailRevision = series.nonTailRevision;
    cached.summary = {
      kind: changed ? "tail" : "metadata",
      revision: series.revision,
      structureRevision: series.structureRevision,
      tailIndex,
    };
    return cached.summary;
  }

  let changedIndex = -1;
  let multiple = false;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const cellRevision = bar.cellRevision ?? 0;
    const close = bar.close;
    const delta = bar.delta;
    const volume = bar.volume;
    const count = bar.count;
    if (
      cellRevision !== cached.cellRevisions[i]
      || close !== cached.closes[i]
      || delta !== cached.deltas[i]
      || volume !== cached.volumes[i]
      || count !== cached.counts[i]
    ) {
      if (changedIndex >= 0 && changedIndex !== i) multiple = true;
      changedIndex = i;
    }
    cached.cellRevisions[i] = cellRevision;
    cached.closes[i] = close;
    cached.deltas[i] = delta;
    cached.volumes[i] = volume;
    cached.counts[i] = count;
  }

  const kind: IndicatorSeriesMutationKind = changedIndex < 0
    ? "metadata"
    : !multiple && changedIndex === tailIndex
      ? "tail"
      : "non-tail";
  cached.revision = series.revision;
  cached.structureRevision = series.structureRevision;
  cached.nonTailRevision = series.nonTailRevision;
  cached.summary = { kind, revision: series.revision, structureRevision: series.structureRevision, tailIndex };
  return cached.summary;
}

/**
 * Mutation summary for indicators whose inputs are only time + OHLCV.
 *
 * Footprint/history enrichment may replace bar objects and bump structureRevision
 * without changing any price input. In that case price indicators can safely reuse
 * their prepared state, while footprint-sensitive indicators keep using the stricter
 * indicatorSeriesMutation() summary above.
 */
export function indicatorPriceSeriesMutation(series: FootprintSeries): IndicatorSeriesMutationSummary {
  const cached = priceMutationStates.get(series);
  const currentPriceRevision = (series as { priceRevision?: number }).priceRevision ?? -1;
  if (
    cached
    && cached.revision === series.revision
    && cached.structureRevision === series.structureRevision
    && cached.nonTailRevision === series.nonTailRevision
  ) {
    return cached.summary;
  }
  if (
    cached
    && currentPriceRevision >= 0
    && cached.priceRevision === currentPriceRevision
    && cached.structureRevision === series.structureRevision
  ) {
    cached.revision = series.revision;
    cached.structureRevision = series.structureRevision;
    cached.nonTailRevision = series.nonTailRevision;
    cached.summary = {
      kind: "metadata",
      revision: series.revision,
      structureRevision: series.structureRevision,
      tailIndex: series.length - 1,
    };
    return cached.summary;
  }

  const bars = series.listReadonly();
  const len = bars.length;
  const tailIndex = len - 1;
  const makeSnapshot = (kind: IndicatorSeriesMutationKind): PriceMutationState => {
    const times = new Float64Array(len);
    const open = new Float64Array(len);
    const high = new Float64Array(len);
    const low = new Float64Array(len);
    const close = new Float64Array(len);
    const volume = new Float64Array(len);
    for (let i = 0; i < len; i++) {
      const bar = bars[i];
      times[i] = bar.startTime;
      open[i] = bar.open;
      high[i] = bar.high;
      low[i] = bar.low;
      close[i] = bar.close;
      volume[i] = bar.volume;
    }
    return {
      revision: series.revision,
      priceRevision: currentPriceRevision,
      structureRevision: series.structureRevision,
      nonTailRevision: series.nonTailRevision,
      times,
      open,
      high,
      low,
      close,
      volume,
      summary: { kind, revision: series.revision, structureRevision: series.structureRevision, tailIndex },
    };
  };

  if (!cached) {
    const next = makeSnapshot("initial");
    priceMutationStates.set(series, next);
    return next.summary;
  }

  if (cached.times.length !== bars.length) {
    const next = makeSnapshot("structure");
    priceMutationStates.set(series, next);
    return next.summary;
  }

  if (cached.structureRevision === series.structureRevision && cached.nonTailRevision === series.nonTailRevision) {
    if (tailIndex < 0) {
      cached.revision = series.revision;
      cached.structureRevision = series.structureRevision;
      cached.nonTailRevision = series.nonTailRevision;
      cached.summary = { kind: "metadata", revision: series.revision, structureRevision: series.structureRevision, tailIndex };
      return cached.summary;
    }
    const bar = bars[tailIndex];
    if (bar.startTime !== cached.times[tailIndex]) {
      const next = makeSnapshot("structure");
      priceMutationStates.set(series, next);
      return next.summary;
    }
    const tailChanged = bar.open !== cached.open[tailIndex]
      || bar.high !== cached.high[tailIndex]
      || bar.low !== cached.low[tailIndex]
      || bar.close !== cached.close[tailIndex]
      || bar.volume !== cached.volume[tailIndex];
    if (tailChanged) {
      cached.open[tailIndex] = bar.open;
      cached.high[tailIndex] = bar.high;
      cached.low[tailIndex] = bar.low;
      cached.close[tailIndex] = bar.close;
      cached.volume[tailIndex] = bar.volume;
    }
    cached.revision = series.revision;
    cached.priceRevision = currentPriceRevision;
    cached.structureRevision = series.structureRevision;
    cached.nonTailRevision = series.nonTailRevision;
    cached.summary = {
      kind: tailChanged ? "tail" : "metadata",
      revision: series.revision,
      structureRevision: series.structureRevision,
      tailIndex,
    };
    return cached.summary;
  }

  let changedIndex = -1;
  let multiple = false;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (bar.startTime !== cached.times[i]) {
      const next = makeSnapshot("structure");
      priceMutationStates.set(series, next);
      return next.summary;
    }
    const changed = bar.open !== cached.open[i]
      || bar.high !== cached.high[i]
      || bar.low !== cached.low[i]
      || bar.close !== cached.close[i]
      || bar.volume !== cached.volume[i];
    if (changed) {
      if (changedIndex >= 0 && changedIndex !== i) multiple = true;
      changedIndex = i;
    }
    cached.open[i] = bar.open;
    cached.high[i] = bar.high;
    cached.low[i] = bar.low;
    cached.close[i] = bar.close;
    cached.volume[i] = bar.volume;
  }

  const kind: IndicatorSeriesMutationKind = changedIndex < 0
    ? "metadata"
    : !multiple && changedIndex === tailIndex
      ? "tail"
      : "non-tail";
  cached.revision = series.revision;
  cached.priceRevision = currentPriceRevision;
  cached.structureRevision = series.structureRevision;
  cached.nonTailRevision = series.nonTailRevision;
  cached.summary = { kind, revision: series.revision, structureRevision: series.structureRevision, tailIndex };
  return cached.summary;
}
