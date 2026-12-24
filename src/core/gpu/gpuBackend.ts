import type { RGBA } from "../engine/gl.js";
import type { ChartArea } from "../engine/view.js";
import type { FootprintSeries } from "../model/footprint.js";
import type { HeatmapPaletteSpec } from "../orderbookHeatmap/heatmapPalette.js";

import type { Canvas2dContext, CanvasTarget } from "./canvasTarget.js";

export type { Canvas2dContext, CanvasTarget, RGBA };

export type GpuBackendKind = "webgpu" | "webgl2" | "canvas2d";

export type GpuNativeCandleStyle = "none" | "strip" | "full";
export type GpuNativeSceneLodMode = "standard" | "pixel-bucket" | "merged-cells";

export interface GpuNativeSceneView {
  readonly area: ChartArea;
  readonly offsetX: number;
  readonly colWidth: number;
  readonly priceTop: number;
  readonly pricePerPx: number;
  readonly candleWidth: number;
}

export interface NativeGlyphSink {
  addText(
    text: string,
    anchorX: number,
    yMid: number,
    fontSize: number,
    align: "left" | "center" | "right",
    colorPacked: number,
    clipArea: ChartArea,
  ): boolean;
}

export interface GpuNativeSceneInput {
  readonly series: FootprintSeries;
  readonly view: GpuNativeSceneView;
  readonly candleStyle: GpuNativeCandleStyle;
  readonly lodMode?: GpuNativeSceneLodMode;
  readonly drawGrid: boolean;
  readonly drawCandles: boolean;
  readonly drawFootprint: boolean;
  readonly drawHeat: boolean;
  readonly drawPoc: boolean;
  readonly drawGridQuads?: (quads: QuadSink) => void;
  readonly drawForegroundOverlay?: (quads: QuadSink) => void;
  readonly drawFootprintText?: (sink: NativeGlyphSink) => boolean;
}

export interface GpuNativeHeatmapRect {
  readonly x: number;
  readonly yTop: number;
  readonly width: number;
  readonly height: number;
  readonly value: number;
  readonly sourceMainIndex?: number;
}

export interface GpuNativeHeatmapFrame {
  readonly main: readonly GpuNativeHeatmapRect[];
  readonly extension: readonly GpuNativeHeatmapRect[];
  readonly ceiling: number;
  readonly threshold: number;
  readonly floor?: number;
  readonly opacity?: number;
  readonly palette?: HeatmapPaletteSpec;
  readonly dataKey: string;
  readonly contentRevision?: number;
  readonly anchorOffsetX?: number;
  readonly panOffsetX?: number;
  readonly preparedLease?: { release(): void };
}

export interface GpuNativeHeatmapPlot {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number;
}

export interface QuadSink {
  rect(x: number, y: number, w: number, h: number, c: RGBA): void;
}

export interface GpuFrame {
  readonly quads: QuadSink;
  flushQuads(logicalWidth?: number, logicalHeight?: number): void;
  end(): void;
}

export interface RgbaFrame {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}

export type GpuLossReason =
  | "context-lost"
  | "context-restore-timeout"
  | "device-lost"
  | "create-failed"
  | "validation-failed"
  | "out-of-memory"
  | "internal-error";

export interface GpuNativeHeatmapResidentCell {
  readonly priceStart: number;
  readonly value: number;
  readonly liveEligible: boolean;
}

/** Which bars changed, for a consumer that keeps the others (see HeatmapResidentScene). */
export interface GpuNativeHeatmapChanges {
  /** Revisions compare only between frames of the same owner. */
  readonly owner: object;
  readonly revision: number;
  /** Bars added in front so far; the difference is how far the bar indices moved. */
  readonly prependedBars: number;
  /** Index ranges [first, last] changed after `revision`; null = read every bar again. */
  since(revision: number): ReadonlyArray<readonly [number, number]> | null;
}

export interface GpuNativeHeatmapResidentFrame {
  readonly syncGeneration: number;
  readonly tailSyncRevision: number;
  readonly barCount: number;
  readonly priceOrigin: number;
  readonly bucketStep: number;
  readonly liveBarIndex: number;
  readonly dataKey: string;
  readonly view: {
    readonly offsetX: number;
    readonly colWidth: number;
    readonly priceTop: number;
    readonly pricePerPx: number;
  };
  readonly floor: number;
  readonly ceiling: number;
  readonly threshold: number;
  readonly opacity: number;
  readonly palette?: HeatmapPaletteSpec;
  readonly dirtyFromBarIndex?: number;
  readonly changes?: GpuNativeHeatmapChanges;
  readonly visibleRange: readonly [number, number];
  readBarCells(barIndex: number): readonly GpuNativeHeatmapResidentCell[];
  forEachBarCell?(
    barIndex: number,
    visit: (priceStart: number, value: number, liveEligible: boolean) => void,
  ): number;
}

export interface GpuSurface {
  readonly kind: GpuBackendKind;
  readonly canvas: CanvasTarget;
  getGlContext?(): WebGL2RenderingContext | null;
  /** Adopts the context of a restored WebGL2 canvas. */
  updateGl?(gl: WebGL2RenderingContext): void;
  resize(bitmapWidth: number, bitmapHeight: number, dpr?: number): void;
  beginFrame(clear: RGBA): GpuFrame;
  supportsNativeScene?(): boolean;
  beginNativeComposite?(): void;
  flushNativeComposite?(): void;
  renderNativeScene?(clear: RGBA, logicalWidth: number, logicalHeight: number, scene: GpuNativeSceneInput): boolean;
  didLastNativeSceneRenderText?(): boolean;
  supportsNativeHeatmap?(): boolean;
  hasPermanentNativeHeatmapFailure?(): boolean;
  reserveNativeHeatmapPayload?(logicalBytes: number): { release(): void } | null;
  renderNativeHeatmap?(frame: GpuNativeHeatmapFrame, plot: GpuNativeHeatmapPlot): boolean;
  renderNativeResidentHeatmap?(frame: GpuNativeHeatmapResidentFrame, plot: GpuNativeHeatmapPlot): boolean;
  wasLastHeatmapFailureRecoverable?(): boolean;
  disposeNativeHeatmap?(): void;
  /** Bytes the native heatmap path has reserved for this surface (estimate from its budget ledger). */
  getNativeHeatmapReservedBytes?(): number;
  prewarmAsync?(options?: { includeHeatmap?: boolean }): Promise<void>;
  onHeatmapReady?(listener: () => void): () => void;
  requestCapture(): Promise<RgbaFrame>;
  onLost(listener: (reason: GpuLossReason) => void): () => void;
  dispose(): void;
}

export interface GpuProbe {
  readonly supported: boolean;
  readonly reason?: string;
}

export interface GpuSurfaceInit {
  readonly canvas: CanvasTarget;
  readonly options?: unknown;
}
