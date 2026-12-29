// CE #542: WebGL2 heatmap drawn from data textures on the linear price axis.
//
// One R32F texture per chunk of HEATMAP_TEXTURE_CHUNK_BARS bars (see
// heatmapTextureChunks.ts) and one quad per visible chunk. A chunk is packed
// once; pan and zoom only change uniforms, so the CPU does no heatmap prep
// while the view moves (counter `chart.gpu.heatmap.texture.prepCells` stays
// put). A live update rewrites only the changed bar columns with
// texSubImage2D. Chunk textures live under their own byte budget: when a new
// chunk does not fit, the chunk drawn longest ago is dropped.
//
// A history change rebuilds only the chunks that hold changed bars. A host may
// also limit how many chunks one frame builds (CE #749). Until its turn a
// changed chunk is drawn as it was, and a chunk that was never built is drawn
// from a preview of every 8th bar, so the heatmap is never empty meanwhile.
//
// The log price axis and views with a non-linear x mapping keep the run path
// in heatmapGpuRenderer.ts. This module is owned by HeatmapGpuRenderer, which
// passes in its budget ledger and palette texture.
import { createProgram } from "../../../../core/engine/gl.js";
import type { GpuNativeHeatmapResidentFrame } from "../../../../core/gpu/gpuBackend.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../../../../core/performanceTelemetry.js";
import { HEATMAP_MIN_CEILING_RATIO } from "../../../orderbook/heatmapModel.js";
import { HEATMAP_GPU_TEXTURE_FRAG_SRC, HEATMAP_GPU_TEXTURE_VERT_SRC } from "./heatmapGpuShaders.js";
import {
  HEATMAP_TEXTURE_CHUNK_BARS,
  HEATMAP_TEXTURE_LIVE_ROW_PAD,
  HEATMAP_TEXTURE_MAX_BARS_PER_PIXEL,
  heatmapTextureChunkBytes,
  heatmapTextureChunkGeometry,
  heatmapTexturePreviewSource,
  fillHeatmapTextureChunk,
  measureHeatmapTextureChunk,
  pickHeatmapTextureEvictions,
  readHeatmapTextureBar,
  writeHeatmapTextureColumn,
  type HeatmapTextureCellSource,
  type HeatmapTextureChunkExtent,
  type PackedHeatmapTextureChunk,
} from "./heatmapTextureChunks.js";

/** Default byte budget for the chunk textures of one chart. */
export const HEATMAP_TEXTURE_BUDGET_BYTES = 32 * 1024 * 1024;
/** Bars per column of a preview: the previews of 8 chunks cost about one chunk. */
const PREVIEW_BAR_STRIDE = 8;
const PREVIEW_COLUMNS = HEATMAP_TEXTURE_CHUNK_BARS / PREVIEW_BAR_STRIDE;
/** With a build limit, a wider change waits for its chunk's turn instead of being written in place. */
const MAX_PATCH_BARS = 64;
/** Maximum byte size for the scratch buffer used by multi-column rectangular uploads. */
const MAX_RECT_SCRATCH_BYTES = 1 * 1024 * 1024;

/** Outcome of one texture-scene frame. */
export type HeatmapTextureSceneResult =
  /** Drawn. */
  | "drawn"
  /** Not drawn this frame; nothing broke (the CPU path draws it). */
  | "skipped"
  /** GL failure: the owner must dispose and fall back. */
  | "failed";

export interface HeatmapTextureScenePlot {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
}

export interface HeatmapTextureSceneHost {
  reserve(bytes: number): void;
  release(bytes: number): void;
  ensurePaletteLut(gl: WebGL2RenderingContext, frame: GpuNativeHeatmapResidentFrame): WebGLTexture;
  maxTextureSize(gl: WebGL2RenderingContext): number;
}

interface ChunkState {
  index: number;
  texture: WebGLTexture | null;
  /** Below 0 when bars were added in front and the first chunk is not full. */
  startBar: number;
  /** Bars per texture column: 1, or PREVIEW_BAR_STRIDE for a preview. */
  readonly barStride: number;
  /** Its bars changed; drawn as it is until it is built again. */
  stale: boolean;
  filledColumns: number;
  rowBase: number;
  rowCount: number;
  atlasRows: number;
  bytes: number;
  lastUsed: number;
}

export interface HeatmapTextureSceneStats {
  readonly frames: number;
  readonly chunkUploads: number;
  readonly columnUploads: number;
  readonly uploadCalls?: number;
  readonly uploadBytes?: number;
  /** Bytes of whole chunks and previews; `uploadBytes` covers the partial updates only. */
  readonly chunkUploadBytes?: number;
  readonly rectScratchBytes?: number;
  readonly prepCells: number;
  readonly evictions: number;
  /** Previews built for chunks that had to wait. */
  readonly previewUploads?: number;
  /** Visible chunks still waiting to be built; the host must draw another frame. */
  readonly pendingChunks?: number;
  /** Chunk c starts at bar c * CHUNK_BARS - gridOffset. */
  readonly gridOffset?: number;
  readonly residentChunks: number;
  readonly residentBytes: number;
  readonly drawCalls: number;
  readonly lastSkipReason: string | null;
}

/** Most bars one device pixel covers at this column width; > MAX means the run path. */
export function heatmapTextureBarsPerPixel(colWidth: number, pixelRatio: number): number {
  if (!(colWidth > 0) || !(pixelRatio > 0)) return Number.POSITIVE_INFINITY;
  return Math.ceil((Math.max(1, colWidth) + 1 / pixelRatio) / colWidth) + 1;
}

export class HeatmapGpuTextureScene {
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private readonly chunks = new Map<number, ChunkState>();
  /** Stand-ins for visible chunks that are not built yet. */
  private readonly previews = new Map<number, ChunkState>();
  /** Chunk c starts at bar c * CHUNK_BARS - gridOffset, so bars added in front keep the chunks. */
  private gridOffset = 0;
  private pendingChunks = 0;
  private syncKey = "";
  private syncedChanges: { owner: object; revision: number; prependedBars: number } | null = null;
  private syncedTailRevision = -1;
  private syncedBarCount = -1;
  private syncedLiveBarIndex = -1;
  private residentBytes = 0;
  private frameCounter = 0;
  private budgetBytes = HEATMAP_TEXTURE_BUDGET_BYTES;
  private stats = {
    frames: 0,
    chunkUploads: 0,
    previewUploads: 0,
    columnUploads: 0,
    uploadCalls: 0,
    uploadBytes: 0,
    chunkUploadBytes: 0,
    prepCells: 0,
    evictions: 0,
    drawCalls: 0,
  };
  private lastSkipReason: string | null = null;
  /** The texture program could not be built on this context. */
  private programUnavailable = false;
  private column: Float32Array = new Float32Array(0);
  private rectScratch: Float32Array = new Float32Array(0);

  constructor(private readonly host: HeatmapTextureSceneHost) {}

  /** Test hook: the chunk texture budget in bytes. */
  setBudgetBytesForTest(bytes: number): void {
    this.budgetBytes = bytes;
  }

  getStats(): HeatmapTextureSceneStats {
    return {
      ...this.stats,
      rectScratchBytes: this.rectScratch.byteLength,
      pendingChunks: this.pendingChunks,
      gridOffset: this.gridOffset,
      residentChunks: this.chunks.size,
      residentBytes: this.residentBytes,
      lastSkipReason: this.lastSkipReason,
    };
  }

  /** Whether this view can use the texture scene (the rest use the run path). */
  supportsView(colWidth: number, pixelRatio: number): boolean {
    if (this.programUnavailable) return false;
    return heatmapTextureBarsPerPixel(colWidth, pixelRatio) <= HEATMAP_TEXTURE_MAX_BARS_PER_PIXEL;
  }

  /** `maxChunkBuilds` limits the chunks built in this frame; see `pendingChunks` for the rest. */
  render(
    gl: WebGL2RenderingContext,
    frame: GpuNativeHeatmapResidentFrame,
    plot: HeatmapTextureScenePlot,
    maxChunkBuilds = Number.POSITIVE_INFINITY,
  ): HeatmapTextureSceneResult {
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    this.pendingChunks = 0;
    try {
      return this.submit(gl, frame, plot, maxChunkBuilds);
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.gpu.heatmap.texture.render.ms", performance.now() - startedAt);
    }
  }

  /** Drops every chunk texture (the run path took over, or the context went away). */
  dropChunks(): void {
    const gl = this.gl;
    for (const chunk of [...this.chunks.values(), ...this.previews.values()]) {
      if (gl && chunk.texture) gl.deleteTexture(chunk.texture);
      this.host.release(chunk.bytes);
    }
    this.chunks.clear();
    this.previews.clear();
    this.gridOffset = 0;
    this.pendingChunks = 0;
    this.residentBytes = 0;
    this.syncKey = "";
    this.syncedChanges = null;
    this.syncedTailRevision = -1;
    this.syncedBarCount = -1;
    this.syncedLiveBarIndex = -1;
    this.rectScratch = new Float32Array(0);
  }

  dispose(): void {
    this.dropChunks();
    this.programUnavailable = false;
    const gl = this.gl;
    if (gl) {
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.vao = null;
    this.program = null;
    this.uniforms = {};
    this.gl = null;
    this.column = new Float32Array(0);
  }

  private skip(reason: string): HeatmapTextureSceneResult {
    this.lastSkipReason = reason;
    incrementPerformanceCounter(`chart.gpu.heatmap.texture.skip.${reason}`);
    return "skipped";
  }

  private submit(
    gl: WebGL2RenderingContext,
    frame: GpuNativeHeatmapResidentFrame,
    plot: HeatmapTextureScenePlot,
    maxChunkBuilds: number,
  ): HeatmapTextureSceneResult {
    const f32 = (n: number): boolean => Number.isFinite(n) && Number.isFinite(Math.fround(n));
    const pos = (n: number): boolean => f32(n) && n > 0 && Math.fround(n) > 0;
    const val = (n: number): boolean => f32(n) && n >= 0 && !(n > 0 && Math.fround(n) === 0);
    const view = frame.view;
    if (!Number.isInteger(frame.barCount) || frame.barCount < 0) return this.skip("invalid");
    if (!Number.isFinite(frame.priceOrigin) || !pos(frame.bucketStep)) return this.skip("invalid");
    if (!val(frame.threshold) || !val(frame.ceiling) || !val(frame.floor)) return this.skip("invalid");
    if (!Number.isFinite(frame.opacity) || frame.opacity < 0 || frame.opacity > 1) return this.skip("invalid");
    if (!Number.isFinite(view.offsetX) || !pos(view.colWidth) || !Number.isFinite(view.priceTop) || !pos(view.pricePerPx)) {
      return this.skip("invalid");
    }
    if (!(plot.width > 0) || !(plot.height > 0) || !(plot.pixelRatio > 0)) return this.skip("invalid");
    if (!this.supportsView(view.colWidth, plot.pixelRatio)) return this.skip("barsPerPixel");
    const forEachBarCell = frame.forEachBarCell;
    if (typeof forEachBarCell !== "function") return this.skip("invalid");
    const source: HeatmapTextureCellSource = {
      forEachBarCell: (barIndex, visit) => forEachBarCell(barIndex, (priceStart, value) => visit(priceStart, value)),
    };

    const dpr = plot.pixelRatio;
    const bufferWidth = gl.drawingBufferWidth;
    const bufferHeight = gl.drawingBufferHeight;
    const scissorX = Math.round(plot.left * dpr);
    const scissorY = bufferHeight - Math.round((plot.top + plot.height) * dpr);
    const scissorW = Math.round(plot.width * dpr);
    const scissorH = Math.round(plot.height * dpr);
    if (!(bufferWidth > 0) || !(bufferHeight > 0) || !(scissorW > 0) || !(scissorH > 0) || scissorX < 0 || scissorY < 0
      || scissorX + scissorW > bufferWidth || scissorY + scissorH > bufferHeight) {
      return this.skip("bounds");
    }

    const floor = frame.floor;
    const ceiling = floor > 0 ? Math.max(frame.ceiling, floor * HEATMAP_MIN_CEILING_RATIO) : frame.ceiling;
    const logSpan = floor > 0 ? Math.log10(ceiling / floor) : (ceiling > 0 ? ceiling : 0);
    if (!f32(floor) || !f32(logSpan)) return this.skip("invalid");

    try {
      if (!this.ensureProgram(gl)) return this.skip("program");
      this.frameCounter++;
      // `chart.gpu.heatmap.prepare.ms` gets a sample only for a frame that
      // reads cells (a chunk pack or a changed column); pan and zoom read none.
      const prepStartedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
      const prepCellsBefore = this.stats.prepCells;
      this.syncBars(gl, frame, source, maxChunkBuilds);

      // Bars whose drawn rectangle can reach the plot: the 1 px minimum width
      // reaches 1 CSS px left of a bar's slot.
      const base = plot.left + view.offsetX;
      if (frame.barCount === 0) {
        this.stats.frames++;
        incrementPerformanceCounter("chart.gpu.heatmap.texture.frames");
        return "drawn";
      }
      const firstBar = Math.max(0, Math.floor((plot.left - base - 1) / view.colWidth));
      const lastBar = Math.min(frame.barCount - 1, Math.floor((plot.left + plot.width - base) / view.colWidth));
      if (lastBar < firstBar) {
        this.stats.frames++;
        incrementPerformanceCounter("chart.gpu.heatmap.texture.frames");
        return "drawn";
      }
      const firstChunk = this.chunkOfBar(firstBar);
      const lastChunk = this.chunkOfBar(lastBar);
      const needed = new Set<number>();
      for (let c = firstChunk; c <= lastChunk; c++) needed.add(c);
      const ready = this.ensureChunks(gl, needed, frame, source, maxChunkBuilds);
      if (ready !== true) {
        for (const preview of [...this.previews.values()]) this.deleteChunk(preview);
        return this.skip(ready);
      }
      if (prepStartedAt !== null && this.stats.prepCells !== prepCellsBefore) {
        recordPerformanceDuration("chart.gpu.heatmap.prepare.ms", performance.now() - prepStartedAt);
      }
      const lutTexture = this.host.ensurePaletteLut(gl, frame);
      this.draw(gl, frame, plot, firstChunk, lastChunk, lutTexture, floor, logSpan, bufferWidth, bufferHeight,
        scissorX, scissorY, scissorW, scissorH);
      this.stats.frames++;
      incrementPerformanceCounter("chart.gpu.heatmap.texture.frames");
      this.lastSkipReason = null;
      return "drawn";
    } catch (error) {
      if (error instanceof Error && error.message === "Heatmap GPU prototype budget exceeded") throw error;
      return "failed";
    }
  }

  private ensureProgram(gl: WebGL2RenderingContext): boolean {
    if (this.gl !== null && this.gl !== gl) this.dispose();
    this.gl = gl;
    if (this.program) return true;
    if (this.programUnavailable) return false;
    let program: WebGLProgram;
    try {
      program = createProgram(gl, HEATMAP_GPU_TEXTURE_VERT_SRC, HEATMAP_GPU_TEXTURE_FRAG_SRC);
    } catch {
      // The driver could not build the texture program: the run path draws.
      this.programUnavailable = true;
      return false;
    }
    const names = [
      "u_resolution", "u_quad", "u_values", "u_prevValues", "u_paletteLut", "u_dpr", "u_bufferHeight",
      "u_x0", "u_colWidth", "u_filled", "u_yTopRow", "u_rowCount", "u_prevYTopRow", "u_prevRowCount",
      "u_prevFilled", "u_rowsPerPx", "u_floor", "u_logSpan", "u_threshold",
    ];
    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (const name of names) {
      uniforms[name] = gl.getUniformLocation(program, name);
      if (!uniforms[name]) {
        gl.deleteProgram(program);
        this.programUnavailable = true;
        return false;
      }
    }
    const vao = gl.createVertexArray();
    if (!vao) {
      gl.deleteProgram(program);
      return false;
    }
    this.program = program;
    this.uniforms = uniforms;
    this.vao = vao;
    return true;
  }

  private chunkOfBar(bar: number): number {
    return Math.floor((bar + this.gridOffset) / HEATMAP_TEXTURE_CHUNK_BARS);
  }

  /**
   * Brings resident chunks up to date with the frame: only the chunks that
   * hold a changed bar are touched. A few changed columns are rewritten in
   * place; a wider change marks the chunk to be built again. When it is not
   * known what changed (or the origin or bucket step did), every chunk is dropped.
   */
  private syncBars(
    gl: WebGL2RenderingContext,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
    maxChunkBuilds: number,
  ): void {
    const key = `${frame.changes ? "" : frame.syncGeneration}|${frame.dataKey}|${frame.priceOrigin}|${frame.bucketStep}`;
    const known = key === this.syncKey && frame.barCount >= this.syncedBarCount;
    const ranges = known ? this.changedBars(frame) : null;
    if (ranges === null) this.dropChunks();
    else if (frame.changes && this.syncedChanges) {
      this.moveChunks(frame.changes.prependedBars - this.syncedChanges.prependedBars);
    }
    this.syncKey = key;
    this.syncedTailRevision = frame.tailSyncRevision;
    this.syncedBarCount = frame.barCount;
    this.syncedLiveBarIndex = frame.liveBarIndex;
    this.syncedChanges = frame.changes
      ? { owner: frame.changes.owner, revision: frame.changes.revision, prependedBars: frame.changes.prependedBars }
      : null;
    if (ranges === null || ranges.length === 0) return;
    const maxPatchBars = Number.isFinite(maxChunkBuilds) ? MAX_PATCH_BARS : HEATMAP_TEXTURE_CHUNK_BARS;
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      for (const chunk of this.chunks.values()) {
        for (const [first, last] of ranges) {
          if (chunk.stale) break;
          const from = Math.max(first, chunk.startBar);
          const to = Math.min(last + 1, frame.barCount, chunk.startBar + HEATMAP_TEXTURE_CHUNK_BARS);
          if (from >= to) continue;
          // A cell that left the chunk's rows (or a chunk without rows) needs a new pack.
          if (to - from > maxPatchBars || !this.updateColumns(gl, chunk, from, to, frame, source)) chunk.stale = true;
        }
      }
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.gpu.heatmap.texture.prep.ms", performance.now() - startedAt);
    }
  }

  /** Bar ranges [first, last] changed since the last synced frame; null = unknown. */
  private changedBars(frame: GpuNativeHeatmapResidentFrame): ReadonlyArray<readonly [number, number]> | null {
    if (frame.changes) {
      const synced = this.syncedChanges;
      return synced !== null && synced.owner === frame.changes.owner ? frame.changes.since(synced.revision) : null;
    }
    if (frame.tailSyncRevision === this.syncedTailRevision
      && frame.barCount === this.syncedBarCount
      && frame.liveBarIndex === this.syncedLiveBarIndex) return [];
    // A frame without a change list says only from which bar on the tail changed.
    let dirtyFrom = Number.POSITIVE_INFINITY;
    if (frame.dirtyFromBarIndex !== undefined) dirtyFrom = Math.min(dirtyFrom, frame.dirtyFromBarIndex);
    if (this.syncedLiveBarIndex >= 0) dirtyFrom = Math.min(dirtyFrom, this.syncedLiveBarIndex);
    if (frame.liveBarIndex >= 0) dirtyFrom = Math.min(dirtyFrom, frame.liveBarIndex);
    if (frame.barCount !== this.syncedBarCount) dirtyFrom = Math.min(dirtyFrom, Math.max(0, this.syncedBarCount - 1));
    return Number.isFinite(dirtyFrom) ? [[dirtyFrom, frame.barCount - 1]] : null;
  }

  /** Bars were added in front: every chunk keeps its texels and starts `bars` later. */
  private moveChunks(bars: number): void {
    if (bars <= 0) return;
    const size = HEATMAP_TEXTURE_CHUNK_BARS;
    this.gridOffset = (((this.gridOffset - bars) % size) + size) % size;
    for (const map of [this.chunks, this.previews]) {
      const moved = [...map.values()];
      map.clear();
      for (const chunk of moved) {
        chunk.startBar += bars;
        chunk.index = this.chunkOfBar(chunk.startBar);
        map.set(chunk.index, chunk);
      }
    }
  }

  private updateColumns(
    gl: WebGL2RenderingContext,
    chunk: ChunkState,
    from: number,
    to: number,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
  ): boolean {
    if (!chunk.texture || chunk.rowCount === 0) return false;
    const width = to - from;
    if (width <= 0) return true;
    if (this.column.length < chunk.atlasRows) this.column = new Float32Array(chunk.atlasRows);
    const column = this.column.subarray(0, chunk.atlasRows);
    const maxRectBytes = Math.min(MAX_RECT_SCRATCH_BYTES, this.budgetBytes);
    const maxRectFloats = Math.floor(maxRectBytes / 4);

    gl.bindTexture(gl.TEXTURE_2D, chunk.texture);
    try {
      if (width === 1 || chunk.atlasRows * 2 > maxRectFloats) {
        for (let bar = from; bar < to; bar++) {
          const cells = readHeatmapTextureBar(source, bar, frame.priceOrigin, frame.bucketStep);
          if (!cells) return false;
          if (!writeHeatmapTextureColumn(column, chunk.rowBase, chunk.rowCount, cells.buckets, cells.values)) return false;
          gl.texSubImage2D(gl.TEXTURE_2D, 0, bar - chunk.startBar, 0, 1, chunk.atlasRows, gl.RED, gl.FLOAT, column);
          const colBytes = chunk.atlasRows * 4;
          this.stats.columnUploads++;
          this.stats.uploadCalls++;
          this.stats.uploadBytes += colBytes;
          this.stats.prepCells += cells.buckets.length;
          incrementPerformanceCounter("chart.gpu.heatmap.texture.columnUploads");
          incrementPerformanceCounter("chart.gpu.heatmap.texture.uploadCalls");
          incrementPerformanceCounter("chart.gpu.heatmap.texture.prepCells", cells.buckets.length);
          incrementPerformanceCounter("chart.gpu.heatmap.upload.bytes", colBytes);
        }
      } else {
        const stripWidth = Math.min(width, Math.max(1, Math.floor(maxRectFloats / chunk.atlasRows)));
        for (let stripStart = from; stripStart < to; stripStart += stripWidth) {
          const stripEnd = Math.min(to, stripStart + stripWidth);
          const w = stripEnd - stripStart;
          const neededFloats = w * chunk.atlasRows;
          if (this.rectScratch.length < neededFloats) this.rectScratch = new Float32Array(neededFloats);
          const rect = this.rectScratch.subarray(0, neededFloats);
          let stripPrepCells = 0;
          for (let c = 0; c < w; c++) {
            const cells = readHeatmapTextureBar(source, stripStart + c, frame.priceOrigin, frame.bucketStep);
            if (!cells) return false;
            if (!writeHeatmapTextureColumn(column, chunk.rowBase, chunk.rowCount, cells.buckets, cells.values)) return false;
            for (let row = 0; row < chunk.atlasRows; row++) {
              rect[row * w + c] = column[row];
            }
            stripPrepCells += cells.buckets.length;
          }
          gl.texSubImage2D(gl.TEXTURE_2D, 0, stripStart - chunk.startBar, 0, w, chunk.atlasRows, gl.RED, gl.FLOAT, rect);
          const stripBytes = neededFloats * 4;
          this.stats.columnUploads += w;
          this.stats.uploadCalls++;
          this.stats.uploadBytes += stripBytes;
          this.stats.prepCells += stripPrepCells;
          incrementPerformanceCounter("chart.gpu.heatmap.texture.columnUploads", w);
          incrementPerformanceCounter("chart.gpu.heatmap.texture.uploadCalls");
          incrementPerformanceCounter("chart.gpu.heatmap.texture.prepCells", stripPrepCells);
          incrementPerformanceCounter("chart.gpu.heatmap.upload.bytes", stripBytes);
        }
      }
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    chunk.filledColumns = Math.max(chunk.filledColumns, to - chunk.startBar);
    return true;
  }

  private deleteChunk(chunk: ChunkState): void {
    if (this.gl && chunk.texture) this.gl.deleteTexture(chunk.texture);
    this.host.release(chunk.bytes);
    this.residentBytes -= chunk.bytes;
    (chunk.barStride === 1 ? this.chunks : this.previews).delete(chunk.index);
  }

  /**
   * Makes the needed chunks drawable; returns true or the skip reason. Up to
   * `maxChunkBuilds` missing or stale chunks are built, the rest are counted in
   * `pendingChunks`. The chunks are measured first, so a set that cannot fit is
   * refused before any chunk is built, uploaded or evicted. Waiting chunks are
   * only estimated; a set just over the budget may be refused a few frames later.
   */
  private ensureChunks(
    gl: WebGL2RenderingContext,
    needed: ReadonlySet<number>,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
    maxChunkBuilds: number,
  ): true | string {
    for (const preview of [...this.previews.values()]) {
      if (!needed.has(preview.index)) this.deleteChunk(preview);
    }
    let readyBytes = 0;
    const bare: number[] = [];
    const previewed: number[] = [];
    const stale: number[] = [];
    // Newest first: that is where the user looks.
    for (const index of [...needed].reverse()) {
      let chunk = this.chunks.get(index);
      if (chunk?.stale && chunk.rowCount === 0) {
        // It got its first cells: its old picture is blank, so it needs a preview.
        this.deleteChunk(chunk);
        chunk = undefined;
      }
      if (chunk) chunk.lastUsed = this.frameCounter;
      if (!chunk) (this.previews.has(index) ? previewed : bare).push(index);
      else if (chunk.stale) stale.push(index);
      else readyBytes += chunk.bytes;
    }
    const wanted = [...bare, ...previewed, ...stale];
    if (wanted.length === 0) return true;
    const maxAtlasRows = this.host.maxTextureSize(gl);
    let build = wanted;
    if (wanted.length > maxChunkBuilds) {
      if (bare.length > maxChunkBuilds) {
        // Nothing to show for these yet: this frame's work is their previews.
        const failed = this.buildPreviews(gl, bare, frame, source, maxAtlasRows);
        if (failed !== null) return failed;
        build = [];
      } else {
        build = wanted.slice(0, maxChunkBuilds);
      }
    }
    const room = this.budgetBytes - readyBytes;
    let extents: HeatmapTextureChunkExtent[] | string = [];
    if (build.length > 0) {
      extents = this.timePrep(() => this.measureChunks(build, room, frame, source, maxAtlasRows));
      if (typeof extents === "string") return extents;
    }
    let buildBytes = 0;
    for (const extent of extents) buildBytes += heatmapTextureChunkBytes(extent.columns, extent.atlasRows);
    if (build.length < wanted.length) {
      // What the waiting chunks will need, from their previews or old textures.
      let waitingBytes = 0;
      for (const index of wanted) {
        if (build.includes(index)) continue;
        const rows = (this.chunks.get(index) ?? this.previews.get(index))?.atlasRows ?? 0;
        waitingBytes += heatmapTextureChunkBytes(HEATMAP_TEXTURE_CHUNK_BARS, rows);
      }
      if (buildBytes + waitingBytes > room) {
        // Probably too much: find out exactly before building any more.
        const exact = this.timePrep(() => this.measureChunks(wanted, room, frame, source, maxAtlasRows));
        if (typeof exact === "string") return exact;
        // It fits, but not next to the larger old textures: replace them all now.
        build = wanted;
        extents = exact;
        buildBytes = 0;
        for (const extent of exact) buildBytes += heatmapTextureChunkBytes(extent.columns, extent.atlasRows);
      }
    }
    for (const index of build) {
      for (const replaced of [this.chunks.get(index), this.previews.get(index)]) {
        if (replaced) this.deleteChunk(replaced);
      }
    }
    const keep = new Set<ChunkState>();
    for (const index of needed) {
      const chunk = this.chunks.get(index);
      if (chunk) keep.add(chunk);
      const preview = this.previews.get(index);
      if (preview) keep.add(preview);
    }
    const candidates: Array<{ key: ChunkState; bytes: number; lastUsed: number }> = [];
    for (const c of this.chunks.values()) candidates.push({ key: c, bytes: c.bytes, lastUsed: c.lastUsed });
    for (const p of this.previews.values()) candidates.push({ key: p, bytes: p.bytes, lastUsed: p.lastUsed });
    const evict = pickHeatmapTextureEvictions(
      candidates,
      keep,
      this.residentBytes,
      buildBytes,
      this.budgetBytes,
    );
    if (evict === null) return "budget";
    for (const victim of evict) {
      if (this.chunks.get(victim.index) === victim) this.chunks.delete(victim.index);
      if (this.previews.get(victim.index) === victim) this.previews.delete(victim.index);
      this.deleteChunk(victim);
      this.stats.evictions++;
      incrementPerformanceCounter("chart.gpu.heatmap.texture.evictions");
    }
    for (let i = 0; i < build.length; i++) {
      const packed = this.timePrep(() => fillHeatmapTextureChunk(source, extents[i], frame.priceOrigin, frame.bucketStep));
      this.countPrepCells(packed.cells);
      this.chunks.set(build[i], this.uploadChunk(gl, build[i], packed));
    }
    for (const index of needed) {
      if (this.chunks.get(index)?.stale !== false) this.pendingChunks++;
    }
    return true;
  }

  /** Builds a preview per chunk; a chunk without cells is complete at once. Returns a skip reason or null. */
  private buildPreviews(
    gl: WebGL2RenderingContext,
    indices: readonly number[],
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
    maxAtlasRows: number,
  ): string | null {
    for (const index of indices) {
      const startBar = index * HEATMAP_TEXTURE_CHUNK_BARS - this.gridOffset;
      const previewSource = heatmapTexturePreviewSource(source, startBar, frame.barCount, PREVIEW_BAR_STRIDE);
      const columns = Math.ceil((frame.barCount - startBar) / PREVIEW_BAR_STRIDE);
      const packed = this.timePrep(() => {
        const extent = measureHeatmapTextureChunk(previewSource, 0, columns, frame.priceOrigin, frame.bucketStep,
          maxAtlasRows, 0, PREVIEW_COLUMNS);
        return typeof extent === "string"
          ? extent
          : fillHeatmapTextureChunk(previewSource, extent, frame.priceOrigin, frame.bucketStep);
      });
      if (packed === "off-grid") return "offGrid";
      if (packed === "too-tall") return "rows";
      if (packed.rowCount === 0) {
        const filledColumns = Math.min(HEATMAP_TEXTURE_CHUNK_BARS, frame.barCount - startBar);
        this.chunks.set(index, this.uploadChunk(gl, index, { ...packed, startBar, filledColumns }));
        continue;
      }
      this.countPrepCells(packed.cells);
      this.previews.set(index, this.uploadChunk(gl, index, { ...packed, startBar }, PREVIEW_BAR_STRIDE));
    }
    return null;
  }

  private countPrepCells(cells: number): void {
    this.stats.prepCells += cells;
    incrementPerformanceCounter("chart.gpu.heatmap.texture.prepCells", cells);
  }

  /** Sizes of the chunks to build, or the skip reason as soon as they exceed `room` bytes. */
  private measureChunks(
    indices: readonly number[],
    room: number,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
    maxAtlasRows: number,
  ): HeatmapTextureChunkExtent[] | string {
    const extents: HeatmapTextureChunkExtent[] = [];
    let bytes = 0;
    for (const index of indices) {
      const startBar = index * HEATMAP_TEXTURE_CHUNK_BARS - this.gridOffset;
      const holdsLiveTail = frame.barCount - 1 < startBar + HEATMAP_TEXTURE_CHUNK_BARS;
      const extent = measureHeatmapTextureChunk(source, startBar, frame.barCount, frame.priceOrigin, frame.bucketStep,
        maxAtlasRows, holdsLiveTail ? HEATMAP_TEXTURE_LIVE_ROW_PAD : 0);
      if (extent === "off-grid") return "offGrid";
      if (extent === "too-tall") return "rows";
      bytes += heatmapTextureChunkBytes(extent.columns, extent.atlasRows);
      if (bytes > room) return "budget";
      extents.push(extent);
    }
    return extents;
  }

  private timePrep<T>(work: () => T): T {
    if (!isPerformanceTelemetryEnabled()) return work();
    const startedAt = performance.now();
    try {
      return work();
    } finally {
      recordPerformanceDuration("chart.gpu.heatmap.texture.prep.ms", performance.now() - startedAt);
    }
  }

  private uploadChunk(
    gl: WebGL2RenderingContext,
    index: number,
    packed: PackedHeatmapTextureChunk,
    barStride = 1,
  ): ChunkState {
    const bytes = heatmapTextureChunkBytes(packed.columns, packed.atlasRows);
    let texture: WebGLTexture | null = null;
    if (packed.texels) {
      // Reserve before creating: a budget denial throws with nothing allocated.
      this.host.reserve(bytes);
      texture = gl.createTexture();
      if (!texture) {
        this.host.release(bytes);
        throw new Error("Failed to create heatmap data texture");
      }
      gl.bindTexture(gl.TEXTURE_2D, texture);
      try {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, packed.columns, packed.atlasRows, 0, gl.RED, gl.FLOAT, packed.texels);
      } catch (error) {
        gl.deleteTexture(texture);
        this.host.release(bytes);
        throw error;
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      this.residentBytes += bytes;
      this.stats.chunkUploadBytes += bytes;
      if (barStride === 1) {
        this.stats.chunkUploads++;
        incrementPerformanceCounter("chart.gpu.heatmap.texture.chunkUploads");
      } else {
        this.stats.previewUploads++;
        incrementPerformanceCounter("chart.gpu.heatmap.texture.previewUploads");
      }
      incrementPerformanceCounter("chart.gpu.heatmap.upload.bytes", bytes);
    }
    return {
      index,
      texture,
      startBar: packed.startBar,
      barStride,
      stale: false,
      filledColumns: packed.filledColumns,
      rowBase: packed.rowBase,
      rowCount: packed.rowCount,
      atlasRows: packed.atlasRows,
      bytes,
      lastUsed: this.frameCounter,
    };
  }

  private draw(
    gl: WebGL2RenderingContext,
    frame: GpuNativeHeatmapResidentFrame,
    plot: HeatmapTextureScenePlot,
    firstChunk: number,
    lastChunk: number,
    lutTexture: WebGLTexture,
    floor: number,
    logSpan: number,
    bufferWidth: number,
    bufferHeight: number,
    scissorX: number,
    scissorY: number,
    scissorW: number,
    scissorH: number,
  ): void {
    const u = this.uniforms;
    const view = frame.view;
    const dpr = plot.pixelRatio;
    const geometryView = {
      areaLeft: plot.left,
      areaTop: plot.top,
      offsetX: view.offsetX,
      colWidth: view.colWidth,
      priceTop: view.priceTop,
      pricePerPx: view.pricePerPx,
    };
    gl.viewport(0, 0, bufferWidth, bufferHeight);
    try {
      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.uniform2f(u.u_resolution, bufferWidth / dpr, bufferHeight / dpr);
      gl.uniform1f(u.u_dpr, dpr);
      gl.uniform1f(u.u_bufferHeight, bufferHeight);
      gl.uniform1f(u.u_rowsPerPx, view.pricePerPx / frame.bucketStep);
      gl.uniform1f(u.u_floor, floor);
      gl.uniform1f(u.u_logSpan, logSpan);
      gl.uniform1f(u.u_threshold, frame.threshold);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, lutTexture);
      gl.uniform1i(u.u_paletteLut, 2);
      gl.uniform1i(u.u_values, 0);
      gl.uniform1i(u.u_prevValues, 1);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.RASTERIZER_DISCARD);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.scissor(scissorX, scissorY, scissorW, scissorH);
      gl.enable(gl.SCISSOR_TEST);
      const plotRight = plot.left + plot.width;
      const plotBottom = plot.top + plot.height;
      for (let index = firstChunk; index <= lastChunk; index++) {
        const chunk = this.chunks.get(index) ?? this.previews.get(index);
        if (!chunk) continue;
        // A preview has another column width, so neither side of it is read across the edge.
        const previous = chunk.barStride === 1 ? this.chunks.get(index - 1) ?? null : null;
        const usesPrevious = view.colWidth < 1 && previous !== null && previous.rowCount > 0 && previous.texture !== null;
        if (chunk.rowCount === 0 && !usesPrevious) continue;
        if (chunk.filledColumns === 0) continue;
        const geometry = heatmapTextureChunkGeometry(geometryView, chunk.startBar, chunk.rowBase, chunk.rowCount,
          frame.priceOrigin, frame.bucketStep);
        // This chunk owns the pixels whose last covered bar is one of its
        // bars; the series' last bar also owns its 1 px minimum width.
        const endBar = Math.min(frame.barCount, chunk.startBar + chunk.filledColumns * chunk.barStride);
        let x1 = geometry.x0 + (endBar - chunk.startBar) * view.colWidth;
        if (endBar >= frame.barCount) x1 += Math.max(0, 1 - view.colWidth);
        const qx0 = Math.max(plot.left, geometry.x0);
        const qx1 = Math.min(plotRight, x1);
        if (!(qx1 > qx0)) continue;
        gl.uniform4f(u.u_quad, qx0, plot.top, qx1, plotBottom);
        gl.uniform1f(u.u_x0, geometry.x0);
        gl.uniform1f(u.u_colWidth, view.colWidth * chunk.barStride);
        gl.uniform1i(u.u_filled, chunk.filledColumns);
        gl.uniform1f(u.u_yTopRow, geometry.yTopRow);
        gl.uniform1i(u.u_rowCount, chunk.texture ? chunk.rowCount : 0);
        const ownTexture = chunk.texture ?? previous?.texture ?? lutTexture;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, chunk.texture ?? ownTexture);
        gl.activeTexture(gl.TEXTURE1);
        if (usesPrevious && previous) {
          const prevGeometry = heatmapTextureChunkGeometry(geometryView, previous.startBar, previous.rowBase,
            previous.rowCount, frame.priceOrigin, frame.bucketStep);
          gl.bindTexture(gl.TEXTURE_2D, previous.texture);
          gl.uniform1f(u.u_prevYTopRow, prevGeometry.yTopRow);
          gl.uniform1i(u.u_prevRowCount, previous.rowCount);
          gl.uniform1i(u.u_prevFilled, previous.filledColumns);
        } else {
          gl.bindTexture(gl.TEXTURE_2D, chunk.texture ?? ownTexture);
          gl.uniform1f(u.u_prevYTopRow, 0);
          gl.uniform1i(u.u_prevRowCount, 0);
          gl.uniform1i(u.u_prevFilled, 0);
        }
        chunk.lastUsed = this.frameCounter;
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        this.stats.drawCalls++;
      }
    } finally {
      gl.disable(gl.SCISSOR_TEST);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindVertexArray(null);
      gl.useProgram(null);
    }
  }
}
