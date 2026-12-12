// GLSL sources for the private, default-off GPU orderbook heatmap density
// prototype. The fragment stage reproduces the CPU canvas cell color contract
// (heatmapModel.ts): log-scale intensity, rounded palette channels and the
// 3-decimal alpha quantization, so GPU density matches the annotation oracle.
// The palette is data: a 1001x1 RGBA32F lookup texture (heatmapPalette.ts)
// holding the CPU LUT's rounded channels and base alpha, read with texelFetch
// at q = round(k * 1000), the same index the CPU LUT uses. A palette change
// re-uploads that texture and never recompiles this program.
// No extension, no dependency and no public API surface; see heatmapGpuRenderer.ts.

export const HEATMAP_GPU_VERT_SRC = `#version 300 es
in vec4 a_rect; // per run (repeated on its 6 vertices): x, y, w, h in CSS pixels (top-left origin)
in vec3 a_run;  // per run: first cell index, signed cell count (+ indices grow downward, - upward), alpha scale
uniform vec2 u_resolution; // canvas size in CSS pixels
uniform float u_panScaleX;
uniform float u_panOffsetX;
uniform vec2 u_panY;       // y' = y * u_panY.x + u_panY.y, h' = h * u_panY.x (motion reuse of a prepared window)
out float v_row;           // 0..count across the run, top to bottom
flat out vec3 v_run;
const vec2 QUAD_CORNERS[6] = vec2[6](
  vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
  vec2(0.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
); // two triangles, same order as the former instanced unit quad
void main() {
  vec2 unit = QUAD_CORNERS[gl_VertexID % 6];
  float scaleX = u_panScaleX > 0.0 ? u_panScaleX : 1.0;
  vec2 origin = vec2(a_rect.x * scaleX + u_panOffsetX, a_rect.y * u_panY.x + u_panY.y);
  vec2 pos = origin + unit * vec2(a_rect.z * scaleX, a_rect.w * u_panY.x);
  vec2 clip = (pos / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0); // flip Y -> top-left origin
  v_row = unit.y * abs(a_run.y);
  v_run = a_run;
}`;

export const HEATMAP_GPU_FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_density;  // R32F: per-cell value in the active unit; negative = absent bucket
uniform float u_floor;
uniform float u_logSpan; // log10(max(ceiling, 2 * floor) / floor) when u_floor > 0; ceiling when u_floor <= 0
uniform float u_opacity;
uniform sampler2D u_paletteLut; // RGBA32F 1001x1 per q = round(k * 1000): packed rgb, alpha at scale 1, alpha at live scale, base alpha
in float v_row;
flat in vec3 v_run;
out vec4 fragColor;
float readRunValue(int runRow, int runCount, int gridWidth) {
  int cellIndex = int(v_run.x) + (v_run.y > 0.0 ? runRow : runCount - 1 - runRow);
  ivec2 texel = ivec2(cellIndex % gridWidth, cellIndex / gridWidth);
  return texelFetch(u_density, texel, 0).r;
}

void main() {
  const int MAX_RUN_SAMPLES = 64;
  int runCount = int(abs(v_run.y));
  int center = clamp(int(floor(v_row)), 0, runCount - 1);
  int gridWidth = textureSize(u_density, 0).x;
  float dRow = fwidth(v_row);
  float value;
  // Keep the original center sample for full-size buckets, single cells and EXT.
  // The small tolerance absorbs interpolation error at exactly one row per pixel.
  if (runCount == 1 || dRow <= 1.00001) {
    value = readRunValue(center, runCount, gridWidth);
  } else {
    int first = clamp(int(floor(v_row - 0.5 * dRow)), 0, runCount - 1);
    int last = clamp(int(floor(v_row + 0.5 * dRow)), 0, runCount - 1);
    int count = last - first + 1;
    value = -1.0;
    for (int i = 0; i < MAX_RUN_SAMPLES; i++) {
      if (i >= count) break;
      // Above the cap, sample evenly across the footprint, including both ends.
      int row = count <= MAX_RUN_SAMPLES
        ? first + i
        : first + int(round(float(last - first) * float(i) / float(MAX_RUN_SAMPLES - 1)));
      float sampleValue = readRunValue(row, runCount, gridWidth);
      if (sampleValue < 0.0) continue;
      // A present NaN has zero intensity, just as on the center-sample path.
      value = max(value, sampleValue > 0.0 ? sampleValue : 0.0);
    }
  }
  // Present values are uploaded clamped to >= 0 (NaN stays present), so only an
  // absent bucket's sentinel is negative.
  if (value < 0.0) discard;
  // Condition order matches the CPU heatmapIntensity contract exactly:
  // a non-positive value is never intense, even when the floor is 0,
  // so a present zero stays distinct from an absent bucket.
  float k = 0.0;
  if (!(value > 0.0)) {
    k = 0.0;
  } else if (u_floor > 0.0 && u_logSpan > 0.0) {
    k = clamp(log2(value / u_floor) * 0.30102999566398120 / u_logSpan, 0.0, 1.0);
  } else if (u_logSpan > 0.0) {
    k = clamp(log2(1.0 + (value / u_logSpan) * 100.0) * 0.30102999566398120 / 2.0043213737826426, 0.0, 1.0);
  } else {
    k = clamp(log2(1.0 + value) * 0.30102999566398120 / 8.0, 0.0, 1.0);
  }
  int q = clamp(int(floor(k * 1000.0 + 0.5)), 0, 1000);
  vec4 lut = texelFetch(u_paletteLut, ivec2(q, 0), 0);
  uint rgbPacked = uint(lut.r); // an exact integer below 2^24
  vec3 rgb = vec3(float((rgbPacked >> 16u) & 255u), float((rgbPacked >> 8u) & 255u), float(rgbPacked & 255u)) / 255.0;
  // The LUT holds the CPU's final alpha for both alpha scales the renderer
  // uses, opacity included, so CPU and GPU store the same value.
  float alpha;
  if (abs(v_run.z - 1.0) < 1e-4) {
    alpha = lut.g;
  } else if (abs(v_run.z - 0.45) < 1e-4) {
    alpha = lut.b;
  } else {
    alpha = floor(clamp(lut.a * v_run.z * clamp(u_opacity, 0.0, 1.0), 0.0, 1.0) * 1000.0 + 0.5) / 1000.0;
  }
  fragColor = vec4(rgb, alpha);
}`;
// CE #542: the data-texture path for the linear price axis. One quad per
// chunk, drawn from gl_VertexID with no vertex buffer; pan and zoom change
// uniforms only. Each pixel reads the cells whose drawn rectangle (width
// max(1, colWidth), height max(1, bucket height)) contains its center and
// paints the largest value, so overlapping cells no longer depend on draw
// order (CE #532). Absent buckets hold a negative sentinel (CE #543).
// heatmapTextureChunks.ts holds the same rule in TypeScript for tests.
export const HEATMAP_GPU_TEXTURE_VERT_SRC = `#version 300 es
uniform vec2 u_resolution; // canvas size in CSS pixels
uniform vec4 u_quad;       // x0, y0, x1, y1 in CSS pixels (top-left origin)
const vec2 QUAD_CORNERS[6] = vec2[6](
  vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(1.0, 1.0),
  vec2(0.0, 0.0), vec2(1.0, 1.0), vec2(0.0, 1.0)
);
void main() {
  vec2 unit = QUAD_CORNERS[gl_VertexID % 6];
  vec2 pos = mix(u_quad.xy, u_quad.zw, unit);
  vec2 clip = (pos / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}`;

export const HEATMAP_GPU_TEXTURE_FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_values;     // R32F: level-0 rows (one per bucket), then the price-axis max pyramid
uniform sampler2D u_prevValues; // the chunk to the left, read where a pixel straddles the chunk edge
uniform sampler2D u_paletteLut; // RGBA32F 1001x1, see heatmapPalette.ts
uniform float u_dpr;
uniform float u_bufferHeight;   // device pixels
uniform float u_x0;             // CSS x of this chunk's first bar slot
uniform float u_colWidth;
uniform int u_filled;           // bars present in this chunk
uniform float u_yTopRow;        // CSS y of the top edge of this chunk's highest row
uniform int u_rowCount;
uniform float u_prevYTopRow;
uniform int u_prevRowCount;
uniform int u_prevFilled;
uniform float u_rowsPerPx;      // buckets per CSS pixel
uniform float u_floor;
uniform float u_logSpan;
uniform float u_threshold;
out vec4 fragColor;

const int CHUNK_BARS = 512;
const int MAX_BARS_PER_PIXEL = 64;

// Max over level-0 rows [first, last] of one column: at most two texels per
// pyramid level (bottom-up range query), exact for any row count.
float columnMax(sampler2D tex, int column, int rowCount, int first, int last) {
  float best = -1.0;
  int lo = max(first, 0);
  int hi = min(last, rowCount - 1) + 1;
  int offset = 0;
  int levelRows = rowCount;
  for (int level = 0; level < 32; level++) {
    if (lo >= hi) break;
    if ((lo & 1) == 1) {
      best = max(best, texelFetch(tex, ivec2(column, offset + lo), 0).r);
      lo += 1;
    }
    if ((hi & 1) == 1) {
      hi -= 1;
      best = max(best, texelFetch(tex, ivec2(column, offset + hi), 0).r);
    }
    lo >>= 1;
    hi >>= 1;
    offset += levelRows;
    levelRows = (levelRows + 1) >> 1;
  }
  return best;
}

void rowRange(float y, float yTopRow, int rowCount, out int first, out int last) {
  float t = float(rowCount) - (y - yTopRow) * u_rowsPerPx;
  first = int(ceil(t - 1.0));
  last = u_rowsPerPx <= 1.0 ? first : int(ceil(t - 1.0 + u_rowsPerPx)) - 1;
}

void main() {
  float x = gl_FragCoord.x / u_dpr;
  float y = (u_bufferHeight - gl_FragCoord.y) / u_dpr;
  int lastBar = int(floor((x - u_x0) / u_colWidth));
  int firstBar = u_colWidth >= 1.0 ? lastBar : int(floor((x - u_x0 - 1.0) / u_colWidth)) + 1;
  lastBar = min(lastBar, u_filled - 1);
  int curFirst = 0;
  int curLast = -1;
  if (u_rowCount > 0) rowRange(y, u_yTopRow, u_rowCount, curFirst, curLast);
  int prevFirst = 0;
  int prevLast = -1;
  if (u_prevRowCount > 0) rowRange(y, u_prevYTopRow, u_prevRowCount, prevFirst, prevLast);
  float best = -1.0;
  for (int n = 0; n < MAX_BARS_PER_PIXEL; n++) {
    int bar = firstBar + n;
    if (bar > lastBar) break;
    if (bar >= 0) {
      if (u_rowCount > 0) best = max(best, columnMax(u_values, bar, u_rowCount, curFirst, curLast));
    } else {
      int column = bar + CHUNK_BARS;
      if (u_prevRowCount > 0 && column >= 0 && column < u_prevFilled) {
        best = max(best, columnMax(u_prevValues, column, u_prevRowCount, prevFirst, prevLast));
      }
    }
  }
  if (best < 0.0 || (u_threshold > 0.0 && best < u_threshold)) discard;
  // Same intensity contract as HEATMAP_GPU_FRAG_SRC (CPU heatmapIntensity).
  float value = best;
  float k = 0.0;
  if (!(value > 0.0)) {
    k = 0.0;
  } else if (u_floor > 0.0 && u_logSpan > 0.0) {
    k = clamp(log2(value / u_floor) * 0.30102999566398120 / u_logSpan, 0.0, 1.0);
  } else if (u_logSpan > 0.0) {
    k = clamp(log2(1.0 + (value / u_logSpan) * 100.0) * 0.30102999566398120 / 2.0043213737826426, 0.0, 1.0);
  } else {
    k = clamp(log2(1.0 + value) * 0.30102999566398120 / 8.0, 0.0, 1.0);
  }
  int q = clamp(int(floor(k * 1000.0 + 0.5)), 0, 1000);
  vec4 lut = texelFetch(u_paletteLut, ivec2(q, 0), 0);
  uint rgbPacked = uint(lut.r);
  vec3 rgb = vec3(float((rgbPacked >> 16u) & 255u), float((rgbPacked >> 8u) & 255u), float(rgbPacked & 255u)) / 255.0;
  fragColor = vec4(rgb, lut.g); // alpha at scale 1, opacity included
}`;
