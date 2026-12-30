/** The control row a variant's pixels are compared with, or null for a control row. */
export function baselineRow(row) {
  if (row.study === "footprint-wide") {
    if (row.renderer === "webgpu" && row.variant === "today" && row.capMb === 32) return null;
    const base = {
      issue: row.issue,
      dpr: row.dpr,
      study: "footprint-wide",
      visibleBars: row.visibleBars,
      viewportWidth: row.viewportWidth,
      viewportHeight: row.viewportHeight,
      renderer: "webgpu",
      capMb: 32,
      variant: "today",
      phase: row.phase,
    };
    return base;
  }
  if (row.layout && row.layout !== "engine") return { ...row, layout: row.layout === "chunk" ? "engine" : "chunk" };
  const variant = row.grouped || (row.limit && row.limit !== 256) || (row.strategy && row.strategy !== "span");
  if (!variant) return null;
  const baseline = { ...row };
  if (row.limit) baseline.limit = 256;
  if (row.strategy) baseline.strategy = "span";
  if (row.grouped) baseline.grouped = false;
  return baseline;
}

/** Fills `pixelMatch` on every variant from its control row, wherever that row ran. */
export function applyPixelParity(results) {
  const key = (row, repeat) => repeat + JSON.stringify(row);
  const byRow = new Map(results.map((result) => [key(result.row, result.repeat), result]));
  for (const result of results) {
    const baseline = baselineRow(result.row);
    if (!baseline) continue;
    if (result.row.study === "footprint-wide") {
      if (result.wrongPixelPct !== undefined) {
        result.pixelMatch = result.wrongPixelPct === 0;
      }
      continue;
    }
    if (!result.hashes) continue;
    const reference = byRow.get(key(baseline, result.repeat));
    result.pixelMatch = reference?.hashes ? JSON.stringify(result.hashes) === JSON.stringify(reference.hashes) : null;
    // A research candidate can be rejected. Never mark differing pixels as passing parity or use
    // them for a performance recommendation.
    if (result.row.grouped && result.pixelMatch === false) result.status = "rejected-pixel-difference";
  }
}

/**
 * Why a row makes the run fail, or null.
 * @param {{ requireHardware?: boolean, expectRejected?: readonly number[] }} [options]
 */
export function rowFailure(result, { requireHardware = false, expectRejected = [] } = {}) {
  const { row, status, reason, device, pixelMatch } = result;
  if (["error", "mismatch", "unavailable"].includes(status)) return status;
  // 180k cells are over the instance cap by design.
  const cellCap = reason === "cell-cap" && row.issue === 566 && row.bars * row.levels === 180000
    && (row.storage === "runs" || (1 + 1 / row.dpr) / row.width > 63);
  if (status === "fallback" && !cellCap) return "unexpected fallback";
  if (row.study === "footprint-wide") {
    if (requireHardware && status !== "fallback" && device !== "hardware") return `device is ${device ?? "unknown"}, not hardware`;
    return null;
  }
  if (pixelMatch === null) return "pixel parity not measured";
  // 16-bit values may land one colour step away; that is what the row measures.
  if (pixelMatch === false && row.layout !== "half" && !(row.grouped && expectRejected.includes(row.issue))) return "pixel difference";
  if (requireHardware && status !== "fallback" && device !== "hardware") return `device is ${device ?? "unknown"}, not hardware`;
  return null;
}
