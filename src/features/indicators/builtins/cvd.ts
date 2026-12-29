import type { FootprintBar } from "../../../core/types.js";
import { SIZE_BUCKET_COUNT_V1 } from "../../../core/analysis/calc/ta.js";
import type { IndicatorDefinition, IndicatorDrawContext, IndicatorPlotStyle, IndicatorSettings } from "../types.js";
import { defaultPaneSettings, drawMultiSeries, prepareMultiSeries, standardAppearanceFields, stringSetting, visibleIndexRange, type PlotSeries, type SeriesPoint } from "./taShared.js";
import { uiColor } from "../../../core/ui/seriesPalette.js";
import { incrementPerformanceCounter } from "../../../core/performanceTelemetry.js";
import { indicatorSeriesMutation } from "../seriesMutationSummary.js";
import { createIndicatorSeriesStateStore } from "./stateRegistry.js";

export interface CvdIndicatorSettings extends IndicatorSettings {
  plotStyle: IndicatorPlotStyle;
  lineWidth: number;
  lineColor: string;
  retailColor: string;
  midColor: string;
  whaleColor: string;
  bucketMode: "total" | "preset" | "apex" | "apex-minus-retail" | "custom";
  customBuckets: string;
  showScaleLabel?: boolean;
  showLastValueLabel?: boolean;
  showReadout?: boolean;
  showAxisTicks?: boolean;
  showPlotLabel: boolean;
}

export type CvdSizeBucketAvailability = "not-required" | "full" | "partial" | "unavailable";

interface BucketGroup {
  key: string;
  label: string;
  color: string;
  indices: readonly number[] | null;
  subtractIndices?: readonly number[];
}

const RETAIL_BUCKETS = Object.freeze([0, 1]);
const MID_BUCKETS = Object.freeze([2, 3, 4]);
const WHALE_BUCKETS = Object.freeze([5, 6, 7, 8, 9]);
const APEX_BUCKETS = Object.freeze([8, 9]);
const MIN_CHECKPOINT_STRIDE = 64;
const MAX_CHECKPOINTS = 2048;

interface CvdIncrementalState {
  calcKey: string;
  styleKey: string;
  visible: boolean;
  requiresSizeBuckets: boolean;
  seriesRevision: number;
  structureRevision: number;
  resetEpoch: number;
  seriesLength: number;
  firstBarStart: number | undefined;
  lastBarStart: number | undefined;
  start: number;
  end: number;
  stride: number;
  checkpointCount: number;
  checkpoints: Float64Array[];
  beforeTailCumulative: number[];
  coveredBeforeTail: number;
  lastContributions: number[];
  lastBarCovered: boolean;
  plotSeries: PlotSeries[];
  prepared: ReturnType<typeof prepareMultiSeries>;
}

const cvdIncrementalStates = createIndicatorSeriesStateStore<CvdIncrementalState>();

function hasSizeBuckets(bar: FootprintBar | undefined): boolean {
  return Array.isArray(bar?.deltaBySize) && bar.deltaBySize.length > 0;
}

function buildCalcKey(settings: CvdIndicatorSettings, groups: readonly BucketGroup[]): string {
  const mode = settings.bucketMode ?? "preset";
  return `${mode}|${groups.map((g) => `${g.key}:${g.indices ? g.indices.join(",") : "total"}${g.subtractIndices ? `-${g.subtractIndices.join(",")}` : ""}`).join(";")}`;
}

function buildStyleKey(settings: CvdIndicatorSettings, groups: readonly BucketGroup[]): string {
  return `${settings.plotStyle}|${groups.map((g) => g.color).join("|")}`;
}

function buildPreparedWithCoverage(
  ctx: IndicatorDrawContext<CvdIndicatorSettings>,
  plotSeries: PlotSeries[],
  requiresSizeBuckets: boolean,
  totalBars: number,
  coveredTotal: number,
  visibleTotal: number,
  visibleCovered: number,
): ReturnType<typeof prepareMultiSeries> {
  const availability: CvdSizeBucketAvailability = !requiresSizeBuckets
    ? "not-required"
    : coveredTotal === 0
      ? "unavailable"
      : coveredTotal === totalBars
        ? "full"
        : "partial";
  const missingTotal = Math.max(0, totalBars - coveredTotal);
  const ratio = totalBars > 0 ? coveredTotal / totalBars : 0;
  const prepared = prepareMultiSeries(ctx, plotSeries, {
    scaleMode: "signed-zero",
    baseline: 0,
    ...(requiresSizeBuckets && visibleCovered === 0
      ? { message: "Trade-size bucket data unavailable; switch CVD Source to Total Delta" }
      : {}),
  });
  if (prepared.meta) {
    if (prepared.status === "no-data" && (!Array.isArray(prepared.meta.series) || prepared.meta.series.length === 0)) {
      prepared.meta.series = plotSeries;
    }
    prepared.meta.bucketMode = ctx.settings.bucketMode ?? "preset";
    prepared.meta.sizeBucketAvailability = availability;
    prepared.meta.sizeBucketTotalBars = totalBars;
    prepared.meta.sizeBucketCoveredBars = coveredTotal;
    prepared.meta.sizeBucketMissingBars = missingTotal;
    prepared.meta.sizeBucketCoverageRatio = ratio;
    prepared.meta.visibleSizeBucketTotalBars = visibleTotal;
    prepared.meta.visibleSizeBucketCoveredBars = visibleCovered;
  }
  return prepared;
}

function sliceFromCheckpoints(
  bars: readonly FootprintBar[],
  groups: readonly BucketGroup[],
  checkpoints: readonly Float64Array[],
  checkpointCount: number,
  stride: number,
  beforeTailCumulative: readonly number[],
  coveredBeforeTail: number,
  lastContributions: readonly number[],
  lastBarCovered: boolean,
  requiresSizeBuckets: boolean,
  ctx: IndicatorDrawContext<CvdIndicatorSettings>,
  start: number,
  end: number,
): { plotSeries: PlotSeries[]; prepared: ReturnType<typeof prepareMultiSeries> } {
  const groupCount = groups.length;
  const lastIndex = bars.length - 1;
  const totalCovered = coveredBeforeTail + (lastIndex >= 0 && lastBarCovered ? 1 : 0);
  const block = checkpointCount > 0 ? Math.min(checkpointCount - 1, Math.floor(start / stride)) : 0;
  const blockStart = block * stride;

  const accum = new Array<number>(groupCount);
  for (let g = 0; g < groupCount; g++) {
    accum[g] = checkpoints[g]?.[block] ?? 0;
  }

  for (let i = blockStart; i < start; i++) {
    const bar = bars[i];
    if (!bar) continue;
    for (let g = 0; g < groupCount; g++) {
      accum[g] += deltaForBar(bar, groups[g].indices, groups[g].subtractIndices);
    }
  }

  const seriesPoints: SeriesPoint[][] = Array.from({ length: groupCount }, () => []);
  let visibleCovered = 0;
  const visibleTotal = Math.max(0, end - start);

  for (let i = start; i < end; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const isTail = i === lastIndex;
    const covered = !requiresSizeBuckets || (isTail ? lastBarCovered : hasSizeBuckets(bar));
    if (covered) visibleCovered += 1;
    for (let g = 0; g < groupCount; g++) {
      if (isTail) {
        accum[g] = beforeTailCumulative[g] + lastContributions[g];
      } else {
        accum[g] += covered ? deltaForBar(bar, groups[g].indices, groups[g].subtractIndices) : 0;
      }
      seriesPoints[g].push({
        index: i,
        time: bar.startTime,
        value: covered ? accum[g] : null,
      });
    }
  }

  const plotSeries: PlotSeries[] = groups.map((group, g) => ({
    key: group.key,
    label: group.label,
    color: group.color,
    style: ctx.settings.plotStyle,
    points: seriesPoints[g],
  }));

  const prepared = buildPreparedWithCoverage(
    ctx,
    plotSeries,
    requiresSizeBuckets,
    bars.length,
    totalCovered,
    visibleTotal,
    visibleCovered,
  );
  return { plotSeries, prepared };
}

function prepareCvdData(ctx: IndicatorDrawContext<CvdIndicatorSettings>) {
  const { start, end } = visibleIndexRange(ctx);
  const bars = ctx.series.listReadonly();
  const groups = groupsForSettings(ctx.settings);
  const requiresSizeBuckets = groups.some((group) => group.indices !== null);
  const calcKey = buildCalcKey(ctx.settings, groups);
  const styleKey = buildStyleKey(ctx.settings, groups);
  const visible = ctx.instance.visible;
  const lastIndex = bars.length - 1;
  const firstBarStart = bars[0]?.startTime;
  const lastBar = lastIndex >= 0 ? bars[lastIndex] : undefined;
  const cached = cvdIncrementalStates.get(ctx.series, ctx.instance.id);

  if (
    cached
    && cached.seriesRevision === ctx.series.revision
    && cached.start === start
    && cached.end === end
    && cached.calcKey === calcKey
    && cached.styleKey === styleKey
    && cached.visible === visible
  ) {
    return cached.prepared;
  }

  const mutation = indicatorSeriesMutation(ctx.series);
  const sameConfig = cached
    && cached.calcKey === calcKey
    && cached.styleKey === styleKey
    && cached.visible === visible;

  // Path 1: Pan / zoom (seriesRevision unchanged, range changed) or metadata-only mutation
  if (
    sameConfig
    && cached.seriesLength === bars.length
    && (cached.seriesRevision === ctx.series.revision
      || (mutation.kind === "metadata" && cached.structureRevision === ctx.series.structureRevision))
  ) {
    if (cached.start === start && cached.end === end) {
      cached.seriesRevision = ctx.series.revision;
      incrementPerformanceCounter("indicator.incremental.hit.cvd");
      return cached.prepared;
    }
    const { plotSeries, prepared } = sliceFromCheckpoints(
      bars,
      groups,
      cached.checkpoints,
      cached.checkpointCount,
      cached.stride,
      cached.beforeTailCumulative,
      cached.coveredBeforeTail,
      cached.lastContributions,
      cached.lastBarCovered,
      requiresSizeBuckets,
      ctx,
      start,
      end,
    );
    cached.start = start;
    cached.end = end;
    cached.seriesRevision = ctx.series.revision;
    cached.plotSeries = plotSeries;
    cached.prepared = prepared;
    incrementPerformanceCounter("indicator.incremental.hit.cvd");
    return prepared;
  }

  // Path 2: In-place tail mutation (same structure & length & lastBarStart)
  if (
    sameConfig
    && mutation.kind === "tail"
    && cached.structureRevision === ctx.series.structureRevision
    && cached.seriesLength === bars.length
    && cached.lastBarStart === lastBar?.startTime
    && lastBar
  ) {
    const nextContributions = groups.map((group) => deltaForBar(lastBar, group.indices, group.subtractIndices));
    const nextBarCovered = !requiresSizeBuckets || hasSizeBuckets(lastBar);
    const sameRange = cached.start === start && cached.end === end;
    const sameTailCoverage = nextBarCovered === cached.lastBarCovered;

    cached.lastContributions = nextContributions;
    cached.lastBarCovered = nextBarCovered;
    cached.seriesRevision = ctx.series.revision;

    if (sameRange && sameTailCoverage && lastIndex >= start && lastIndex < end && cached.prepared.status === "ok") {
      for (let i = 0; i < cached.plotSeries.length; i++) {
        const points = cached.plotSeries[i].points;
        const point = points[points.length - 1];
        if (point?.index === lastIndex) {
          point.value = nextBarCovered ? cached.beforeTailCumulative[i] + nextContributions[i] : null;
        }
      }
      const totalCovered = cached.coveredBeforeTail + (nextBarCovered ? 1 : 0);
      const prevVisCovered = Number(cached.prepared.meta?.visibleSizeBucketCoveredBars ?? 0);
      cached.prepared = buildPreparedWithCoverage(
        ctx,
        cached.plotSeries,
        requiresSizeBuckets,
        bars.length,
        totalCovered,
        Math.max(0, end - start),
        prevVisCovered,
      );
      incrementPerformanceCounter("indicator.incremental.hit.cvd");
      return cached.prepared;
    }

    const { plotSeries, prepared } = sliceFromCheckpoints(
      bars,
      groups,
      cached.checkpoints,
      cached.checkpointCount,
      cached.stride,
      cached.beforeTailCumulative,
      cached.coveredBeforeTail,
      nextContributions,
      nextBarCovered,
      requiresSizeBuckets,
      ctx,
      start,
      end,
    );
    cached.start = start;
    cached.end = end;
    cached.plotSeries = plotSeries;
    cached.prepared = prepared;
    incrementPerformanceCounter("indicator.incremental.hit.cvd");
    return prepared;
  }

  // Path 3: Clean single-bar tail append (bars.length === cached.seriesLength + 1, intact history)
  if (
    sameConfig
    && mutation.kind === "structure"
    && cached.resetEpoch === ctx.series.resetEpoch
    && bars.length === cached.seriesLength + 1
    && bars.length >= 2
    && firstBarStart === cached.firstBarStart
    && bars[bars.length - 2]?.startTime === cached.lastBarStart
    && lastBar
  ) {
    const prevTail = bars[bars.length - 2]!;
    const prevTailCovered = !requiresSizeBuckets || hasSizeBuckets(prevTail);
    const nextBeforeTail = new Array<number>(groups.length);
    for (let g = 0; g < groups.length; g++) {
      nextBeforeTail[g] = cached.beforeTailCumulative[g] + (prevTailCovered ? deltaForBar(prevTail, groups[g].indices, groups[g].subtractIndices) : 0);
    }
    const nextCoveredBeforeTail = cached.coveredBeforeTail + (prevTailCovered ? 1 : 0);
    const needCheckpoint = lastIndex % cached.stride === 0;
    const nextCheckpointIdx = Math.floor(lastIndex / cached.stride);
    const fitsCapacity = !needCheckpoint || nextCheckpointIdx < cached.checkpoints[0]!.length;

    if (fitsCapacity) {
      if (needCheckpoint && nextCheckpointIdx >= cached.checkpointCount) {
        for (let g = 0; g < groups.length; g++) {
          cached.checkpoints[g]![nextCheckpointIdx] = nextBeforeTail[g];
        }
        cached.checkpointCount = nextCheckpointIdx + 1;
      }
      const nextContributions = groups.map((group) => deltaForBar(lastBar, group.indices, group.subtractIndices));
      const nextBarCovered = !requiresSizeBuckets || hasSizeBuckets(lastBar);
      const { plotSeries, prepared } = sliceFromCheckpoints(
        bars,
        groups,
        cached.checkpoints,
        cached.checkpointCount,
        cached.stride,
        nextBeforeTail,
        nextCoveredBeforeTail,
        nextContributions,
        nextBarCovered,
        requiresSizeBuckets,
        ctx,
        start,
        end,
      );
      cached.seriesRevision = ctx.series.revision;
      cached.structureRevision = ctx.series.structureRevision;
      cached.seriesLength = bars.length;
      cached.lastBarStart = lastBar.startTime;
      cached.start = start;
      cached.end = end;
      cached.beforeTailCumulative = nextBeforeTail;
      cached.coveredBeforeTail = nextCoveredBeforeTail;
      cached.lastContributions = nextContributions;
      cached.lastBarCovered = nextBarCovered;
      cached.plotSeries = plotSeries;
      cached.prepared = prepared;
      incrementPerformanceCounter("indicator.incremental.hit.cvd");
      return prepared;
    }
  }

  // Path 4: Full checkpoint rebuild + visible slice
  const groupCount = groups.length;
  const stride = Math.max(MIN_CHECKPOINT_STRIDE, Math.ceil(Math.max(1, bars.length) / MAX_CHECKPOINTS));
  const checkpointCount = Math.max(1, Math.floor(Math.max(0, lastIndex) / stride) + 1);
  const allocCheckpoints = Math.min(MAX_CHECKPOINTS + 16, Math.max(checkpointCount + 16, checkpointCount));
  const checkpoints = Array.from({ length: groupCount }, () => new Float64Array(allocCheckpoints));

  const running = new Array<number>(groupCount).fill(0);
  let coveredRunning = 0;
  for (let i = 0; i < lastIndex; i++) {
    if (i % stride === 0) {
      const b = i / stride;
      for (let g = 0; g < groupCount; g++) checkpoints[g]![b] = running[g];
    }
    const bar = bars[i];
    if (!bar) continue;
    const covered = !requiresSizeBuckets || hasSizeBuckets(bar);
    if (covered) {
      coveredRunning += 1;
      for (let g = 0; g < groupCount; g++) {
        running[g] += deltaForBar(bar, groups[g].indices, groups[g].subtractIndices);
      }
    }
  }
  if (lastIndex >= 0 && lastIndex % stride === 0) {
    const b = lastIndex / stride;
    for (let g = 0; g < groupCount; g++) checkpoints[g]![b] = running[g];
  }

  const beforeTailCumulative = running;
  const coveredBeforeTail = coveredRunning;
  const lastContributions = groups.map((group) => deltaForBar(lastBar, group.indices, group.subtractIndices));
  const lastBarCovered = lastBar ? (!requiresSizeBuckets || hasSizeBuckets(lastBar)) : false;

  const { plotSeries, prepared } = sliceFromCheckpoints(
    bars,
    groups,
    checkpoints,
    checkpointCount,
    stride,
    beforeTailCumulative,
    coveredBeforeTail,
    lastContributions,
    lastBarCovered,
    requiresSizeBuckets,
    ctx,
    start,
    end,
  );

  cvdIncrementalStates.set(ctx.series, ctx.instance.id, {
    calcKey,
    styleKey,
    visible,
    requiresSizeBuckets,
    seriesRevision: ctx.series.revision,
    structureRevision: ctx.series.structureRevision,
    resetEpoch: ctx.series.resetEpoch,
    seriesLength: bars.length,
    firstBarStart,
    lastBarStart: lastBar?.startTime,
    start,
    end,
    stride,
    checkpointCount,
    checkpoints,
    beforeTailCumulative,
    coveredBeforeTail,
    lastContributions,
    lastBarCovered,
    plotSeries,
    prepared,
  });
  incrementPerformanceCounter("indicator.incremental.full.cvd");
  return prepared;
}

function groupsForSettings(settings: CvdIndicatorSettings): BucketGroup[] {
  const mode = settings.bucketMode ?? "preset";
  if (mode === "total") return [{ key: "total", label: "CVD", color: stringSetting(settings, "lineColor", uiColor.info), indices: null }];
  if (mode === "custom") {
    const indices = parseBucketIndices(settings.customBuckets);
    return [{ key: "custom", label: `CVD ${indices.map((item) => item + 1).join("/") || "all"}`, color: stringSetting(settings, "lineColor", uiColor.info), indices: indices.length ? indices : null }];
  }
  if (mode === "apex") {
    return [{ key: "apex", label: "Apex $1M+", color: stringSetting(settings, "whaleColor", uiColor.sell), indices: APEX_BUCKETS }];
  }
  if (mode === "apex-minus-retail") {
    return [{
      key: "apexMinusRetail",
      label: "Apex - Retail",
      color: stringSetting(settings, "lineColor", uiColor.info),
      indices: APEX_BUCKETS,
      subtractIndices: RETAIL_BUCKETS,
    }];
  }
  return [
    { key: "retail", label: "Retail <10k", color: stringSetting(settings, "retailColor", uiColor.info), indices: RETAIL_BUCKETS },
    { key: "mid", label: "Mid 10k-100k", color: stringSetting(settings, "midColor", uiColor.warn), indices: MID_BUCKETS },
    { key: "whale", label: "Whale 100k+", color: stringSetting(settings, "whaleColor", uiColor.sell), indices: WHALE_BUCKETS },
  ];
}

function deltaForBar(
  bar: FootprintBar | undefined,
  indices: readonly number[] | null,
  subtractIndices?: readonly number[],
): number {
  if (!bar) return 0;
  if (!indices) return bar.delta;
  const buckets = bar.deltaBySize;
  if (!Array.isArray(buckets) || buckets.length === 0) return 0;
  let sum = 0;
  for (const index of indices) {
    const value = buckets[index];
    if (Number.isFinite(value)) sum += value;
  }
  if (subtractIndices) {
    for (const index of subtractIndices) {
      const value = buckets[index];
      if (Number.isFinite(value)) sum -= value;
    }
  }
  return sum;
}

function parseBucketIndices(value: unknown): number[] {
  if (typeof value !== "string") return [];
  return [...new Set(value.split(/[,\s]+/).map((item) => Math.floor(Number(item) - 1)).filter((item) => item >= 0 && item < SIZE_BUCKET_COUNT_V1))];
}

export const cvdIndicatorDefinition: IndicatorDefinition<CvdIndicatorSettings> = {
  type: "cvd",
  name: "CVD",
  category: "flow",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: 116,
  defaultSettings: () => defaultPaneSettings({
    plotStyle: "line",
    lineWidth: 2,
    lineColor: uiColor.info,
    retailColor: uiColor.info,
    midColor: uiColor.warn,
    whaleColor: uiColor.sell,
    bucketMode: "preset",
    customBuckets: "1,2,3",
    showScaleLabel: true,
  }) as CvdIndicatorSettings,
  settingsSchema: {
    sections: [
      {
        title: "Buckets",
        titleKey: "indicator.cvd.section.buckets",
        fields: [
          { kind: "select", key: "bucketMode", label: "CVD Source", labelKey: "indicator.cvd.bucketMode", description: "Groups CVD by trade-notional size. Buckets 1–10 cover <1k, 1k–10k, 10k–25k, 25k–50k, 50k–100k, 100k–250k, 250k–500k, 500k–1m, 1m–5m, and 5m+ USD. Bars without size-bucket data are shown as unavailable rather than falling back to total delta.", descriptionKey: "indicator.cvd.bucketMode.description", options: [{ label: "Total Delta", value: "total", labelKey: "indicator.cvd.bucketMode.total" }, { label: "Retail / Mid / Whale", value: "preset", labelKey: "indicator.cvd.bucketMode.preset" }, { label: "Apex $1M+", value: "apex", labelKey: "indicator.cvd.bucketMode.apex" }, { label: "Apex - Retail Spread", value: "apex-minus-retail", labelKey: "indicator.cvd.bucketMode.apexMinusRetail" }, { label: "Custom Buckets", value: "custom", labelKey: "indicator.cvd.bucketMode.custom" }], requiresRecalc: true },
          { kind: "text", key: "customBuckets", label: "Custom Buckets (1-10)", labelKey: "indicator.cvd.customBuckets", description: "Enter bucket numbers 1–10 separated by commas or spaces.", descriptionKey: "indicator.cvd.customBuckets.description", visibleWhen: { key: "bucketMode", values: ["custom"] }, requiresRecalc: true },
        ],
      },
      {
        title: "Appearance",
        titleKey: "indicator.common.section.appearance",
        fields: [
          { kind: "select", key: "plotStyle", label: "Plot Style", labelKey: "indicator.common.plotStyle", options: [{ label: "Line", value: "line", labelKey: "indicator.common.plotStyle.line" }, { label: "Histogram", value: "histogram", labelKey: "indicator.common.plotStyle.histogram" }, { label: "Area", value: "area", labelKey: "indicator.common.plotStyle.area" }] },
          { kind: "color", key: "lineColor", label: "Total/Custom Color", labelKey: "indicator.cvd.lineColor" },
          { kind: "color", key: "retailColor", label: "Retail Color", labelKey: "indicator.cvd.retailColor" },
          { kind: "color", key: "midColor", label: "Mid Color", labelKey: "indicator.cvd.midColor" },
          { kind: "color", key: "whaleColor", label: "Whale Color", labelKey: "indicator.cvd.whaleColor" },
          ...standardAppearanceFields(),
        ],
      },
    ],
  },
  getHeaderLabel: ({ settings, prepared }) => {
    if (settings.showPlotLabel === false) return "";
    const availability = prepared?.meta?.sizeBucketAvailability;
    if (availability === "unavailable") return "CVD (no size buckets)";
    if (availability === "partial") return "CVD (partial size buckets)";
    return "CVD";
  },
  prepareCache: "series-range", prepareData: prepareCvdData,
  drawSubPane: drawMultiSeries,
};
