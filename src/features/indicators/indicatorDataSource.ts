import type { CoinalyzeDerivativeRequestInput, CoinalyzeDerivativeSeriesState } from "./metricContracts.js";
import type { FuturesPositioningRequestInput, FuturesPositioningSeriesState } from "./metricContracts.js";
import type {
  LiquidationClustersRequestInput,
  LiquidationClustersState,
  LiquidationModelRequestInput,
  LiquidationModelSeriesState,
  LiquidationRequestInput,
  LiquidationSeriesState,
  LiveTradeEventsRequest,
  LiveTradeThresholdEvaluation,
  LiveTradeThresholdRequest,
  OpenInterestRequestInput,
  OpenInterestSeriesState,
  VenueFundingRequestInput,
  VenueFundingSeriesState,
  WhaleCrowdRequestInput,
  WhaleCrowdSeriesState,
} from "./metricContracts.js";
import type { GexWallSurface } from "./gexWall.js";
import type { OptionsVolTermPoint, OptionsVolTermSnapshot } from "../../core/analysis/expectedMove.js";
import { configureAnalysisOpenInterestRequester } from "../../core/render/analysisDrawings.js";

export type { OptionsVolTermPoint, OptionsVolTermSnapshot };

export interface OptionsGexSurfaceRequest {
  base: "BTC" | "ETH" | "SOL" | "HYPE" | "XRP";
  maxExpiryDays: number;
}

export interface OptionsVolTermRequest {
  base: "BTC" | "ETH";
  maxExpiryDays?: number;
}

/**
 * Market data behind the indicators that do not draw from the chart's own
 * bars. The engine does not fetch it; the host application supplies the
 * source before mounting a chart. The series requests return the cached state
 * at once and call `onUpdate` when it changes.
 */
export interface IndicatorDataSource {
  requestLiquidationSeries(input: LiquidationRequestInput): LiquidationSeriesState;
  requestCoinalyzeDerivativeSeries(input: CoinalyzeDerivativeRequestInput): CoinalyzeDerivativeSeriesState;
  requestFuturesPositioningSeries(input: FuturesPositioningRequestInput): FuturesPositioningSeriesState;
  requestOpenInterestSeries?(input: OpenInterestRequestInput): OpenInterestSeriesState;
  requestVenueFundingSeries?(input: VenueFundingRequestInput): VenueFundingSeriesState;
  requestWhaleCrowdSeries?(input: WhaleCrowdRequestInput): WhaleCrowdSeriesState;
  fetchOptionsGexSurface(request: OptionsGexSurfaceRequest, signal?: AbortSignal): Promise<GexWallSurface>;
  fetchOptionsVolTerm?(request: OptionsVolTermRequest, signal?: AbortSignal): Promise<OptionsVolTermSnapshot>;
  requestLiquidationClusters?(input: LiquidationClustersRequestInput): LiquidationClustersState;
  requestLiquidationModel?(input: LiquidationModelRequestInput): LiquidationModelSeriesState;
  subscribeLiveTradeEvents?(input: LiveTradeEventsRequest): () => void;
  evaluateLiveTradeThresholds?(request: LiveTradeThresholdRequest): readonly LiveTradeThresholdEvaluation[] | null;
}

let configured: IndicatorDataSource | null = null;

export function configureIndicatorDataSource(source: IndicatorDataSource): void {
  configured = source;
  configureAnalysisOpenInterestRequester(
    source.requestOpenInterestSeries
      ? (input) => source.requestOpenInterestSeries!(input)
      : undefined,
  );
}

export function indicatorDataSource(): IndicatorDataSource {
  if (configured === null) {
    throw new Error("indicator data source is not configured; call configureIndicatorDataSource() before mounting a chart");
  }
  return configured;
}
