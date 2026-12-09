/** Flips bottom-left RGBA pixel rows vertically into top-left canvas order. */
export function flipRgbaRows(source: Uint8Array, width: number, height: number): Uint8ClampedArray {
  const rowBytes = width * 4;
  const expected = rowBytes * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || source.byteLength !== expected) {
    throw new Error("invalid WebGL RGBA capture buffer");
  }
  const output = new Uint8ClampedArray(expected);
  for (let sourceRow = 0; sourceRow < height; sourceRow++) {
    const targetRow = height - 1 - sourceRow;
    output.set(source.subarray(sourceRow * rowBytes, (sourceRow + 1) * rowBytes), targetRow * rowBytes);
  }
  return output;
}
