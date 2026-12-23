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
  readonly index: number;
  texture: WebGLTexture | null;
  startBar: number;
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
  readonly rectScratchBytes?: number;
  readonly prepCells: number;
  readonly evictions: number;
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
  private syncKey = "";
  private syncedTailRevision = -1;
  private syncedBarCount = -1;
  private syncedLiveBarIndex = -1;
  private residentBytes = 0;
  private frameCounter = 0;
  private budgetBytes = HEATMAP_TEXTURE_BUDGET_BYTES;
  private stats = {
    frames: 0,
    chunkUploads: 0,
    columnUploads: 0,
    uploadCalls: 0,
    uploadBytes: 0,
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

  render(gl: WebGL2RenderingContext, frame: GpuNativeHeatmapResidentFrame, plot: HeatmapTextureScenePlot): HeatmapTextureSceneResult {
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      return this.submit(gl, frame, plot);
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.gpu.heatmap.texture.render.ms", performance.now() - startedAt);
    }
  }

  /** Drops every chunk texture (the run path took over, or the context went away). */
  dropChunks(): void {
    const gl = this.gl;
    for (const chunk of this.chunks.values()) {
      if (gl && chunk.texture) gl.deleteTexture(chunk.texture);
      this.host.release(chunk.bytes);
    }
    this.chunks.clear();
    this.residentBytes = 0;
    this.syncKey = "";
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

  private submit(gl: WebGL2RenderingContext, frame: GpuNativeHeatmapResidentFrame, plot: HeatmapTextureScenePlot): HeatmapTextureSceneResult {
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
      this.syncTail(gl, frame, source);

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
      const firstChunk = Math.floor(firstBar / HEATMAP_TEXTURE_CHUNK_BARS);
      const lastChunk = Math.floor(lastBar / HEATMAP_TEXTURE_CHUNK_BARS);
      const needed = new Set<number>();
      for (let c = firstChunk; c <= lastChunk; c++) needed.add(c);
      const ready = this.ensureChunks(gl, needed, frame, source);
      if (ready !== true) return this.skip(ready);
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

  /**
   * Brings resident chunks up to date with the frame. A new sync key (data
   * generation, origin or bucket step) drops every chunk; a live change
   * rewrites only the changed bar columns.
   */
  private syncTail(gl: WebGL2RenderingContext, frame: GpuNativeHeatmapResidentFrame, source: HeatmapTextureCellSource): void {
    const key = `${frame.syncGeneration}|${frame.dataKey}|${frame.priceOrigin}|${frame.bucketStep}`;
    if (key !== this.syncKey || frame.barCount < this.syncedBarCount) {
      this.dropChunks();
      this.syncKey = key;
      this.syncedTailRevision = frame.tailSyncRevision;
      this.syncedBarCount = frame.barCount;
      this.syncedLiveBarIndex = frame.liveBarIndex;
      return;
    }
    const changed = frame.tailSyncRevision !== this.syncedTailRevision
      || frame.barCount !== this.syncedBarCount
      || frame.liveBarIndex !== this.syncedLiveBarIndex;
    if (!changed) return;
    let dirtyFrom = Number.POSITIVE_INFINITY;
    if (frame.dirtyFromBarIndex !== undefined) dirtyFrom = Math.min(dirtyFrom, frame.dirtyFromBarIndex);
    if (this.syncedLiveBarIndex >= 0) dirtyFrom = Math.min(dirtyFrom, this.syncedLiveBarIndex);
    if (frame.liveBarIndex >= 0) dirtyFrom = Math.min(dirtyFrom, frame.liveBarIndex);
    if (frame.barCount !== this.syncedBarCount) dirtyFrom = Math.min(dirtyFrom, Math.max(0, this.syncedBarCount - 1));
    this.syncedTailRevision = frame.tailSyncRevision;
    this.syncedBarCount = frame.barCount;
    this.syncedLiveBarIndex = frame.liveBarIndex;
    if (!Number.isFinite(dirtyFrom)) {
      // A tail change with nothing to point at: start over.
      this.dropChunks();
      this.syncKey = key;
      this.syncedTailRevision = frame.tailSyncRevision;
      this.syncedBarCount = frame.barCount;
      this.syncedLiveBarIndex = frame.liveBarIndex;
      return;
    }
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      for (const chunk of [...this.chunks.values()]) {
        const chunkEnd = chunk.startBar + HEATMAP_TEXTURE_CHUNK_BARS;
        const from = Math.max(dirtyFrom, chunk.startBar);
        const to = Math.min(frame.barCount, chunkEnd);
        if (from >= to) continue;
        if (!this.updateColumns(gl, chunk, from, to, frame, source)) {
          // A cell left the chunk's rows (or the texture had none): repack it.
          this.deleteChunk(chunk);
        }
      }
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.gpu.heatmap.texture.prep.ms", performance.now() - startedAt);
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
    this.chunks.delete(chunk.index);
  }

  /**
   * Makes every needed chunk resident; returns true or the skip reason. The
   * missing chunks are measured first, so a set that cannot fit is refused
   * before any chunk is built, uploaded or evicted.
   */
  private ensureChunks(
    gl: WebGL2RenderingContext,
    needed: ReadonlySet<number>,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
  ): true | string {
    let neededBytes = 0;
    const missing: number[] = [];
    for (const index of needed) {
      const existing = this.chunks.get(index);
      if (existing) {
        existing.lastUsed = this.frameCounter;
        neededBytes += existing.bytes;
      } else {
        missing.push(index);
      }
    }
    if (missing.length === 0) return true;
    const room = this.budgetBytes - neededBytes;
    const extents = this.timePrep(() => this.measureChunks(missing, room, frame, source, this.host.maxTextureSize(gl)));
    if (typeof extents === "string") return extents;
    let missingBytes = 0;
    for (const extent of extents) missingBytes += heatmapTextureChunkBytes(extent.columns, extent.atlasRows);
    const evict = pickHeatmapTextureEvictions(
      [...this.chunks.values()].map((c) => ({ key: c.index, bytes: c.bytes, lastUsed: c.lastUsed })),
      needed,
      this.residentBytes,
      missingBytes,
      this.budgetBytes,
    );
    if (evict === null) return "budget";
    for (const key of evict) {
      const victim = this.chunks.get(key);
      if (!victim) continue;
      this.deleteChunk(victim);
      this.stats.evictions++;
      incrementPerformanceCounter("chart.gpu.heatmap.texture.evictions");
    }
    for (let i = 0; i < missing.length; i++) {
      const packed = this.timePrep(() => fillHeatmapTextureChunk(source, extents[i], frame.priceOrigin, frame.bucketStep));
      this.stats.prepCells += packed.cells;
      incrementPerformanceCounter("chart.gpu.heatmap.texture.prepCells", packed.cells);
      this.chunks.set(missing[i], this.uploadChunk(gl, missing[i], packed));
    }
    return true;
  }

  /** Sizes of the chunks to build, or the skip reason as soon as they exceed `room` bytes. */
  private measureChunks(
    missing: readonly number[],
    room: number,
    frame: GpuNativeHeatmapResidentFrame,
    source: HeatmapTextureCellSource,
    maxAtlasRows: number,
  ): HeatmapTextureChunkExtent[] | string {
    const extents: HeatmapTextureChunkExtent[] = [];
    let bytes = 0;
    for (const index of missing) {
      const startBar = index * HEATMAP_TEXTURE_CHUNK_BARS;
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
      this.stats.chunkUploads++;
      incrementPerformanceCounter("chart.gpu.heatmap.texture.chunkUploads");
      incrementPerformanceCounter("chart.gpu.heatmap.upload.bytes", bytes);
    }
    return {
      index,
      texture,
      startBar: packed.startBar,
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
      gl.uniform1f(u.u_colWidth, view.colWidth);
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
        const chunk = this.chunks.get(index);
        if (!chunk) continue;
        const previous = this.chunks.get(index - 1) ?? null;
        const usesPrevious = view.colWidth < 1 && previous !== null && previous.rowCount > 0 && previous.texture !== null;
        if (chunk.rowCount === 0 && !usesPrevious) continue;
        if (chunk.filledColumns === 0) continue;
        const geometry = heatmapTextureChunkGeometry(geometryView, chunk.startBar, chunk.rowBase, chunk.rowCount,
          frame.priceOrigin, frame.bucketStep);
        // This chunk owns the pixels whose last covered bar is one of its
        // bars; the series' last bar also owns its 1 px minimum width.
        let x1 = geometry.x0 + chunk.filledColumns * view.colWidth;
        if (chunk.startBar + chunk.filledColumns >= frame.barCount) x1 += Math.max(0, 1 - view.colWidth);
        const qx0 = Math.max(plot.left, geometry.x0);
        const qx1 = Math.min(plotRight, x1);
        if (!(qx1 > qx0)) continue;
        gl.uniform4f(u.u_quad, qx0, plot.top, qx1, plotBottom);
        gl.uniform1f(u.u_x0, geometry.x0);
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
