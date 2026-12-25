/** Encodes values as the liquidation model payload sends them: base64 of little-endian float32. */
export function encodeF32LeBase64(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i += 1) view.setFloat32(i * 4, values[i] ?? 0, true);
  return Buffer.from(bytes).toString("base64");
}
