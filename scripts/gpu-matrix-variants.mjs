// Only the isolated benchmark server loads this plugin. Never modify src/, dist/
// or ordinary Vite requests. Fail loudly if the pipeline contract changes.
export function variants() {
  return {
    name: "gpu-matrix-variants",
    enforce: "pre",
    transform(code, id) {
      const [path, query] = id.split("?");
      if (path.endsWith("/webgpuNativeScenePipeline.ts")) {
        const cap = new URLSearchParams(query).get("cap");
        if (!cap) return;
        const condition = "MERGED_ROW_BUFFER_MAX_BYTES = 4 * 1024 * 1024;";
        if (code.split(condition).length !== 2) throw Error("Unexpected MERGED_ROW_BUFFER_MAX_BYTES condition");
        if (cap === "4") return;
        if (!["16", "32"].includes(cap)) throw Error("Unknown merged-row cap experiment: " + cap);
        return code.replace(condition, `MERGED_ROW_BUFFER_MAX_BYTES = ${cap} * 1024 * 1024;`);
      }
      if (!path.endsWith("/webgpuNativeHeatmapPipeline.ts")) return;
      const variant = new URLSearchParams(query).get("experiment");
      if (!variant) return;
      if (["128", "256", "384"].includes(variant)) {
        const condition = "RESIDENT_CULL_MAX_BARS = 512;";
        if (code.split(condition).length !== 2) throw Error("Unexpected resident culling condition");
        return code.replace(condition, condition.replace("512", variant));
      }
      if (!["sparse", "merge"].includes(variant)) throw Error("Unknown experiment");
      const start = code.indexOf("let firstDirtyWord = -1;");
      const end = code.indexOf("} else {", start);
      if (start < 0 || !code.slice(start, end).includes("uploaded.set(activeView.subarray(firstWord, endWord), firstWord)")) {
        throw Error("Unexpected dirty range implementation");
      }
      return `import { dirtyRanges } from "/harness/gpuMatrix/plan.mjs";\n` + code.slice(0, start) + `
        for (const [first, end] of dirtyRanges(uploaded, activeView, ${variant === "merge" ? 4 : 0})) {
          const offset = first * HEATMAP_CELL_RECORD_BYTES;
          const bytes = (end - first) * HEATMAP_CELL_RECORD_BYTES;
          this.device.queue.writeBuffer(this.cellBuffer, offset, data.buffer, offset, bytes);
          incrementPerformanceCounter("gpu.upload.bytes", bytes);
          incrementPerformanceCounter("gpu.native.heatmap.upload.bytes", bytes);
          uploaded.set(activeView.subarray(first * 8, end * 8), first * 8);
        }
      ` + code.slice(end);
    },
  };
}
