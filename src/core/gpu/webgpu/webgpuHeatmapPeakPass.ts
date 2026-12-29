// CE #750: bars narrower than one CSS pixel overlap, because every cell is drawn at
// least 1 px wide, and blended quads let a later weak bar cover a strong wall. Below
// that width a compute pass finds the largest value per device pixel and one
// full-screen draw colours it, the rule the WebGL2 and Canvas2D paths follow (CE #532).
import {
  acquireSharedWebGpuResourceAsync,
  acquireSharedWebGpuResourceSync,
  type SharedWebGpuLease,
} from "./webgpuSharedResources.js";

/** PeakGrid: 8 x 32-bit words (32 bytes, 16-byte aligned). */
const GRID_BYTES = 32;
const WORKGROUP_CELLS = 64;
const MAX_GROUPS_PER_DIMENSION = 65535;

/** `residentWgsl` declares `u_resident`, `residentCells`, `u_paletteLut` and `residentColor(value)`. */
function peakShader(residentWgsl: string): string {
  return `${residentWgsl}
struct PeakGrid {
  origin: vec2<i32>,
  size: vec2<i32>,
  pixelRatio: f32,
  cellCount: u32,
  pad: vec2<u32>,
};

@group(0) @binding(3) var<uniform> u_grid: PeakGrid;
@group(0) @binding(4) var<storage, read_write> peaks: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> peakValues: array<u32>;

// First plot pixel whose center is at or after the edge, as the rasterizer covers it.
fn pixelAt(edge: vec2<f32>) -> vec2<i32> {
  let pixel = ceil(edge * u_grid.pixelRatio - 0.5) - vec2<f32>(u_grid.origin);
  return vec2<i32>(clamp(pixel, vec2<f32>(0.0), vec2<f32>(u_grid.size)));
}

@compute @workgroup_size(${WORKGROUP_CELLS})
fn reduce(@builtin(global_invocation_id) id: vec3<u32>) {
  let n = id.x + id.y * ${MAX_GROUPS_PER_DIMENSION * WORKGROUP_CELLS}u;
  let cellIndex = u_resident.cellOffset + n;
  if (n >= u_grid.cellCount || cellIndex >= arrayLength(&residentCells)) { return; }
  let cell = residentCells[cellIndex];
  if (!(cell.value > 0.0) || (u_resident.threshold > 0.0 && cell.value < u_resident.threshold)) { return; }
  let topLeft = vec2<f32>(
    u_resident.plotLeft + u_resident.offsetX + f32(cell.barIndex) * u_resident.colWidth,
    u_resident.plotTop + (u_resident.priceTopRel - (cell.priceBinRel + u_resident.bucketStep)) / u_resident.pricePerPx,
  );
  let size = max(vec2<f32>(1.0), vec2<f32>(u_resident.colWidth, u_resident.bucketStep / u_resident.pricePerPx));
  let first = pixelAt(topLeft);
  let end = pixelAt(topLeft + size);
  // Positive floats keep their order as integers; 0 stays an empty pixel.
  let key = bitcast<u32>(cell.value);
  for (var y = first.y; y < end.y; y++) {
    for (var x = first.x; x < end.x; x++) {
      atomicMax(&peaks[u32(y * u_grid.size.x + x)], key);
    }
  }
}

@vertex
fn vs_peaks(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(select(-1.0, 3.0, i == 1u), select(-1.0, 3.0, i == 2u), 0.0, 1.0);
}

@fragment
fn fs_peaks(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy) - u_grid.origin;
  let key = peakValues[u32(pixel.y * u_grid.size.x + pixel.x)];
  if (key == 0u) { discard; }
  return residentColor(bitcast<f32>(key));
}
`;
}

interface PeakPipelines {
  readonly reduceLayout: GPUBindGroupLayout;
  readonly paintLayout: GPUBindGroupLayout;
  readonly reduce: GPUComputePipeline;
  readonly paint: GPURenderPipeline;
}

export interface HeatmapPeakInputs {
  /** Uniform buffer, cell storage and palette of the resident heatmap. */
  readonly uniforms: GPUBuffer;
  readonly cells: GPUBuffer;
  readonly palette: GPUTextureView;
  /** Changes with every write to `uniforms` or `cells`. */
  readonly revision: number;
  readonly cellCount: number;
  /** The plot in device pixels; the paint pass must have it as its scissor rect. */
  readonly plot: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly pixelRatio: number;
}

export class WebGpuHeatmapPeakPass {
  private lease: SharedWebGpuLease<PeakPipelines> | null = null;
  private grid: GPUBuffer | null = null;
  private peaks: GPUBuffer | null = null;
  private peaksBytes = 0;
  private reduceGroup: GPUBindGroup | null = null;
  private paintGroup: GPUBindGroup | null = null;
  private boundCells: GPUBuffer | null = null;
  /** What `peaks` was computed from. */
  private computedKey = "";
  private disposed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
    private readonly residentWgsl: string,
    private readonly blend: GPUBlendState,
    private readonly budget: { reserve(bytes: number): void; release(bytes: number): void },
  ) {}

  isReady(): boolean {
    return this.lease !== null;
  }

  /** Compiles the pipelines without blocking; `reduce` compiles them itself when this was not called. */
  async prewarm(): Promise<void> {
    if (this.lease) return;
    const lease = await acquireSharedWebGpuResourceAsync<PeakPipelines>(
      this.device, this.format, "heatmap-resident-peaks", async () => {
        const { reduceLayout, paintLayout, reduce, paint } = this.describe();
        const [reducePipeline, paintPipeline] = await Promise.all([
          this.device.createComputePipelineAsync(reduce),
          this.device.createRenderPipelineAsync(paint),
        ]);
        return { reduceLayout, paintLayout, reduce: reducePipeline, paint: paintPipeline };
      },
    );
    if (this.lease || this.disposed) lease.release();
    else this.lease = lease;
  }

  /**
   * Records the reduction for this frame; `paint` then draws it. When `encoder` is supplied the
   * clear and compute pass are recorded into the caller's command encoder without submitting a
   * separate encoder. Throws when the pixel buffer exceeds the budget.
   */
  reduce(input: HeatmapPeakInputs, encoder?: GPUCommandEncoder): void {
    const { device } = this;
    const { plot, pixelRatio, cellCount } = input;
    const pipelines = this.pipelines();
    const bytes = plot.width * plot.height * 4;
    if (!this.peaks || this.peaksBytes < bytes) {
      this.releasePixels();
      this.budget.reserve(bytes);
      this.peaksBytes = bytes;
      this.peaks = device.createBuffer({
        label: "NativeResidentHeatmapPeaks",
        size: bytes,
        usage: 0x0080 | 0x0008, // STORAGE | COPY_DST (clearBuffer)
      });
    }
    if (!this.grid) {
      this.budget.reserve(GRID_BYTES);
      this.grid = device.createBuffer({
        label: "NativeResidentHeatmapPeakGrid",
        size: GRID_BYTES,
        usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
      });
    }
    if (!this.reduceGroup || this.boundCells !== input.cells) {
      const shared = [
        { binding: 0, resource: { buffer: input.uniforms } },
        { binding: 3, resource: { buffer: this.grid } },
      ];
      this.reduceGroup = device.createBindGroup({
        label: "NativeResidentHeatmapReduceBindGroup",
        layout: pipelines.reduceLayout,
        entries: [
          ...shared,
          { binding: 1, resource: { buffer: input.cells } },
          { binding: 4, resource: { buffer: this.peaks } },
        ],
      });
      this.paintGroup = device.createBindGroup({
        label: "NativeResidentHeatmapPaintBindGroup",
        layout: pipelines.paintLayout,
        entries: [
          ...shared,
          { binding: 2, resource: input.palette },
          { binding: 5, resource: { buffer: this.peaks } },
        ],
      });
      this.boundCells = input.cells;
      this.computedKey = "";
    }
    const key = [input.revision, cellCount, plot.x, plot.y, plot.width, plot.height, pixelRatio].join("|");
    if (key === this.computedKey) return;

    const words = new ArrayBuffer(GRID_BYTES);
    new Int32Array(words).set([plot.x, plot.y, plot.width, plot.height, 0, cellCount]);
    new Float32Array(words)[4] = pixelRatio;
    device.queue.writeBuffer(this.grid, 0, words, 0, GRID_BYTES);
    const targetEncoder = encoder ?? device.createCommandEncoder({ label: "WebGpuHeatmapPeakCommandEncoder" });
    targetEncoder.clearBuffer(this.peaks);
    const pass = targetEncoder.beginComputePass({ label: "WebGpuHeatmapPeakComputePass" });
    pass.setPipeline(pipelines.reduce);
    pass.setBindGroup(0, this.reduceGroup);
    const groups = Math.ceil(cellCount / WORKGROUP_CELLS);
    pass.dispatchWorkgroups(Math.min(groups, MAX_GROUPS_PER_DIMENSION), Math.ceil(groups / MAX_GROUPS_PER_DIMENSION));
    pass.end();
    if (!encoder) {
      // The chart's render pass may already be open, so standalone reductions submit ahead of it.
      device.queue.submit([targetEncoder.finish()]);
    }
    this.computedKey = key;
  }

  /** Colours the reduced pixels inside the pass's scissor rect. */
  paint(pass: GPURenderPassEncoder): void {
    pass.setPipeline(this.pipelines().paint);
    pass.setBindGroup(0, this.paintGroup);
    pass.draw(3, 1, 0, 0);
  }

  /** Frees the per-pixel buffer, which only bars below 1 px need. */
  releasePixels(): void {
    this.peaks?.destroy();
    this.peaks = null;
    this.budget.release(this.peaksBytes);
    this.peaksBytes = 0;
    this.reduceGroup = this.paintGroup = null;
    this.boundCells = null;
    this.computedKey = "";
  }

  dispose(): void {
    this.disposed = true;
    this.releasePixels();
    if (this.grid) {
      this.grid.destroy();
      this.grid = null;
      this.budget.release(GRID_BYTES);
    }
    this.lease?.release();
    this.lease = null;
  }

  private pipelines(): PeakPipelines {
    this.lease ??= acquireSharedWebGpuResourceSync<PeakPipelines>(
      this.device, this.format, "heatmap-resident-peaks", () => {
        const { reduceLayout, paintLayout, reduce, paint } = this.describe();
        return {
          reduceLayout,
          paintLayout,
          reduce: this.device.createComputePipeline(reduce),
          paint: this.device.createRenderPipeline(paint),
        };
      },
    );
    return this.lease.value;
  }

  private describe(): {
    reduceLayout: GPUBindGroupLayout;
    paintLayout: GPUBindGroupLayout;
    reduce: GPUComputePipelineDescriptor;
    paint: GPURenderPipelineDescriptor;
  } {
    const { device } = this;
    const module = device.createShaderModule({ label: "NativeResidentHeatmapPeakShader", code: peakShader(this.residentWgsl) });
    const reduceLayout = device.createBindGroupLayout({
      label: "NativeResidentHeatmapReduceLayout",
      entries: [
        { binding: 0, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x4, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 4, visibility: 0x4, buffer: { type: "storage" } },
      ],
    });
    const paintLayout = device.createBindGroupLayout({
      label: "NativeResidentHeatmapPaintLayout",
      entries: [
        { binding: 0, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 2, visibility: 0x2, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
        { binding: 3, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 5, visibility: 0x2, buffer: { type: "read-only-storage" } },
      ],
    });
    const layoutOf = (layout: GPUBindGroupLayout) => device.createPipelineLayout({ bindGroupLayouts: [layout] });
    return {
      reduceLayout,
      paintLayout,
      reduce: {
        label: "NativeResidentHeatmapReducePipeline",
        layout: layoutOf(reduceLayout),
        compute: { module, entryPoint: "reduce" },
      },
      paint: {
        label: "NativeResidentHeatmapPaintPipeline",
        layout: layoutOf(paintLayout),
        vertex: { module, entryPoint: "vs_peaks" },
        fragment: { module, entryPoint: "fs_peaks", targets: [{ format: this.format, blend: this.blend }] },
        primitive: { topology: "triangle-list" },
      },
    };
  }
}
