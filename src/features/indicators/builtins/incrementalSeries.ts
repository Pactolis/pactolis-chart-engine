import { incrementPerformanceCounter } from "../../../core/performanceTelemetry.js";
import type { IndicatorDrawContext, IndicatorSettings } from "../types.js";
import { createIndicatorSeriesStateStore, type IndicatorSeriesStateStore } from "./stateRegistry.js";

/**
 * Shared incremental-state cache for indicators whose full-series values are expensive but
 * whose live ticks only change the series tail (#128).
 *
 * The cached state is valid while structureRevision and nonTailRevision are unchanged and
 * the bar count is the same: nothing but the tail bar can differ then. A different series
 * revision means the tail moved, so `advance` re-computes only the last index. A pan changes
 * neither revision, so the cached values are reused and only geometry is rebuilt. Anything
 * else (settings, history load, new bar, trimmed bars) calls `build`, the full computation.
 */
export interface IncrementalBase {
  configKey: string;
  structureRevision: number;
  nonTailRevision: number;
  seriesRevision: number;
  length: number;
  historicalMutationRevision?: number;
  firstBarStartTime?: number;
  lastBarStartTime?: number;
}

const caches = new Map<string, IndicatorSeriesStateStore<IncrementalBase>>();

export function resolveIncremental<S extends IncrementalBase>(
  kind: string,
  ctx: IndicatorDrawContext<IndicatorSettings>,
  configKey: string,
  build: () => Omit<S, keyof IncrementalBase>,
  advance: (state: S) => boolean,
  append?: (state: S) => boolean,
): S {
  const { series } = ctx;
  let byKind = caches.get(kind);
  if (!byKind) { byKind = createIndicatorSeriesStateStore<IncrementalBase>(); caches.set(kind, byKind); }
  const bars = series.listReadonly();
  const length = bars.length;
  const cached = byKind.get(series, ctx.instance.id) as S | undefined;
  if (cached && length > 0 && cached.configKey === configKey) {
    if (
      cached.structureRevision === series.structureRevision
      && cached.nonTailRevision === series.nonTailRevision
      && cached.length === length
    ) {
      if (cached.seriesRevision === series.revision) {
        incrementPerformanceCounter(`indicator.incremental.hit.${kind}`);
        return cached;
      }
      if (advance(cached)) {
        cached.seriesRevision = series.revision;
        incrementPerformanceCounter(`indicator.incremental.hit.${kind}`);
        return cached;
      }
    } else if (
      append
      && length >= 2
      && cached.length + 1 === length
      && cached.nonTailRevision + 1 === series.nonTailRevision
      && (cached.structureRevision === series.structureRevision || cached.structureRevision + 1 === series.structureRevision)
      && (cached.historicalMutationRevision === undefined || cached.historicalMutationRevision === series.historicalMutationRevision)
      && bars[0]!.startTime === cached.firstBarStartTime
      && bars[length - 2]!.startTime === cached.lastBarStartTime
      && append(cached)
    ) {
      cached.structureRevision = series.structureRevision;
      cached.nonTailRevision = series.nonTailRevision;
      cached.seriesRevision = series.revision;
      cached.length = length;
      cached.historicalMutationRevision = series.historicalMutationRevision;
      cached.lastBarStartTime = bars[length - 1]!.startTime;
      incrementPerformanceCounter(`indicator.incremental.append.${kind}`);
      return cached;
    }
  }
  const state = {
    ...build(),
    configKey,
    structureRevision: series.structureRevision,
    nonTailRevision: series.nonTailRevision,
    seriesRevision: series.revision,
    length,
    historicalMutationRevision: series.historicalMutationRevision,
    firstBarStartTime: length > 0 ? bars[0]!.startTime : undefined,
    lastBarStartTime: length > 0 ? bars[length - 1]!.startTime : undefined,
  } as S;
  byKind.set(series, ctx.instance.id, state);
  incrementPerformanceCounter(`indicator.incremental.full.${kind}`);
  return state;
}
