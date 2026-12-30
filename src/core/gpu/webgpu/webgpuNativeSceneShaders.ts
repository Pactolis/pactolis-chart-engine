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
