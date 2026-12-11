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
uniform sampler2D u_density;  // R32F: per-cell value in the active unit
uniform sampler2D u_validity; // R8: present-cell mask (absent buckets discard)
uniform float u_floor;
uniform float u_logSpan; // log10(max(ceiling, 2 * floor) / floor) when u_floor > 0; ceiling when u_floor <= 0
uniform float u_opacity;
uniform sampler2D u_paletteLut; // RGBA32F 1001x1 per q = round(k * 1000): packed rgb, alpha at scale 1, alpha at live scale, base alpha
in float v_row;
flat in vec3 v_run;
out vec4 fragColor;
void main() {
  // A run is a vertical stack of equal-height cells with consecutive grid
  // indices; the fragment's row inside the run selects its own cell, so it
  // paints exactly the pixels that cell's own quad would.
  int runCount = int(abs(v_run.y));
  int runRow = clamp(int(floor(v_row)), 0, runCount - 1);
  int cellIndex = int(v_run.x) + (v_run.y > 0.0 ? runRow : runCount - 1 - runRow);
  int gridWidth = textureSize(u_density, 0).x;
  ivec2 texel = ivec2(cellIndex % gridWidth, cellIndex / gridWidth);
  if (texelFetch(u_validity, texel, 0).r < 0.5) discard;
  float value = texelFetch(u_density, texel, 0).r;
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