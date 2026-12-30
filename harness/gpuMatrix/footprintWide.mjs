// CE #833, CE #829, CE #830: wide-footprint sub-2px row benchmark.
// Benchmark-only variants live exclusively in this file; src/ is untouched.
// Market volume data is derived from tests/fixtures/binance-btcusdt-2026-11-10-1m.json
// (official Binance Vision futures/um daily BTCUSDT 1m + aggTrades archives, 2026-11-10).
import { FootprintSeries } from "../../src/core/model/footprint.ts";
import { QuadBatch } from "../../src/core/engine/quadBatch.ts";
import { buildPixelCellBuckets } from "../../src/core/render/chartLod.ts";
import {
  BAR_RECORD_BYTES,
  CELL_RECORD_BYTES,
  COMPUTE_MERGED_CELLS_WGSL,
  LOD_UNIFORM_BYTES,
  MERGED_ROW_RECORD_BYTES,
  VIEW_UNIFORM_BYTES,
} from "../../src/core/gpu/webgpu/webgpuNativeScenePipeline.ts";
import { classify } from "./plan.mjs";
import { measure } from "./measure.mjs";
import { timer as webglTimer } from "./webgl.mjs";

const INTERVAL_MS = 60_000;
const PRICE_STEP = 10;
const BASE_PRICE = 90_000;
const TOTAL_BARS = 1_200;
// 1.25 px per price bin (< 2 px merged-cells threshold).
const PRICE_PER_PX = 8;

const COMPACT_WGSL = `
struct LodUniform {
  count: u32,
  startCoord: i32,
  plotHeight: u32,
  frameGen: u32,
  visibleTo: u32,
  strideFactor: u32,
  rawHeight: u32,
  pad2: u32,
};

struct MergedRowRecord {
  buyVol: f32,
  sellVol: f32,
  frameGen: u32,
  rowH: f32,
};

struct IndirectArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
};

@group(0) @binding(0) var<uniform> u_lod: LodUniform;
@group(0) @binding(1) var<storage, read> merged_rows: array<MergedRowRecord>;
@group(0) @binding(2) var<storage, read> merged_bar_max: array<f32>;
@group(0) @binding(3) var<storage, read_write> compact_indices: array<u32>;
@group(0) @binding(4) var<storage, read_write> indirect_args: IndirectArgs;

@compute @workgroup_size(64)
fn cs_compact(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  let slot = gid.y * (nwg.x * 64u) + gid.x;
  let total = u_lod.count * u_lod.plotHeight;
  if (slot >= total) {
    return;
  }
  let vis_bar_idx = slot / u_lod.plotHeight;
  let rec = merged_rows[slot];
  if (rec.frameGen == u_lod.frameGen && merged_bar_max[vis_bar_idx] > 0.0) {
    let out_idx = atomicAdd(&indirect_args.instanceCount, 1u);
    compact_indices[out_idx] = slot;
  }
}
`;

const INDIRECT_RENDER_WGSL = `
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
  strideFactor: u32,
  rawHeight: u32,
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
@group(0) @binding(5) var<storage, read> compact_indices: array<u32>;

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
  let slot = compact_indices[instance_idx];
  let vis_bar_idx = slot / u_lod.plotHeight;
  if (vis_bar_idx >= u_lod.count) {
    return degenerate_out();
  }
  let rec = merged_rows[slot];
  let merged_max = merged_bar_max[vis_bar_idx];
  if (!(merged_max > 0.0)) {
    return degenerate_out();
  }
  let row_idx = slot % u_lod.plotHeight;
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
  if (!(h > 0.0) || top_y > u_view.area.y + u_view.area.w || bot_y < u_view.area.y) {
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

const SPARSE_COMPUTE_WGSL = `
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
  strideFactor: u32,
  rawHeight: u32,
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
@group(0) @binding(4) var<storage, read_write> sparse_rows: array<MergedRowRecord>;
@group(0) @binding(5) var<storage, read_write> merged_bar_max: array<f32>;

@compute @workgroup_size(64)
fn cs_sparse(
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
  let base_slot = vis_bar_idx * u_lod.plotHeight;
  let factor = max(u_lod.strideFactor, 1u);

  for (var i: u32 = bar.cellOffset; i < end; i = i + 1u) {
    let cell = cells[i];
    let y_top_f = u_view.area.y + (u_view.priceTopRel - (cell.priceBinRel + u_view.priceStep)) / u_view.pricePerPx;
    let row_idx = i32(floor(y_top_f)) - u_lod.startCoord;
    if (row_idx >= 0 && row_idx < i32(u_lod.rawHeight)) {
      let bucket = u32(row_idx) / factor;
      if (bucket < u_lod.plotHeight) {
        let slot = base_slot + bucket;
        var rec = sparse_rows[slot];
        if (rec.frameGen != u_lod.frameGen) {
          rec.buyVol = 0.0;
          rec.sellVol = 0.0;
          rec.frameGen = u_lod.frameGen;
          rec.rowH = f32(factor);
        }
        rec.buyVol = rec.buyVol + cell.buyVol;
        rec.sellVol = rec.sellVol + cell.sellVol;
        sparse_rows[slot] = rec;
      }
    }
  }

  var max_v: f32 = 0.0;
  for (var b: u32 = 0u; b < u_lod.plotHeight; b = b + 1u) {
    let rec = sparse_rows[base_slot + b];
    if (rec.frameGen == u_lod.frameGen) {
      max_v = max(max_v, max(rec.buyVol, rec.sellVol));
    }
  }
  merged_bar_max[vis_bar_idx] = max_v;
}
`;

const SPARSE_RENDER_WGSL = `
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
  strideFactor: u32,
  rawHeight: u32,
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
@group(0) @binding(3) var<storage, read> sparse_rows: array<MergedRowRecord>;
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
  let vis_bar_idx = instance_idx / u_lod.plotHeight;
  if (vis_bar_idx >= u_lod.count) {
    return degenerate_out();
  }
  let rec = sparse_rows[instance_idx];
  if (rec.frameGen != u_lod.frameGen) {
    return degenerate_out();
  }
  let merged_max = merged_bar_max[vis_bar_idx];
  if (!(merged_max > 0.0)) {
    return degenerate_out();
  }
  let bucket_idx = instance_idx % u_lod.plotHeight;
  let bar_idx = u_view.visibleFrom + vis_bar_idx;
  let bar = bars[bar_idx];

  let y_top_raw = f32(u_lod.startCoord + i32(bucket_idx * max(u_lod.strideFactor, 1u)));
  let y_high = u_view.area.y + (u_view.priceTopRel - bar.highRel) / u_view.pricePerPx;
  let y_low = u_view.area.y + (u_view.priceTopRel - bar.lowRel) / u_view.pricePerPx;
  let bar_top = min(y_high, y_low);
  let bar_bottom = max(max(y_high, y_low), bar_top + 1.0);
  let top_y = max(y_top_raw, bar_top);
  let bot_y = min(y_top_raw + rec.rowH, bar_bottom);
  let h = bot_y - top_y;
  if (!(h > 0.0) || top_y > u_view.area.y + u_view.area.w || bot_y < u_view.area.y) {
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

const FALLBACK_QUAD_WGSL = `
struct Res { size: vec2<f32>, _pad: vec2<f32> };
@group(0) @binding(0) var<uniform> u_res: Res;

struct QuadIn {
  @location(0) rect: vec4<f32>,
  @location(1) color: vec4<f32>,
};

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

@vertex
fn vs_main(@builtin(vertex_index) v: u32, in: QuadIn) -> VertexOutput {
  let pos = in.rect.xy + UNIT_QUAD[v] * in.rect.zw;
  let clip = (pos / u_res.size) * 2.0 - 1.0;
  var out: VertexOutput;
  out.position = vec4<f32>(clip.x, -clip.y, 0.0, 1.0);
  out.color = in.color;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  return in.color;
}
`;

const ALPHA_BLEND = {
  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

let fixtureCache = null;

async function loadFixtureRows() {
  if (!fixtureCache) {
    const response = await fetch("/tests/fixtures/binance-btcusdt-2026-11-10-1m.json");
    if (!response.ok) throw Error("Failed to fetch Binance fixture: " + response.status);
    fixtureCache = await response.json();
  }
  return fixtureCache.rows;
}

/**
 * Builds FootprintSeries using real Binance 2026-11-10 BTCUSDT 1m buy/sell volumes
 * and trade counts. Neutral deterministic price coordinates distribute each minute's
 * real buy/sell totals across ~60-120 bins so rowHeight < 2 px triggers merged-cells.
 */
async function buildSeries(barCount) {
  const rows = await loadFixtureRows();
  const series = new FootprintSeries({ intervalMs: INTERVAL_MS, priceStep: PRICE_STEP });
  const bars = [];
  let cursor = BASE_PRICE;
  const maxSpan = 220;
  for (let i = 0; i < barCount; i++) {
    const r = rows[i % rows.length];
    const startTime = Number(r[0]) + Math.floor(i / rows.length) * rows.length * INTERVAL_MS;
    const totalBuy = Math.max(0.001, Number(r[3]));
    const totalSell = Math.max(0.001, Number(r[4]));
    const tradeCount = Math.max(1, Number(r[5] || r[2] || 100));
    const imbalance = (totalBuy - totalSell) / (totalBuy + totalSell);
    const stepDelta = Math.round(imbalance * 6) * PRICE_STEP;
    const open = cursor;
    let close = open + stepDelta;
    if (close < BASE_PRICE - maxSpan * PRICE_STEP) close = BASE_PRICE - (maxSpan - 12) * PRICE_STEP;
    if (close > BASE_PRICE + maxSpan * PRICE_STEP) close = BASE_PRICE + (maxSpan - 12) * PRICE_STEP;
    cursor = close;
    const binCount = 60 + ((i * 7 + tradeCount) % 41);
    const halfBins = Math.floor(binCount / 2);
    const mid = Math.round(((open + close) * 0.5) / PRICE_STEP) * PRICE_STEP;
    const low = Math.min(open, close, mid - halfBins * PRICE_STEP);
    const high = Math.max(open, close, mid + (binCount - halfBins - 1) * PRICE_STEP);

    const cells = new Map();
    let buySum = 0;
    let sellSum = 0;
    const weights = new Float64Array(binCount);
    let wSum = 0;
    for (let k = 0; k < binCount; k++) {
      const dist = Math.abs(k - halfBins) / halfBins;
      const w = 1.0 - 0.65 * dist + 0.15 * Math.sin(i * 0.31 + k * 0.7);
      weights[k] = Math.max(0.05, w);
      wSum += weights[k];
    }
    for (let k = 0; k < binCount; k++) {
      const priceBin = mid + (k - halfBins) * PRICE_STEP;
      const ratio = weights[k] / wSum;
      const bBias = 0.75 + 0.5 * ((k + i) % 3 === 0 ? 1 : 0.4);
      const buyVol = totalBuy * ratio * bBias;
      const sellVol = totalSell * ratio * (2.0 - bBias);
      cells.set(priceBin, { priceBin, buyVol, sellVol });
      buySum += buyVol;
      sellSum += sellVol;
    }

    bars.push({
      startTime,
      open,
      high,
      low,
      close,
      volume: buySum + sellSum,
      delta: buySum - sellSum,
      count: tradeCount,
      cells,
      cellRevision: 1,
    });
  }
  series.loadBars(bars);
  return series;
}

function makeView(visibleBars, viewportWidth, viewportHeight, offsetX) {
  const colWidth = viewportWidth / visibleBars;
  const priceTop = BASE_PRICE + (viewportHeight * PRICE_PER_PX) * 0.5;
  return {
    area: { left: 0, top: 0, width: viewportWidth, height: viewportHeight },
    offsetX,
    colWidth,
    priceTop,
    pricePerPx: PRICE_PER_PX,
    candleWidth: 0,
  };
}

function stepPhase(phase, series, i, colWidth, visibleBars) {
  if (phase === "tail") {
    const last = series.at(series.length - 1);
    if (last) {
      series.addTrade({
        id: "fw-tail-" + i,
        time: last.startTime + 1000 + (i % 50_000),
        price: last.close + ((i % 7) - 3) * PRICE_STEP,
        qty: 0.25 + (i % 5) * 0.1,
        isBuy: i % 2 === 0,
      });
    }
  }
  const maxPan = Math.max(0, (series.length - visibleBars - 4) * colWidth);
  const offsetX = phase === "pan" ? -Math.min(maxPan, (i % 30) * colWidth * 0.5) : 0;
  return offsetX;
}

function packSeriesBuffers(series, needOrigin = null) {
  const barCount = series.length;
  const firstBar = series.at(0);
  const origin = needOrigin ?? firstBar?.open ?? BASE_PRICE;
  let totalCells = 0;
  for (let i = 0; i < barCount; i++) totalCells += series.at(i)?.cells.size ?? 0;

  const barRaw = new ArrayBuffer(Math.max(1, barCount) * BAR_RECORD_BYTES);
  const barF32 = new Float32Array(barRaw);
  const barU32 = new Uint32Array(barRaw);
  const cellRaw = new ArrayBuffer(Math.max(1, totalCells) * CELL_RECORD_BYTES);
  const cellF32 = new Float32Array(cellRaw);
  const cellU32 = new Uint32Array(cellRaw);

  let cellCursor = 0;
  for (let i = 0; i < barCount; i++) {
    const bar = series.at(i);
    const bOff = i * 8;
    const cellOffset = cellCursor;
    const sorted = Array.from(bar.cells.values()).sort((a, b) => a.priceBin - b.priceBin);
    let maxVol = 0;
    let pocBin = bar.close;
    for (let k = 0; k < sorted.length; k++) {
      const c = sorted[k];
      const vol = c.buyVol + c.sellVol;
      if (vol > maxVol) { maxVol = vol; pocBin = c.priceBin; }
      const cOff = cellCursor * 4;
      cellU32[cOff] = i;
      cellF32[cOff + 1] = c.priceBin - origin;
      cellF32[cOff + 2] = c.buyVol;
      cellF32[cOff + 3] = c.sellVol;
      cellCursor++;
    }
    barF32[bOff] = bar.open - origin;
    barF32[bOff + 1] = bar.high - origin;
    barF32[bOff + 2] = bar.low - origin;
    barF32[bOff + 3] = bar.close - origin;
    barF32[bOff + 4] = maxVol;
    barF32[bOff + 5] = pocBin - origin;
    barU32[bOff + 6] = cellOffset;
    barU32[bOff + 7] = sorted.length;
  }
  return { origin, barCount, totalCells, barRaw, cellRaw };
}

/**
 * Matches FootprintRenderer.drawMergedCells pixelBucketCache semantics (exactHit /
 * scaleShiftHit, keyed by bar reference + cellRevision + step + yHigh/yLow/pricePerPx)
 * so WebGL2 and WebGPU fallback rows pay the same per-bar merge cost as the engine.
 */
function createMergedQuadCache() {
  const cache = new WeakMap();
  let rowMerges = 0;

  return {
    resetMerges() { rowMerges = 0; },
    getMerges: () => rowMerges,
    build(series, view, emit, countMerges) {
      const { area, offsetX, colWidth, priceTop, pricePerPx, candleWidth } = view;
      const visibleFrom = Math.max(0, Math.floor(-offsetX / colWidth));
      const visibleTo = Math.min(series.length, Math.ceil((area.width - offsetX) / colWidth) + 1);
      const fpW = colWidth - candleWidth;
      const halfW = fpW * 0.5;
      const step = series.config.priceStep;
      const yOfPrice = price => area.top + (priceTop - price) / pricePerPx;
      const areaTop = area.top;
      const areaBottom = areaTop + area.height;
      let quadCount = 0;

      for (let i = visibleFrom; i < visibleTo; i++) {
        const bar = series.at(i);
        if (!bar || bar.cells.size === 0) continue;
        const yHigh = yOfPrice(bar.high);
        const yLow = yOfPrice(bar.low);
        const revision = bar.cellRevision ?? 0;
        const cached = cache.get(bar);
        let buckets;
        let mergedMax;
        let yShift = 0;

        const exactHit = cached !== undefined
          && cached.cellRevision === revision
          && cached.step === step
          && Math.abs(cached.yHigh - yHigh) < 1e-4
          && Math.abs(cached.yLow - yLow) < 1e-4;
        const scaleShiftHit = !exactHit
          && cached !== undefined
          && cached.cellRevision === revision
          && cached.step === step
          && Number.isFinite(pricePerPx)
          && pricePerPx > 0
          && Math.abs(cached.pricePerPx - pricePerPx) <= Math.max(1e-12, pricePerPx * 1e-9);

        if (exactHit || scaleShiftHit) {
          buckets = cached.buckets;
          mergedMax = cached.mergedMax;
          if (scaleShiftHit) yShift = yHigh - cached.yHigh;
        } else {
          if (countMerges) rowMerges++;
          const targetBuckets = cached ? cached.buckets : [];
          buildPixelCellBuckets(bar.cells.values(), step, yOfPrice, targetBuckets);
          buckets = targetBuckets;
          mergedMax = 0;
          for (let k = 0; k < buckets.length; k++) {
            const b = buckets[k];
            if (b.buyVol > mergedMax) mergedMax = b.buyVol;
            if (b.sellVol > mergedMax) mergedMax = b.sellVol;
          }
          if (cached) {
            cached.cellRevision = revision;
            cached.step = step;
            cached.yHigh = yHigh;
            cached.yLow = yLow;
            cached.pricePerPx = pricePerPx;
            cached.buckets = buckets;
            cached.mergedMax = mergedMax;
          } else {
            cache.set(bar, {
              cellRevision: revision,
              step,
              yHigh,
              yLow,
              pricePerPx,
              buckets,
              mergedMax,
            });
          }
        }

        if (!(mergedMax > 0)) continue;
        const barTop = Math.min(yHigh, yLow);
        const barBottom = Math.max(Math.max(yHigh, yLow), barTop + 1);
        const fpLeft = area.left + offsetX + i * colWidth + candleWidth;
        for (let k = 0; k < buckets.length; k++) {
          const bucket = buckets[k];
          const topY = Math.max(bucket.yTop + yShift, barTop);
          const botY = Math.min(bucket.yTop + yShift + bucket.height, barBottom);
          const h = botY - topY;
          if (!(h > 0) || topY > areaBottom || botY < areaTop) continue;
          emit(fpLeft, topY, halfW, h, 0.85, 0.25, 0.3, 0.12 + 0.7 * (bucket.sellVol / mergedMax));
          emit(fpLeft + halfW, topY, halfW, h, 0.13, 0.62, 0.45, 0.12 + 0.7 * (bucket.buyVol / mergedMax));
          quadCount += 2;
        }
      }
      return quadCount;
    },
  };
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function makeWebGpuTimer(device, samples) {
  if (!device.features.has("timestamp-query")) return null;
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const free = Array.from({ length: 8 }, () => device.createBuffer({
    size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  }));
  const pending = new Set();
  let dropped = 0;
  return {
    acquire() { return free.pop() ?? null; },
    querySet,
    encodeResolve(encoder, dst) {
      encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, dst, 0, 16);
    },
    readBack(dst) {
      const p = dst.mapAsync(GPUMapMode.READ).then(() => {
        const [a, b] = new BigUint64Array(dst.getMappedRange());
        if (b >= a && a > 0n) samples.push(Number(b - a) / 1e6);
        else dropped++;
        dst.unmap();
        free.push(dst);
      }, () => { dropped++; }).finally(() => pending.delete(p));
      pending.add(p);
    },
    async finish() {
      await Promise.all(pending);
      return dropped;
    },
    dispose() {
      querySet.destroy();
      resolve.destroy();
      for (const b of free) b.destroy();
    },
  };
}

function createGpuMemoryTracker(device) {
  let liveBytes = 0;
  let peakBytes = 0;
  const orig = device.createBuffer.bind(device);
  device.createBuffer = desc => {
    const buf = orig(desc);
    const size = desc.size ?? 0;
    liveBytes += size;
    if (liveBytes > peakBytes) peakBytes = liveBytes;
    const origDestroy = buf.destroy.bind(buf);
    let destroyed = false;
    buf.destroy = () => {
      if (!destroyed) {
        destroyed = true;
        liveBytes -= size;
      }
      origDestroy();
    };
    return buf;
  };
  return {
    live: () => liveBytes,
    peak: () => peakBytes,
  };
}

function createFallbackQuadRenderer(device, format) {
  const shader = device.createShaderModule({ code: FALLBACK_QUAD_WGSL });
  const pipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: {
      module: shader,
      entryPoint: "vs_main",
      buffers: [{
        arrayStride: 32,
        stepMode: "instance",
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x4" },
          { shaderLocation: 1, offset: 16, format: "float32x4" },
        ],
      }],
    },
    fragment: { module: shader, entryPoint: "fs_main", targets: [{ format, blend: ALPHA_BLEND }] },
    primitive: { topology: "triangle-list" },
  });
  const resBuffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: resBuffer } }],
  });
  let instanceCap = 8192;
  let instanceBuffer = device.createBuffer({ size: instanceCap * 32, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  let staging = new Float32Array(instanceCap * 8);

  return {
    render(encoder, viewTarget, width, height, series, view, timestampSlot, querySet, mergedCache, countMerges) {
      let count = 0;
      mergedCache.build(series, view, (x, y, w, h, r, g, b, a) => {
        if (count >= instanceCap) {
          instanceCap *= 2;
          const next = new Float32Array(instanceCap * 8);
          next.set(staging);
          staging = next;
          instanceBuffer.destroy();
          instanceBuffer = device.createBuffer({ size: instanceCap * 32, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        }
        const off = count * 8;
        staging[off] = x;
        staging[off + 1] = y;
        staging[off + 2] = w;
        staging[off + 3] = h;
        staging[off + 4] = r;
        staging[off + 5] = g;
        staging[off + 6] = b;
        staging[off + 7] = a;
        count++;
      }, countMerges);
      device.queue.writeBuffer(resBuffer, 0, new Float32Array([width, height, 0, 0]));
      if (count > 0) {
        device.queue.writeBuffer(instanceBuffer, 0, staging.buffer, 0, count * 32);
      }
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: viewTarget, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        ...(timestampSlot ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {}),
      });
      if (count > 0) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.setVertexBuffer(0, instanceBuffer);
        pass.draw(6, count, 0, 0);
      }
      pass.end();
    },
    dispose() {
      resBuffer.destroy();
      instanceBuffer.destroy();
    },
  };
}

function createVariantPipeline(device, format, variant, series, visibleBars, viewportHeight) {
  const isIndirect = variant === "indirect";
  const factor = variant === "sparse-4x" ? 4 : variant === "sparse-16x" ? 16 : 1;
  const bucketRows = isIndirect ? viewportHeight : Math.ceil(viewportHeight / factor);
  const packed = packSeriesBuffers(series);

  const viewUniform = device.createBuffer({ size: VIEW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const lodUniform = device.createBuffer({ size: LOD_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const barBuffer = device.createBuffer({ size: Math.max(16, packed.barRaw.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const cellBuffer = device.createBuffer({
    size: Math.max(16, packed.cellRaw.byteLength + 4096 * CELL_RECORD_BYTES),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(barBuffer, 0, packed.barRaw);
  device.queue.writeBuffer(cellBuffer, 0, packed.cellRaw);

  const rowSlots = visibleBars * bucketRows;
  const rowBuffer = device.createBuffer({ size: Math.max(16, rowSlots * MERGED_ROW_RECORD_BYTES), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const barMaxBuffer = device.createBuffer({ size: Math.max(16, visibleBars * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

  const compactBuffer = isIndirect
    ? device.createBuffer({ size: Math.max(16, rowSlots * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    : null;
  const indirectBuffer = isIndirect
    ? device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST })
    : null;

  const computeModule = device.createShaderModule({ code: isIndirect ? COMPUTE_MERGED_CELLS_WGSL : SPARSE_COMPUTE_WGSL });
  const computePipeline = device.createComputePipeline({
    layout: "auto",
    compute: { module: computeModule, entryPoint: isIndirect ? "cs_main" : "cs_sparse" },
  });
  const computeBg = device.createBindGroup({
    layout: computePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: viewUniform } },
      { binding: 1, resource: { buffer: lodUniform } },
      { binding: 2, resource: { buffer: barBuffer } },
      { binding: 3, resource: { buffer: cellBuffer } },
      { binding: 4, resource: { buffer: rowBuffer } },
      { binding: 5, resource: { buffer: barMaxBuffer } },
    ],
  });

  let compactPipeline = null;
  let compactBg = null;
  if (isIndirect) {
    const compactModule = device.createShaderModule({ code: COMPACT_WGSL });
    compactPipeline = device.createComputePipeline({
      layout: "auto",
      compute: { module: compactModule, entryPoint: "cs_compact" },
    });
    compactBg = device.createBindGroup({
      layout: compactPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: lodUniform } },
        { binding: 1, resource: { buffer: rowBuffer } },
        { binding: 2, resource: { buffer: barMaxBuffer } },
        { binding: 3, resource: { buffer: compactBuffer } },
        { binding: 4, resource: { buffer: indirectBuffer } },
      ],
    });
  }

  const renderModule = device.createShaderModule({ code: isIndirect ? INDIRECT_RENDER_WGSL : SPARSE_RENDER_WGSL });
  const renderPipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: renderModule, entryPoint: "vs_main" },
    fragment: { module: renderModule, entryPoint: "fs_main", targets: [{ format, blend: ALPHA_BLEND }] },
    primitive: { topology: "triangle-list" },
  });
  const renderEntries = [
    { binding: 0, resource: { buffer: viewUniform } },
    { binding: 1, resource: { buffer: lodUniform } },
    { binding: 2, resource: { buffer: barBuffer } },
    { binding: 3, resource: { buffer: rowBuffer } },
    { binding: 4, resource: { buffer: barMaxBuffer } },
  ];
  if (isIndirect) renderEntries.push({ binding: 5, resource: { buffer: compactBuffer } });
  const renderBg = device.createBindGroup({
    layout: renderPipeline.getBindGroupLayout(0),
    entries: renderEntries,
  });

  const viewRaw = new ArrayBuffer(VIEW_UNIFORM_BYTES);
  const viewF32 = new Float32Array(viewRaw);
  const viewU32 = new Uint32Array(viewRaw);
  const lodRaw = new ArrayBuffer(LOD_UNIFORM_BYTES);
  const lodU32 = new Uint32Array(lodRaw);
  const lodI32 = new Int32Array(lodRaw);
  const indirectReset = new Uint32Array([12, 0, 0, 0]);
  let frameGen = 1;
  let lastRevision = series.revision;
  let origin = packed.origin;

  function grid2d(count) {
    const groups = Math.ceil(count / 64);
    if (groups <= 65535) return [groups, 1];
    const y = Math.ceil(groups / 65535);
    return [Math.ceil(groups / y), y];
  }

  return {
    render(encoder, viewTarget, view, width, height, timestampSlot, querySet) {
      if (series.revision !== lastRevision) {
        const repacked = packSeriesBuffers(series, origin);
        if (repacked.barRaw.byteLength <= barBuffer.size) {
          device.queue.writeBuffer(barBuffer, 0, repacked.barRaw);
        }
        if (repacked.cellRaw.byteLength <= cellBuffer.size) {
          device.queue.writeBuffer(cellBuffer, 0, repacked.cellRaw);
        }
        lastRevision = series.revision;
      }

      const visibleFrom = Math.max(0, Math.floor(-view.offsetX / view.colWidth));
      const visibleTo = Math.min(series.length, Math.ceil((view.area.width - view.offsetX) / view.colWidth) + 1);
      const count = Math.min(visibleBars, Math.max(0, visibleTo - visibleFrom));

      viewF32[0] = width;
      viewF32[1] = height;
      viewU32[2] = visibleFrom;
      viewU32[3] = 1; // drawHeat
      viewF32[4] = view.area.left;
      viewF32[5] = view.area.top;
      viewF32[6] = view.area.width;
      viewF32[7] = view.area.height;
      viewF32[8] = view.offsetX;
      viewF32[9] = view.colWidth;
      viewF32[10] = view.priceTop - origin;
      viewF32[11] = view.pricePerPx;
      viewF32[12] = view.candleWidth;
      viewF32[13] = PRICE_STEP;
      viewU32[14] = 0;
      viewU32[15] = 0;

      frameGen = ((frameGen + 1) >>> 0) || 1;
      lodU32[0] = count;
      lodI32[1] = Math.floor(view.area.top);
      lodU32[2] = bucketRows;
      lodU32[3] = frameGen;
      lodU32[4] = visibleFrom + count;
      lodU32[5] = factor;
      lodU32[6] = viewportHeight;
      lodU32[7] = 0;

      device.queue.writeBuffer(viewUniform, 0, viewRaw);
      device.queue.writeBuffer(lodUniform, 0, lodRaw);
      if (isIndirect) {
        device.queue.writeBuffer(indirectBuffer, 0, indirectReset);
      }

      const cPass = encoder.beginComputePass({
        ...(timestampSlot ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0 } } : {}),
      });
      cPass.setPipeline(computePipeline);
      cPass.setBindGroup(0, computeBg);
      const [cx, cy] = grid2d(count);
      if (cx > 0) cPass.dispatchWorkgroups(cx, cy);
      if (isIndirect) {
        cPass.setPipeline(compactPipeline);
        cPass.setBindGroup(0, compactBg);
        const [sx, sy] = grid2d(count * bucketRows);
        if (sx > 0) cPass.dispatchWorkgroups(sx, sy);
      }
      cPass.end();

      const rPass = encoder.beginRenderPass({
        colorAttachments: [{ view: viewTarget, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        ...(timestampSlot ? { timestampWrites: { querySet, endOfPassWriteIndex: 1 } } : {}),
      });
      rPass.setPipeline(renderPipeline);
      rPass.setBindGroup(0, renderBg);
      if (isIndirect) {
        rPass.drawIndirect(indirectBuffer, 0);
      } else {
        rPass.draw(12, count * bucketRows, 0, 0);
      }
      rPass.end();
    },
    dispose() {
      viewUniform.destroy();
      lodUniform.destroy();
      barBuffer.destroy();
      cellBuffer.destroy();
      rowBuffer.destroy();
      barMaxBuffer.destroy();
      compactBuffer?.destroy();
      indirectBuffer?.destroy();
    },
  };
}

async function readWebGpuPixelsBase64(device, target, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const dst = device.createBuffer({ size: height * bytesPerRow, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture: target }, { buffer: dst, bytesPerRow }, [width, height]);
  device.queue.submit([encoder.finish()]);
  await dst.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(dst.getMappedRange());
  const tight = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    tight.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
  }
  dst.unmap();
  dst.destroy();
  return bytesToBase64(tight);
}

async function runWebGl2(row, options, series) {
  const { visibleBars, viewportWidth, viewportHeight, phase, captureParity } = row;
  const width = viewportWidth;
  const height = viewportHeight;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const gl = canvas.getContext("webgl2", { antialias: false });
  if (!gl) return { status: "unavailable", reason: "webgl2" };

  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
  const batch = new QuadBatch(gl, 65536);
  const mergedCache = createMergedQuadCache();
  const gpuSamples = [];
  const query = webglTimer(gl, gpuSamples);
  let trackedBytes = 0;
  let countingStarted = false;
  const origBufferData = gl.bufferData.bind(gl);
  gl.bufferData = (target, srcOrSize, usage, ...rest) => {
    const sz = typeof srcOrSize === "number" ? srcOrSize : srcOrSize?.byteLength ?? 0;
    trackedBytes = Math.max(trackedBytes, sz);
    return origBufferData(target, srcOrSize, usage, ...rest);
  };

  function drawFrame(i, timed) {
    if (timed && !countingStarted) {
      countingStarted = true;
      mergedCache.resetMerges();
    }
    const offsetX = stepPhase(phase, series, i, width / visibleBars, visibleBars);
    const view = makeView(visibleBars, width, height, offsetX);
    const cpuStart = performance.now();
    const active = timed && query.start();
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    batch.begin();
    mergedCache.build(series, view, (x, y, w, h, r, g, b, a) => {
      batch.rect(x, y, w, h, { r, g, b, a });
    }, timed);
    batch.flush(width, height);
    if (active) query.end();
    const cpuMs = performance.now() - cpuStart;
    return { cpuMs };
  }

  try {
    const report = await measure(options, drawFrame, gpuSamples);
    const timing = await query.drain();
    let rgbaBase64;
    if (captureParity) {
      drawFrame(0, false);
      const raw = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      // Flip WebGL bottom-up rows to top-down to match WebGPU readback.
      const flipped = new Uint8Array(width * height * 4);
      const rowBytes = width * 4;
      for (let y = 0; y < height; y++) {
        flipped.set(raw.subarray((height - 1 - y) * rowBytes, (height - y) * rowBytes), y * rowBytes);
      }
      rgbaBase64 = bytesToBase64(flipped);
    }
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw Error("WebGL2 context or draw error");
    return {
      status: "measured",
      adapter,
      device: classify(adapter),
      renderPath: "webgl2-quad-batch",
      rowMerges: mergedCache.getMerges(),
      memoryBytes: trackedBytes,
      jsHeapBytes: performance.memory?.usedJSHeapSize ?? null,
      ...timing,
      metrics: report(),
      ...(rgbaBase64 ? { rgbaBase64 } : {}),
    };
  } finally {
    batch.dispose();
  }
}

async function runWebGpu(row, options, series) {
  const { visibleBars, viewportWidth, viewportHeight, phase, capMb = 4, variant = "today", captureParity } = row;
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { status: "unavailable", reason: "webgpu" };
  const info = adapter.info ?? {};
  const name = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
  const maxBufferSize = Math.min(adapter.limits?.maxBufferSize ?? 256 * 1024 * 1024, 256 * 1024 * 1024);
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
    requiredLimits: { maxBufferSize },
  });
  const errors = [];
  device.onuncapturederror = event => errors.push(event.error.message);
  device.pushErrorScope("validation");

  const mem = createGpuMemoryTracker(device);
  const mergedCache = createMergedQuadCache();
  let countingStarted = false;
  const format = "rgba8unorm";
  const width = viewportWidth;
  const height = viewportHeight;
  const target = device.createTexture({
    size: [width, height],
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const viewTarget = target.createView();
  const gpuSamples = [];
  const gpuClock = makeWebGpuTimer(device, gpuSamples);

  const isToday = variant === "today";
  let productionPipeline = null;
  let fallbackRenderer = null;
  let variantPipeline = null;
  let activeRenderPath = "webgpu-merged-cells";

  if (isToday) {
    const query = capMb === 4 ? "" : "?cap=" + capMb;
    const modPath = "/src/core/gpu/webgpu/webgpuNativeScenePipeline.ts" + query;
    const { WebGpuNativeScenePipeline } = await import(/* @vite-ignore */ modPath);
    productionPipeline = new WebGpuNativeScenePipeline(device, format, {
      supportsTimestampQuery: false,
      maxBufferSize,
    });
    fallbackRenderer = createFallbackQuadRenderer(device, format);
  } else {
    variantPipeline = createVariantPipeline(device, format, variant, series, visibleBars, height);
    activeRenderPath = variant === "indirect" ? "webgpu-compute-indirect" : "webgpu-" + variant;
  }

  function drawFrame(i, timed) {
    if (timed && !countingStarted) {
      countingStarted = true;
      mergedCache.resetMerges();
    }
    const offsetX = stepPhase(phase, series, i, width / visibleBars, visibleBars);
    const view = makeView(visibleBars, width, height, offsetX);
    const cpuStart = performance.now();
    const encoder = device.createCommandEncoder();
    const slot = timed ? gpuClock?.acquire() : null;

    if (isToday) {
      const scene = {
        series,
        view,
        candleStyle: "none",
        lodMode: "merged-cells",
        drawGrid: false,
        drawCandles: false,
        drawFootprint: true,
        drawHeat: true,
        drawPoc: false,
      };
      const prepared = productionPipeline.prepareFrame(scene, width, height);
      if (prepared.ok) {
        activeRenderPath = "webgpu-merged-cells";
        const ranCompute = productionPipeline.needsComputeDispatch();
        if (ranCompute) {
          const origCompute = encoder.beginComputePass.bind(encoder);
          encoder.beginComputePass = desc => origCompute({
            ...desc,
            ...(slot ? { timestampWrites: { querySet: gpuClock.querySet, beginningOfPassWriteIndex: 0 } } : {}),
          });
          productionPipeline.recordComputePass(encoder, null);
          encoder.beginComputePass = origCompute;
        }
        const pass = encoder.beginRenderPass({
          colorAttachments: [{ view: viewTarget, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
          ...(slot ? {
            timestampWrites: ranCompute
              ? { querySet: gpuClock.querySet, endOfPassWriteIndex: 1 }
              : { querySet: gpuClock.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
          } : {}),
        });
        productionPipeline.recordRenderPasses(pass, scene, prepared);
        pass.end();
      } else {
        activeRenderPath = "webgpu-immediate-fallback";
        fallbackRenderer.render(encoder, viewTarget, width, height, series, view, slot, gpuClock?.querySet, mergedCache, timed);
      }
    } else {
      variantPipeline.render(encoder, viewTarget, view, width, height, slot, gpuClock?.querySet);
    }

    if (slot) {
      gpuClock.encodeResolve(encoder, slot);
      device.queue.submit([encoder.finish()]);
      gpuClock.readBack(slot);
    } else {
      device.queue.submit([encoder.finish()]);
    }
    const cpuMs = performance.now() - cpuStart;
    return { cpuMs };
  }

  try {
    const report = await measure(options, drawFrame, gpuSamples);
    const dropped = gpuClock ? await gpuClock.finish() : 0;
    let rgbaBase64;
    if (captureParity) {
      drawFrame(0, false);
      rgbaBase64 = await readWebGpuPixelsBase64(device, target, width, height);
    }
    const validation = await device.popErrorScope();
    if (validation || errors.length) throw Error(validation?.message ?? errors[0]);
    return {
      status: "measured",
      adapter: name,
      device: classify(name, info.isFallbackAdapter ?? adapter.isFallbackAdapter),
      renderPath: activeRenderPath,
      rowMerges: mergedCache.getMerges(),
      memoryBytes: mem.peak(),
      jsHeapBytes: performance.memory?.usedJSHeapSize ?? null,
      timerAvailable: Boolean(gpuClock),
      dropped,
      metrics: report(),
      ...(rgbaBase64 ? { rgbaBase64 } : {}),
    };
  } finally {
    productionPipeline?.dispose();
    fallbackRenderer?.dispose();
    variantPipeline?.dispose();
    gpuClock?.dispose();
    target.destroy();
    device.destroy();
  }
}

export async function run(row, options) {
  const barCount = Math.max(TOTAL_BARS, row.visibleBars + 64);
  const series = await buildSeries(barCount);
  if (row.renderer === "webgl2") {
    return runWebGl2(row, options, series);
  }
  return runWebGpu(row, options, series);
}
