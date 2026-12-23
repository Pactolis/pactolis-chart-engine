// #649: the same heatmap drawn from candidate storage layouts. Research shaders
// only; nothing here ships. "engine" is the production scene, "chunk" the same
// layout in this file's shader, so a candidate is compared with equal overhead.
import { HeatmapGpuRenderer } from "../../src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts";
import { HEATMAP_GPU_TEXTURE_FRAG_SRC } from "../../src/features/chart/heatmap/gpu/heatmapGpuShaders.ts";
import { buildHeatmapPaletteLutTexels } from "../../src/core/orderbookHeatmap/heatmapPalette.ts";
import { heatmapTextureAtlasRows } from "../../src/features/chart/heatmap/gpu/heatmapTextureChunks.ts";
import { BARS, CEILING, FLOOR, ORIGIN, ROWS, STEP, buildCells, residentFrame, viewAt } from "./cells.mjs";
import { measure, pixelHash } from "./measure.mjs";
import { classify } from "./plan.mjs";
import { timer } from "./webgl.mjs";

const CHUNK = 512;
const FINE = 8;

const VERT = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0); }`;

// Max of rows [lo, hi) of one column through the price pyramid that starts at row 0.
const pyramid = (name, sampler) => `
float ${name}(int layer, int column, int rows, int lo, int hi) {
  float best = -1.0; int offset = 0;
  for (int level = 0; level < 16; level++) {
    if (lo >= hi) break;
    if ((lo & 1) == 1) { best = max(best, texelFetch(${sampler}, ivec3(column, offset + lo, layer), 0).r); lo++; }
    if ((hi & 1) == 1) { hi--; best = max(best, texelFetch(${sampler}, ivec3(column, offset + hi, layer), 0).r); }
    lo >>= 1; hi >>= 1; offset += rows; rows = (rows + 1) >> 1;
  }
  return best;
}`;

const EACH_BAR = `
float cellMax(int first, int last, int lo, int hi) {
  float best = -1.0;
  for (int bar = first; bar <= last; bar++) best = max(best, barMax(bar, lo, hi));
  return best;
}`;

function shader(layout) {
  let body;
  if (layout === "chunk" || layout === "half") {
    body = pyramid("columnMax", "u_values") + `
float barMax(int bar, int lo, int hi) { return columnMax(bar / ${CHUNK}, bar % ${CHUNK}, ${ROWS}, lo, hi); }` + EACH_BAR;
  } else if (layout === "xlod") {
    body = pyramid("columnMax", "u_values") + pyramid("coarseMax", "u_coarse") + `
float cellMax(int first, int last, int lo, int hi) {
  float best = -1.0;
  for (int bar = first; bar <= last;) {
    if (bar % ${FINE} == 0 && bar + ${FINE - 1} <= last) {
      best = max(best, coarseMax(bar / ${CHUNK}, bar % ${CHUNK} / ${FINE}, ${ROWS}, lo, hi)); bar += ${FINE};
    } else { best = max(best, columnMax(bar / ${CHUNK}, bar % ${CHUNK}, ${ROWS}, lo, hi)); bar++; }
  }
  return best;
}`;
  } else if (layout === "sparse") {
    body = `
uniform highp usampler2D u_offsets;
uniform sampler2D u_cells;
int offsetOf(int bar) { return int(texelFetch(u_offsets, ivec2(bar % 2048, bar / 2048), 0).r); }
vec2 cellAt(int i) { return texelFetch(u_cells, ivec2(i % 2048, i / 2048), 0).rg; }
float barMax(int bar, int lo, int hi) {
  int a = offsetOf(bar), end = offsetOf(bar + 1), b = end;
  for (int i = 0; i < 9 && a < b; i++) { int m = (a + b) >> 1; if (int(cellAt(m).r) < lo) a = m + 1; else b = m; }
  float best = -1.0;
  for (; a < end; a++) { vec2 c = cellAt(a); if (int(c.r) >= hi) break; best = max(best, c.g); }
  return best;
}` + EACH_BAR;
  } else {
    const [w, h] = layout.slice(4).split("x").map(Number);
    body = `uniform highp isampler2D u_pages;` + pyramid("columnMax", "u_values") + `
float barMax(int bar, int lo, int hi) {
  float best = -1.0;
  for (int page = lo / ${h}; page * ${h} < hi; page++) {
    int layer = texelFetch(u_pages, ivec2(bar / ${w}, page), 0).r;
    if (layer >= 0) best = max(best, columnMax(layer, bar % ${w}, ${h}, max(lo - page * ${h}, 0), min(hi - page * ${h}, ${h})));
  }
  return best;
}` + EACH_BAR;
  }
  // The colour of a value comes from the production shader, so pixels can be compared with it.
  const paint = HEATMAP_GPU_TEXTURE_FRAG_SRC.slice(HEATMAP_GPU_TEXTURE_FRAG_SRC.indexOf("  if (best < 0.0"));
  if (!paint.startsWith("  if (best")) throw Error("Unexpected heatmap shader");
  return `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp sampler2DArray;
uniform sampler2DArray u_values; uniform sampler2DArray u_coarse; uniform sampler2D u_paletteLut;
uniform float u_dpr, u_bufferHeight, u_x0, u_colWidth, u_yTopRow, u_rowsPerPx, u_floor, u_logSpan, u_threshold, u_scale;
out vec4 fragColor;
${body}
void main() {
  float x = gl_FragCoord.x / u_dpr, y = (u_bufferHeight - gl_FragCoord.y) / u_dpr;
  int last = int(floor((x - u_x0) / u_colWidth));
  int first = u_colWidth >= 1.0 ? last : int(floor((x - u_x0 - 1.0) / u_colWidth)) + 1;
  first = max(first, 0); last = min(last, ${BARS - 1});
  float t = float(${ROWS}) - (y - u_yTopRow) * u_rowsPerPx;
  int lo = int(ceil(t - 1.0));
  int hi = u_rowsPerPx <= 1.0 ? lo + 1 : int(ceil(t - 1.0 + u_rowsPerPx));
  lo = max(lo, 0); hi = min(hi, ${ROWS});
  float best = lo < hi ? cellMax(first, last, lo, hi) : -1.0;
  if (best > 0.0) best *= u_scale;
${paint}`;
}

/** Fills the pyramid above level 0 of a `width`-wide layer. */
function buildPyramid(texels, width, rows) {
  let src = 0;
  for (let n = rows; n > 1; n = (n + 1) >> 1) {
    const dst = src + n;
    for (let j = 0; j < (n + 1) >> 1; j++) {
      for (let c = 0; c < width; c++) {
        const a = texels[(src + 2 * j) * width + c];
        const b = 2 * j + 1 < n ? texels[(src + 2 * j + 1) * width + c] : -1;
        texels[(dst + j) * width + c] = Math.max(a, b);
      }
    }
    src = dst;
  }
}

function buildLayers(columns, layer, width, rows, bar) {
  const texels = new Float32Array(width * heatmapTextureAtlasRows(rows)).fill(-1);
  for (let c = 0; c < width; c++) {
    for (const [row, value] of columns[layer * width + c] ?? []) texels[row * width + c] = bar(value);
  }
  buildPyramid(texels, width, rows);
  return texels;
}

function texture(gl, unit, target) {
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(target, tex);
  for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(target, name, gl.NEAREST);
  for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(target, name, gl.CLAMP_TO_EDGE);
  return tex;
}

/** Uploads one layout; returns its GPU bytes and the number of separate areas it holds. */
function upload(gl, layout, columns, scale) {
  const array = (unit, format, width, height, layers) => {
    texture(gl, unit, gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, format, width, height, layers);
  };
  const put = (layer, width, height, texels) =>
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, width, height, 1, gl.RED, gl.FLOAT, texels);
  if (["chunk", "half", "xlod"].includes(layout)) {
    const layers = Math.ceil(BARS / CHUNK), height = heatmapTextureAtlasRows(ROWS);
    const chunks = Array.from({ length: layers }, (_, i) => buildLayers(columns, i, CHUNK, ROWS, v => v / scale));
    array(0, layout === "half" ? gl.R16F : gl.R32F, CHUNK, height, layers);
    chunks.forEach((texels, i) => put(i, CHUNK, height, texels));
    let bytes = CHUNK * height * layers * (layout === "half" ? 2 : 4);
    if (layout === "xlod") {
      const width = CHUNK / FINE;
      array(1, gl.R32F, width, height, layers);
      chunks.forEach((texels, layer) => {
        const coarse = new Float32Array(width * height).fill(-1);
        for (let i = 0; i < texels.length; i++) {
          const at = Math.floor(i / CHUNK) * width + Math.floor(i % CHUNK / FINE);
          if (texels[i] > coarse[at]) coarse[at] = texels[i];
        }
        put(layer, width, height, coarse);
      });
      bytes += width * height * layers * 4;
    }
    return { textureBytes: bytes, areas: layers };
  }
  if (layout === "sparse") {
    const offsets = new Uint32Array(2048 * Math.ceil((BARS + 1) / 2048));
    const flat = columns.flat();
    const height = Math.ceil(flat.length / 2048);
    const cells = new Float32Array(2048 * height * 2);
    columns.forEach((column, i) => { offsets[i + 1] = offsets[i] + column.length; });
    flat.forEach(([row, value], i) => { cells[i * 2] = row; cells[i * 2 + 1] = value; });
    texture(gl, 3, gl.TEXTURE_2D);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, 2048, offsets.length / 2048, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, offsets);
    texture(gl, 4, gl.TEXTURE_2D);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, 2048, height, 0, gl.RG, gl.FLOAT, cells);
    return { textureBytes: offsets.byteLength + cells.byteLength, areas: 1 };
  }
  const [w, h] = layout.slice(4).split("x").map(Number);
  const across = Math.ceil(BARS / w), down = Math.ceil(ROWS / h), height = heatmapTextureAtlasRows(h);
  const pages = new Int16Array(across * down).fill(-1), tiles = [];
  columns.forEach((column, bar) => {
    for (const [row, value] of column) {
      const page = Math.floor(row / h) * across + Math.floor(bar / w);
      if (pages[page] < 0) { pages[page] = tiles.length; tiles.push(new Float32Array(w * height).fill(-1)); }
      tiles[pages[page]][row % h * w + bar % w] = value;
    }
  });
  if (tiles.length > gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)) throw Error("Too many tiles");
  array(0, gl.R32F, w, height, tiles.length);
  tiles.forEach((texels, i) => { buildPyramid(texels, w, h); put(i, w, height, texels); });
  texture(gl, 2, gl.TEXTURE_2D);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16I, across, down, 0, gl.RED_INTEGER, gl.SHORT, pages);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  return { textureBytes: tiles.length * w * height * 4 + pages.byteLength, areas: tiles.length };
}

function link(gl, fragment) {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, fragment]]) {
    const unit = gl.createShader(type);
    gl.shaderSource(unit, source);
    gl.compileShader(unit);
    if (!gl.getShaderParameter(unit, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(unit));
    gl.attachShader(program, unit);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  return program;
}

/** A drawing function for the layout: draw(view) paints one frame. */
function prepare(gl, layout, columns, plot) {
  if (layout === "engine") {
    const renderer = new HeatmapGpuRenderer();
    const frame = residentFrame(columns, null);
    return {
      draw(view) {
        const result = renderer.renderTextureScene(gl, { ...frame, view }, plot);
        if (result !== "drawn") throw Error(renderer.getTextureSceneStats()?.lastSkipReason ?? result);
      },
      info: () => {
        const { residentBytes, residentChunks } = renderer.getTextureSceneStats();
        return { textureBytes: residentBytes, areas: residentChunks };
      },
      dispose: () => renderer.dispose(),
    };
  }
  const scale = layout === "half" ? CEILING / 1000 : 1;
  const info = upload(gl, layout, columns, scale);
  const program = link(gl, shader(layout));
  texture(gl, 5, gl.TEXTURE_2D);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1001, 1, 0, gl.RGBA, gl.FLOAT, buildHeatmapPaletteLutTexels("viridis", 0.85));
  gl.useProgram(program);
  const at = name => gl.getUniformLocation(program, name);
  Object.entries({ u_values: 0, u_coarse: 1, u_pages: 2, u_offsets: 3, u_cells: 4, u_paletteLut: 5 })
    .forEach(([name, unit]) => gl.uniform1i(at(name), unit));
  const set = (name, value) => gl.uniform1f(at(name), value);
  set("u_dpr", plot.pixelRatio);
  set("u_bufferHeight", plot.height * plot.pixelRatio);
  set("u_floor", FLOOR);
  set("u_threshold", FLOOR);
  set("u_logSpan", Math.log10(CEILING / FLOOR));
  set("u_scale", scale);
  const moving = ["u_x0", "u_colWidth", "u_yTopRow", "u_rowsPerPx"].map(at);
  return {
    draw(view) {
      gl.useProgram(program);
      gl.viewport(0, 0, plot.width * plot.pixelRatio, plot.height * plot.pixelRatio);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform1f(moving[0], view.offsetX);
      gl.uniform1f(moving[1], view.colWidth);
      gl.uniform1f(moving[2], (view.priceTop - (ORIGIN + ROWS * STEP)) / view.pricePerPx);
      gl.uniform1f(moving[3], view.pricePerPx / STEP);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    info: () => info,
    dispose() {},
  };
}

/** Time to upload every chunk of the history at once, or one chunk per frame, as f32 or f16. */
function uploads(gl, row, columns) {
  const height = heatmapTextureAtlasRows(ROWS), count = Math.ceil(BARS / CHUNK);
  const texels = buildLayers(columns, 0, CHUNK, ROWS, v => v);
  const half = row.format === "half";
  const data = half ? new Uint16Array(texels.length).fill(0x3c00) : texels;
  const pixel = new Uint8Array(4);
  let textures = [];
  return () => {
    const start = performance.now();
    for (let i = 0; i < (row.upload === "burst" ? count : 1); i++) {
      textures.push(texture(gl, 0, gl.TEXTURE_2D));
      gl.texImage2D(gl.TEXTURE_2D, 0, half ? gl.R16F : gl.R32F, CHUNK, height, 0, gl.RED, half ? gl.HALF_FLOAT : gl.FLOAT, data);
    }
    const submitMs = performance.now() - start;
    // Waits for the copy; only this experiment reads back inside the measurement.
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const uploadMs = performance.now() - start;
    if (textures.length >= count) { textures.forEach(t => gl.deleteTexture(t)); textures = []; }
    return { submitMs, uploadMs, uploadBytes: data.byteLength * (row.upload === "burst" ? count : 1) };
  };
}

export async function run(row, options) {
  const { dpr } = row, plot = { left: 0, top: 0, width: 1200, height: 700, pixelRatio: dpr };
  const canvas = document.createElement("canvas");
  canvas.width = plot.width * dpr;
  canvas.height = plot.height * dpr;
  document.body.appendChild(canvas);
  const gl = canvas.getContext("webgl2", { antialias: false });
  if (!gl) return { status: "unavailable", reason: "webgl2" };
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "";
  const identity = { adapter, device: classify(adapter) };
  const columns = buildCells(row.cells);
  if (row.upload) {
    const report = await measure(options, uploads(gl, row, columns));
    if (gl.getError() !== gl.NO_ERROR) throw Error("WebGL upload error");
    return { status: "measured", ...identity, metrics: report() };
  }
  const gpu = [], query = timer(gl, gpu), layout = prepare(gl, row.layout, columns, plot);
  try {
    const paint = i => { gl.clear(gl.COLOR_BUFFER_BIT); layout.draw(viewAt(row, i, plot.width, plot.height)); };
    paint(0);
    const report = await measure(options, (i, timed) => {
      const active = timed && query.start();
      const start = performance.now();
      paint(i);
      const submitMs = performance.now() - start;
      if (active) query.end();
      return { submitMs };
    }, gpu);
    const timing = await query.drain();
    const pixels = new Uint8Array(canvas.width * canvas.height * 4), hashes = [];
    for (const i of [0, 7]) {
      paint(i);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      hashes.push(await pixelHash(pixels));
    }
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw Error("WebGL context or draw error");
    return { status: "measured", ...identity, ...timing, ...layout.info(), hashes, metrics: report() };
  } finally { layout.dispose(); }
}
