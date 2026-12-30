// Browser test harness: a page with the chart engine on it and nothing behind it except a JSON
// `/history` endpoint the tests answer with Playwright routes. Specs import this module from the
// page and mount charts with `mountChart`.
import type { ChartPanelState, ChartType } from "../src/core/chartPanelState.js";
import { mountChartRuntime, type ChartMountHandle, type MountChartRuntimeOptions } from "../src/features/chart/ChartRuntime.js";
import type { ChartRuntimeServices } from "../src/features/chart/ChartServicePorts.js";
import type { ChartSurfaceModel } from "../src/features/chart/chartSurfaceModel.js";
import { createIndicatorPaneHeadersModel } from "../src/features/indicators/indicatorPaneHeaders.js";
import { createHarnessServices, type HarnessServices } from "./services.js";

export * from "./ports.js";

// --- Mounting ------------------------------------------------------------------

export type { ChartMountHandle };

export function createChartSurfaceModel(): ChartSurfaceModel {
  return {
    status: "loading",
    historyOverlay: false,
    historyBackground: false,
    indicatorHeaders: createIndicatorPaneHeadersModel(),
  };
}

export function mountChart(
  root: HTMLElement,
  state: ChartPanelState,
  services: ChartRuntimeServices,
  panelId: string,
  surface: ChartSurfaceModel = createChartSurfaceModel(),
  onStateChange?: (next: ChartPanelState) => void,
  options?: MountChartRuntimeOptions,
): ChartMountHandle {
  return mountChartRuntime(root, state, services, panelId, surface, onStateChange, options);
}

// `/harness/?chart=<market>&timeframe=<tf>&type=<chartType>&priceStep=<step>[&priceStepResolved=0]` mounts one chart that fills
// the window, with the default harness services, as panel "harness-chart".
export let harnessChart: { panelId: string; root: HTMLElement; handle: ChartMountHandle; services: HarnessServices } | undefined;

const params = new URLSearchParams(location.search);
const market = params.get("chart");
if (market) {
  const root = document.createElement("div");
  root.className = "harness-chart";
  root.style.cssText = "position:fixed;inset:0;overflow:hidden;";
  document.body.appendChild(root);
  const priceStep = Number(params.get("priceStep"));
  const services = createHarnessServices({
    ...(priceStep > 0 ? { priceStep } : {}),
    priceStepResolved: params.get("priceStepResolved") !== "0",
  });
  const panelId = "harness-chart";
  const handle = mountChart(root, {
    type: "chart",
    market,
    timeframe: params.get("timeframe") ?? "15m",
    scaleMode: "linear",
    chartType: (params.get("type") ?? "footprint") as ChartType,
    candles: true,
  } as ChartPanelState, services, panelId);
  harnessChart = { panelId, root, handle, services };
}

(window as Window & { __chartHarnessReady?: boolean }).__chartHarnessReady = true;
