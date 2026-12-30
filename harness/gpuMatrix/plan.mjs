export const issues = [509, 532, 566, 604, 602, 635, 649, 643, 757, 833, 829, 830];

export function matrix(full = false) {
  const rows = [];
  for (const dpr of full ? [1, 2] : [1]) {
    const add = (issue, params) => rows.push({ issue, dpr, ...params });
    if (dpr === 1) {
      for (const panels of full ? [1, 4, 8, 16] : [1]) {
        for (const enabled of [false, true]) add(509, { panels, enabled });
      }
    }
    for (const mode of ["canvas", "runs", "texture", "log"]) add(532, { mode });
    for (const [bars, levels] of [[250, 60], [900, 200]]) {
      // ceil((1 + 1/dpr) / width) + 1 must not exceed 64.
      const boundary = (1 + 1 / dpr) / 63;
      for (const width of full ? [1, 0.5, 0.1, boundary * 1.001, boundary * 0.999] : [0.5]) {
        for (const tail of full ? [0, 1, 9] : [0]) {
          for (const storage of ["runs", "auto"]) add(566, { bars, levels, width, tail, storage });
        }
      }
    }
    for (const scale of full ? ["linear", "log"] : ["linear"]) {
      for (const grouped of [false, true]) {
        add(604, { scale, bars: 900, levels: 60, storage: "runs", tail: 1, grouped });
      }
    }
    for (const visible of full ? [128, 255, 256, 257, 384, 512] : [256, 257]) {
      for (const band of full ? ["narrow", "wide", "unsorted", "sparse"] : ["narrow"]) {
        for (const limit of full ? [256, 128, 384, 512] : [256, 512]) add(602, { visible, limit, band });
      }
    }
    for (const pattern of full ? ["unchanged", "tail", "adjacent", "distant", "scatter", "dense", "layout"] : ["distant"]) {
      for (const strategy of ["span", "sparse", "merge"]) add(635, { pattern, strategy });
    }
  }
  // One DPR: the experiments compare storage layouts, not resolutions.
  const add = (params) => rows.push({ issue: 649, dpr: 1, ...params });
  const widths = full ? [6, 0.3, 0.1] : [0.3];
  for (const panels of full ? [1, 4, 8] : [1]) {
    for (const heatmap of ["off", "runs", "texture"]) add({ study: "panels", panels, heatmap });
  }
  // The whole history on screen: more than one bar per pixel in every panel.
  for (const heatmap of full ? ["off", "runs", "texture"] : []) add({ study: "panels", panels: 4, view: "all", heatmap });
  for (const cells of full ? [4, 200] : [60]) {
    for (const width of widths) {
      for (const layout of LAYOUTS) add({ study: "layouts", cells, width, layout });
    }
  }
  // The smoke run keeps the per-cell WebGPU pipeline small enough for a software adapter.
  for (const cells of full ? [4, 200] : [4]) {
    for (const width of widths) {
      for (const reduction of [false, true]) add({ study: "compute", cells, width, reduction });
    }
  }
  for (const format of ["float", "half"]) {
    for (const upload of ["spread", "burst"]) add({ study: "upload", cells: 4, format, upload });
  }
  // One DPR: what a frame costs until the GPU has finished it.
  const redraw = (chart, action, variant, params) => rows.push({ issue: 643, dpr: 1, study: "redraw", ...params, chart, action, variant });
  for (const action of full ? ["tail", "pan"] : ["tail"]) {
    for (const chart of full ? ["candles", "footprint", "full"] : ["candles"]) redraw(chart, action, "today");
    for (const variant of ["today", "glyphs-once", "glyphs-x16"]) redraw("footprint", action, variant, { renderer: "webgpu" });
  }
  for (const chart of full ? ["candles", "full"] : ["candles"]) redraw(chart, "tail", "copies-8");
  for (const chart of full ? ["indicators8", "indicators16"] : ["indicators8"]) {
    for (const variant of ["today", "indicators-copied"]) redraw(chart, "tail", variant);
  }
  // Indicator lines through the engine's WebGL pen ("today") and as Canvas2D strokes. `wait: false`
  // rows do not wait for the GPU, so their frame interval shows whether frames are dropped.
  const lines = (chart, action, params) => {
    for (const variant of ["today", "lines-canvas"]) rows.push({ issue: 757, dpr: 1, study: "lines", chart, action, ...params, variant });
  };
  lines("candles", "tail");
  for (const chart of full ? ["indicators8", "indicators16"] : ["indicators8"]) {
    for (const action of full ? ["tail", "pan"] : ["tail"]) {
      lines(chart, action);
      if (full) lines(chart, action, { wait: false });
    }
  }
  if (full) {
    // CE #833: 4 MiB vs 16 MiB vs 32 MiB merged-row cap scaling + WebGL2 baseline.
    // Every scene uses viewportWidth >= visibleBars * 6 (FOOTPRINT_MIN_COL_WIDTH).
    // The two threshold crossings (330x800 > 4 MiB, 640x2160 ~= 21.1 MiB > 16 MiB)
    // also run tail and pan separately.
    const capScenes = [
      [200, 1280, 800, ["idle"]],
      [200, 1280, 1080, ["idle"]],
      [330, 1980, 800, ["idle", "tail", "pan"]],
      [330, 1980, 1080, ["idle"]],
      [500, 3000, 800, ["idle"]],
      [500, 3000, 1080, ["idle"]],
      [640, 3840, 800, ["idle"]],
      [640, 3840, 1080, ["idle"]],
      [640, 3840, 2160, ["idle", "tail", "pan"]],
    ];
    for (const [visibleBars, viewportWidth, viewportHeight, phases] of capScenes) {
      for (const phase of phases) {
        for (const capMb of [4, 16, 32]) {
          rows.push({ issue: 833, dpr: 1, study: "footprint-wide", visibleBars, viewportWidth, viewportHeight, renderer: "webgpu", capMb, variant: "today", phase });
        }
        rows.push({ issue: 833, dpr: 1, study: "footprint-wide", visibleBars, viewportWidth, viewportHeight, renderer: "webgl2", variant: "today", phase });
      }
    }
    // CE #829: compute compaction + single drawIndirect vs today's merged-cells draw.
    for (const [visibleBars, viewportWidth, viewportHeight] of [[330, 1980, 800], [640, 3840, 2160]]) {
      for (const phase of ["idle", "tail", "pan"]) {
        for (const variant of ["today", "indirect"]) {
          rows.push({ issue: 829, dpr: 1, study: "footprint-wide", visibleBars, viewportWidth, viewportHeight, renderer: "webgpu", capMb: 32, variant, phase });
        }
      }
    }
    // CE #830: rowHeight < 2 px sparse footprint summary (4x and 16x buckets) vs today.
    for (const phase of ["idle", "tail", "pan"]) {
      for (const variant of ["today", "sparse-4x", "sparse-16x"]) {
        rows.push({ issue: 830, dpr: 1, study: "footprint-wide", visibleBars: 330, viewportWidth: 1980, viewportHeight: 800, renderer: "webgpu", capMb: 32, variant, phase });
      }
    }
  } else {
    rows.push({ issue: 833, dpr: 1, study: "footprint-wide", visibleBars: 330, viewportWidth: 1980, viewportHeight: 800, renderer: "webgpu", capMb: 32, variant: "today", phase: "idle" });
    rows.push({ issue: 829, dpr: 1, study: "footprint-wide", visibleBars: 330, viewportWidth: 1980, viewportHeight: 800, renderer: "webgpu", capMb: 32, variant: "today", phase: "idle" });
    rows.push({ issue: 829, dpr: 1, study: "footprint-wide", visibleBars: 330, viewportWidth: 1980, viewportHeight: 800, renderer: "webgpu", capMb: 32, variant: "indirect", phase: "idle" });
    rows.push({ issue: 830, dpr: 1, study: "footprint-wide", visibleBars: 330, viewportWidth: 1980, viewportHeight: 800, renderer: "webgpu", capMb: 32, variant: "today", phase: "idle" });
    rows.push({ issue: 830, dpr: 1, study: "footprint-wide", visibleBars: 330, viewportWidth: 1980, viewportHeight: 800, renderer: "webgpu", capMb: 32, variant: "sparse-4x", phase: "idle" });
  }
  return rows;
}

/** Row sets for one sitting on a real GPU, at most about 20 minutes each. */
export const presets = {
  "heatmap-1": { seconds: 6, repeats: 2, keep: row => row.issue === 649 && row.study !== "compute" },
  "heatmap-panels": { seconds: 8, repeats: 4, keep: row => row.study === "panels" },
  redraw: { seconds: 6, repeats: 4, keep: row => row.study === "redraw" },
  lines: { seconds: 5, repeats: 3, keep: row => row.study === "lines" },
  "heatmap-2": {
    seconds: 5, repeats: 2,
    keep: row => row.dpr === 1 && (row.study === "compute" || row.issue === 635
      || (row.issue === 602 && [256, 512].includes(row.limit) && [256, 257, 384, 512].includes(row.visible))),
  },
  // 73 rows x 4 repeats x (1s measure + 3s conservative setup/warmup/readback) = 1168s = 19.47 min (<= 20 min).
  "footprint-wide": {
    seconds: 1,
    warmup: 16,
    repeats: 4,
    keep: row => row.study === "footprint-wide",
    keepQuick: row => row.study === "footprint-wide" && row.viewportHeight === 800 && (
      (row.issue === 833 && (
        (row.visibleBars === 200 && row.renderer === "webgpu" && [4, 32].includes(row.capMb) && row.phase === "idle")
        || (row.visibleBars === 330 && row.renderer === "webgpu" && (
          (row.phase === "idle" && [4, 16, 32].includes(row.capMb))
          || ([4, 32].includes(row.capMb) && ["tail", "pan"].includes(row.phase))
        ))
        || (row.visibleBars === 330 && row.phase === "idle" && row.renderer === "webgl2")
      ))
      || (row.issue === 829 && row.visibleBars === 330 && row.phase === "idle")
      || (row.issue === 830 && row.visibleBars === 330 && row.phase === "idle")
    ),
  },
};

/** Storage candidates of #649; "chunk" is the control of the ones after it. */
export const LAYOUTS = ["engine", "chunk", "half", "xlod", "tile64x64", "tile128x128", "sparse"];

export function summarize(samples) {
  const values = samples.filter(Number.isFinite).sort((a, b) => a - b);
  if (!values.length) return null;
  const percentile = (fraction) => values[Math.ceil(values.length * fraction) - 1];
  return { n: values.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

export function classify(name, fallback = false) {
  if (fallback || /swiftshader|llvmpipe|softpipe|software|lavapipe|warp\b|basic render|cpu\b/i.test(name)) return "software";
  return /nvidia|geforce|radeon|amd\b|intel|apple|adreno|mali|qualcomm|arm\b/i.test(name) ? "hardware" : "unknown";
}

// Deliberately restricted to the synthetic immediate pipeline's 32-byte records.
export function dirtyRanges(before, after, gap, cap = 32) {
  const ranges = [];
  let first = -1, end = -1;
  for (let i = 0; i < after.length; i++) {
    if (before[i] === after[i]) continue;
    const cell = Math.floor(i / 8);
    if (first < 0) first = cell;
    if (end >= 0 && cell - end > gap && ranges.length < cap - 1) {
      ranges.push([first, end]);
      first = cell;
    }
    end = cell + 1;
    i = end * 8 - 1;
  }
  if (first >= 0) ranges.push([first, end]);
  return ranges;
}
