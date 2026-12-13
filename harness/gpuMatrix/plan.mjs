export const issues = [509, 532, 566, 604, 602, 635];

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
  return rows;
}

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
