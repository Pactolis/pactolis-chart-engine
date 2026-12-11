import test from "node:test";
import assert from "node:assert/strict";
import { HeatmapGpuRenderer } from "../dist/features/chart/heatmap/gpu/heatmapGpuRenderer.js";
import { HEATMAP_GPU_FRAG_SRC } from "../dist/features/chart/heatmap/gpu/heatmapGpuShaders.js";

// #543: presence rides in the R32F density texel. Absent texels hold a negative
// sentinel; present values are clamped to >= 0, so present zero stays distinct.
function fakeGl() {
  const textureFormats = [];
  const uploads = [];
  const gl = {
    MAX_TEXTURE_SIZE: 0x0d33, ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406, UNSIGNED_BYTE: 0x1401,
    TEXTURE_2D: 0x0de1, R32F: 0x822e, R8: 0x8229, RED: 0x1903,
    TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812f, UNPACK_ALIGNMENT: 0x0cf5,
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    getParameter: () => 4096,
    createShader: () => ({}), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, getShaderInfoLog: () => "", deleteShader() {},
    createProgram: () => ({}), attachShader() {}, linkProgram() {},
    getProgramParameter: () => true, getProgramInfoLog: () => "", deleteProgram() {},
    getUniformLocation: (p, name) => ({ name }),
    getAttribLocation: (p, name) => ["a_rect", "a_run"].indexOf(name),
    createVertexArray: () => ({}), bindVertexArray() {}, deleteVertexArray() {},
    createBuffer: () => ({}), bindBuffer() {}, bufferData() {}, bufferSubData() {}, deleteBuffer() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    createTexture: () => ({}), bindTexture() {}, texParameteri() {}, pixelStorei() {}, deleteTexture() {},
    texImage2D(target, level, format) { textureFormats.push(format); },
    texSubImage2D(target, level, x, y, w, h, format, type, data) {
      assert.equal(format, gl.RED);
      assert.equal(type, gl.FLOAT);
      uploads.push({ x, y, w, h, data: Array.from(data) });
    },
  };
  return { gl, textureFormats, uploads };
}

function frame(values, dataKey = "sentinel") {
  return {
    main: values.map((value, x) => ({ x, yTop: 1, width: 1, height: 1, value })),
    extension: [], ceiling: 10, threshold: 1, dataKey,
  };
}

test("one R32F texture: absent texels upload the negative sentinel, present values never go negative", () => {
  const renderer = new HeatmapGpuRenderer();
  const f = fakeGl();
  try {
    // 1100 cells -> 1024 x 2 grid: texels 1100..2047 have no cell.
    const values = Array.from({ length: 1100 }, (_, i) => (i % 7) + 1);
    values[0] = 0; // present zero
    values[1] = -3; // non-positive input is clamped, not read as absent
    values[2] = Number.NaN; // present, not intense
    renderer.ensureResources(f.gl, 1100, 1100);
    assert.deepEqual(f.textureFormats, [f.gl.R32F], "no R8 validity texture is allocated");
    renderer.uploadData(f.gl, frame(values));
    assert.equal(f.uploads.length, 1, "full upload is one texSubImage2D call");
    const { w, h, data } = f.uploads[0];
    assert.equal(w * h, 2048);
    assert.equal(data[0], 0);
    assert.equal(data[1], 0);
    assert.ok(Number.isNaN(data[2]));
    assert.equal(data[1099], values[1099]);
    for (let i = 0; i < 1100; i++) {
      if (!Number.isNaN(data[i])) assert.ok(data[i] >= 0, `present texel ${i} must not be negative`);
    }
    for (let i = 1100; i < 2048; i++) assert.ok(data[i] < 0, `absent texel ${i} must be negative`);
  } finally {
    renderer.dispose();
  }
});

test("partial upload: one changed value sends one single-texel texSubImage2D", () => {
  const renderer = new HeatmapGpuRenderer();
  const f = fakeGl();
  try {
    const values = Array.from({ length: 64 }, (_, i) => i + 1);
    values[5] = Number.NaN;
    renderer.ensureResources(f.gl, 64, 64);
    renderer.uploadData(f.gl, frame(values));
    f.uploads.length = 0;
    renderer.uploadData(f.gl, frame(values));
    assert.equal(f.uploads.length, 0, "an unchanged frame (NaN texel included) uploads nothing");
    values[10] = 99;
    renderer.uploadData(f.gl, frame(values));
    assert.equal(f.uploads.length, 1);
    assert.deepEqual(f.uploads[0], { x: 10, y: 0, w: 1, h: 1, data: [99] });
  } finally {
    renderer.dispose();
  }
});

test("fragment shader discards on the density sentinel and samples no validity texture", () => {
  assert.doesNotMatch(HEATMAP_GPU_FRAG_SRC, /u_validity/);
  assert.match(HEATMAP_GPU_FRAG_SRC, /if\s*\(\s*value\s*<\s*0\.0\s*\)\s*discard\s*;/);
});
