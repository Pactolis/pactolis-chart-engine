/**
 * Per-resource memory estimates for `getDiagnostics({ memory: true })`.
 *
 * Every value is an estimate built from counters the chart already keeps (bars, cells,
 * cached ranges, drawings, reserved bytes); nothing here measures the JavaScript heap or
 * the GPU. The estimate is only computed when a host asks for it, so the frame loop pays
 * nothing. Peaks are the highest estimate seen by those calls since the chart was created
 * or since the last {@link ChartMemoryPeakTracker.reset}.
 */

/** Resources reported in the memory section, in a fixed order. */
export const CHART_MEMORY_RESOURCE_IDS = [
  "footprint-series",
  "heatmap-cells",
  "heatmap-raster-cache",
  "heatmap-gpu-texture",
  "indicator-caches",
  "drawings",
] as const;

export type ChartMemoryResourceId = (typeof CHART_MEMORY_RESOURCE_IDS)[number];

/**
 * Bytes per counted item. Rough V8 object sizes: a bar object with its fields, its cell map
 * and its slot in the series index; a cell object with its map entry; one cached indicator
 * sample (a few numbers per bar); one drawing with its style and one stored point.
 */
export const CHART_MEMORY_ESTIMATE_BYTES = Object.freeze({
  footprintBar: 280,
  footprintCell: 96,
  indicatorEntry: 256,
  indicatorSample: 64,
  drawing: 512,
  drawingPoint: 48,
});

/** Counter inputs a runtime collects when asked. `null` means the runtime does not own that resource. */
export interface ChartMemoryInputs {
  readonly footprintBars: number;
  readonly footprintCells: number;
  /** Order book heatmap cache: bars, cells and its own byte estimate. */
  readonly heatmap: { readonly bars: number; readonly cells: number; readonly estimatedBytes: number } | null;
  /** CPU raster cache bytes reserved by the order book heatmap. */
  readonly heatmapRasterBytes: number | null;
  /** GPU bytes reserved by the heatmap texture path of the active backend. */
  readonly heatmapGpuBytes: number | null;
  /** Prepared indicator data: cached entries and the bars they cover. */
  readonly indicators: { readonly entries: number; readonly samples: number } | null;
  /** Drawings and stored points, undo/redo snapshots included. */
  readonly drawings: { readonly drawings: number; readonly points: number } | null;
}

export interface ChartMemoryResourceEstimate {
  readonly id: ChartMemoryResourceId;
  /** False when this runtime does not hold the resource (bytes and count are then 0). */
  readonly available: boolean;
  /** Items counted for the estimate (bars+cells, cells, bytes, entries, drawings). */
  readonly count: number;
  readonly bytes: number;
}

export interface ChartMemoryResource extends ChartMemoryResourceEstimate {
  readonly peakBytes: number;
}

export interface ChartMemoryDiagnostics {
  /** Always true: the values come from counters, not from a heap or GPU measurement. */
  readonly estimated: true;
  readonly totalBytes: number;
  readonly peakTotalBytes: number;
  readonly resources: readonly ChartMemoryResource[];
}

function safeCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Turn counters into per-resource byte estimates. Pure; no side effects. */
export function estimateChartMemory(inputs: ChartMemoryInputs): ChartMemoryResourceEstimate[] {
  const b = CHART_MEMORY_ESTIMATE_BYTES;
  const bars = safeCount(inputs.footprintBars);
  const cells = safeCount(inputs.footprintCells);
  const heatmap = inputs.heatmap;
  const raster = inputs.heatmapRasterBytes;
  const gpu = inputs.heatmapGpuBytes;
  const indicators = inputs.indicators;
  const drawings = inputs.drawings;
  return [
    {
      id: "footprint-series",
      available: true,
      count: bars + cells,
      bytes: bars * b.footprintBar + cells * b.footprintCell,
    },
    {
      id: "heatmap-cells",
      available: heatmap !== null,
      count: heatmap ? safeCount(heatmap.cells) : 0,
      bytes: heatmap ? safeCount(heatmap.estimatedBytes) : 0,
    },
    {
      id: "heatmap-raster-cache",
      available: raster !== null,
      count: safeCount(raster),
      bytes: safeCount(raster),
    },
    {
      id: "heatmap-gpu-texture",
      available: gpu !== null,
      count: safeCount(gpu),
      bytes: safeCount(gpu),
    },
    {
      id: "indicator-caches",
      available: indicators !== null,
      count: indicators ? safeCount(indicators.entries) : 0,
      bytes: indicators ? safeCount(indicators.entries) * b.indicatorEntry + safeCount(indicators.samples) * b.indicatorSample : 0,
    },
    {
      id: "drawings",
      available: drawings !== null,
      count: drawings ? safeCount(drawings.drawings) : 0,
      bytes: drawings ? safeCount(drawings.drawings) * b.drawing + safeCount(drawings.points) * b.drawingPoint : 0,
    },
  ];
}

/** Keeps the highest estimate per resource across diagnostic calls. */
export class ChartMemoryPeakTracker {
  private readonly peaks = new Map<ChartMemoryResourceId, number>();
  private peakTotal = 0;

  /** Record `estimates` and return them with their peaks. */
  observe(estimates: readonly ChartMemoryResourceEstimate[]): ChartMemoryDiagnostics {
    let total = 0;
    const resources = estimates.map((estimate) => {
      total += estimate.bytes;
      const peakBytes = Math.max(this.peaks.get(estimate.id) ?? 0, estimate.bytes);
      this.peaks.set(estimate.id, peakBytes);
      return { ...estimate, peakBytes };
    });
    this.peakTotal = Math.max(this.peakTotal, total);
    return { estimated: true, totalBytes: total, peakTotalBytes: this.peakTotal, resources };
  }

  /** Forget every peak; the next call starts from the current values. */
  reset(): void {
    this.peaks.clear();
    this.peakTotal = 0;
  }
}

/** Count bars and cells of a footprint series. O(bars); only run when diagnostics are requested. */
export function countFootprintSeries(series: {
  readonly length: number;
  at(index: number): { readonly cells: { readonly size: number } } | undefined;
}): { bars: number; cells: number } {
  let cells = 0;
  for (let i = 0; i < series.length; i++) cells += series.at(i)?.cells.size ?? 0;
  return { bars: series.length, cells };
}
