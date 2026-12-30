// Headless Chromium has a software WebGPU device but cannot put its frames on a canvas. This
// stands a plain texture in for the canvas, so specs can run and read back WebGPU frames there,
// on the page and in a worker alike. What it cannot show is the frame reaching the screen.

/** Name that tells the harness's engine worker to install the stand-in; see `createEngineWorker`. */
export const OFFSCREEN_PRESENT_WORKER = "webgpu-offscreen-present";

interface PresentedCanvas { device: GPUDevice; texture: GPUTexture }
const presented = new WeakMap<object, PresentedCanvas>();

type ContextFactory = (this: { width: number; height: number }, type: string, ...rest: unknown[]) => unknown;

export function installWebGpuOffscreenPresent(): void {
  const scope = globalThis as unknown as Record<string, { prototype: { getContext: ContextFactory } } | undefined>;
  for (const name of ["HTMLCanvasElement", "OffscreenCanvas"]) {
    const prototype = scope[name]?.prototype;
    if (!prototype) continue;
    const original = prototype.getContext;
    const contexts = new WeakMap<object, object>();
    prototype.getContext = function getContext(type, ...rest) {
      if (type !== "webgpu") return original.call(this, type, ...rest);
      const existing = contexts.get(this);
      if (existing) return existing;
      const canvas = this;
      let config: GPUCanvasConfiguration | null = null;
      const drop = (): void => {
        presented.get(canvas)?.texture.destroy();
        presented.delete(canvas);
      };
      const context = {
        canvas,
        configure(next: GPUCanvasConfiguration) {
          config = next;
          drop();
        },
        unconfigure() {
          config = null;
          drop();
        },
        getCurrentTexture() {
          if (!config) throw new Error("the canvas is not configured");
          const size = [Math.max(1, canvas.width), Math.max(1, canvas.height)] as const;
          const current = presented.get(canvas)?.texture;
          if (current && current.width === size[0] && current.height === size[1]) return current;
          drop();
          const texture = config.device.createTexture({ size: [...size], format: config.format, usage: (config.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC });
          presented.set(canvas, { device: config.device, texture });
          return texture;
        },
      };
      contexts.set(this, context);
      return context;
    };
  }
}

/** The last frame drawn for `canvas`, four bytes a pixel, as base64. */
export async function readPresentedPixels(canvas: object): Promise<string> {
  const frame = presented.get(canvas);
  if (!frame) throw new Error("no WebGPU frame was drawn for this canvas");
  const { device, texture } = frame;
  const { width, height } = texture;
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const rows = new Uint8Array(buffer.getMappedRange());
  let binary = "";
  for (let y = 0; y < height; y++) binary += String.fromCharCode(...rows.subarray(y * bytesPerRow, y * bytesPerRow + width * 4));
  buffer.destroy();
  return btoa(binary);
}
