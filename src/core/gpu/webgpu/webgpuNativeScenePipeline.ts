import type { GpuNativeSceneInput, GpuNativeSceneLodMode } from "../gpuBackend.js";
import {
  type FootprintSeries,
  getFootprintBarKeysRevision,
  getFootprintCellRevision,
  getSortedFootprintBarCells,
} from "../../model/footprint.js";
import type { FootprintBar } from "../../types.js";
import { incrementPerformanceCounter, recordPerformanceDuration } from "../../performanceTelemetry.js";
import {
  acquireSharedWebGpuResourceAsync,
  acquireSharedWebGpuResourceSync,
  type SharedWebGpuLease,
} from "./webgpuSharedResources.js";

/** BarRecord: 8 x 32-bit words (32 bytes, 16-byte aligned). */
export const BAR_RECORD_WORDS = 8;
export const BAR_RECORD_BYTES = BAR_RECORD_WORDS * 4;

/** CellRecord: 4 x 32-bit words (16 bytes, 16-byte aligned). */
export const CELL_RECORD_WORDS = 4;
export const CELL_RECORD_BYTES = CELL_RECORD_WORDS * 4;

/** ViewUniform: 16 x 32-bit words (64 bytes, 16-byte aligned). */
export const VIEW_UNIFORM_WORDS = 16;
export const VIEW_UNIFORM_BYTES = VIEW_UNIFORM_WORDS * 4;

/** ComputeUniforms: 4 x 32-bit words (16 bytes, 16-byte aligned). */
export const COMPUTE_UNIFORM_WORDS = 4;
export const COMPUTE_UNIFORM_BYTES = COMPUTE_UNIFORM_WORDS * 4;

/** PixelBucketRecord: 8 x 32-bit words (32 bytes, 16-byte aligned). */
export const PIXEL_BUCKET_RECORD_BYTES = 32;
/** MergedRowRecord: 4 x 32-bit words (16 bytes, 16-byte aligned). */
export const MERGED_ROW_RECORD_BYTES = 16;
/** Hard 4 MiB cap on sub-pixel merged row storage (falls back to immediate-quads above cap). */
export const MERGED_ROW_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
/** LodUniforms: 8 x 32-bit words (32 bytes, 16-byte aligned). */
export const LOD_UNIFORM_WORDS = 8;
export const LOD_UNIFORM_BYTES = LOD_UNIFORM_WORDS * 4;

export const TAIL_BAR_HEADROOM = 64;
export const TAIL_CELL_HEADROOM = 2048;
const INITIAL_CELL_GPU_CAPACITY = 1024;
const INITIAL_CELL_STAGING_CAPACITY = 256;
const CELL_SHRINK_LOW_USAGE_FRAMES = 120;
const COMPUTE_WORKGROUP_SIZE = 64;
export const MAX_COMPUTE_WORKGROUPS_PER_DIM = 65535;

/** Split a 1D dispatch count into a 2D grid within WebGPU's 65535 workgroups/dim limit. */
export function computeWorkgroupGrid(
  itemCount: number,
  workgroupSize = COMPUTE_WORKGROUP_SIZE,
): { x: number; y: number } {
  if (!(itemCount > 0) || !(workgroupSize > 0)) return { x: 0, y: 0 };
  const totalGroups = Math.ceil(itemCount / workgroupSize);
  if (totalGroups <= MAX_COMPUTE_WORKGROUPS_PER_DIM) {
    return { x: totalGroups, y: 1 };
  }
  const y = Math.ceil(totalGroups / MAX_COMPUTE_WORKGROUPS_PER_DIM);
  const x = Math.ceil(totalGroups / y);
  return { x, y };
}

export const COMPUTE_STATS_WGSL = `
struct ComputeUniforms {
  dirtyStart: u32,
  dirtyCount: u32,
  _pad0: u32,
  _pad1: u32,
};

struct BarRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  maxVol: f32,
  pocBinRel: f32,
  cellOffset: u32,
  cellCount: u32,
};

struct CellRecord {
  barIndex: u32,
  priceBinRel: f32,
  buyVol: f32,
  sellVol: f32,
};

@group(0) @binding(0) var<uniform> u_compute: ComputeUniforms;
@group(0) @binding(1) var<storage, read_write> bars: array<BarRecord>;
@group(0) @binding(2) var<storage, read> cells: array<CellRecord>;

@compute @workgroup_size(64)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  let idx = gid.y * (nwg.x * 64u) + gid.x;
  if (idx >= u_compute.dirtyCount) {
    return;
  }
  let barIndex = u_compute.dirtyStart + idx;
  let bar = bars[barIndex];
  var maxVol: f32 = 0.0;
  var pocBinRel: f32 = 0.0;
  let end = bar.cellOffset + bar.cellCount;
  for (var i: u32 = bar.cellOffset; i < end; i = i + 1u) {
    let cell = cells[i];
    let v = cell.buyVol + cell.sellVol;
    if (v > maxVol) {
      maxVol = v;
      pocBinRel = cell.priceBinRel;
    }
  }
  bars[barIndex].maxVol = maxVol;
  bars[barIndex].pocBinRel = pocBinRel;
}
`;

export const CANDLE_WGSL = `
struct ViewUniform {
  resolution: vec2<f32>,
  visibleFrom: u32,
  flags: u32,
  area: vec4<f32>,
  offsetX: f32,
  colWidth: f32,
  priceTopRel: f32,
  pricePerPx: f32,
  candleWidth: f32,
  priceStep: f32,
  candleStyle: u32,
  visibleCellOffset: u32,
};

struct BarRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  maxVol: f32,
  pocBinRel: f32,
  cellOffset: u32,
  cellCount: u32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> bars: array<BarRecord>;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};

var<private> UNIT_QUAD: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0)
);

fn y_of_price_rel(price_rel: f32) -> f32 {
  return u_view.area.y + (u_view.priceTopRel - price_rel) / u_view.pricePerPx;
}

@vertex
fn vs_main(
  @builtin(vertex_index) vertex_idx: u32,
  @builtin(instance_index) instance_idx: u32,
) -> VertexOutput {
  var out: VertexOutput;
  if (u_view.candleStyle == 0u) {
    out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    return out;
  }

  let bar_index = u_view.visibleFrom + instance_idx;
  let bar = bars[bar_index];
  let x_left = u_view.area.x + u_view.offsetX + f32(bar_index) * u_view.colWidth;

  let is_up = bar.closeRel >= bar.openRel;
  let color = select(
    vec4<f32>(1.0, 0.42, 0.45, 1.0),
    vec4<f32>(0.27, 0.86, 0.62, 1.0),
    is_up
  );

  let is_body = vertex_idx >= 6u;
  let unit = UNIT_QUAD[vertex_idx % 6u];

  var rx: f32;
  var ry: f32;
  var rw: f32;
  var rh: f32;

  if (u_view.candleStyle == 2u) {
    let cx = x_left + u_view.colWidth * 0.5;
    if (!is_body) {
      let y_high = y_of_price_rel(bar.highRel);
      let y_low = y_of_price_rel(bar.lowRel);
      rw = max(min(u_view.colWidth * 0.12, 3.0), 1.0);
      rx = cx - rw * 0.5;
      ry = y_high;
      rh = max(y_low - y_high, 1.0);
    } else {
      let y_open = y_of_price_rel(bar.openRel);
      let y_close = y_of_price_rel(bar.closeRel);
      rw = max(u_view.colWidth * 0.7, 1.0);
      rx = cx - rw * 0.5;
      ry = min(y_open, y_close);
      rh = max(abs(y_close - y_open), 1.0);
    }
  } else {
    let cx = x_left + u_view.candleWidth * 0.5;
    if (!is_body) {
      let y_high = y_of_price_rel(bar.highRel);
      let y_low = y_of_price_rel(bar.lowRel);
      rw = 1.0;
      rx = cx - 0.5;
      ry = y_high;
      rh = max(y_low - y_high, 1.0);
    } else {
      let y_open = y_of_price_rel(bar.openRel);
      let y_close = y_of_price_rel(bar.closeRel);
      rw = max(u_view.candleWidth - 3.0, 2.0);
      rx = cx - rw * 0.5;
      ry = min(y_open, y_close);
      rh = max(abs(y_close - y_open), 1.0);
    }
  }

  let pos = vec2<f32>(rx, ry) + unit * vec2<f32>(rw, rh);
  let clip_x = (pos.x / u_view.resolution.x) * 2.0 - 1.0;
  let clip_y = 1.0 - (pos.y / u_view.resolution.y) * 2.0;
  out.position = vec4<f32>(clip_x, clip_y, 0.0, 1.0);
  out.color = color;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  if (in.color.a <= 0.0) {
    discard;
  }
  return in.color;
}
`;

export const FOOTPRINT_CELL_WGSL = `
struct ViewUniform {
  resolution: vec2<f32>,
  visibleFrom: u32,
  flags: u32,
  area: vec4<f32>,
  offsetX: f32,
  colWidth: f32,
  priceTopRel: f32,
  pricePerPx: f32,
  candleWidth: f32,
  priceStep: f32,
  candleStyle: u32,
  visibleCellOffset: u32,
};

struct BarRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  maxVol: f32,
  pocBinRel: f32,
  cellOffset: u32,
  cellCount: u32,
};

struct CellRecord {
  barIndex: u32,
  priceBinRel: f32,
  buyVol: f32,
  sellVol: f32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> bars: array<BarRecord>;
@group(0) @binding(2) var<storage, read> cells: array<CellRecord>;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};

var<private> UNIT_QUAD: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0)
);

fn degenerate_out() -> VertexOutput {
  var out: VertexOutput;
  out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
  out.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  return out;
}

@vertex
fn vs_main(
  @builtin(vertex_index) vertex_idx: u32,
  @builtin(instance_index) instance_idx: u32,
) -> VertexOutput {
  let cell = cells[u_view.visibleCellOffset + instance_idx];
  let bar = bars[cell.barIndex];
  if (bar.maxVol <= 0.0) {
    return degenerate_out();
  }

  let x_left = u_view.area.x + u_view.offsetX + f32(cell.barIndex) * u_view.colWidth;
  if (x_left + u_view.colWidth < u_view.area.x || x_left > u_view.area.x + u_view.area.z) {
    return degenerate_out();
  }

  var low_p = max(cell.priceBinRel, bar.lowRel);
  var high_p = min(cell.priceBinRel + u_view.priceStep, bar.highRel);
  if (!(high_p > low_p)) {
    if (!(cell.priceBinRel <= bar.highRel && cell.priceBinRel + u_view.priceStep > bar.lowRel)) {
      return degenerate_out();
    }
    low_p = cell.priceBinRel;
    high_p = cell.priceBinRel + u_view.priceStep;
  }

  let y_high = u_view.area.y + (u_view.priceTopRel - high_p) / u_view.pricePerPx;
  let y_low = u_view.area.y + (u_view.priceTopRel - low_p) / u_view.pricePerPx;
  let y_top = min(y_high, y_low);
  let h = abs(y_low - y_high);
  if (!(h > 0.0)) {
    return degenerate_out();
  }
  if (y_top > u_view.area.y + u_view.area.w || y_top + h < u_view.area.y) {
    return degenerate_out();
  }

  let fp_left = x_left + u_view.candleWidth;
  let fp_w = u_view.colWidth - u_view.candleWidth;
  let half_w = fp_w * 0.5;
  let sub_quad = vertex_idx / 6u;
  let unit = UNIT_QUAD[vertex_idx % 6u];

  var rx: f32;
  var ry: f32 = y_top;
  var rw: f32;
  var rh: f32;
  var color: vec4<f32>;

  let draw_heat = (u_view.flags & 1u) != 0u;
  let draw_poc = (u_view.flags & 2u) != 0u;

  if (sub_quad == 0u) {
    if (!draw_poc || cell.priceBinRel != bar.pocBinRel) {
      return degenerate_out();
    }
    rx = fp_left;
    rw = fp_w;
    rh = h;
    color = vec4<f32>(1.0, 0.78, 0.2, 0.18);
  } else {
    if (!draw_heat) {
      return degenerate_out();
    }
    let row_h = select(h, h - 1.0, h > 1.0);
    rh = row_h;
    if (sub_quad == 1u) {
      rx = fp_left;
      rw = half_w;
      let sell_a = 0.12 + 0.7 * (cell.sellVol / bar.maxVol);
      color = vec4<f32>(0.85, 0.25, 0.3, sell_a);
    } else {
      rx = fp_left + half_w;
      rw = half_w;
      let buy_a = 0.12 + 0.7 * (cell.buyVol / bar.maxVol);
      color = vec4<f32>(0.13, 0.62, 0.45, buy_a);
    }
  }

  let pos = vec2<f32>(rx, ry) + unit * vec2<f32>(rw, rh);
  let clip_x = (pos.x / u_view.resolution.x) * 2.0 - 1.0;
  let clip_y = 1.0 - (pos.y / u_view.resolution.y) * 2.0;
  var out: VertexOutput;
  out.position = vec4<f32>(clip_x, clip_y, 0.0, 1.0);
  out.color = color;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  if (in.color.a <= 0.0) {
    discard;
  }
  return in.color;
}
`;

export const COMPUTE_PIXEL_BUCKET_WGSL = `
struct ViewUniform {
  resolution: vec2<f32>,
  visibleFrom: u32,
  flags: u32,
  area: vec4<f32>,
  offsetX: f32,
  colWidth: f32,
  priceTopRel: f32,
  pricePerPx: f32,
  candleWidth: f32,
  priceStep: f32,
  candleStyle: u32,
  visibleCellOffset: u32,
};

struct LodUniform {
  count: u32,
  startCoord: i32,
  plotHeight: u32,
  frameGen: u32,
  visibleTo: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
};

struct BarRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  maxVol: f32,
  pocBinRel: f32,
  cellOffset: u32,
  cellCount: u32,
};

struct PixelBucketRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  px: f32,
  valid: u32,
  pad0: u32,
  pad1: u32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_lod: LodUniform;
@group(0) @binding(2) var<storage, read> bars: array<BarRecord>;
@group(0) @binding(3) var<storage, read_write> buckets: array<PixelBucketRecord>;

@compute @workgroup_size(64)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  let idx = gid.y * (nwg.x * 64u) + gid.x;
  if (idx >= u_lod.count) {
    return;
  }
  let px = u_lod.startCoord + i32(idx);
  let origin_x = u_view.area.x + u_view.offsetX;
  let col_w = max(u_view.colWidth, 1e-6);

  let raw_start = (f32(px) - origin_x) / col_w;
  let raw_end = (f32(px + 1) - origin_x) / col_w;
  let vis_from = i32(u_view.visibleFrom);
  let vis_to = i32(u_lod.visibleTo);
  let cand_start = max(vis_from, i32(floor(raw_start)) - 1);
  let cand_end = min(vis_to, i32(ceil(raw_end)) + 1);

  var found: u32 = 0u;
  var open_rel: f32 = 0.0;
  var high_rel: f32 = 0.0;
  var low_rel: f32 = 0.0;
  var close_rel: f32 = 0.0;

  for (var i: i32 = cand_start; i < cand_end; i = i + 1) {
    let bx = i32(floor(origin_x + f32(i) * u_view.colWidth));
    if (bx == px) {
      let b = bars[u32(i)];
      if (found == 0u) {
        found = 1u;
        open_rel = b.openRel;
        high_rel = b.highRel;
        low_rel = b.lowRel;
        close_rel = b.closeRel;
      } else {
        high_rel = max(high_rel, b.highRel);
        low_rel = min(low_rel, b.lowRel);
        close_rel = b.closeRel;
      }
    }
  }

  buckets[idx] = PixelBucketRecord(
    open_rel,
    high_rel,
    low_rel,
    close_rel,
    f32(px),
    found,
    0u,
    0u
  );
}
`;

export const PIXEL_BUCKET_CANDLE_WGSL = `
struct ViewUniform {
  resolution: vec2<f32>,
  visibleFrom: u32,
  flags: u32,
  area: vec4<f32>,
  offsetX: f32,
  colWidth: f32,
  priceTopRel: f32,
  pricePerPx: f32,
  candleWidth: f32,
  priceStep: f32,
  candleStyle: u32,
  visibleCellOffset: u32,
};

struct PixelBucketRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  px: f32,
  valid: u32,
  pad0: u32,
  pad1: u32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<storage, read> buckets: array<PixelBucketRecord>;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};

var<private> UNIT_QUAD: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0)
);

fn y_of_price_rel(price_rel: f32) -> f32 {
  return u_view.area.y + (u_view.priceTopRel - price_rel) / u_view.pricePerPx;
}

@vertex
fn vs_main(
  @builtin(vertex_index) vertex_idx: u32,
  @builtin(instance_index) instance_idx: u32,
) -> VertexOutput {
  var out: VertexOutput;
  let bucket = buckets[instance_idx];
  if (bucket.valid == 0u) {
    out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    out.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    return out;
  }

  let is_up = bucket.closeRel >= bucket.openRel;
  let color = select(
    vec4<f32>(1.0, 0.42, 0.45, 1.0),
    vec4<f32>(0.27, 0.86, 0.62, 1.0),
    is_up
  );

  let is_body = vertex_idx >= 6u;
  let unit = UNIT_QUAD[vertex_idx % 6u];
  var ry: f32;
  var rh: f32;
  if (!is_body) {
    let y_high = y_of_price_rel(bucket.highRel);
    let y_low = y_of_price_rel(bucket.lowRel);
    ry = y_high;
    rh = max(y_low - y_high, 1.0);
  } else {
    let y_open = y_of_price_rel(bucket.openRel);
    let y_close = y_of_price_rel(bucket.closeRel);
    ry = min(y_open, y_close);
    rh = max(abs(y_close - y_open), 1.0);
  }

  let pos = vec2<f32>(bucket.px, ry) + unit * vec2<f32>(1.0, rh);
  let clip_x = (pos.x / u_view.resolution.x) * 2.0 - 1.0;
  let clip_y = 1.0 - (pos.y / u_view.resolution.y) * 2.0;
  out.position = vec4<f32>(clip_x, clip_y, 0.0, 1.0);
  out.color = color;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  if (in.color.a <= 0.0) {
    discard;
  }
  return in.color;
}
`;

export const COMPUTE_MERGED_CELLS_WGSL = `
struct ViewUniform {
  resolution: vec2<f32>,
  visibleFrom: u32,
  flags: u32,
  area: vec4<f32>,
  offsetX: f32,
  colWidth: f32,
  priceTopRel: f32,
  pricePerPx: f32,
  candleWidth: f32,
  priceStep: f32,
  candleStyle: u32,
  visibleCellOffset: u32,
};

struct LodUniform {
  count: u32,
  startCoord: i32,
  plotHeight: u32,
  frameGen: u32,
  visibleTo: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
};

struct BarRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  maxVol: f32,
  pocBinRel: f32,
  cellOffset: u32,
  cellCount: u32,
};

struct CellRecord {
  barIndex: u32,
  priceBinRel: f32,
  buyVol: f32,
  sellVol: f32,
};

struct MergedRowRecord {
  buyVol: f32,
  sellVol: f32,
  frameGen: u32,
  rowH: f32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_lod: LodUniform;
@group(0) @binding(2) var<storage, read> bars: array<BarRecord>;
@group(0) @binding(3) var<storage, read> cells: array<CellRecord>;
@group(0) @binding(4) var<storage, read_write> merged_rows: array<MergedRowRecord>;
@group(0) @binding(5) var<storage, read_write> merged_bar_max: array<f32>;

@compute @workgroup_size(64)
fn cs_main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  let vis_bar_idx = gid.y * (nwg.x * 64u) + gid.x;
  if (vis_bar_idx >= u_lod.count) {
    return;
  }
  let bar_idx = u_view.visibleFrom + vis_bar_idx;
  let bar = bars[bar_idx];
  let end = bar.cellOffset + bar.cellCount;
  var merged_max: f32 = 0.0;
  var has_cur: bool = false;
  var cur_y: i32 = 0;
  var cur_buy: f32 = 0.0;
  var cur_sell: f32 = 0.0;

  for (var i: u32 = bar.cellOffset; i < end; i = i + 1u) {
    let cell = cells[i];
    let y_top_f = u_view.area.y + (u_view.priceTopRel - (cell.priceBinRel + u_view.priceStep)) / u_view.pricePerPx;
    let y_bot_f = u_view.area.y + (u_view.priceTopRel - cell.priceBinRel) / u_view.pricePerPx;
    let y_top_i = i32(floor(y_top_f));

    if (!has_cur) {
      has_cur = true;
      cur_y = y_top_i;
      cur_buy = cell.buyVol;
      cur_sell = cell.sellVol;
    } else if (y_top_i == cur_y) {
      cur_buy = cur_buy + cell.buyVol;
      cur_sell = cur_sell + cell.sellVol;
    } else {
      merged_max = max(merged_max, max(cur_buy, cur_sell));
      cur_y = y_top_i;
      cur_buy = cell.buyVol;
      cur_sell = cell.sellVol;
    }

    let row_idx = y_top_i - u_lod.startCoord;
    if (row_idx >= 0 && row_idx < i32(u_lod.plotHeight)) {
      let slot = vis_bar_idx * u_lod.plotHeight + u32(row_idx);
      var rec = merged_rows[slot];
      if (rec.frameGen != u_lod.frameGen) {
        rec.buyVol = 0.0;
        rec.sellVol = 0.0;
        rec.frameGen = u_lod.frameGen;
        rec.rowH = max(y_bot_f - f32(y_top_i), 1.0);
      }
      rec.buyVol = rec.buyVol + cell.buyVol;
      rec.sellVol = rec.sellVol + cell.sellVol;
      merged_rows[slot] = rec;
    }
  }

  if (has_cur) {
    merged_max = max(merged_max, max(cur_buy, cur_sell));
  }

  merged_bar_max[vis_bar_idx] = merged_max;
}
`;

export const MERGED_CELL_WGSL = `
struct ViewUniform {
  resolution: vec2<f32>,
  visibleFrom: u32,
  flags: u32,
  area: vec4<f32>,
  offsetX: f32,
  colWidth: f32,
  priceTopRel: f32,
  pricePerPx: f32,
  candleWidth: f32,
  priceStep: f32,
  candleStyle: u32,
  visibleCellOffset: u32,
};

struct LodUniform {
  count: u32,
  startCoord: i32,
  plotHeight: u32,
  frameGen: u32,
  visibleTo: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
};

struct BarRecord {
  openRel: f32,
  highRel: f32,
  lowRel: f32,
  closeRel: f32,
  maxVol: f32,
  pocBinRel: f32,
  cellOffset: u32,
  cellCount: u32,
};

struct MergedRowRecord {
  buyVol: f32,
  sellVol: f32,
  frameGen: u32,
  rowH: f32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_lod: LodUniform;
@group(0) @binding(2) var<storage, read> bars: array<BarRecord>;
@group(0) @binding(3) var<storage, read> merged_rows: array<MergedRowRecord>;
@group(0) @binding(4) var<storage, read> merged_bar_max: array<f32>;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};

var<private> UNIT_QUAD: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0)
);

fn degenerate_out() -> VertexOutput {
  var out: VertexOutput;
  out.position = vec4<f32>(2.0, 2.0, 0.0, 1.0);
  out.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  return out;
}

@vertex
fn vs_main(
  @builtin(vertex_index) vertex_idx: u32,
  @builtin(instance_index) instance_idx: u32,
) -> VertexOutput {
  if ((u_view.flags & 1u) == 0u || u_lod.plotHeight == 0u) {
    return degenerate_out();
  }
  let vis_bar_idx = instance_idx / u_lod.plotHeight;
  if (vis_bar_idx >= u_lod.count) {
    return degenerate_out();
  }
  let rec = merged_rows[instance_idx];
  if (rec.frameGen != u_lod.frameGen) {
    return degenerate_out();
  }
  let merged_max = merged_bar_max[vis_bar_idx];
  if (!(merged_max > 0.0)) {
    return degenerate_out();
  }

  let row_idx = instance_idx % u_lod.plotHeight;
  let bar_idx = u_view.visibleFrom + vis_bar_idx;
  let bar = bars[bar_idx];

  let y_top_raw = f32(u_lod.startCoord + i32(row_idx));
  let y_high = u_view.area.y + (u_view.priceTopRel - bar.highRel) / u_view.pricePerPx;
  let y_low = u_view.area.y + (u_view.priceTopRel - bar.lowRel) / u_view.pricePerPx;
  let bar_top = min(y_high, y_low);
  let bar_bottom = max(max(y_high, y_low), bar_top + 1.0);
  let top_y = max(y_top_raw, bar_top);
  let bot_y = min(y_top_raw + rec.rowH, bar_bottom);
  let h = bot_y - top_y;
  if (!(h > 0.0)) {
    return degenerate_out();
  }
  if (top_y > u_view.area.y + u_view.area.w || bot_y < u_view.area.y) {
    return degenerate_out();
  }

  let x_left = u_view.area.x + u_view.offsetX + f32(bar_idx) * u_view.colWidth;
  let fp_left = x_left + u_view.candleWidth;
  let half_w = (u_view.colWidth - u_view.candleWidth) * 0.5;
  let sub_quad = vertex_idx / 6u;
  let unit = UNIT_QUAD[vertex_idx % 6u];

  var rx: f32;
  var color: vec4<f32>;
  if (sub_quad == 0u) {
    rx = fp_left;
    let sell_a = 0.12 + 0.7 * (rec.sellVol / merged_max);
    color = vec4<f32>(0.85, 0.25, 0.3, sell_a);
  } else {
    rx = fp_left + half_w;
    let buy_a = 0.12 + 0.7 * (rec.buyVol / merged_max);
    color = vec4<f32>(0.13, 0.62, 0.45, buy_a);
  }

  let pos = vec2<f32>(rx, top_y) + unit * vec2<f32>(half_w, h);
  let clip_x = (pos.x / u_view.resolution.x) * 2.0 - 1.0;
  let clip_y = 1.0 - (pos.y / u_view.resolution.y) * 2.0;
  var out: VertexOutput;
  out.position = vec4<f32>(clip_x, clip_y, 0.0, 1.0);
  out.color = color;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  if (in.color.a <= 0.0) {
    discard;
  }
  return in.color;
}
`;

interface SharedSceneBaseBundle {
  readonly computeBindGroupLayout: GPUBindGroupLayout;
  readonly renderBindGroupLayout: GPUBindGroupLayout;
  readonly computePipeline: GPUComputePipeline;
  readonly candlePipeline: GPURenderPipeline;
  readonly footprintPipeline: GPURenderPipeline;
}

interface SharedSceneLodBundle {
  readonly computeBindGroupLayout: GPUBindGroupLayout;
  readonly renderBindGroupLayout: GPUBindGroupLayout;
  readonly computePipeline: GPUComputePipeline;
  readonly renderPipeline: GPURenderPipeline;
}

export interface WebGpuNativeScenePipelineOptions {
  readonly supportsTimestampQuery?: boolean;
  readonly maxBufferSize?: number;
  readonly precompiled?: SharedSceneBaseBundle & {
    readonly sharedLease?: SharedWebGpuLease<SharedSceneBaseBundle>;
  };
}

export interface PreparedNativeFrame {
  readonly ok: boolean;
  readonly lodMode: GpuNativeSceneLodMode;
  readonly visibleFrom: number;
  readonly visibleTo: number;
  readonly visibleCellOffset: number;
  readonly visibleCellCount: number;
  readonly pixelBucketCount: number;
  readonly mergedVisibleBars: number;
  readonly mergedPlotHeight: number;
}

interface TimestampSlot {
  state: "idle" | "mapping";
  resolveBuffer: GPUBuffer;
  readBuffer: GPUBuffer;
}

export class WebGpuNativeScenePipeline {
  readonly computePipeline: GPUComputePipeline;
  readonly candlePipeline: GPURenderPipeline;
  readonly footprintPipeline: GPURenderPipeline;
  readonly viewUniformBuffer: GPUBuffer;
  readonly computeUniformBuffer: GPUBuffer;
  private readonly computeBindGroupLayout: GPUBindGroupLayout;
  private readonly renderBindGroupLayout: GPUBindGroupLayout;
  private computeBindGroup: GPUBindGroup | null = null;
  private renderBindGroup: GPUBindGroup | null = null;
  private barBuffer: GPUBuffer | null = null;
  private cellBuffer: GPUBuffer | null = null;
  private barCapacity = 0;
  private cellCapacity = 0;

  private barStagingBuffer = new ArrayBuffer(64 * BAR_RECORD_BYTES);
  private barStagingF32 = new Float32Array(this.barStagingBuffer);
  private barStagingU32 = new Uint32Array(this.barStagingBuffer);

  private cellStagingBuffer = new ArrayBuffer(256 * CELL_RECORD_BYTES);
  private cellStagingF32 = new Float32Array(this.cellStagingBuffer);
  private cellStagingU32 = new Uint32Array(this.cellStagingBuffer);

  private readonly tailBarBuffer = new ArrayBuffer(BAR_RECORD_BYTES);
  private readonly tailBarF32 = new Float32Array(this.tailBarBuffer);
  private readonly tailBarU32 = new Uint32Array(this.tailBarBuffer);

  private readonly viewUniformRaw = new ArrayBuffer(VIEW_UNIFORM_BYTES);
  private readonly viewUniformF32 = new Float32Array(this.viewUniformRaw);
  private readonly viewUniformU32 = new Uint32Array(this.viewUniformRaw);

  private readonly computeUniformRaw = new ArrayBuffer(COMPUTE_UNIFORM_BYTES);
  private readonly computeUniformU32 = new Uint32Array(this.computeUniformRaw);

  private readonly lodUniformRaw = new ArrayBuffer(LOD_UNIFORM_BYTES);
  private readonly lodUniformU32 = new Uint32Array(this.lodUniformRaw);
  private readonly lodUniformI32 = new Int32Array(this.lodUniformRaw);

  private lodUniformBuffer: GPUBuffer | null = null;
  private pixelBucketBuffer: GPUBuffer | null = null;
  private pixelBucketCapacity = 0;
  private pixelBucketComputePipeline: GPUComputePipeline | null = null;
  private pixelBucketComputeBindGroupLayout: GPUBindGroupLayout | null = null;
  private pixelBucketComputeBindGroup: GPUBindGroup | null = null;
  private pixelBucketRenderPipeline: GPURenderPipeline | null = null;
  private pixelBucketRenderBindGroupLayout: GPUBindGroupLayout | null = null;
  private pixelBucketRenderBindGroup: GPUBindGroup | null = null;

  private mergedRowBuffer: GPUBuffer | null = null;
  private mergedRowCapacityBytes = 0;
  private mergedBarMaxBuffer: GPUBuffer | null = null;
  private mergedBarMaxCapacity = 0;
  private mergedFrameGen = 0;
  private mergedCellsComputePipeline: GPUComputePipeline | null = null;
  private mergedCellsComputeBindGroupLayout: GPUBindGroupLayout | null = null;
  private mergedCellsComputeBindGroup: GPUBindGroup | null = null;
  private mergedCellsRenderPipeline: GPURenderPipeline | null = null;
  private mergedCellsRenderBindGroupLayout: GPUBindGroupLayout | null = null;
  private mergedCellsRenderBindGroup: GPUBindGroup | null = null;

  private activeLodMode: GpuNativeSceneLodMode = "standard";
  private pendingPixelBucketCount = 0;
  private pendingMergedVisibleBars = 0;

  private barCellOffsets = new Uint32Array(64);
  private barCellCounts = new Uint32Array(64);
  private barBaseOffset = 0;
  private syncedFirstBarRef: FootprintBar | undefined = undefined;
  private syncedFirstCellRev = 0;
  private syncedFirstCellCount = 0;
  private syncedFirstOpen = Number.NaN;
  private syncedFirstHigh = Number.NaN;
  private syncedFirstLow = Number.NaN;
  private syncedFirstClose = Number.NaN;
  private syncedFirstStartTime = Number.NaN;
  private syncedLastStartTime = Number.NaN;

  private syncedSeries: FootprintSeries | null = null;
  private syncedResetEpoch = -1;
  private syncedNonTailRevision = -1;
  private syncedHistoricalMutationRevision = -1;
  private syncedPrevTailMutationRevision = -1;
  private syncedPrevTailMutationEpoch = -1;
  private syncedHeadEvictionCount = -1;
  private syncedRevision = -1;
  private syncedBarCount = -1;
  private syncedTailCellRevision = -1;
  private syncedTailOpen = Number.NaN;
  private syncedTailHigh = Number.NaN;
  private syncedTailLow = Number.NaN;
  private syncedTailClose = Number.NaN;
  private syncedTailCellCount = -1;
  private tailCellOffset = 0;
  private cellsSynced = false;
  private tailCellsDirty = false;
  private syncedTailKeysRevision = -1;
  private syncedTailCellRevs = new Uint32Array(256);

  private barOverflowSeries: FootprintSeries | null = null;
  private barOverflowResetEpoch = -1;
  private barOverflowBarCount = -1;
  private cellOverflowSeries: FootprintSeries | null = null;
  private cellOverflowResetEpoch = -1;
  private cellOverflowNonTailRevision = -1;
  private cellOverflowBarCount = -1;
  private cellOverflowTailCells = -1;

  private activeBarCount = 0;
  private activeCellCount = 0;
  private dirtyStart = 0;
  private dirtyCount = 0;
  private pendingDirtyStart = 0;
  private pendingDirtyCount = 0;
  private lowCellUsageFrames = 0;
  private priceOriginValue = 0;

  private sceneBaseLease: SharedWebGpuLease<SharedSceneBaseBundle> | null = null;
  private pixelBucketLease: SharedWebGpuLease<SharedSceneLodBundle> | null = null;
  private mergedCellsLease: SharedWebGpuLease<SharedSceneLodBundle> | null = null;
  private pixelBucketPrewarmPromise: Promise<void> | null = null;
  private mergedCellsPrewarmPromise: Promise<void> | null = null;
  private lodPrewarmScheduled = false;

  private readonly maxBufferSize: number;
  private readonly querySet: GPUQuerySet | null = null;
  private readonly timestampSlots: TimestampSlot[] = [];
  private disposed = false;

  private static createAlphaBlendTarget(format: GPUTextureFormat): { format: GPUTextureFormat; blend: GPUBlendState } {
    return {
      format,
      blend: {
        color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      },
    };
  }

  private static createBaseDescriptors(device: GPUDevice, format: GPUTextureFormat): {
    computeBindGroupLayout: GPUBindGroupLayout;
    renderBindGroupLayout: GPUBindGroupLayout;
    computeDesc: GPUComputePipelineDescriptor;
    candleDesc: GPURenderPipelineDescriptor;
    footprintDesc: GPURenderPipelineDescriptor;
  } {
    const blendTarget = WebGpuNativeScenePipeline.createAlphaBlendTarget(format);
    const computeShader = device.createShaderModule({
      label: "NativeSceneComputeStatsShader",
      code: COMPUTE_STATS_WGSL,
    });
    const candleShader = device.createShaderModule({
      label: "NativeSceneCandleShader",
      code: CANDLE_WGSL,
    });
    const footprintShader = device.createShaderModule({
      label: "NativeSceneFootprintCellShader",
      code: FOOTPRINT_CELL_WGSL,
    });
    const computeBindGroupLayout = device.createBindGroupLayout({
      label: "NativeSceneComputeBindGroupLayout",
      entries: [
        { binding: 0, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x4, buffer: { type: "storage" } },
        { binding: 2, visibility: 0x4, buffer: { type: "read-only-storage" } },
      ],
    });
    const renderBindGroupLayout = device.createBindGroupLayout({
      label: "NativeSceneRenderBindGroupLayout",
      entries: [
        { binding: 0, visibility: 0x1, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x1, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: 0x1, buffer: { type: "read-only-storage" } },
      ],
    });
    const computePipelineLayout = device.createPipelineLayout({
      label: "NativeSceneComputePipelineLayout",
      bindGroupLayouts: [computeBindGroupLayout],
    });
    const renderPipelineLayout = device.createPipelineLayout({
      label: "NativeSceneRenderPipelineLayout",
      bindGroupLayouts: [renderBindGroupLayout],
    });

    const computeDesc: GPUComputePipelineDescriptor = {
      label: "NativeSceneComputeStatsPipeline",
      layout: computePipelineLayout,
      compute: { module: computeShader, entryPoint: "cs_main" },
    };
    const candleDesc: GPURenderPipelineDescriptor = {
      label: "NativeSceneCandlePipeline",
      layout: renderPipelineLayout,
      vertex: { module: candleShader, entryPoint: "vs_main" },
      fragment: { module: candleShader, entryPoint: "fs_main", targets: [blendTarget] },
      primitive: { topology: "triangle-list" },
    };
    const footprintDesc: GPURenderPipelineDescriptor = {
      label: "NativeSceneFootprintPipeline",
      layout: renderPipelineLayout,
      vertex: { module: footprintShader, entryPoint: "vs_main" },
      fragment: { module: footprintShader, entryPoint: "fs_main", targets: [blendTarget] },
      primitive: { topology: "triangle-list" },
    };

    return {
      computeBindGroupLayout,
      renderBindGroupLayout,
      computeDesc,
      candleDesc,
      footprintDesc,
    };
  }

  static async createAsync(
    device: GPUDevice,
    format: GPUTextureFormat,
    options?: Omit<WebGpuNativeScenePipelineOptions, "precompiled">,
  ): Promise<WebGpuNativeScenePipeline> {
    const sharedLease = await acquireSharedWebGpuResourceAsync<SharedSceneBaseBundle>(
      device,
      format,
      "scene-base",
      async () => {
        const {
          computeBindGroupLayout,
          renderBindGroupLayout,
          computeDesc,
          candleDesc,
          footprintDesc,
        } = WebGpuNativeScenePipeline.createBaseDescriptors(device, format);

        const [computePipeline, candlePipeline, footprintPipeline] = await Promise.all([
          typeof device.createComputePipelineAsync === "function"
            ? device.createComputePipelineAsync(computeDesc)
            : Promise.resolve(device.createComputePipeline(computeDesc)),
          typeof device.createRenderPipelineAsync === "function"
            ? device.createRenderPipelineAsync(candleDesc)
            : Promise.resolve(device.createRenderPipeline(candleDesc)),
          typeof device.createRenderPipelineAsync === "function"
            ? device.createRenderPipelineAsync(footprintDesc)
            : Promise.resolve(device.createRenderPipeline(footprintDesc)),
        ]);

        return {
          computeBindGroupLayout,
          renderBindGroupLayout,
          computePipeline,
          candlePipeline,
          footprintPipeline,
        };
      },
    );

    try {
      return new WebGpuNativeScenePipeline(device, format, {
        ...options,
        precompiled: {
          ...sharedLease.value,
          sharedLease,
        },
      });
    } catch (error) {
      sharedLease.release();
      throw error;
    }
  }

  constructor(
    private readonly device: GPUDevice,
    public readonly format: GPUTextureFormat,
    options?: WebGpuNativeScenePipelineOptions,
  ) {
    this.maxBufferSize = options?.maxBufferSize ?? device.limits?.maxBufferSize ?? 268435456;

    if (options?.precompiled) {
      this.sceneBaseLease = options.precompiled.sharedLease ?? null;
      this.computeBindGroupLayout = options.precompiled.computeBindGroupLayout;
      this.renderBindGroupLayout = options.precompiled.renderBindGroupLayout;
      this.computePipeline = options.precompiled.computePipeline;
      this.candlePipeline = options.precompiled.candlePipeline;
      this.footprintPipeline = options.precompiled.footprintPipeline;
    } else {
      const lease = acquireSharedWebGpuResourceSync<SharedSceneBaseBundle>(
        device,
        format,
        "scene-base",
        () => {
          const {
            computeBindGroupLayout,
            renderBindGroupLayout,
            computeDesc,
            candleDesc,
            footprintDesc,
          } = WebGpuNativeScenePipeline.createBaseDescriptors(device, format);
          const computePipeline = device.createComputePipeline(computeDesc);
          const candlePipeline = device.createRenderPipeline(candleDesc);
          const footprintPipeline = device.createRenderPipeline(footprintDesc);
          return {
            computeBindGroupLayout,
            renderBindGroupLayout,
            computePipeline,
            candlePipeline,
            footprintPipeline,
          };
        },
      );
      this.sceneBaseLease = lease;
      this.computeBindGroupLayout = lease.value.computeBindGroupLayout;
      this.renderBindGroupLayout = lease.value.renderBindGroupLayout;
      this.computePipeline = lease.value.computePipeline;
      this.candlePipeline = lease.value.candlePipeline;
      this.footprintPipeline = lease.value.footprintPipeline;
    }

    let viewUniformBuffer: GPUBuffer | undefined;
    let computeUniformBuffer: GPUBuffer | undefined;
    try {
      this.viewUniformBuffer = viewUniformBuffer = device.createBuffer({
        label: "NativeSceneViewUniform",
        size: VIEW_UNIFORM_BYTES,
        usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
      });
      this.computeUniformBuffer = computeUniformBuffer = device.createBuffer({
        label: "NativeSceneComputeUniform",
        size: COMPUTE_UNIFORM_BYTES,
        usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
      });

      const maxBarsFit = Math.max(1, Math.floor(this.maxBufferSize / BAR_RECORD_BYTES));
      const maxCellsFit = Math.max(1, Math.floor(this.maxBufferSize / CELL_RECORD_BYTES));
      this.barCapacity = Math.min(64, maxBarsFit);
      this.cellCapacity = Math.min(1024, maxCellsFit);
      this.barBuffer = this.allocateStorageBuffer("NativeSceneBarStorage", this.barCapacity * BAR_RECORD_BYTES);
      this.cellBuffer = this.allocateStorageBuffer("NativeSceneCellStorage", this.cellCapacity * CELL_RECORD_BYTES);
      this.rebuildBindGroups();
    } catch (error) {
      try { viewUniformBuffer?.destroy?.(); } catch {}
      try { computeUniformBuffer?.destroy?.(); } catch {}
      try { this.barBuffer?.destroy?.(); } catch {}
      try { this.cellBuffer?.destroy?.(); } catch {}
      this.sceneBaseLease?.release();
      this.sceneBaseLease = null;
      throw error;
    }

    const tsEnabled = Boolean(
      (options?.supportsTimestampQuery ?? device.features?.has?.("timestamp-query"))
      && typeof device.createQuerySet === "function",
    );
    if (tsEnabled) {
      try {
        this.querySet = device.createQuerySet({
          label: "NativeSceneTimestampQuerySet",
          type: "timestamp",
          count: 8, // 2 slots x 4 timestamps (render begin/end + compute begin/end)
        });
        for (let slot = 0; slot < 2; slot++) {
          const resolveBuffer = device.createBuffer({
            label: `NativeSceneTimestampResolve${slot}`,
            size: 32,
            usage: 0x0200 | 0x0004, // QUERY_RESOLVE | COPY_SRC
          });
          const readBuffer = device.createBuffer({
            label: `NativeSceneTimestampRead${slot}`,
            size: 32,
            usage: 0x0008 | 0x0001, // COPY_DST | MAP_READ
          });
          this.timestampSlots.push({ state: "idle", resolveBuffer, readBuffer });
        }
      } catch {
        try { this.querySet?.destroy?.(); } catch {}
        this.querySet = null;
        for (const slot of this.timestampSlots) {
          try { slot.resolveBuffer?.destroy?.(); } catch {}
          try { slot.readBuffer?.destroy?.(); } catch {}
        }
        this.timestampSlots.length = 0;
      }
    }
  }

  get priceOrigin(): number {
    return this.priceOriginValue;
  }

  get syncedCounts(): { bars: number; cells: number } {
    return { bars: this.activeBarCount, cells: this.activeCellCount };
  }

  private allocateStorageBuffer(label: string, size: number): GPUBuffer {
    return this.device.createBuffer({
      label,
      size: Math.max(16, size),
      usage: 0x0080 | 0x0008, // GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
  }

  private createStorageBindGroups(barBuffer: GPUBuffer, cellBuffer: GPUBuffer): { computeBindGroup: GPUBindGroup; renderBindGroup: GPUBindGroup } {
    const computeBindGroup = this.device.createBindGroup({
      label: "NativeSceneComputeBindGroup",
      layout: this.computeBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.computeUniformBuffer } },
        { binding: 1, resource: { buffer: barBuffer } },
        { binding: 2, resource: { buffer: cellBuffer } },
      ],
    });
    const renderBindGroup = this.device.createBindGroup({
      label: "NativeSceneRenderBindGroup",
      layout: this.renderBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.viewUniformBuffer } },
        { binding: 1, resource: { buffer: barBuffer } },
        { binding: 2, resource: { buffer: cellBuffer } },
      ],
    });
    return { computeBindGroup, renderBindGroup };
  }

  private rebuildBindGroups(): void {
    const groups = this.createStorageBindGroups(this.barBuffer!, this.cellBuffer!);
    this.computeBindGroup = groups.computeBindGroup;
    this.renderBindGroup = groups.renderBindGroup;
    this.pixelBucketComputeBindGroup = null;
    this.mergedCellsComputeBindGroup = null;
    this.mergedCellsRenderBindGroup = null;
  }

  private recordFirstBarAnchor(bar: FootprintBar | undefined): void {
    this.syncedFirstBarRef = bar;
    this.syncedFirstCellRev = bar ? (bar.cellRevision ?? 0) : 0;
    this.syncedFirstCellCount = bar ? bar.cells.size : 0;
    if (bar) {
      this.syncedFirstOpen = bar.open;
      this.syncedFirstHigh = bar.high;
      this.syncedFirstLow = bar.low;
      this.syncedFirstClose = bar.close;
    } else {
      this.syncedFirstOpen = Number.NaN;
      this.syncedFirstHigh = Number.NaN;
      this.syncedFirstLow = Number.NaN;
      this.syncedFirstClose = Number.NaN;
    }
  }

  private ensureTailCellRevCapacity(cellCount: number): void {
    if (cellCount > this.syncedTailCellRevs.length) {
      let cap = Math.max(256, this.syncedTailCellRevs.length);
      while (cap < cellCount) cap *= 2;
      this.syncedTailCellRevs = new Uint32Array(cap);
    }
  }

  private recordTailCellRevisions(bar: FootprintBar | undefined): void {
    if (!bar) {
      this.syncedTailKeysRevision = -1;
      return;
    }
    this.syncedTailKeysRevision = getFootprintBarKeysRevision(bar) ?? 0;
    const cellCount = bar.cells.size;
    if (cellCount === 0) return;
    this.ensureTailCellRevCapacity(cellCount);
    const sortedCells = getSortedFootprintBarCells(bar);
    for (let i = 0; i < sortedCells.length; i++) {
      this.syncedTailCellRevs[i] = getFootprintCellRevision(sortedCells[i]);
    }
  }

  private packStagingBar(
    stagingBarIndex: number,
    gpuBarIndex: number,
    bar: FootprintBar | undefined,
    origin: number,
    gpuCellOffset: number,
    stagingCellCursor: number,
    packCells = true,
  ): number {
    const barBase = stagingBarIndex * BAR_RECORD_WORDS;
    if (!bar) {
      this.barStagingF32[barBase] = 0;
      this.barStagingF32[barBase + 1] = 0;
      this.barStagingF32[barBase + 2] = 0;
      this.barStagingF32[barBase + 3] = 0;
      this.barStagingF32[barBase + 4] = 0;
      this.barStagingF32[barBase + 5] = 0;
      this.barStagingU32[barBase + 6] = gpuCellOffset;
      this.barStagingU32[barBase + 7] = 0;
      this.barCellOffsets[gpuBarIndex] = gpuCellOffset;
      this.barCellCounts[gpuBarIndex] = 0;
      return stagingCellCursor;
    }

    const cellCount = bar.cells.size;
    this.barStagingF32[barBase] = bar.open - origin;
    this.barStagingF32[barBase + 1] = bar.high - origin;
    this.barStagingF32[barBase + 2] = bar.low - origin;
    this.barStagingF32[barBase + 3] = bar.close - origin;
    this.barStagingF32[barBase + 4] = 0;
    this.barStagingF32[barBase + 5] = 0;
    this.barStagingU32[barBase + 6] = gpuCellOffset;
    this.barStagingU32[barBase + 7] = cellCount;
    this.barCellOffsets[gpuBarIndex] = gpuCellOffset;
    this.barCellCounts[gpuBarIndex] = cellCount;

    if (!packCells || cellCount === 0) {
      return stagingCellCursor;
    }

    let cursor = stagingCellCursor;
    const sortedCells = getSortedFootprintBarCells(bar);
    for (let i = 0; i < sortedCells.length; i++) {
      const cell = sortedCells[i];
      const cellBase = cursor * CELL_RECORD_WORDS;
      this.cellStagingU32[cellBase] = gpuBarIndex;
      this.cellStagingF32[cellBase + 1] = cell.priceBin - origin;
      this.cellStagingF32[cellBase + 2] = cell.buyVol;
      this.cellStagingF32[cellBase + 3] = cell.sellVol;
      cursor++;
    }
    return cursor;
  }

  private ensureStagingCapacity(stagingBars: number, metadataSlots: number, cellCount: number): void {
    if (stagingBars * BAR_RECORD_BYTES > this.barStagingBuffer.byteLength) {
      let cap = Math.max(64, this.barStagingBuffer.byteLength / BAR_RECORD_BYTES);
      while (cap < stagingBars) cap *= 2;
      this.barStagingBuffer = new ArrayBuffer(cap * BAR_RECORD_BYTES);
      this.barStagingF32 = new Float32Array(this.barStagingBuffer);
      this.barStagingU32 = new Uint32Array(this.barStagingBuffer);
    }
    if (metadataSlots > this.barCellOffsets.length) {
      let cap = Math.max(64, this.barCellOffsets.length);
      while (cap < metadataSlots) cap *= 2;

      const nextOffsets = new Uint32Array(cap);
      nextOffsets.set(this.barCellOffsets);
      this.barCellOffsets = nextOffsets;

      const nextCounts = new Uint32Array(cap);
      nextCounts.set(this.barCellCounts);
      this.barCellCounts = nextCounts;
    }
    if (cellCount * CELL_RECORD_BYTES > this.cellStagingBuffer.byteLength) {
      let cap = Math.max(256, this.cellStagingBuffer.byteLength / CELL_RECORD_BYTES);
      while (cap < cellCount) cap *= 2;
      this.cellStagingBuffer = new ArrayBuffer(cap * CELL_RECORD_BYTES);
      this.cellStagingF32 = new Float32Array(this.cellStagingBuffer);
      this.cellStagingU32 = new Uint32Array(this.cellStagingBuffer);
    }
  }

  private ensureStorageCapacity(barCount: number, totalCells: number): boolean {
    const maxBarsFit = Math.floor(this.maxBufferSize / BAR_RECORD_BYTES);
    const maxCellsFit = Math.floor(this.maxBufferSize / CELL_RECORD_BYTES);
    if (barCount > maxBarsFit || totalCells > maxCellsFit) {
      return false;
    }

    const targetBarCap = Math.min(maxBarsFit, Math.max(1, barCount + TAIL_BAR_HEADROOM));
    const targetCellCap = Math.min(maxCellsFit, Math.max(1, totalCells + TAIL_CELL_HEADROOM));

    const growBars = barCount > this.barCapacity;
    const growCells = totalCells > this.cellCapacity;
    if (!growBars && !growCells) return true;

    let nextBarCap = this.barCapacity;
    let nextBarBuffer: GPUBuffer | null = null;
    let nextCellCap = this.cellCapacity;
    let nextCellBuffer: GPUBuffer | null = null;
    let nextGroups: { computeBindGroup: GPUBindGroup; renderBindGroup: GPUBindGroup } | null = null;

    try {
      if (growBars) {
        nextBarCap = Math.max(64, this.barCapacity);
        while (nextBarCap < targetBarCap) nextBarCap *= 2;
        nextBarCap = Math.min(Math.max(barCount, nextBarCap), maxBarsFit);
        nextBarBuffer = this.allocateStorageBuffer("NativeSceneBarStorage", nextBarCap * BAR_RECORD_BYTES);
      }

      if (growCells) {
        nextCellCap = Math.max(1024, this.cellCapacity);
        while (nextCellCap < targetCellCap) nextCellCap *= 2;
        nextCellCap = Math.min(Math.max(totalCells, nextCellCap), maxCellsFit);
        nextCellBuffer = this.allocateStorageBuffer("NativeSceneCellStorage", nextCellCap * CELL_RECORD_BYTES);
      }

      nextGroups = this.createStorageBindGroups(
        nextBarBuffer ?? this.barBuffer!,
        nextCellBuffer ?? this.cellBuffer!,
      );
    } catch (error) {
      try { nextBarBuffer?.destroy?.(); } catch {}
      try { nextCellBuffer?.destroy?.(); } catch {}
      throw error;
    }

    const oldBarBuffer = nextBarBuffer ? this.barBuffer : null;
    const oldCellBuffer = nextCellBuffer ? this.cellBuffer : null;

    if (nextBarBuffer) {
      this.barCapacity = nextBarCap;
      this.barBuffer = nextBarBuffer;
    }
    if (nextCellBuffer) {
      this.cellCapacity = nextCellCap;
      this.cellBuffer = nextCellBuffer;
      this.cellsSynced = false;
      this.tailCellsDirty = false;
      this.syncedTailKeysRevision = -1;
    }
    this.computeBindGroup = nextGroups.computeBindGroup;
    this.renderBindGroup = nextGroups.renderBindGroup;
    this.pixelBucketComputeBindGroup = null;
    this.mergedCellsComputeBindGroup = null;
    this.mergedCellsRenderBindGroup = null;

    try { oldBarBuffer?.destroy?.(); } catch {}
    try { oldCellBuffer?.destroy?.(); } catch {}
    return true;
  }

  private maybeShrinkCellBuffers(neededCells: number, immediate: boolean): boolean {
    const maxCellsFit = Math.max(1, Math.floor(this.maxBufferSize / CELL_RECORD_BYTES));
    const minGpuCap = Math.min(INITIAL_CELL_GPU_CAPACITY, maxCellsFit);
    const stagingCap = this.cellStagingBuffer.byteLength / CELL_RECORD_BYTES;
    const gpuOversized = this.cellCapacity > minGpuCap * 4 && neededCells * 4 < this.cellCapacity;
    const stagingOversized = stagingCap > INITIAL_CELL_STAGING_CAPACITY * 4 && neededCells * 4 < stagingCap;

    if (!gpuOversized && !stagingOversized) {
      this.lowCellUsageFrames = 0;
      return false;
    }

    if (!immediate) {
      this.lowCellUsageFrames += 1;
      if (this.lowCellUsageFrames < CELL_SHRINK_LOW_USAGE_FRAMES) {
        return false;
      }
    }
    this.lowCellUsageFrames = 0;

    if (stagingOversized) {
      let targetStaging = INITIAL_CELL_STAGING_CAPACITY;
      while (targetStaging < neededCells * 2) targetStaging *= 2;
      if (targetStaging < stagingCap) {
        this.cellStagingBuffer = new ArrayBuffer(targetStaging * CELL_RECORD_BYTES);
        this.cellStagingF32 = new Float32Array(this.cellStagingBuffer);
        this.cellStagingU32 = new Uint32Array(this.cellStagingBuffer);
      }
    }

    if (this.syncedTailCellRevs.length > INITIAL_CELL_STAGING_CAPACITY * 4 && neededCells * 4 < this.syncedTailCellRevs.length) {
      this.syncedTailCellRevs = new Uint32Array(INITIAL_CELL_STAGING_CAPACITY);
      this.syncedTailKeysRevision = -1;
    }

    if (!gpuOversized) return false;

    let targetGpu = minGpuCap;
    if (neededCells > 0) {
      const want = Math.min(maxCellsFit, neededCells * 2 + TAIL_CELL_HEADROOM);
      while (targetGpu < want && targetGpu < maxCellsFit) targetGpu *= 2;
      targetGpu = Math.min(targetGpu, maxCellsFit);
    }
    if (targetGpu >= this.cellCapacity) return false;

    let nextCellBuffer: GPUBuffer | null = null;
    try {
      nextCellBuffer = this.allocateStorageBuffer("NativeSceneCellStorage", targetGpu * CELL_RECORD_BYTES);
      const nextGroups = this.createStorageBindGroups(this.barBuffer!, nextCellBuffer);
      const oldCellBuffer = this.cellBuffer;
      this.cellCapacity = targetGpu;
      this.cellBuffer = nextCellBuffer;
      this.computeBindGroup = nextGroups.computeBindGroup;
      this.renderBindGroup = nextGroups.renderBindGroup;
      this.pixelBucketComputeBindGroup = null;
      this.mergedCellsComputeBindGroup = null;
      this.mergedCellsRenderBindGroup = null;
      this.cellsSynced = false;
      this.tailCellsDirty = false;
      this.syncedTailKeysRevision = -1;
      try { oldCellBuffer?.destroy?.(); } catch {}
      return true;
    } catch {
      try { nextCellBuffer?.destroy?.(); } catch {}
      return false;
    }
  }

  private writeStorageBuffer(
    buffer: GPUBuffer,
    dstByteOffset: number,
    src: ArrayBuffer,
    srcByteLength: number,
    srcByteOffset = 0,
  ): void {
    if (srcByteLength <= 0) return;
    this.device.queue.writeBuffer(buffer, dstByteOffset, src, srcByteOffset, srcByteLength);
  }

  private syncSeries(series: FootprintSeries, drawFootprint: boolean): boolean {
    this.dirtyStart = 0;
    this.dirtyCount = 0;

    const needCells = drawFootprint;
    const barCount = series.length;

    if (
      this.barOverflowSeries === series
      && this.barOverflowResetEpoch === series.resetEpoch
      && barCount >= this.barOverflowBarCount
    ) {
      return false;
    }

    if (
      needCells
      && this.cellOverflowSeries === series
      && this.cellOverflowResetEpoch === series.resetEpoch
      && this.cellOverflowNonTailRevision === series.nonTailRevision
      && barCount >= this.cellOverflowBarCount
      && (barCount === 0 || (series.at(barCount - 1)?.cells.size ?? 0) >= this.cellOverflowTailCells)
    ) {
      return false;
    }

    const seriesOrEpochChanged =
      this.syncedSeries !== null
      && (this.syncedSeries !== series || this.syncedResetEpoch !== series.resetEpoch);

    if (barCount === 0) {
      this.maybeShrinkCellBuffers(0, seriesOrEpochChanged);
      this.barOverflowSeries = null;
      this.barOverflowResetEpoch = -1;
      this.barOverflowBarCount = -1;
      this.cellOverflowSeries = null;
      this.cellOverflowResetEpoch = -1;
      this.cellOverflowNonTailRevision = -1;
      this.cellOverflowBarCount = -1;
      this.cellOverflowTailCells = -1;
      this.syncedSeries = series;
      this.syncedResetEpoch = series.resetEpoch;
      this.syncedNonTailRevision = series.nonTailRevision;
      this.syncedHistoricalMutationRevision = series.historicalMutationRevision;
      this.syncedPrevTailMutationRevision = series.prevTailMutationRevision;
      this.syncedPrevTailMutationEpoch = series.prevTailMutationEpoch;
      this.syncedHeadEvictionCount = series.headEvictionCount;
      this.syncedRevision = series.revision;
      this.syncedBarCount = 0;
      this.barBaseOffset = 0;
      this.recordFirstBarAnchor(undefined);
      this.syncedFirstStartTime = Number.NaN;
      this.syncedLastStartTime = Number.NaN;
      this.syncedTailCellRevision = -1;
      this.syncedTailOpen = Number.NaN;
      this.syncedTailHigh = Number.NaN;
      this.syncedTailLow = Number.NaN;
      this.syncedTailClose = Number.NaN;
      this.syncedTailCellCount = -1;
      this.tailCellOffset = 0;
      this.cellsSynced = needCells;
      this.tailCellsDirty = false;
      this.syncedTailKeysRevision = -1;
      this.activeBarCount = 0;
      this.activeCellCount = 0;
      this.pendingDirtyStart = 0;
      this.pendingDirtyCount = 0;
      return true;
    }

    const sameStructure =
      this.syncedSeries === series
      && this.syncedResetEpoch === series.resetEpoch
      && this.syncedNonTailRevision === series.nonTailRevision
      && this.syncedBarCount === barCount;

    if (sameStructure) {
      const shrunkGpu = needCells ? this.maybeShrinkCellBuffers(this.activeCellCount, false) : false;
      if (!(shrunkGpu && needCells && this.activeCellCount > 0)) {
        if (
          this.syncedRevision === series.revision
          && (!needCells || (this.cellsSynced && !this.tailCellsDirty))
        ) {
          return true;
        }

        if (!needCells || this.cellsSynced) {
          const tailLogicalIdx = barCount - 1;
          const tailGpuIdx = this.barBaseOffset + tailLogicalIdx;
          const tailBar = series.at(tailLogicalIdx);
          if (tailBar) {
            const tailCellRev = tailBar.cellRevision ?? 0;
            const tailCellsSize = tailBar.cells.size;
            const tailOhlcChanged =
              this.syncedTailOpen !== tailBar.open
              || this.syncedTailHigh !== tailBar.high
              || this.syncedTailLow !== tailBar.low
              || this.syncedTailClose !== tailBar.close;
            const tailCellChanged =
              this.syncedTailCellRevision !== tailCellRev
              || this.syncedTailCellCount !== tailCellsSize;

            if (!tailOhlcChanged && !tailCellChanged && (!needCells || !this.tailCellsDirty)) {
              this.syncedRevision = series.revision;
              return true;
            }

            if (!needCells) {
              let dataBytes = 0;
              if (tailOhlcChanged || tailCellChanged) {
                this.ensureStagingCapacity(1, tailGpuIdx + 1, 0);
                const origin = this.priceOriginValue;
                this.tailBarF32[0] = tailBar.open - origin;
                this.tailBarF32[1] = tailBar.high - origin;
                this.tailBarF32[2] = tailBar.low - origin;
                this.tailBarF32[3] = tailBar.close - origin;
                this.tailBarF32[4] = 0;
                this.tailBarF32[5] = 0;
                this.tailBarU32[6] = this.tailCellOffset;
                this.tailBarU32[7] = tailCellsSize;
                if (tailOhlcChanged) {
                  // Preserve GPU maxVol/pocBinRel/cellOffset/cellCount while cells are synced.
                  const writeBytes = this.cellsSynced ? 16 : BAR_RECORD_BYTES;
                  this.writeStorageBuffer(
                    this.barBuffer!,
                    tailGpuIdx * BAR_RECORD_BYTES,
                    this.tailBarBuffer,
                    writeBytes,
                  );
                  dataBytes += writeBytes;
                }
                this.barCellOffsets[tailGpuIdx] = this.tailCellOffset;
                this.barCellCounts[tailGpuIdx] = tailCellsSize;
                if (tailLogicalIdx === 0) this.recordFirstBarAnchor(tailBar);
                this.activeCellCount = this.tailCellOffset + tailCellsSize;
              }
              if (tailCellChanged && this.cellsSynced) {
                this.tailCellsDirty = true;
              }
              if (dataBytes > 0) {
                incrementPerformanceCounter("gpu.upload.bytes", dataBytes);
                incrementPerformanceCounter("gpu.native.upload.dataBytes", dataBytes);
              }
              this.syncedRevision = series.revision;
              this.syncedTailCellRevision = tailCellRev;
              this.syncedTailOpen = tailBar.open;
              this.syncedTailHigh = tailBar.high;
              this.syncedTailLow = tailBar.low;
              this.syncedTailClose = tailBar.close;
              this.syncedTailCellCount = tailCellsSize;
              return true;
            }

            if (this.tailCellOffset + tailCellsSize <= this.cellCapacity) {
              this.ensureStagingCapacity(1, tailGpuIdx + 1, tailCellsSize);
              const origin = this.priceOriginValue;
              const keysRev = getFootprintBarKeysRevision(tailBar) ?? 0;
              const canPatchInPlace =
                !this.tailCellsDirty
                && keysRev === this.syncedTailKeysRevision
                && tailCellsSize === this.syncedTailCellCount
                && tailCellsSize > 0;

              let dataBytes = 0;
              let patchedInPlace = false;

              if (canPatchInPlace) {
                const sortedCells = getSortedFootprintBarCells(tailBar);
                let changedCells = 0;
                let runStart = -1;
                const flushDirtyRun = (runEnd: number) => {
                  if (runStart < 0) return;
                  const byteLength = (runEnd - runStart) * CELL_RECORD_BYTES;
                  this.writeStorageBuffer(
                    this.cellBuffer!,
                    (this.tailCellOffset + runStart) * CELL_RECORD_BYTES,
                    this.cellStagingBuffer,
                    byteLength,
                    runStart * CELL_RECORD_BYTES,
                  );
                  dataBytes += byteLength;
                  runStart = -1;
                };
                for (let i = 0; i < sortedCells.length; i++) {
                  const cell = sortedCells[i];
                  const rev = getFootprintCellRevision(cell);
                  if (rev !== this.syncedTailCellRevs[i]) {
                    if (runStart < 0) runStart = i;
                    const cellWord = i * CELL_RECORD_WORDS;
                    this.cellStagingU32[cellWord] = tailGpuIdx;
                    this.cellStagingF32[cellWord + 1] = cell.priceBin - origin;
                    this.cellStagingF32[cellWord + 2] = cell.buyVol;
                    this.cellStagingF32[cellWord + 3] = cell.sellVol;
                    this.syncedTailCellRevs[i] = rev;
                    changedCells++;
                  } else {
                    flushDirtyRun(i);
                  }
                }
                flushDirtyRun(sortedCells.length);
                if (changedCells > 0 || !tailCellChanged) {
                  patchedInPlace = true;
                }
              }

              if (!patchedInPlace) {
                const sortedCells = getSortedFootprintBarCells(tailBar);
                let cellWord = 0;
                for (let i = 0; i < sortedCells.length; i++) {
                  const cell = sortedCells[i];
                  this.cellStagingU32[cellWord] = tailGpuIdx;
                  this.cellStagingF32[cellWord + 1] = cell.priceBin - origin;
                  this.cellStagingF32[cellWord + 2] = cell.buyVol;
                  this.cellStagingF32[cellWord + 3] = cell.sellVol;
                  cellWord += CELL_RECORD_WORDS;
                }
                if (tailCellsSize > 0) {
                  this.writeStorageBuffer(
                    this.cellBuffer!,
                    this.tailCellOffset * CELL_RECORD_BYTES,
                    this.cellStagingBuffer,
                    tailCellsSize * CELL_RECORD_BYTES,
                  );
                  dataBytes += tailCellsSize * CELL_RECORD_BYTES;
                }
                this.recordTailCellRevisions(tailBar);
              }

              if (tailOhlcChanged || !patchedInPlace) {
                this.tailBarF32[0] = tailBar.open - origin;
                this.tailBarF32[1] = tailBar.high - origin;
                this.tailBarF32[2] = tailBar.low - origin;
                this.tailBarF32[3] = tailBar.close - origin;
                this.tailBarF32[4] = 0;
                this.tailBarF32[5] = 0;
                this.tailBarU32[6] = this.tailCellOffset;
                this.tailBarU32[7] = tailCellsSize;
                this.writeStorageBuffer(
                  this.barBuffer!,
                  tailGpuIdx * BAR_RECORD_BYTES,
                  this.tailBarBuffer,
                  BAR_RECORD_BYTES,
                );
                dataBytes += BAR_RECORD_BYTES;
              }

              if (dataBytes > 0) {
                incrementPerformanceCounter("gpu.upload.bytes", dataBytes);
                incrementPerformanceCounter("gpu.native.upload.dataBytes", dataBytes);
              }

              this.barCellOffsets[tailGpuIdx] = this.tailCellOffset;
              this.barCellCounts[tailGpuIdx] = tailCellsSize;
              if (tailLogicalIdx === 0) this.recordFirstBarAnchor(tailBar);
              this.activeCellCount = this.tailCellOffset + tailCellsSize;
              this.tailCellsDirty = false;
              this.syncedRevision = series.revision;
              this.syncedTailCellRevision = tailCellRev;
              this.syncedTailOpen = tailBar.open;
              this.syncedTailHigh = tailBar.high;
              this.syncedTailLow = tailBar.low;
              this.syncedTailClose = tailBar.close;
              this.syncedTailCellCount = tailCellsSize;
              this.dirtyStart = tailGpuIdx;
              this.dirtyCount = 1;
              return true;
            }
          }
        }
      }
    }

    // O(1) incremental append and sliding-window head eviction path.
    const evicted = series.headEvictionCount - this.syncedHeadEvictionCount;
    const nextBaseOffset = this.barBaseOffset + evicted;
    const prevTailLogicalIdx = this.syncedBarCount - 1 - evicted;
    const prevTailSafe =
      series.prevTailMutationRevision === this.syncedPrevTailMutationRevision
      || (series.prevTailMutationEpoch === this.syncedPrevTailMutationEpoch + 1
        && (series.prevTailMutationStartTime === this.syncedLastStartTime
          || series.prevTailMutationStartTime > this.syncedLastStartTime));
    if (
      this.syncedSeries === series
      && this.syncedResetEpoch === series.resetEpoch
      && this.syncedHistoricalMutationRevision === series.historicalMutationRevision
      && prevTailSafe
      && evicted >= 0
      && (!needCells || this.cellsSynced)
      && this.syncedBarCount >= 1
      && prevTailLogicalIdx >= 0
      && barCount > prevTailLogicalIdx
      && (evicted > 0 || barCount > this.syncedBarCount)
      && nextBaseOffset + barCount <= this.barCapacity
    ) {
      const firstBar = series.at(0);
      const prevTailBar = series.at(prevTailLogicalIdx);
      const firstBarIntact = evicted > 0
        || (
          firstBar !== undefined
          && firstBar === this.syncedFirstBarRef
          && firstBar.startTime === this.syncedFirstStartTime
          && (firstBar.cellRevision ?? 0) === this.syncedFirstCellRev
          && firstBar.cells.size === this.syncedFirstCellCount
          && firstBar.open === this.syncedFirstOpen
          && firstBar.high === this.syncedFirstHigh
          && firstBar.low === this.syncedFirstLow
          && firstBar.close === this.syncedFirstClose
        );
      if (firstBarIntact && prevTailBar?.startTime === this.syncedLastStartTime) {
        const appendBarCount = barCount - prevTailLogicalIdx;
        const appendBars: Array<FootprintBar | undefined> = new Array(appendBarCount);
        let appendCellCount = 0;
        for (let k = 0; k < appendBarCount; k++) {
          const b = k === 0 ? prevTailBar : series.at(prevTailLogicalIdx + k);
          appendBars[k] = b;
          if (b) appendCellCount += b.cells.size;
        }

        if (!needCells || this.tailCellOffset + appendCellCount <= this.cellCapacity) {
          this.ensureStagingCapacity(
            appendBarCount,
            nextBaseOffset + barCount,
            needCells ? Math.max(appendCellCount, 1) : 0,
          );

          const origin = this.priceOriginValue;
          let cellCursor = 0;
          let runningCellOffset = this.tailCellOffset;
          const prevTailGpuIdx = nextBaseOffset + prevTailLogicalIdx;
          for (let k = 0; k < appendBarCount; k++) {
            const bar = appendBars[k];
            cellCursor = this.packStagingBar(
              k,
              prevTailGpuIdx + k,
              bar,
              origin,
              runningCellOffset,
              cellCursor,
              needCells,
            );
            runningCellOffset += bar?.cells.size ?? 0;
          }

          const barSliceBytes = appendBarCount * BAR_RECORD_BYTES;
          const cellSliceBytes = needCells ? appendCellCount * CELL_RECORD_BYTES : 0;
          this.writeStorageBuffer(
            this.barBuffer!,
            prevTailGpuIdx * BAR_RECORD_BYTES,
            this.barStagingBuffer,
            barSliceBytes,
          );
          if (cellSliceBytes > 0) {
            this.writeStorageBuffer(
              this.cellBuffer!,
              this.tailCellOffset * CELL_RECORD_BYTES,
              this.cellStagingBuffer,
              cellSliceBytes,
            );
          }

          const dataBytes = barSliceBytes + cellSliceBytes;
          incrementPerformanceCounter("gpu.upload.bytes", dataBytes);
          incrementPerformanceCounter("gpu.native.upload.dataBytes", dataBytes);

          const lastBar = appendBars[appendBarCount - 1];
          this.barBaseOffset = nextBaseOffset;
          this.syncedHeadEvictionCount = series.headEvictionCount;
          this.syncedHistoricalMutationRevision = series.historicalMutationRevision;
          this.syncedPrevTailMutationRevision = series.prevTailMutationRevision;
          this.syncedPrevTailMutationEpoch = series.prevTailMutationEpoch;
          this.syncedNonTailRevision = series.nonTailRevision;
          this.syncedRevision = series.revision;
          this.syncedBarCount = barCount;
          this.activeBarCount = barCount;
          const firstLiveCellOffset = needCells && nextBaseOffset < this.barCellOffsets.length
            ? this.barCellOffsets[nextBaseOffset]
            : 0;
          this.activeCellCount = needCells
            ? Math.max(0, this.tailCellOffset + appendCellCount - firstLiveCellOffset)
            : 0;
          this.tailCellOffset = this.barCellOffsets[nextBaseOffset + barCount - 1] ?? 0;
          if (evicted > 0) {
            this.syncedFirstStartTime = firstBar?.startTime ?? Number.NaN;
            this.recordFirstBarAnchor(firstBar);
          }
          this.syncedLastStartTime = lastBar?.startTime ?? Number.NaN;
          this.syncedTailCellRevision = lastBar?.cellRevision ?? 0;
          this.syncedTailOpen = lastBar?.open ?? Number.NaN;
          this.syncedTailHigh = lastBar?.high ?? Number.NaN;
          this.syncedTailLow = lastBar?.low ?? Number.NaN;
          this.syncedTailClose = lastBar?.close ?? Number.NaN;
          this.syncedTailCellCount = lastBar?.cells.size ?? 0;
          if (needCells) {
            this.cellsSynced = true;
            this.tailCellsDirty = false;
            this.recordTailCellRevisions(lastBar);
            this.dirtyStart = prevTailGpuIdx;
            this.dirtyCount = appendBarCount;
          } else {
            this.cellsSynced = false;
            this.tailCellsDirty = false;
            this.syncedTailKeysRevision = -1;
          }
          return true;
        }
      }
    }

    // Full rebuild path (initial load, resetEpoch, prefix mutation, shrink, or capacity overflow).
    let totalCells = 0;
    if (needCells) {
      for (let i = 0; i < barCount; i++) {
        const bar = series.at(i);
        if (bar) totalCells += bar.cells.size;
      }
    }

    const maxBarsFit = Math.floor(this.maxBufferSize / BAR_RECORD_BYTES);
    const maxCellsFit = Math.floor(this.maxBufferSize / CELL_RECORD_BYTES);
    if (barCount > maxBarsFit) {
      this.barOverflowSeries = series;
      this.barOverflowResetEpoch = series.resetEpoch;
      this.barOverflowBarCount = barCount;
      return false;
    }
    if (needCells && totalCells > maxCellsFit) {
      this.cellOverflowSeries = series;
      this.cellOverflowResetEpoch = series.resetEpoch;
      this.cellOverflowNonTailRevision = series.nonTailRevision;
      this.cellOverflowBarCount = barCount;
      this.cellOverflowTailCells = series.at(barCount - 1)?.cells.size ?? 0;
      return false;
    }

    this.maybeShrinkCellBuffers(needCells ? totalCells : 0, seriesOrEpochChanged);

    if (!this.ensureStorageCapacity(barCount, needCells ? totalCells : 0)) {
      return false;
    }

    const firstBar = series.at(0);
    const firstLow = firstBar?.low ?? 0;
    const origin = Number.isFinite(firstLow) ? firstLow : 0;

    this.barBaseOffset = 0;
    this.ensureStagingCapacity(barCount, barCount, needCells ? Math.max(totalCells, 1) : 0);

    let cellCursor = 0;
    let runningCellOffset = 0;
    for (let i = 0; i < barCount; i++) {
      const bar = series.at(i);
      cellCursor = this.packStagingBar(i, i, bar, origin, runningCellOffset, cellCursor, needCells);
      runningCellOffset += bar?.cells.size ?? 0;
    }

    const barBytes = barCount * BAR_RECORD_BYTES;
    const cellBytes = needCells ? totalCells * CELL_RECORD_BYTES : 0;
    this.writeStorageBuffer(this.barBuffer!, 0, this.barStagingBuffer, barBytes);
    if (cellBytes > 0) {
      this.writeStorageBuffer(this.cellBuffer!, 0, this.cellStagingBuffer, cellBytes);
    }

    const dataBytes = barBytes + cellBytes;
    incrementPerformanceCounter("gpu.upload.bytes", dataBytes);
    incrementPerformanceCounter("gpu.native.upload.dataBytes", dataBytes);

    const lastBar = series.at(barCount - 1);
    this.barOverflowSeries = null;
    this.barOverflowResetEpoch = -1;
    this.barOverflowBarCount = -1;
    if (needCells) {
      this.cellOverflowSeries = null;
      this.cellOverflowResetEpoch = -1;
      this.cellOverflowNonTailRevision = -1;
      this.cellOverflowBarCount = -1;
      this.cellOverflowTailCells = -1;
    }
    this.pendingDirtyStart = 0;
    this.pendingDirtyCount = 0;
    this.priceOriginValue = origin;
    this.syncedSeries = series;
    this.syncedResetEpoch = series.resetEpoch;
    this.syncedNonTailRevision = series.nonTailRevision;
    this.syncedHistoricalMutationRevision = series.historicalMutationRevision;
    this.syncedPrevTailMutationRevision = series.prevTailMutationRevision;
    this.syncedPrevTailMutationEpoch = series.prevTailMutationEpoch;
    this.syncedHeadEvictionCount = series.headEvictionCount;
    this.syncedRevision = series.revision;
    this.syncedBarCount = barCount;
    this.activeBarCount = barCount;
    this.activeCellCount = totalCells;
    this.tailCellOffset = this.barCellOffsets[barCount - 1] ?? 0;
    this.recordFirstBarAnchor(firstBar);
    this.syncedFirstStartTime = firstBar?.startTime ?? Number.NaN;
    this.syncedLastStartTime = lastBar?.startTime ?? Number.NaN;
    this.syncedTailCellRevision = lastBar?.cellRevision ?? 0;
    this.syncedTailOpen = lastBar?.open ?? Number.NaN;
    this.syncedTailHigh = lastBar?.high ?? Number.NaN;
    this.syncedTailLow = lastBar?.low ?? Number.NaN;
    this.syncedTailClose = lastBar?.close ?? Number.NaN;
    this.syncedTailCellCount = lastBar?.cells.size ?? 0;
    if (needCells) {
      this.cellsSynced = true;
      this.tailCellsDirty = false;
      this.recordTailCellRevisions(lastBar);
      this.dirtyStart = 0;
      this.dirtyCount = barCount;
    } else {
      this.cellsSynced = false;
      this.tailCellsDirty = false;
      this.syncedTailKeysRevision = -1;
      this.dirtyStart = 0;
      this.dirtyCount = 0;
    }
    return true;
  }

  private ensureLodUniformBuffer(): GPUBuffer {
    if (!this.lodUniformBuffer) {
      this.lodUniformBuffer = this.device.createBuffer({
        label: "NativeSceneLodUniform",
        size: LOD_UNIFORM_BYTES,
        usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
      });
    }
    return this.lodUniformBuffer;
  }

  private static preparePixelBucketDescriptors(device: GPUDevice, format: GPUTextureFormat): {
    computeBindGroupLayout: GPUBindGroupLayout;
    renderBindGroupLayout: GPUBindGroupLayout;
    computeDesc: GPUComputePipelineDescriptor;
    renderDesc: GPURenderPipelineDescriptor;
  } {
    const computeShader = device.createShaderModule({
      label: "NativeSceneComputePixelBucketShader",
      code: COMPUTE_PIXEL_BUCKET_WGSL,
    });
    const renderShader = device.createShaderModule({
      label: "NativeScenePixelBucketCandleShader",
      code: PIXEL_BUCKET_CANDLE_WGSL,
    });
    const computeBindGroupLayout = device.createBindGroupLayout({
      label: "NativeScenePixelBucketComputeBindGroupLayout",
      entries: [
        { binding: 0, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 2, visibility: 0x4, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: 0x4, buffer: { type: "storage" } },
      ],
    });
    const renderBindGroupLayout = device.createBindGroupLayout({
      label: "NativeScenePixelBucketRenderBindGroupLayout",
      entries: [
        { binding: 0, visibility: 0x1, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x1, buffer: { type: "read-only-storage" } },
      ],
    });
    const computeDesc: GPUComputePipelineDescriptor = {
      label: "NativeScenePixelBucketComputePipeline",
      layout: device.createPipelineLayout({
        label: "NativeScenePixelBucketComputePipelineLayout",
        bindGroupLayouts: [computeBindGroupLayout],
      }),
      compute: { module: computeShader, entryPoint: "cs_main" },
    };
    const renderDesc: GPURenderPipelineDescriptor = {
      label: "NativeScenePixelBucketCandlePipeline",
      layout: device.createPipelineLayout({
        label: "NativeScenePixelBucketRenderPipelineLayout",
        bindGroupLayouts: [renderBindGroupLayout],
      }),
      vertex: { module: renderShader, entryPoint: "vs_main" },
      fragment: {
        module: renderShader,
        entryPoint: "fs_main",
        targets: [WebGpuNativeScenePipeline.createAlphaBlendTarget(format)],
      },
      primitive: { topology: "triangle-list" },
    };
    return { computeBindGroupLayout, renderBindGroupLayout, computeDesc, renderDesc };
  }

  private static prepareMergedCellsDescriptors(device: GPUDevice, format: GPUTextureFormat): {
    computeBindGroupLayout: GPUBindGroupLayout;
    renderBindGroupLayout: GPUBindGroupLayout;
    computeDesc: GPUComputePipelineDescriptor;
    renderDesc: GPURenderPipelineDescriptor;
  } {
    const computeShader = device.createShaderModule({
      label: "NativeSceneComputeMergedCellsShader",
      code: COMPUTE_MERGED_CELLS_WGSL,
    });
    const renderShader = device.createShaderModule({
      label: "NativeSceneMergedCellsShader",
      code: MERGED_CELL_WGSL,
    });
    const computeBindGroupLayout = device.createBindGroupLayout({
      label: "NativeSceneMergedCellsComputeBindGroupLayout",
      entries: [
        { binding: 0, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x4, buffer: { type: "uniform" } },
        { binding: 2, visibility: 0x4, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: 0x4, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: 0x4, buffer: { type: "storage" } },
        { binding: 5, visibility: 0x4, buffer: { type: "storage" } },
      ],
    });
    const renderBindGroupLayout = device.createBindGroupLayout({
      label: "NativeSceneMergedCellsRenderBindGroupLayout",
      entries: [
        { binding: 0, visibility: 0x1, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x1, buffer: { type: "uniform" } },
        { binding: 2, visibility: 0x1, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: 0x1, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: 0x1, buffer: { type: "read-only-storage" } },
      ],
    });
    const computeDesc: GPUComputePipelineDescriptor = {
      label: "NativeSceneMergedCellsComputePipeline",
      layout: device.createPipelineLayout({
        label: "NativeSceneMergedCellsComputePipelineLayout",
        bindGroupLayouts: [computeBindGroupLayout],
      }),
      compute: { module: computeShader, entryPoint: "cs_main" },
    };
    const renderDesc: GPURenderPipelineDescriptor = {
      label: "NativeSceneMergedCellsRenderPipeline",
      layout: device.createPipelineLayout({
        label: "NativeSceneMergedCellsRenderPipelineLayout",
        bindGroupLayouts: [renderBindGroupLayout],
      }),
      vertex: { module: renderShader, entryPoint: "vs_main" },
      fragment: {
        module: renderShader,
        entryPoint: "fs_main",
        targets: [WebGpuNativeScenePipeline.createAlphaBlendTarget(format)],
      },
      primitive: { topology: "triangle-list" },
    };
    return { computeBindGroupLayout, renderBindGroupLayout, computeDesc, renderDesc };
  }

  /** Asynchronously compiles LOD compute/render pipelines ahead of zoom-out transitions. */
  prewarmLodPipelinesAsync(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.ensureLodUniformBuffer();

    if (!this.pixelBucketComputePipeline || !this.pixelBucketRenderPipeline) {
      if (!this.pixelBucketPrewarmPromise) {
        this.pixelBucketPrewarmPromise = acquireSharedWebGpuResourceAsync<SharedSceneLodBundle>(
          this.device,
          this.format,
          "scene-pixel-bucket",
          async () => {
            const {
              computeBindGroupLayout,
              renderBindGroupLayout,
              computeDesc,
              renderDesc,
            } = WebGpuNativeScenePipeline.preparePixelBucketDescriptors(this.device, this.format);
            const [computePipeline, renderPipeline] = await Promise.all([
              typeof this.device.createComputePipelineAsync === "function"
                ? this.device.createComputePipelineAsync(computeDesc)
                : Promise.resolve(this.device.createComputePipeline(computeDesc)),
              typeof this.device.createRenderPipelineAsync === "function"
                ? this.device.createRenderPipelineAsync(renderDesc)
                : Promise.resolve(this.device.createRenderPipeline(renderDesc)),
            ]);
            return {
              computeBindGroupLayout,
              renderBindGroupLayout,
              computePipeline,
              renderPipeline,
            };
          },
        ).then((lease) => {
          if (this.disposed || this.pixelBucketLease) {
            lease.release();
            return;
          }
          this.pixelBucketLease = lease;
          this.pixelBucketComputeBindGroupLayout = lease.value.computeBindGroupLayout;
          this.pixelBucketRenderBindGroupLayout = lease.value.renderBindGroupLayout;
          this.pixelBucketComputePipeline = lease.value.computePipeline;
          this.pixelBucketRenderPipeline = lease.value.renderPipeline;
        }).catch(() => {
          this.pixelBucketPrewarmPromise = null;
        });
      }
    }

    if (!this.mergedCellsComputePipeline || !this.mergedCellsRenderPipeline) {
      if (!this.mergedCellsPrewarmPromise) {
        this.mergedCellsPrewarmPromise = acquireSharedWebGpuResourceAsync<SharedSceneLodBundle>(
          this.device,
          this.format,
          "scene-merged-cells",
          async () => {
            const {
              computeBindGroupLayout,
              renderBindGroupLayout,
              computeDesc,
              renderDesc,
            } = WebGpuNativeScenePipeline.prepareMergedCellsDescriptors(this.device, this.format);
            const [computePipeline, renderPipeline] = await Promise.all([
              typeof this.device.createComputePipelineAsync === "function"
                ? this.device.createComputePipelineAsync(computeDesc)
                : Promise.resolve(this.device.createComputePipeline(computeDesc)),
              typeof this.device.createRenderPipelineAsync === "function"
                ? this.device.createRenderPipelineAsync(renderDesc)
                : Promise.resolve(this.device.createRenderPipeline(renderDesc)),
            ]);
            return {
              computeBindGroupLayout,
              renderBindGroupLayout,
              computePipeline,
              renderPipeline,
            };
          },
        ).then((lease) => {
          if (this.disposed || this.mergedCellsLease) {
            lease.release();
            return;
          }
          this.mergedCellsLease = lease;
          this.mergedCellsComputeBindGroupLayout = lease.value.computeBindGroupLayout;
          this.mergedCellsRenderBindGroupLayout = lease.value.renderBindGroupLayout;
          this.mergedCellsComputePipeline = lease.value.computePipeline;
          this.mergedCellsRenderPipeline = lease.value.renderPipeline;
        }).catch(() => {
          this.mergedCellsPrewarmPromise = null;
        });
      }
    }

    return Promise.all([
      this.pixelBucketPrewarmPromise ?? Promise.resolve(),
      this.mergedCellsPrewarmPromise ?? Promise.resolve(),
    ]).then(() => undefined);
  }

  private ensurePixelBucketResources(bucketCount: number): boolean {
    const needed = Math.max(1, bucketCount);
    const neededBytes = needed * PIXEL_BUCKET_RECORD_BYTES;
    if (neededBytes > this.maxBufferSize) return false;

    const lodUniform = this.ensureLodUniformBuffer();
    if (!this.pixelBucketComputePipeline || !this.pixelBucketRenderPipeline) {
      const lease = acquireSharedWebGpuResourceSync<SharedSceneLodBundle>(
        this.device,
        this.format,
        "scene-pixel-bucket",
        () => {
          const {
            computeBindGroupLayout,
            renderBindGroupLayout,
            computeDesc,
            renderDesc,
          } = WebGpuNativeScenePipeline.preparePixelBucketDescriptors(this.device, this.format);
          return {
            computeBindGroupLayout,
            renderBindGroupLayout,
            computePipeline: this.device.createComputePipeline(computeDesc),
            renderPipeline: this.device.createRenderPipeline(renderDesc),
          };
        },
      );
      this.pixelBucketLease = lease;
      this.pixelBucketComputeBindGroupLayout = lease.value.computeBindGroupLayout;
      this.pixelBucketRenderBindGroupLayout = lease.value.renderBindGroupLayout;
      this.pixelBucketComputePipeline = lease.value.computePipeline;
      this.pixelBucketRenderPipeline = lease.value.renderPipeline;
    }

    let nextCap = this.pixelBucketCapacity;
    let nextBuffer: GPUBuffer | null = null;
    let nextComputeBg = this.pixelBucketComputeBindGroup;
    let nextRenderBg = this.pixelBucketRenderBindGroup;

    try {
      if (needed > this.pixelBucketCapacity) {
        const maxFit = Math.floor(this.maxBufferSize / PIXEL_BUCKET_RECORD_BYTES);
        nextCap = Math.max(256, this.pixelBucketCapacity);
        while (nextCap < needed) nextCap *= 2;
        nextCap = Math.min(Math.max(needed, nextCap), maxFit);
        nextBuffer = this.allocateStorageBuffer("NativeScenePixelBucketStorage", nextCap * PIXEL_BUCKET_RECORD_BYTES);
        nextComputeBg = null;
        nextRenderBg = null;
      }

      const targetBuffer = nextBuffer ?? this.pixelBucketBuffer;
      if (!nextComputeBg) {
        nextComputeBg = this.device.createBindGroup({
          label: "NativeScenePixelBucketComputeBindGroup",
          layout: this.pixelBucketComputeBindGroupLayout!,
          entries: [
            { binding: 0, resource: { buffer: this.viewUniformBuffer } },
            { binding: 1, resource: { buffer: lodUniform } },
            { binding: 2, resource: { buffer: this.barBuffer! } },
            { binding: 3, resource: { buffer: targetBuffer! } },
          ],
        });
      }
      if (!nextRenderBg) {
        nextRenderBg = this.device.createBindGroup({
          label: "NativeScenePixelBucketRenderBindGroup",
          layout: this.pixelBucketRenderBindGroupLayout!,
          entries: [
            { binding: 0, resource: { buffer: this.viewUniformBuffer } },
            { binding: 1, resource: { buffer: targetBuffer! } },
          ],
        });
      }
    } catch (error) {
      try { nextBuffer?.destroy?.(); } catch {}
      throw error;
    }

    if (nextBuffer) {
      const oldBuffer = this.pixelBucketBuffer;
      this.pixelBucketCapacity = nextCap;
      this.pixelBucketBuffer = nextBuffer;
      this.pixelBucketComputeBindGroup = nextComputeBg;
      this.pixelBucketRenderBindGroup = nextRenderBg;
      try { oldBuffer?.destroy?.(); } catch {}
    } else {
      this.pixelBucketComputeBindGroup = nextComputeBg;
      this.pixelBucketRenderBindGroup = nextRenderBg;
    }
    return true;
  }

  private ensureMergedCellsResources(visibleBars: number, plotHeight: number): boolean {
    const neededBytes = visibleBars * plotHeight * MERGED_ROW_RECORD_BYTES;
    const barMaxBytes = visibleBars * 4;
    if (
      neededBytes > MERGED_ROW_BUFFER_MAX_BYTES
      || neededBytes > this.maxBufferSize
      || barMaxBytes > this.maxBufferSize
    ) {
      return false;
    }

    const lodUniform = this.ensureLodUniformBuffer();
    if (!this.mergedCellsComputePipeline || !this.mergedCellsRenderPipeline) {
      const lease = acquireSharedWebGpuResourceSync<SharedSceneLodBundle>(
        this.device,
        this.format,
        "scene-merged-cells",
        () => {
          const {
            computeBindGroupLayout,
            renderBindGroupLayout,
            computeDesc,
            renderDesc,
          } = WebGpuNativeScenePipeline.prepareMergedCellsDescriptors(this.device, this.format);
          return {
            computeBindGroupLayout,
            renderBindGroupLayout,
            computePipeline: this.device.createComputePipeline(computeDesc),
            renderPipeline: this.device.createRenderPipeline(renderDesc),
          };
        },
      );
      this.mergedCellsLease = lease;
      this.mergedCellsComputeBindGroupLayout = lease.value.computeBindGroupLayout;
      this.mergedCellsRenderBindGroupLayout = lease.value.renderBindGroupLayout;
      this.mergedCellsComputePipeline = lease.value.computePipeline;
      this.mergedCellsRenderPipeline = lease.value.renderPipeline;
    }

    const safeNeededBytes = Math.max(16, neededBytes);
    const safeBars = Math.max(4, visibleBars);
    let nextRowCapBytes = this.mergedRowCapacityBytes;
    let nextRowBuffer: GPUBuffer | null = null;
    let nextBarMaxCap = this.mergedBarMaxCapacity;
    let nextBarMaxBuffer: GPUBuffer | null = null;
    let nextComputeBg = this.mergedCellsComputeBindGroup;
    let nextRenderBg = this.mergedCellsRenderBindGroup;

    try {
      if (safeNeededBytes > this.mergedRowCapacityBytes) {
        const capMax = Math.min(MERGED_ROW_BUFFER_MAX_BYTES, this.maxBufferSize);
        nextRowCapBytes = Math.max(64 * 1024, this.mergedRowCapacityBytes);
        while (nextRowCapBytes < safeNeededBytes) nextRowCapBytes *= 2;
        nextRowCapBytes = Math.min(Math.max(safeNeededBytes, nextRowCapBytes), capMax);
        nextRowBuffer = this.allocateStorageBuffer("NativeSceneMergedRowStorage", nextRowCapBytes);
        nextComputeBg = null;
        nextRenderBg = null;
      }

      if (safeBars > this.mergedBarMaxCapacity) {
        const maxBarFit = Math.floor(this.maxBufferSize / 4);
        nextBarMaxCap = Math.max(64, this.mergedBarMaxCapacity);
        while (nextBarMaxCap < safeBars) nextBarMaxCap *= 2;
        nextBarMaxCap = Math.min(Math.max(safeBars, nextBarMaxCap), maxBarFit);
        nextBarMaxBuffer = this.allocateStorageBuffer("NativeSceneMergedBarMaxStorage", nextBarMaxCap * 4);
        nextComputeBg = null;
        nextRenderBg = null;
      }

      const targetRowBuffer = nextRowBuffer ?? this.mergedRowBuffer;
      const targetBarMaxBuffer = nextBarMaxBuffer ?? this.mergedBarMaxBuffer;
      if (!nextComputeBg) {
        nextComputeBg = this.device.createBindGroup({
          label: "NativeSceneMergedCellsComputeBindGroup",
          layout: this.mergedCellsComputeBindGroupLayout!,
          entries: [
            { binding: 0, resource: { buffer: this.viewUniformBuffer } },
            { binding: 1, resource: { buffer: lodUniform } },
            { binding: 2, resource: { buffer: this.barBuffer! } },
            { binding: 3, resource: { buffer: this.cellBuffer! } },
            { binding: 4, resource: { buffer: targetRowBuffer! } },
            { binding: 5, resource: { buffer: targetBarMaxBuffer! } },
          ],
        });
      }
      if (!nextRenderBg) {
        nextRenderBg = this.device.createBindGroup({
          label: "NativeSceneMergedCellsRenderBindGroup",
          layout: this.mergedCellsRenderBindGroupLayout!,
          entries: [
            { binding: 0, resource: { buffer: this.viewUniformBuffer } },
            { binding: 1, resource: { buffer: lodUniform } },
            { binding: 2, resource: { buffer: this.barBuffer! } },
            { binding: 3, resource: { buffer: targetRowBuffer! } },
            { binding: 4, resource: { buffer: targetBarMaxBuffer! } },
          ],
        });
      }
    } catch (error) {
      try { nextRowBuffer?.destroy?.(); } catch {}
      try { nextBarMaxBuffer?.destroy?.(); } catch {}
      throw error;
    }

    const oldRowBuffer = nextRowBuffer ? this.mergedRowBuffer : null;
    const oldBarMaxBuffer = nextBarMaxBuffer ? this.mergedBarMaxBuffer : null;
    if (nextRowBuffer) {
      this.mergedRowCapacityBytes = nextRowCapBytes;
      this.mergedRowBuffer = nextRowBuffer;
    }
    if (nextBarMaxBuffer) {
      this.mergedBarMaxCapacity = nextBarMaxCap;
      this.mergedBarMaxBuffer = nextBarMaxBuffer;
    }
    this.mergedCellsComputeBindGroup = nextComputeBg;
    this.mergedCellsRenderBindGroup = nextRenderBg;
    try { oldRowBuffer?.destroy?.(); } catch {}
    try { oldBarMaxBuffer?.destroy?.(); } catch {}
    return true;
  }

  private mergeDirtyRange(start: number, count: number): void {
    if (count <= 0) return;
    if (this.dirtyCount === 0) {
      this.dirtyStart = start;
      this.dirtyCount = count;
      return;
    }
    const minStart = Math.min(this.dirtyStart, start);
    const maxEnd = Math.max(this.dirtyStart + this.dirtyCount, start + count);
    this.dirtyStart = minStart;
    this.dirtyCount = maxEnd - minStart;
  }

  prepareFrame(scene: GpuNativeSceneInput, logicalWidth: number, logicalHeight: number): PreparedNativeFrame {
    const lodMode: GpuNativeSceneLodMode = scene.lodMode ?? "standard";
    const emptyFail: PreparedNativeFrame = {
      ok: false,
      lodMode,
      visibleFrom: 0,
      visibleTo: 0,
      visibleCellOffset: 0,
      visibleCellCount: 0,
      pixelBucketCount: 0,
      mergedVisibleBars: 0,
      mergedPlotHeight: 0,
    };
    if (this.disposed) {
      return emptyFail;
    }

    const { area, offsetX, colWidth, priceTop, pricePerPx, candleWidth } = scene.view;
    const safeColWidth = colWidth > 0 ? colWidth : 1;
    const rawBarCount = scene.series.length;
    const preVisibleFrom = rawBarCount > 0
      ? Math.max(0, Math.floor(-offsetX / safeColWidth))
      : 0;
    const preVisibleTo = rawBarCount > 0
      ? Math.min(rawBarCount, Math.ceil((area.width - offsetX) / safeColWidth) + 1)
      : 0;

    if (lodMode === "pixel-bucket" && scene.drawCandles && preVisibleTo > preVisibleFrom) {
      const minPx = Math.floor(area.left + offsetX + preVisibleFrom * safeColWidth);
      const maxPx = Math.floor(area.left + offsetX + (preVisibleTo - 1) * safeColWidth);
      const bucketCount = Math.max(0, maxPx - minPx + 1);
      if (bucketCount > 0 && bucketCount * PIXEL_BUCKET_RECORD_BYTES > this.maxBufferSize) {
        this.dirtyCount = 0;
        this.pendingPixelBucketCount = 0;
        this.pendingMergedVisibleBars = 0;
        return emptyFail;
      }
    } else if (lodMode === "merged-cells" && scene.drawFootprint && scene.drawHeat && preVisibleTo > preVisibleFrom) {
      const mergedVisibleBars = preVisibleTo - preVisibleFrom;
      const mergedPlotHeight = Math.max(1, Math.ceil(area.height));
      const neededBytes = mergedVisibleBars * mergedPlotHeight * MERGED_ROW_RECORD_BYTES;
      const barMaxBytes = mergedVisibleBars * 4;
      if (
        neededBytes > MERGED_ROW_BUFFER_MAX_BYTES
        || neededBytes > this.maxBufferSize
        || barMaxBytes > this.maxBufferSize
      ) {
        this.dirtyCount = 0;
        this.pendingPixelBucketCount = 0;
        this.pendingMergedVisibleBars = 0;
        return emptyFail;
      }
    }

    if (!this.syncSeries(scene.series, scene.drawFootprint)) {
      this.pendingDirtyStart = 0;
      this.pendingDirtyCount = 0;
      return emptyFail;
    }

    if (this.pendingDirtyCount > 0) {
      if (scene.drawFootprint && this.activeBarCount > 0) {
        const minDirty = this.barBaseOffset;
        const maxDirty = this.barBaseOffset + this.activeBarCount;
        const clampedStart = Math.max(minDirty, Math.min(this.pendingDirtyStart, Math.max(minDirty, maxDirty - 1)));
        const clampedEnd = Math.min(maxDirty, this.pendingDirtyStart + this.pendingDirtyCount);
        if (clampedEnd > clampedStart) {
          this.mergeDirtyRange(clampedStart, clampedEnd - clampedStart);
        }
      }
      this.pendingDirtyStart = 0;
      this.pendingDirtyCount = 0;
    }

    if (
      !this.lodPrewarmScheduled
      && (typeof this.device.createComputePipelineAsync === "function"
        || typeof this.device.createRenderPipelineAsync === "function")
    ) {
      this.lodPrewarmScheduled = true;
      void this.prewarmLodPipelinesAsync();
    }

    const barCount = this.activeBarCount;
    const visibleFrom = barCount > 0
      ? Math.max(0, Math.floor(-offsetX / safeColWidth))
      : 0;
    const visibleTo = barCount > 0
      ? Math.min(barCount, Math.ceil((area.width - offsetX) / safeColWidth) + 1)
      : 0;

    let visibleCellOffset = 0;
    let visibleCellCount = 0;
    if (visibleTo > visibleFrom && barCount > 0) {
      const gpuVisFrom = this.barBaseOffset + visibleFrom;
      const gpuLastIdx = this.barBaseOffset + visibleTo - 1;
      visibleCellOffset = this.barCellOffsets[gpuVisFrom];
      const lastEnd = this.barCellOffsets[gpuLastIdx] + this.barCellCounts[gpuLastIdx];
      visibleCellCount = Math.max(0, lastEnd - visibleCellOffset);
    }

    this.activeLodMode = lodMode;
    this.pendingPixelBucketCount = 0;
    this.pendingMergedVisibleBars = 0;
    let pixelBucketCount = 0;
    let mergedVisibleBars = 0;
    let mergedPlotHeight = 0;

    if (lodMode === "pixel-bucket" && scene.drawCandles && visibleTo > visibleFrom) {
      const minPx = Math.floor(area.left + offsetX + visibleFrom * safeColWidth);
      const maxPx = Math.floor(area.left + offsetX + (visibleTo - 1) * safeColWidth);
      pixelBucketCount = Math.max(0, maxPx - minPx + 1);
      if (pixelBucketCount > 0) {
        if (!this.ensurePixelBucketResources(pixelBucketCount)) {
          this.pendingDirtyStart = this.dirtyStart;
          this.pendingDirtyCount = this.dirtyCount;
          this.dirtyCount = 0;
          this.pendingPixelBucketCount = 0;
          this.pendingMergedVisibleBars = 0;
          return emptyFail;
        }
        this.lodUniformU32[0] = pixelBucketCount;
        this.lodUniformI32[1] = minPx;
        this.lodUniformU32[2] = 0;
        this.lodUniformU32[3] = 0;
        this.lodUniformU32[4] = visibleTo + this.barBaseOffset;
        this.lodUniformU32[5] = 0;
        this.lodUniformU32[6] = 0;
        this.lodUniformU32[7] = 0;
        this.writeStorageBuffer(this.lodUniformBuffer!, 0, this.lodUniformRaw, LOD_UNIFORM_BYTES);
        incrementPerformanceCounter("gpu.upload.bytes", LOD_UNIFORM_BYTES);
        incrementPerformanceCounter("gpu.native.upload.uniformBytes", LOD_UNIFORM_BYTES);
        this.pendingPixelBucketCount = pixelBucketCount;
      }
    } else if (lodMode === "merged-cells" && scene.drawFootprint && scene.drawHeat && visibleTo > visibleFrom) {
      mergedVisibleBars = visibleTo - visibleFrom;
      const areaTopInt = Math.floor(area.top);
      mergedPlotHeight = Math.max(1, Math.ceil(area.height));
      if (!this.ensureMergedCellsResources(mergedVisibleBars, mergedPlotHeight)) {
        this.pendingDirtyStart = this.dirtyStart;
        this.pendingDirtyCount = this.dirtyCount;
        this.dirtyCount = 0;
        this.pendingPixelBucketCount = 0;
        this.pendingMergedVisibleBars = 0;
        return emptyFail;
      }
      this.mergedFrameGen = ((this.mergedFrameGen + 1) >>> 0) || 1;
      this.lodUniformU32[0] = mergedVisibleBars;
      this.lodUniformI32[1] = areaTopInt;
      this.lodUniformU32[2] = mergedPlotHeight;
      this.lodUniformU32[3] = this.mergedFrameGen;
      this.lodUniformU32[4] = visibleTo + this.barBaseOffset;
      this.lodUniformU32[5] = 0;
      this.lodUniformU32[6] = 0;
      this.lodUniformU32[7] = 0;
      this.writeStorageBuffer(this.lodUniformBuffer!, 0, this.lodUniformRaw, LOD_UNIFORM_BYTES);
      incrementPerformanceCounter("gpu.upload.bytes", LOD_UNIFORM_BYTES);
      incrementPerformanceCounter("gpu.native.upload.uniformBytes", LOD_UNIFORM_BYTES);
      this.pendingMergedVisibleBars = mergedVisibleBars;
    }

    if (this.dirtyCount > 0) {
      this.computeUniformU32[0] = this.dirtyStart;
      this.computeUniformU32[1] = this.dirtyCount;
      this.computeUniformU32[2] = 0;
      this.computeUniformU32[3] = 0;
      this.writeStorageBuffer(this.computeUniformBuffer, 0, this.computeUniformRaw, COMPUTE_UNIFORM_BYTES);
      incrementPerformanceCounter("gpu.upload.bytes", COMPUTE_UNIFORM_BYTES);
      incrementPerformanceCounter("gpu.native.upload.uniformBytes", COMPUTE_UNIFORM_BYTES);
    }

    const flags = (scene.drawHeat ? 1 : 0) | (scene.drawPoc ? 2 : 0);
    const candleStyle = scene.candleStyle === "full" ? 2 : scene.candleStyle === "strip" ? 1 : 0;

    this.viewUniformF32[0] = logicalWidth > 0 ? logicalWidth : 1;
    this.viewUniformF32[1] = logicalHeight > 0 ? logicalHeight : 1;
    this.viewUniformU32[2] = visibleFrom + this.barBaseOffset;
    this.viewUniformU32[3] = flags;
    this.viewUniformF32[4] = area.left;
    this.viewUniformF32[5] = area.top;
    this.viewUniformF32[6] = area.width;
    this.viewUniformF32[7] = area.height;
    this.viewUniformF32[8] = offsetX - this.barBaseOffset * colWidth;
    this.viewUniformF32[9] = colWidth;
    this.viewUniformF32[10] = priceTop - this.priceOriginValue;
    this.viewUniformF32[11] = pricePerPx;
    this.viewUniformF32[12] = candleWidth;
    this.viewUniformF32[13] = scene.series.config.priceStep;
    this.viewUniformU32[14] = candleStyle;
    this.viewUniformU32[15] = visibleCellOffset;

    this.writeStorageBuffer(this.viewUniformBuffer, 0, this.viewUniformRaw, VIEW_UNIFORM_BYTES);
    incrementPerformanceCounter("gpu.upload.bytes", VIEW_UNIFORM_BYTES);
    incrementPerformanceCounter("gpu.native.upload.uniformBytes", VIEW_UNIFORM_BYTES);

    return {
      ok: true,
      lodMode,
      visibleFrom,
      visibleTo,
      visibleCellOffset,
      visibleCellCount,
      pixelBucketCount,
      mergedVisibleBars,
      mergedPlotHeight,
    };
  }

  needsComputeDispatch(): boolean {
    if (this.disposed) return false;
    return this.dirtyCount > 0 || this.pendingPixelBucketCount > 0 || this.pendingMergedVisibleBars > 0;
  }

  computeTimestampWritesFor(slot: number): { querySet: GPUQuerySet; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number } {
    return {
      querySet: this.querySet!,
      beginningOfPassWriteIndex: slot * 4 + 2,
      endOfPassWriteIndex: slot * 4 + 3,
    };
  }

  recordComputePass(commandEncoder: GPUCommandEncoder, tsSlot: number | null = null): void {
    if (this.disposed || !this.needsComputeDispatch()) return;
    const pass = commandEncoder.beginComputePass({
      label: "NativeSceneComputeStatsPass",
      ...(tsSlot !== null && this.querySet ? { timestampWrites: this.computeTimestampWritesFor(tsSlot) } : {}),
    });
    if (this.dirtyCount > 0) {
      pass.setPipeline(this.computePipeline);
      pass.setBindGroup(0, this.computeBindGroup);
      const grid = computeWorkgroupGrid(this.dirtyCount, COMPUTE_WORKGROUP_SIZE);
      pass.dispatchWorkgroups(grid.x, grid.y);
    }
    if (this.activeLodMode === "pixel-bucket" && this.pendingPixelBucketCount > 0 && this.pixelBucketComputePipeline) {
      pass.setPipeline(this.pixelBucketComputePipeline);
      pass.setBindGroup(0, this.pixelBucketComputeBindGroup);
      const grid = computeWorkgroupGrid(this.pendingPixelBucketCount, COMPUTE_WORKGROUP_SIZE);
      pass.dispatchWorkgroups(grid.x, grid.y);
    } else if (this.activeLodMode === "merged-cells" && this.pendingMergedVisibleBars > 0 && this.mergedCellsComputePipeline) {
      pass.setPipeline(this.mergedCellsComputePipeline);
      pass.setBindGroup(0, this.mergedCellsComputeBindGroup);
      const grid = computeWorkgroupGrid(this.pendingMergedVisibleBars, COMPUTE_WORKGROUP_SIZE);
      pass.dispatchWorkgroups(grid.x, grid.y);
    }
    pass.end();
  }

  recordRenderPasses(passEncoder: GPURenderPassEncoder, scene: GpuNativeSceneInput, prepared: PreparedNativeFrame): void {
    if (this.disposed || prepared.visibleTo <= prepared.visibleFrom) return;
    const visibleBarCount = prepared.visibleTo - prepared.visibleFrom;

    if (prepared.lodMode === "pixel-bucket") {
      if (scene.drawCandles && prepared.pixelBucketCount > 0 && this.pixelBucketRenderPipeline) {
        passEncoder.setPipeline(this.pixelBucketRenderPipeline);
        passEncoder.setBindGroup(0, this.pixelBucketRenderBindGroup);
        passEncoder.draw(12, prepared.pixelBucketCount, 0, 0);
      }
      return;
    }

    if (scene.drawCandles && scene.candleStyle !== "none" && visibleBarCount > 0) {
      passEncoder.setPipeline(this.candlePipeline);
      passEncoder.setBindGroup(0, this.renderBindGroup);
      passEncoder.draw(12, visibleBarCount, 0, 0);
    }

    if (prepared.lodMode === "merged-cells") {
      const mergedInstances = prepared.mergedVisibleBars * prepared.mergedPlotHeight;
      if (scene.drawFootprint && scene.drawHeat && mergedInstances > 0 && this.mergedCellsRenderPipeline) {
        passEncoder.setPipeline(this.mergedCellsRenderPipeline);
        passEncoder.setBindGroup(0, this.mergedCellsRenderBindGroup);
        passEncoder.draw(12, mergedInstances, 0, 0);
      }
      return;
    }

    if (scene.drawFootprint && (scene.drawHeat || scene.drawPoc) && prepared.visibleCellCount > 0) {
      passEncoder.setPipeline(this.footprintPipeline);
      passEncoder.setBindGroup(0, this.renderBindGroup);
      passEncoder.draw(18, prepared.visibleCellCount, 0, 0);
    }
  }

  beginTimestampPass(): number | null {
    if (this.disposed || !this.querySet || this.timestampSlots.length === 0) return null;
    for (let i = 0; i < this.timestampSlots.length; i++) {
      if (this.timestampSlots[i].state === "idle") {
        return i;
      }
    }
    return null;
  }

  timestampWritesFor(slot: number): { querySet: GPUQuerySet; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number } {
    return {
      querySet: this.querySet!,
      beginningOfPassWriteIndex: slot * 4,
      endOfPassWriteIndex: slot * 4 + 1,
    };
  }

  resolveTimestampPass(commandEncoder: GPUCommandEncoder, slotIndex: number, ranCompute = false): void {
    const slot = this.timestampSlots[slotIndex];
    if (!slot || !this.querySet) return;
    if (typeof commandEncoder.resolveQuerySet !== "function" || typeof commandEncoder.copyBufferToBuffer !== "function") {
      return;
    }
    const queryCount = ranCompute ? 4 : 2;
    const byteSize = ranCompute ? 32 : 16;
    commandEncoder.resolveQuerySet(this.querySet, slotIndex * 4, queryCount, slot.resolveBuffer, 0);
    commandEncoder.copyBufferToBuffer(slot.resolveBuffer, 0, slot.readBuffer, 0, byteSize);
  }

  readbackTimestampPass(slotIndex: number, ranCompute = false): void {
    const slot = this.timestampSlots[slotIndex];
    if (!slot || slot.state !== "idle" || typeof slot.readBuffer?.mapAsync !== "function") return;
    slot.state = "mapping";
    Promise.resolve(slot.readBuffer.mapAsync(0x0001))
      .then(() => {
        if (this.disposed) {
          try { slot.readBuffer.unmap?.(); } catch {}
          slot.state = "idle";
          return;
        }
        try {
          const range = slot.readBuffer.getMappedRange();
          const values = new BigInt64Array(range);
          const renderNs = Number(values[1] - values[0]);
          let validComputeNs = 0;
          if (ranCompute && values.length >= 4) {
            const computeNs = Number(values[3] - values[2]);
            if (Number.isFinite(computeNs) && computeNs > 0) {
              validComputeNs = computeNs;
              recordPerformanceDuration("chart.gpu.timestamp.compute.ms", computeNs / 1_000_000);
            }
          }
          if (Number.isFinite(renderNs) && renderNs >= 0) {
            recordPerformanceDuration("chart.gpu.timestamp.render.ms", renderNs / 1_000_000);
            recordPerformanceDuration("chart.gpu.timestamp.ms", (renderNs + validComputeNs) / 1_000_000);
          }
        } finally {
          try { slot.readBuffer.unmap?.(); } catch {}
          slot.state = "idle";
        }
      })
      .catch(() => {
        slot.state = "idle";
      });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.syncedSeries = null;
    this.barOverflowSeries = null;
    this.barOverflowResetEpoch = -1;
    this.barOverflowBarCount = -1;
    this.cellOverflowSeries = null;
    this.cellOverflowResetEpoch = -1;
    this.cellOverflowNonTailRevision = -1;
    this.cellOverflowBarCount = -1;
    this.cellOverflowTailCells = -1;
    this.pendingDirtyStart = 0;
    this.pendingDirtyCount = 0;
    this.lowCellUsageFrames = 0;
    this.dirtyCount = 0;
    this.barBaseOffset = 0;
    this.syncedHistoricalMutationRevision = -1;
    this.syncedPrevTailMutationRevision = -1;
    this.syncedPrevTailMutationEpoch = -1;
    this.syncedHeadEvictionCount = -1;
    this.recordFirstBarAnchor(undefined);
    try {
      this.viewUniformBuffer?.destroy?.();
      this.computeUniformBuffer?.destroy?.();
      this.lodUniformBuffer?.destroy?.();
      this.barBuffer?.destroy?.();
      this.cellBuffer?.destroy?.();
      this.pixelBucketBuffer?.destroy?.();
      this.mergedRowBuffer?.destroy?.();
      this.mergedBarMaxBuffer?.destroy?.();
      this.querySet?.destroy?.();
      for (const slot of this.timestampSlots) {
        slot.resolveBuffer?.destroy?.();
        slot.readBuffer?.destroy?.();
      }
    } catch {
      // Mock safety
    }
    this.barBuffer = null;
    this.cellBuffer = null;
    this.pixelBucketBuffer = null;
    this.mergedRowBuffer = null;
    this.mergedBarMaxBuffer = null;
    this.computeBindGroup = null;
    this.renderBindGroup = null;
    this.pixelBucketComputeBindGroup = null;
    this.pixelBucketRenderBindGroup = null;
    this.mergedCellsComputeBindGroup = null;
    this.mergedCellsRenderBindGroup = null;
    this.timestampSlots.length = 0;
    this.sceneBaseLease?.release();
    this.sceneBaseLease = null;
    this.pixelBucketLease?.release();
    this.pixelBucketLease = null;
    this.mergedCellsLease?.release();
    this.mergedCellsLease = null;
  }
}
