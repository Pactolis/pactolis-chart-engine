import { tOr } from "../chartLocaleFallbacks.js";
import type { OiDeltaDisplay } from "../orderFlowProfileSettings.js";
import { bucketEnd, bucketStart } from "../time.js";
import type { FootprintBar } from "../types.js";
import { tzDateTimeHud } from "../tzFormat.js";
import type {
  OpenInterestGap,
  OpenInterestPoint,
  OpenInterestSeriesResponse,
  OpenInterestVenue,
} from "../../features/indicators/metricContracts.js";

export interface OiDeltaComputationResult {
  barDeltas: (number | null)[];
  resolution: string;
  resolutionMs: number;
  totalBarCount: number;
  coveredBarCount: number;
  coveragePercent: number;
  activeVenueCount: number;
  effectiveRecordingStartedAt: number | null;
  source?: "backend" | "browser" | "instant-only";
}

interface PreparedGapIndex {
  readonly froms: Float64Array;
  readonly tos: Float64Array;
  readonly length: number;
}

interface VenueState {
  venue: OpenInterestVenue;
  points: OpenInterestPoint[];
  startBoundary: number | null;
  gaps: readonly OpenInterestGap[] | undefined;
  gapIndex: PreparedGapIndex | null;
}

interface OiResponseMemo {
  readonly revision: string | number;
  readonly revKeyBySelection: Map<string, string>;
  readonly venueStatesBySelection: Map<string, VenueState[]>;
  responseGapIndex?: PreparedGapIndex | null;
}

const responseMemos = new WeakMap<OpenInterestSeriesResponse, OiResponseMemo>();
const frozenResponseIds = new WeakMap<object, number>();
let nextFrozenResponseId = 1;

function frozenResponseId(value: object): number {
  let id = frozenResponseIds.get(value);
  if (id === undefined) {
    id = nextFrozenResponseId++;
    frozenResponseIds.set(value, id);
  }
  return id;
}

function trustedResponseRevision(
  response: OpenInterestSeriesResponse,
): string | number | null {
  if (typeof response.revision === "string" && response.revision.length > 0) {
    return response.revision;
  }
  if (typeof response.revision === "number" && Number.isFinite(response.revision)) {
    return response.revision;
  }
  if (
    Object.isFrozen(response)
    && Object.isFrozen(response.venues)
    && (!response.gaps || Object.isFrozen(response.gaps))
    && response.venues.every(
      (v) => Object.isFrozen(v) && Object.isFrozen(v.points) && (!v.gaps || Object.isFrozen(v.gaps)),
    )
  ) {
    return `frozen:${frozenResponseId(response)}`;
  }
  return null;
}

function getOrCreateResponseMemo(
  response: OpenInterestSeriesResponse,
  revision: string | number,
): OiResponseMemo {
  const existing = responseMemos.get(response);
  if (existing && existing.revision === revision) {
    return existing;
  }
  const memo: OiResponseMemo = {
    revision,
    revKeyBySelection: new Map(),
    venueStatesBySelection: new Map(),
  };
  responseMemos.set(response, memo);
  return memo;
}

export function parseOiResolutionMs(resolution: string | undefined, fallbackMs: number): number {
  if (!resolution) return fallbackMs;
  const trimmed = resolution.trim().toLowerCase();
  if (trimmed === "daily" || trimmed === "1d") return 86_400_000;
  const match = /^(\d+)\s*(m|min|h|hour|d|w)$/.exec(trimmed);
  if (!match) return fallbackMs;
  const count = Number(match[1]);
  if (!Number.isFinite(count) || count <= 0) return fallbackMs;
  const unit = match[2];
  if (unit === "m" || unit === "min") return count * 60_000;
  if (unit === "h" || unit === "hour") return count * 3_600_000;
  if (unit === "d") return count * 86_400_000;
  if (unit === "w") return count * 7 * 86_400_000;
  return fallbackMs;
}

export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function effectiveStartBoundary(
  historyStartedAt: number | null | undefined,
  recordingStartedAt: number | null | undefined,
): number | null {
  const hist = finiteOrNull(historyStartedAt);
  const rec = finiteOrNull(recordingStartedAt);
  if (hist !== null && rec !== null) return Math.min(hist, rec);
  return hist ?? rec;
}

function buildGapIndex(gaps: readonly OpenInterestGap[] | undefined): PreparedGapIndex | null {
  if (!gaps || gaps.length === 0) return null;
  const rawFroms: number[] = [];
  const rawTos: number[] = [];
  let sortedAndDisjoint = true;
  let prevFrom = -Infinity;
  let prevTo = -Infinity;

  for (let i = 0; i < gaps.length; i += 1) {
    const g = gaps[i]!;
    const from = g.from;
    const to = g.to;
    if (Number.isNaN(from) || Number.isNaN(to) || !(to > from)) continue;
    if (sortedAndDisjoint) {
      if (from < prevFrom || from < prevTo) {
        sortedAndDisjoint = false;
      }
      prevFrom = from;
      prevTo = to;
    }
    rawFroms.push(from);
    rawTos.push(to);
  }

  const count = rawFroms.length;
  if (count === 0) return null;

  if (sortedAndDisjoint) {
    return {
      froms: Float64Array.from(rawFroms),
      tos: Float64Array.from(rawTos),
      length: count,
    };
  }

  const pairs = new Array<{ from: number; to: number }>(count);
  for (let i = 0; i < count; i += 1) {
    pairs[i] = { from: rawFroms[i]!, to: rawTos[i]! };
  }
  pairs.sort((a, b) => (a.from !== b.from ? a.from - b.from : a.to - b.to));

  // Merge strictly overlapping intervals (next.from < cur.to) so binary search matches linear checks,
  // keeping adjacent gaps (next.from === cur.to) separate to preserve boundary allowance rules.
  const mergedFroms: number[] = [];
  const mergedTos: number[] = [];
  let curFrom = pairs[0]!.from;
  let curTo = pairs[0]!.to;
  for (let i = 1; i < count; i += 1) {
    const next = pairs[i]!;
    if (next.from < curTo) {
      if (next.to > curTo) curTo = next.to;
    } else {
      mergedFroms.push(curFrom);
      mergedTos.push(curTo);
      curFrom = next.from;
      curTo = next.to;
    }
  }
  mergedFroms.push(curFrom);
  mergedTos.push(curTo);

  return {
    froms: Float64Array.from(mergedFroms),
    tos: Float64Array.from(mergedTos),
    length: mergedFroms.length,
  };
}

function isTimeInGap(
  time: number,
  gaps: readonly OpenInterestGap[] | undefined,
  allowBoundaryAt?: number,
): boolean {
  if (!gaps || !gaps.length) return false;
  for (const gap of gaps) {
    if (time >= gap.from && time < gap.to) {
      if (allowBoundaryAt !== undefined && time === allowBoundaryAt && time === gap.from) continue;
      return true;
    }
  }
  return false;
}

function isTimeInGapIndex(
  time: number,
  index: PreparedGapIndex | null,
  allowBoundaryAt?: number,
): boolean {
  if (!index || index.length === 0) return false;
  const { froms, tos, length } = index;
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (froms[mid]! <= time) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo - 1;
  if (idx < 0 || time >= tos[idx]!) return false;
  if (allowBoundaryAt !== undefined && time === allowBoundaryAt && time === froms[idx]!) return false;
  return true;
}

export function intervalOverlapsGap(start: number, end: number, gaps: readonly OpenInterestGap[] | undefined): boolean {
  if (!gaps || !gaps.length) return false;
  for (const gap of gaps) {
    if (gap.from < end && gap.to > start) return true;
  }
  return false;
}

function intervalOverlapsGapIndex(start: number, end: number, index: PreparedGapIndex | null): boolean {
  if (!index || index.length === 0) return false;
  const { froms, tos, length } = index;
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tos[mid]! <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo < length && froms[lo]! < end;
}

function upperBoundPointIndex(points: readonly OpenInterestPoint[], targetTime: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].time <= targetTime) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function latestValidPointInRange(
  points: readonly OpenInterestPoint[],
  minTimeExclusive: number,
  maxTimeInclusive: number,
  venueGaps: readonly OpenInterestGap[] | undefined,
  responseGaps: readonly OpenInterestGap[] | undefined,
  venueGapIndex?: PreparedGapIndex | null,
  responseGapIndex?: PreparedGapIndex | null,
): OpenInterestPoint | null {
  let idx = upperBoundPointIndex(points, maxTimeInclusive) - 1;
  while (idx >= 0) {
    const pt = points[idx];
    if (pt.time <= minTimeExclusive) return null;
    const inVenueGap = venueGapIndex !== undefined
      ? isTimeInGapIndex(pt.time, venueGapIndex, maxTimeInclusive)
      : isTimeInGap(pt.time, venueGaps, maxTimeInclusive);
    const inRespGap = !inVenueGap && (
      responseGapIndex !== undefined
        ? isTimeInGapIndex(pt.time, responseGapIndex, maxTimeInclusive)
        : isTimeInGap(pt.time, responseGaps, maxTimeInclusive)
    );
    if (Number.isFinite(pt.value) && !inVenueGap && !inRespGap) {
      return pt;
    }
    idx -= 1;
  }
  return null;
}

function buildVenueStates(
  response: OpenInterestSeriesResponse,
  selectedVenues: readonly OpenInterestVenue[],
): VenueState[] {
  const selectedSet = new Set(selectedVenues);
  const responseStart = effectiveStartBoundary(response.historyStartedAt, response.recordingStartedAt);
  const states: VenueState[] = [];
  for (const venueSeries of response.venues) {
    if (!selectedSet.has(venueSeries.venue)) continue;
    const sorted = isSortedAscending(venueSeries.points)
      ? venueSeries.points
      : [...venueSeries.points].sort((a, b) => a.time - b.time);
    const venueStart = effectiveStartBoundary(venueSeries.historyStartedAt, venueSeries.recordingStartedAt);
    const startBoundary = venueStart !== null && responseStart !== null
      ? Math.max(venueStart, responseStart)
      : venueStart ?? responseStart;
    states.push({
      venue: venueSeries.venue,
      points: sorted,
      startBoundary,
      gaps: venueSeries.gaps,
      gapIndex: buildGapIndex(venueSeries.gaps),
    });
  }
  return states;
}

function createVenueStates(
  response: OpenInterestSeriesResponse,
  selectedVenues: readonly OpenInterestVenue[],
): VenueState[] {
  const trustedRev = trustedResponseRevision(response);
  if (trustedRev !== null) {
    const memo = getOrCreateResponseMemo(response, trustedRev);
    const selKey = selectedVenues.join(",");
    const cached = memo.venueStatesBySelection.get(selKey);
    if (cached) return cached;
    const states = buildVenueStates(response, selectedVenues);
    memo.venueStatesBySelection.set(selKey, states);
    return states;
  }
  return buildVenueStates(response, selectedVenues);
}

function isSortedAscending(points: readonly OpenInterestPoint[]): boolean {
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].time < points[i - 1].time) return false;
  }
  return true;
}

export function computeIntervalVenueDelta(
  state: VenueState,
  startTime: number,
  endTime: number,
  resolutionMs: number,
  responseGaps: readonly OpenInterestGap[] | undefined,
  responseGapIndex?: PreparedGapIndex | null,
): number | null {
  if (state.points.length === 0) return null;
  if (state.startBoundary !== null && startTime < state.startBoundary) return null;
  const overlapsVenue = state.gapIndex !== undefined
    ? intervalOverlapsGapIndex(startTime, endTime, state.gapIndex)
    : intervalOverlapsGap(startTime, endTime, state.gaps);
  if (overlapsVenue) return null;
  const overlapsResp = responseGapIndex !== undefined
    ? intervalOverlapsGapIndex(startTime, endTime, responseGapIndex)
    : intervalOverlapsGap(startTime, endTime, responseGaps);
  if (overlapsResp) return null;

  const startSample = latestValidPointInRange(
    state.points,
    startTime - resolutionMs,
    startTime,
    state.gaps,
    responseGaps,
    state.gapIndex,
    responseGapIndex,
  );
  if (!startSample) return null;

  const endSample = latestValidPointInRange(
    state.points,
    startTime,
    endTime,
    state.gaps,
    responseGaps,
    state.gapIndex,
    responseGapIndex,
  );
  if (!endSample) return null;

  return endSample.value - startSample.value;
}

function computeIntervalTotalDelta(
  venueStates: readonly VenueState[],
  startTime: number,
  endTime: number,
  resolutionMs: number,
  responseGaps: readonly OpenInterestGap[] | undefined,
  responseGapIndex?: PreparedGapIndex | null,
): number | null {
  let sum = 0;
  let coveredVenues = 0;
  for (const state of venueStates) {
    const delta = computeIntervalVenueDelta(
      state,
      startTime,
      endTime,
      resolutionMs,
      responseGaps,
      responseGapIndex,
    );
    if (delta !== null && Number.isFinite(delta)) {
      sum += delta;
      coveredVenues += 1;
    }
  }
  return coveredVenues > 0 ? sum : null;
}

export function computeBarOiDeltas(
  bars: readonly FootprintBar[],
  intervalMs: number,
  response: OpenInterestSeriesResponse,
  selectedVenues: readonly OpenInterestVenue[],
  contextBars?: readonly FootprintBar[],
): OiDeltaComputationResult {
  const resolution = response.resolution || "";
  const resolutionMs = parseOiResolutionMs(resolution, intervalMs);
  const venueStates = createVenueStates(response, selectedVenues);
  const trustedRev = trustedResponseRevision(response);
  let responseGapIndex: PreparedGapIndex | null;
  if (trustedRev !== null) {
    const memo = getOrCreateResponseMemo(response, trustedRev);
    if (memo.responseGapIndex === undefined) {
      memo.responseGapIndex = buildGapIndex(response.gaps);
    }
    responseGapIndex = memo.responseGapIndex;
  } else {
    responseGapIndex = buildGapIndex(response.gaps);
  }
  const barDeltas: (number | null)[] = new Array(bars.length).fill(null);

  let effectiveRecordingStartedAt = effectiveStartBoundary(response.historyStartedAt, response.recordingStartedAt);
  let activeVenueCount = 0;
  for (const state of venueStates) {
    if (state.points.length > 0) activeVenueCount += 1;
    if (state.startBoundary !== null) {
      effectiveRecordingStartedAt = effectiveRecordingStartedAt === null
        ? state.startBoundary
        : Math.min(effectiveRecordingStartedAt, state.startBoundary);
    }
  }

  let coveredBarCount = 0;
  if (bars.length > 0 && venueStates.length > 0) {
    if (intervalMs >= resolutionMs) {
      for (let i = 0; i < bars.length; i += 1) {
        const barStart = bars[i].startTime;
        const barEnd = bucketEnd(barStart, intervalMs);
        const delta = computeIntervalTotalDelta(
          venueStates,
          barStart,
          barEnd,
          resolutionMs,
          response.gaps,
          responseGapIndex,
        );
        barDeltas[i] = delta;
        if (delta !== null) coveredBarCount += 1;
      }
    } else {
      let contextSlotTotals: Map<number, { volume: number; count: number }> | null = null;
      if (contextBars && contextBars.length > 0) {
        const rangeSlotStart = bucketStart(bars[0].startTime, resolutionMs);
        const rangeSlotEnd = bucketEnd(bars[bars.length - 1].startTime, resolutionMs);
        contextSlotTotals = new Map();
        for (let k = 0; k < contextBars.length; k += 1) {
          const cb = contextBars[k];
          if (cb.startTime < rangeSlotStart || cb.startTime >= rangeSlotEnd) continue;
          const cbSlot = bucketStart(cb.startTime, resolutionMs);
          let entry = contextSlotTotals.get(cbSlot);
          if (!entry) {
            entry = { volume: 0, count: 0 };
            contextSlotTotals.set(cbSlot, entry);
          }
          entry.count += 1;
          const v = cb.volume;
          if (typeof v === "number" && Number.isFinite(v) && v > 0) entry.volume += v;
        }
      }

      let i = 0;
      while (i < bars.length) {
        const slotStart = bucketStart(bars[i].startTime, resolutionMs);
        const slotEnd = bucketEnd(slotStart, resolutionMs);
        let j = i + 1;
        while (j < bars.length && bucketStart(bars[j].startTime, resolutionMs) === slotStart) {
          j += 1;
        }
        const slotDelta = computeIntervalTotalDelta(
          venueStates,
          slotStart,
          slotEnd,
          resolutionMs,
          response.gaps,
          responseGapIndex,
        );
        if (slotDelta !== null) {
          const count = j - i;
          coveredBarCount += count;
          let visibleSlotVol = 0;
          for (let k = i; k < j; k += 1) {
            const v = bars[k].volume;
            if (typeof v === "number" && Number.isFinite(v) && v > 0) visibleSlotVol += v;
          }
          const ctxSlot = contextSlotTotals?.get(slotStart);
          const denomVol = ctxSlot && ctxSlot.volume > visibleSlotVol ? ctxSlot.volume : visibleSlotVol;
          const denomCount = ctxSlot && ctxSlot.count > count ? ctxSlot.count : count;
          if (denomVol > 0) {
            for (let k = i; k < j; k += 1) {
              const v = bars[k].volume;
              const weight = typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
              barDeltas[k] = slotDelta * (weight / denomVol);
            }
          } else {
            const equalShare = slotDelta / denomCount;
            for (let k = i; k < j; k += 1) {
              barDeltas[k] = equalShare;
            }
          }
        }
        i = j;
      }
    }
  }

  const totalBarCount = bars.length;
  const coveragePercent = totalBarCount > 0 ? Math.round((coveredBarCount / totalBarCount) * 100) : 0;

  return {
    barDeltas,
    resolution,
    resolutionMs,
    totalBarCount,
    coveredBarCount,
    coveragePercent,
    activeVenueCount,
    effectiveRecordingStartedAt,
    source: response.source,
  };
}

const hashF64 = new Float64Array(1);
const hashU32 = new Uint32Array(hashF64.buffer);

function mixU32(h: number, x: number): number {
  let v = (h ^ (x >>> 0)) >>> 0;
  v = Math.imul(v ^ (v >>> 16), 0x85ebca6b) >>> 0;
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35) >>> 0;
  return (v ^ (v >>> 16)) >>> 0;
}

function mixNumber(state: [number, number], val: number): void {
  if (!Number.isFinite(val)) {
    state[0] = mixU32(state[0], 0x7ff80000);
    state[1] = mixU32(state[1], 0xdeadbeef);
    return;
  }
  hashF64[0] = val === 0 ? 0 : val;
  state[0] = mixU32(state[0], hashU32[0]);
  state[0] = mixU32(state[0], hashU32[1]);
  state[1] = mixU32(state[1], hashU32[1] ^ 0x9e3779b9);
  state[1] = mixU32(state[1], hashU32[0] ^ 0x517cc1b7);
}

function hashGapList(state: [number, number], gaps: readonly OpenInterestGap[] | undefined): number {
  const len = gaps?.length ?? 0;
  mixNumber(state, len);
  if (gaps) {
    for (let i = 0; i < gaps.length; i += 1) {
      mixNumber(state, gaps[i].from);
      mixNumber(state, gaps[i].to);
    }
  }
  return len;
}

export function buildOiSeriesRevisionKey(
  response: OpenInterestSeriesResponse,
  selectedVenues: readonly OpenInterestVenue[],
): string {
  const trustedRev = trustedResponseRevision(response);
  if (trustedRev !== null) {
    const memo = getOrCreateResponseMemo(response, trustedRev);
    const selKey = selectedVenues.join(",");
    const cached = memo.revKeyBySelection.get(selKey);
    if (cached !== undefined) return cached;

    const selectedSet = new Set(selectedVenues);
    const venueTokens: string[] = [];
    for (const v of response.venues) {
      if (!selectedSet.has(v.venue)) continue;
      const pts = v.points;
      const len = pts.length;
      const boundary = len > 0
        ? `${pts[0]!.time},${pts[0]!.value}:${pts[len - 1]!.time},${pts[len - 1]!.value}`
        : "empty";
      venueTokens.push(
        `${v.venue}:${len}:${boundary}:${v.gaps?.length ?? 0}:${v.source ?? ""}:${v.recordingStartedAt ?? ""}:${v.historyStartedAt ?? ""}`,
      );
    }
    const key = [
      `rev:${trustedRev}`,
      response.status ?? "ok",
      response.resolution,
      response.truncated === true ? "trunc" : "full",
      response.source ?? "",
      response.recordingStartedAt ?? "",
      response.historyStartedAt ?? "",
      `${response.gaps?.length ?? 0}`,
      selKey,
      venueTokens.join(";"),
    ].join("#");
    memo.revKeyBySelection.set(selKey, key);
    return key;
  }

  const selectedSet = new Set(selectedVenues);
  const respState: [number, number] = [0x811c9dc5, 0x243f6a88];
  const respGapLen = hashGapList(respState, response.gaps);
  const venueTokens: string[] = [];
  for (const v of response.venues) {
    if (!selectedSet.has(v.venue)) continue;
    const h: [number, number] = [0x811c9dc5, 0x9e3779b9];
    for (let i = 0; i < v.points.length; i += 1) {
      const pt = v.points[i];
      mixNumber(h, pt.time);
      mixNumber(h, pt.value);
    }
    const vGapLen = hashGapList(h, v.gaps);
    venueTokens.push(
      `${v.venue}:${v.points.length}:${vGapLen}:${h[0].toString(36)}_${h[1].toString(36)}:${v.source ?? ""}:${v.recordingStartedAt ?? ""}:${v.historyStartedAt ?? ""}`,
    );
  }
  return [
    response.status ?? "ok",
    response.resolution,
    response.source ?? "",
    response.recordingStartedAt ?? "",
    response.historyStartedAt ?? "",
    `${respGapLen}:${respState[0].toString(36)}_${respState[1].toString(36)}`,
    selectedVenues.join(","),
    venueTokens.join(";"),
  ].join("#");
}

export function buildOiRevisionKey(
  response: OpenInterestSeriesResponse,
  selectedVenues: readonly OpenInterestVenue[],
  oiDeltaDisplay: OiDeltaDisplay,
): string {
  return `${oiDeltaDisplay}#${buildOiSeriesRevisionKey(response, selectedVenues)}`;
}

function formatResolutionLabel(resolution: string, isTurkish: boolean): string {
  if (!resolution) return "";
  if (!isTurkish) return resolution;
  const trimmed = resolution.trim().toLowerCase();
  if (trimmed === "daily" || trimmed === "1d") return "1 gün";
  const match = /^(\d+)\s*(m|min|h|hour|d|w)$/.exec(trimmed);
  if (!match) return resolution;
  const count = match[1];
  const unit = match[2];
  if (unit === "m" || unit === "min") return `${count} dk`;
  if (unit === "h" || unit === "hour") return `${count} sa`;
  if (unit === "d") return `${count} gün`;
  if (unit === "w") return `${count} hf`;
  return resolution;
}

export function formatOiDeltaBadge(
  meta: {
    resolution: string;
    activeVenueCount: number;
    coveragePercent: number;
    effectiveRecordingStartedAt: number | null;
    firstBarTime: number | null;
    source?: "backend" | "browser" | "instant-only";
  },
  isEstimated: boolean,
  intervalMs: number,
  localeTag: string,
): string {
  const lang = localeTag.toLowerCase();
  const isTr = lang === "tr" || lang.startsWith("tr-") || lang.startsWith("tr_");

  if (
    meta.coveragePercent < 100
    && meta.effectiveRecordingStartedAt !== null
    && meta.firstBarTime !== null
    && meta.firstBarTime < meta.effectiveRecordingStartedAt
  ) {
    const timeText = tzDateTimeHud(meta.effectiveRecordingStartedAt, intervalMs);
    return tOr("indicator.volumeProfile.oiRecordingSince", {
      time: timeText,
      percent: meta.coveragePercent,
    });
  }

  const parts: string[] = [];
  const resText = formatResolutionLabel(meta.resolution, isTr);
  parts.push(resText ? `OI ${resText}` : "OI");
  parts.push(isTr ? `${meta.activeVenueCount} borsa` : `${meta.activeVenueCount} venues`);
  if (meta.source === "browser" || meta.source === "instant-only") {
    parts.push(meta.source);
  }
  if (isEstimated) {
    parts.push(tOr("indicator.volumeProfile.oiEstimated"));
  }
  if (meta.coveragePercent < 100) {
    parts.push(tOr("indicator.volumeProfile.oiCoverage", { percent: meta.coveragePercent }));
  }
  return parts.join(" · ");
}
