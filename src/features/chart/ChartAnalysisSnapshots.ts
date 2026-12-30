// The analysis snapshot of a chart, kept until something it reports changes.
import type { ChartPanelState } from "../../core/chartPanelState.js";
import type { AnalysisContext } from "../../core/analysisContext.js";
import type {
  AnalysisTpoProfileSnapshot,
  ChartAnalysisSnapshot,
  AnalysisSnapshotOptions,
} from "../../core/analysisSnapshot.js";
import type { Drawing } from "../../core/drawingTypes.js";
import { isPatternTool } from "../drawings/drawingPrimitives.js";
import { extendedDrawingTools } from "../drawings/extendedDrawingToolsLoader.js";
import type { ChartRuntimeServices } from "./ChartServicePorts.js";
import type { ChartDataPipeline } from "./ChartDataPipeline.js";
import type { View } from "../../core/engine/view.js";
import {
  settings,
  type ResolvedTpoOrderFlowProfileSettings,
  type SessionWindow,
} from "../../core/settings.js";
import { sessionWindowsKey } from "../../core/analysis/sessionWindows.js";
import type { ChartReplayCoordinator } from "./ChartReplayCoordinator.js";
import type { ChartSyncController } from "./ChartSyncController.js";
import type { ChartIndicatorController } from "./ChartIndicatorController.js";
import { buildChartAnalysisSnapshot, copyAnalysisSnapshot, countClosedBars } from "./analysisSnapshot.js";
import { buildTpoProfileGroups, effectiveTpoBracketMs } from "../../core/analysis/tpoProfile.js";
import { calculateTpoSessionOrderFlowProfile } from "../../core/analysis/tpoOrderFlowProfile.js";
import { tOr } from "../../core/chartLocaleFallbacks.js";
import type { ChartFootprintCellDemand } from "./ChartFootprintCellDemand.js";

/** What a pattern drawing's snapshot reads besides its points, the module that fills it included. */
function patternSignature(drawing: Drawing): string {
  if (!isPatternTool(drawing.type)) return "";
  const { harmonicPattern, ratioTolerance, waveDegree, waveDiagonal, pointLabels, openPrice } = drawing;
  return `:${JSON.stringify([extendedDrawingTools() !== null, harmonicPattern, ratioTolerance, waveDegree, waveDiagonal, pointLabels, openPrice])}`;
}

/** What the analysis snapshot reads from its chart. */
export interface ChartAnalysisSnapshotsHost {
  readonly panelId: string;
  readonly state: ChartPanelState;
  readonly svc: Pick<ChartRuntimeServices, "getAnalysisRevisionSnapshot">;
  readonly view: View;
  readonly pipeline: Pick<ChartDataPipeline, "series" | "intervalMs">;
  readonly sessionWindows: readonly SessionWindow[] | null;
  readonly tpoMergeLeftSessionStarts: ReadonlySet<number>;
  readonly indicatorController: Pick<ChartIndicatorController, "listInstances" | "getAnalysisSnapshots">;
  readonly replayCoordinator: Pick<ChartReplayCoordinator, "isActive">;
  readonly syncController: Pick<ChartSyncController, "getVisibleTimeRange">;
  readonly cellDemand: Pick<ChartFootprintCellDemand, "noteAnalysisSnapshot">;
  analysisContextForChart(): AnalysisContext;
  getTpoOrderFlowProfile(): ResolvedTpoOrderFlowProfileSettings;
}

export class ChartAnalysisSnapshots {
  private selectionGeneration = 0;
  private cache: {
    readonly snapshot: ChartAnalysisSnapshot;
    readonly market: string;
    readonly timeframe: string;
    readonly intervalMs: number;
    readonly seriesRevision: number;
    readonly cellsRevision: number;
    readonly seriesResetEpoch: number;
    readonly closedCount: number;
    readonly selectionGeneration: number;
    readonly analysisSignature: string;
    readonly drawingsSignature: string;
    readonly indicatorsSignature: string;
    readonly tpoSignature: string;
    readonly timeRangeFrom: number | undefined;
    readonly timeRangeTo: number | undefined;
    readonly priceRangeLow: number | undefined;
    readonly priceRangeHigh: number | undefined;
    readonly optionsSignature: string;
  } | null = null;

  constructor(private readonly host: ChartAnalysisSnapshotsHost) {}

  /** The market or timeframe changed. */
  noteSelection(): void { this.selectionGeneration++; }

  take(options: AnalysisSnapshotOptions): ChartAnalysisSnapshot {
    if (this.host.replayCoordinator.isActive()) throw new Error("AI analysis is unavailable during replay");
    this.host.cellDemand.noteAnalysisSnapshot();
    const now = options.now ?? Date.now();
    const series = this.host.pipeline.series;
    const closedCount = countClosedBars(series.listReadonly(), this.host.pipeline.intervalMs, now);

    const runtimeTimeRange = options.visibleTimeRange ?? this.host.syncController.getVisibleTimeRange() ?? undefined;
    const priceRange = this.host.view.area.height > 1 ? this.host.view.priceRange() : null;
    const runtimePriceRange = options.visiblePriceRange ?? (priceRange ? {
      low: priceRange.minValue(),
      high: priceRange.maxValue(),
    } : undefined);

    const analysisCtx = this.host.analysisContextForChart();
    const analysisRevision = this.host.svc.getAnalysisRevisionSnapshot(this.host.state.market);
    const tpoSnapshot = this.host.state.chartType === "tpo" ? {
      period: this.host.state.tpoProfilePeriod ?? settings.tpoProfilePeriod,
      bracketSize: this.host.state.tpoBracketSize ?? settings.tpoBracketSize,
      priceStep: series.config.priceStep,
      valueAreaPercent: analysisCtx.profileSettings.valueAreaPercent,
      partialLabel: tOr("analysis.tpo.partial"),
      mergeLeftSessionStarts: [...this.host.tpoMergeLeftSessionStarts].sort((a, b) => a - b),
      sessionWindows: this.host.sessionWindows ?? undefined,
      orderFlow: this.host.getTpoOrderFlowProfile(),
    } : null;
    const tpoOrderFlowKey = tpoSnapshot?.orderFlow.enabled
      ? `ofp:${tpoSnapshot.orderFlow.metric}:${tpoSnapshot.orderFlow.side}:${tpoSnapshot.orderFlow.allowOhlcvEstimate ? 1 : 0}`
      : "ofp:0";
    const tpoSignature = tpoSnapshot
      ? [tpoSnapshot.period, tpoSnapshot.bracketSize, tpoSnapshot.priceStep, tpoSnapshot.valueAreaPercent, tpoSnapshot.partialLabel, tpoOrderFlowKey, ...tpoSnapshot.mergeLeftSessionStarts].join(":")
        + (tpoSnapshot.period === "session" ? `:${sessionWindowsKey(tpoSnapshot.sessionWindows)}` : "")
      : "";

    const excludedIdsKey = options.excludedSourceIds ? Array.from(options.excludedSourceIds).sort().join(",") : "";
    const optionsSignature = `${options.maxCandles ?? ""}:${options.maxLevelsAndDrawings ?? ""}:${options.maxIndicatorSamples ?? ""}:${options.maxBytes ?? ""}:${options.includeHiddenSources ?? false}:${excludedIdsKey}`;

    const rawDrawings = analysisCtx.drawings?.listForMarket ? analysisCtx.drawings.listForMarket(this.host.state.market) : [];
    const drawingsSignature = rawDrawings.length === 0
      ? "0"
      : rawDrawings.map((d) => `${d.id}:${d.type}:${d.visible ?? true}:${d.points?.map((p) => `${p.time},${p.price}`).join(",") ?? ""}${patternSignature(d)}`).join(";");

    const indicatorInstances = this.host.indicatorController.listInstances();
    const indicatorsSignature = indicatorInstances.length === 0
      ? "0"
      // Settings are part of the key: a changed metric or period must not reuse the old snapshot.
      : indicatorInstances.map((inst) => `${inst.id}:${inst.type}:${inst.visible ?? true}:${JSON.stringify(inst.settings ?? null)}`).join(";");

    // The whole revision: a new run or another failed period can keep the revision and status.
    const analysisSignature = JSON.stringify(analysisRevision);

    const cached = this.cache;
    if (
      cached
      && cached.market === this.host.state.market
      && cached.timeframe === this.host.state.timeframe
      && cached.intervalMs === this.host.pipeline.intervalMs
      && cached.seriesRevision === series.revision
      && cached.cellsRevision === series.cellsRevision
      && cached.seriesResetEpoch === series.resetEpoch
      && cached.closedCount === closedCount
      && cached.selectionGeneration === this.selectionGeneration
      && cached.analysisSignature === analysisSignature
      && cached.timeRangeFrom === runtimeTimeRange?.from
      && cached.timeRangeTo === runtimeTimeRange?.to
      && cached.priceRangeLow === runtimePriceRange?.low
      && cached.priceRangeHigh === runtimePriceRange?.high
      && cached.optionsSignature === optionsSignature
      && cached.drawingsSignature === drawingsSignature
      && cached.indicatorsSignature === indicatorsSignature
      && cached.tpoSignature === tpoSignature
    ) {
      return copyAnalysisSnapshot(cached.snapshot, now);
    }

    let analysisRange: [number, number] = [Math.max(0, closedCount - 100), closedCount];
    if (runtimeTimeRange && closedCount > 0) {
      const fromTime = Math.min(runtimeTimeRange.from, runtimeTimeRange.to);
      const toTime = Math.max(runtimeTimeRange.from, runtimeTimeRange.to);
      const fromIndex = Math.max(0, Math.min(closedCount, Math.floor(series.indexOfTime(fromTime))));
      const toIndex = Math.max(fromIndex, Math.min(closedCount, Math.ceil(series.indexOfTime(toTime)) + 1));
      if (toIndex > fromIndex) analysisRange = [fromIndex, toIndex];
    }
    const visibleSampleCount = Math.max(1, analysisRange[1] - analysisRange[0]);
    const tpoGroupSet = tpoSnapshot
      ? buildTpoProfileGroups(
        series.listReadonly(),
        analysisRange[0],
        analysisRange[1],
        tpoSnapshot.period,
        effectiveTpoBracketMs(tpoSnapshot.bracketSize, this.host.pipeline.intervalMs),
        this.host.pipeline.intervalMs,
        tpoSnapshot.priceStep,
        tpoSnapshot.valueAreaPercent,
        new Set(tpoSnapshot.mergeLeftSessionStarts),
        tpoSnapshot.sessionWindows,
      )
      : null;
    const tpoProfiles = tpoSnapshot && tpoGroupSet
      ? tpoGroupSet.groups.map((group): AnalysisTpoProfileSnapshot => {
        // CE #571: the order-flow profile's own volume levels, in their own field.
        const evictedInGroup = Boolean(
          series.evictedCellBarCount > 0
          && typeof series.hasEvictedCellsInRange === "function"
          && series.listReadonly()[group.firstIdx]
          && series.listReadonly()[group.lastIdx]
          && series.hasEvictedCellsInRange(
            series.listReadonly()[group.firstIdx]!.startTime,
            series.listReadonly()[group.lastIdx]!.startTime,
          ),
        );
        const ofp = tpoSnapshot.orderFlow.enabled
          ? calculateTpoSessionOrderFlowProfile(series.listReadonly(), group, (index) => tpoGroupSet.brackets[index], {
            metric: tpoSnapshot.orderFlow.metric,
            side: tpoSnapshot.orderFlow.side,
            priceStep: tpoSnapshot.priceStep,
            valueAreaPercent: tpoSnapshot.valueAreaPercent,
            allowOhlcvEstimate: evictedInGroup ? false : tpoSnapshot.orderFlow.allowOhlcvEstimate,
            ...(tpoSnapshot.period === "session" ? { sessionWindows: tpoSnapshot.sessionWindows ?? [] } : {}),
          }).volumeLevels
          : null;
        return {
          sessionStarts: [...group.sessionStarts],
          status: group.partial ? "partial" as const : "complete" as const,
          ...(group.partial ? { label: tpoSnapshot.partialLabel } : {}),
          poc: group.result.poc,
          vah: group.result.vah,
          val: group.result.val,
          ...(ofp ? {
            orderFlowLevels: {
              poc: evictedInGroup ? null : ofp.poc,
              vah: evictedInGroup ? null : ofp.vah,
              val: evictedInGroup ? null : ofp.val,
              status: evictedInGroup ? "missing" as const : ofp.estimated ? "estimated" as const : ofp.missingData ? "missing" as const : "complete" as const,
            },
          } : {}),
        };
      })
      : undefined;
    const indicators = this.host.indicatorController.getAnalysisSnapshots(
      series,
      analysisRange,
      options.maxIndicatorSamples ?? visibleSampleCount,
    );
    const snapshot = buildChartAnalysisSnapshot({
      panelId: this.host.panelId,
      market: this.host.state.market,
      timeframe: this.host.state.timeframe,
      intervalMs: this.host.pipeline.intervalMs,
      selectionGeneration: this.selectionGeneration,
      series,
      analysis: analysisCtx,
      analysisRevision,
      indicators,
      ...(tpoProfiles ? { tpoProfiles } : {}),
      options: {
        ...options,
        now,
        ...(runtimeTimeRange ? { visibleTimeRange: runtimeTimeRange } : {}),
        ...(runtimePriceRange ? { visiblePriceRange: runtimePriceRange } : {}),
      },
    });

    this.cache = {
      snapshot,
      market: this.host.state.market,
      timeframe: this.host.state.timeframe,
      intervalMs: this.host.pipeline.intervalMs,
      seriesRevision: series.revision,
      cellsRevision: series.cellsRevision,
      seriesResetEpoch: series.resetEpoch,
      closedCount,
      selectionGeneration: this.selectionGeneration,
      analysisSignature,
      drawingsSignature,
      indicatorsSignature,
      tpoSignature,
      timeRangeFrom: runtimeTimeRange?.from,
      timeRangeTo: runtimeTimeRange?.to,
      priceRangeLow: runtimePriceRange?.low,
      priceRangeHigh: runtimePriceRange?.high,
      optionsSignature,
    };

    return copyAnalysisSnapshot(snapshot, now);
  }
}
