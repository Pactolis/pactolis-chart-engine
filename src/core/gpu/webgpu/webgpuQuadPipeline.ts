import { incrementPerformanceCounter } from "../../performanceTelemetry.js";
import {
  acquireSharedWebGpuResourceAsync,
  acquireSharedWebGpuResourceSync,
  type SharedWebGpuLease,
} from "./webgpuSharedResources.js";

export const QUAD_WGSL = `
struct Uniforms {
  resolution: vec2<f32>,
};

@group(0) @binding(0) var<uniform> u_res: Uniforms;

struct InstanceInput {
  @location(0) rect: vec4<f32>,
  @location(1) color: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};

var<private> UNIT_QUAD: array<vec2<f32>, 6> = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0)
);

@vertex
fn vs_main(@builtin(vertex_index) vertex_idx: u32, instance: InstanceInput) -> VertexOutput {
  var out: VertexOutput;
  let unit = UNIT_QUAD[vertex_idx];
  let pos = instance.rect.xy + unit * instance.rect.zw;
  let clip_x = (pos.x / u_res.resolution.x) * 2.0 - 1.0;
  let clip_y = 1.0 - (pos.y / u_res.resolution.y) * 2.0;
  out.position = vec4<f32>(clip_x, clip_y, 0.0, 1.0);
  out.color = instance.color;
  return out;
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
  return in.color;
}
`;

/** One instance is rect float32x4 followed by RGBA unorm8x4 (20 bytes total). */
export const FLOATS_PER_INSTANCE = 5;
export const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4;

interface SharedQuadBundle {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly pipeline: GPURenderPipeline;
}

export interface WebGpuQuadPipelinePrecompiled {
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly pipeline: GPURenderPipeline;
  readonly sharedLease?: SharedWebGpuLease<SharedQuadBundle>;
}

export class WebGpuQuadPipeline {
  readonly pipeline: GPURenderPipeline;
  readonly uniformBuffer: GPUBuffer;
  readonly bindGroup: GPUBindGroup;
  private instanceBuffer: GPUBuffer | null;
  private instanceCapacityQuads: number;
  private readonly resolutionScratch = new Float32Array(4);
  private lastResolutionWidth = Number.NaN;
  private lastResolutionHeight = Number.NaN;
  private sharedLease: SharedWebGpuLease<SharedQuadBundle> | null = null;
  private disposed = false;

  private static createDescriptors(
    device: GPUDevice,
    format: GPUTextureFormat,
  ): { bindGroupLayout: GPUBindGroupLayout; descriptor: GPURenderPipelineDescriptor } {
    const shaderModule = device.createShaderModule({
      label: "QuadPipelineShader",
      code: QUAD_WGSL,
    });

    const bindGroupLayout = device.createBindGroupLayout({
      label: "QuadBindGroupLayout",
      entries: [
        {
          binding: 0,
          visibility: 0x1, // GPUShaderStage.VERTEX
          buffer: { type: "uniform" },
        },
      ],
    });

    const pipelineLayout = device.createPipelineLayout({
      label: "QuadPipelineLayout",
      bindGroupLayouts: [bindGroupLayout],
    });

    const descriptor: GPURenderPipelineDescriptor = {
      label: "QuadRenderPipeline",
      layout: pipelineLayout,
      vertex: {
        module: shaderModule,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: BYTES_PER_INSTANCE,
            stepMode: "instance",
            attributes: [
              {
                shaderLocation: 0,
                offset: 0,
                format: "float32x4", // rect: x, y, w, h
              },
              {
                shaderLocation: 1,
                offset: 16,
                format: "unorm8x4", // color: r, g, b, a normalized to 0..1
              },
            ],
          },
        ],
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fs_main",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
      },
    };

    return { bindGroupLayout, descriptor };
  }

  static async createAsync(
    device: GPUDevice,
    format: GPUTextureFormat,
    initialCapacityQuads = 10000,
  ): Promise<WebGpuQuadPipeline> {
    const sharedLease = await acquireSharedWebGpuResourceAsync<SharedQuadBundle>(
      device,
      format,
      "quad-pipeline",
      async () => {
        const { bindGroupLayout, descriptor } = WebGpuQuadPipeline.createDescriptors(device, format);
        const pipeline = typeof device.createRenderPipelineAsync === "function"
          ? await device.createRenderPipelineAsync(descriptor)
          : device.createRenderPipeline(descriptor);
        return { bindGroupLayout, pipeline };
      },
    );
    try {
      return new WebGpuQuadPipeline(device, format, initialCapacityQuads, {
        bindGroupLayout: sharedLease.value.bindGroupLayout,
        pipeline: sharedLease.value.pipeline,
        sharedLease,
      });
    } catch (error) {
      sharedLease.release();
      throw error;
    }
  }

  constructor(
    private readonly device: GPUDevice,
    public readonly format: GPUTextureFormat,
    initialCapacityQuads = 10000,
    precompiled?: WebGpuQuadPipelinePrecompiled,
  ) {
    this.instanceCapacityQuads = Math.max(1024, initialCapacityQuads);

    let bindGroupLayout: GPUBindGroupLayout;
    let lease: SharedWebGpuLease<SharedQuadBundle> | null = precompiled?.sharedLease ?? null;
    if (precompiled?.bindGroupLayout && precompiled?.pipeline) {
      bindGroupLayout = precompiled.bindGroupLayout;
      this.pipeline = precompiled.pipeline;
    } else {
      lease = acquireSharedWebGpuResourceSync<SharedQuadBundle>(
        device,
        format,
        "quad-pipeline",
        () => {
          const descriptors = WebGpuQuadPipeline.createDescriptors(device, format);
          const pipeline = device.createRenderPipeline(descriptors.descriptor);
          return { bindGroupLayout: descriptors.bindGroupLayout, pipeline };
        },
      );
      bindGroupLayout = lease.value.bindGroupLayout;
      this.pipeline = lease.value.pipeline;
    }
    this.sharedLease = lease;

    let uniformBuffer: GPUBuffer | null = null;
    let instanceBuffer: GPUBuffer | null = null;
    try {
      uniformBuffer = device.createBuffer({
        label: "QuadResolutionUniform",
        size: 16, // vec2<f32> aligned to 16 bytes
        usage: 0x0040 | 0x0008, // GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });

      const bindGroup = device.createBindGroup({
        label: "QuadBindGroup",
        layout: bindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: { buffer: uniformBuffer },
          },
        ],
      });

      instanceBuffer = this.allocateInstanceBuffer(this.instanceCapacityQuads);

      this.uniformBuffer = uniformBuffer;
      this.bindGroup = bindGroup;
      this.instanceBuffer = instanceBuffer;
    } catch (error) {
      try { instanceBuffer?.destroy?.(); } catch {}
      try { uniformBuffer?.destroy?.(); } catch {}
      this.sharedLease?.release();
      this.sharedLease = null;
      throw error;
    }
  }

  private allocateInstanceBuffer(quadCount: number): GPUBuffer {
    return this.device.createBuffer({
      label: "QuadInstanceBuffer",
      size: quadCount * BYTES_PER_INSTANCE,
      usage: 0x0020 | 0x0008, // GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
    });
  }

  updateResolution(width: number, height: number): void {
    if (this.disposed) return;
    const resolutionWidth = width > 0 ? width : 1;
    const resolutionHeight = height > 0 ? height : 1;
    if (
      resolutionWidth === this.lastResolutionWidth &&
      resolutionHeight === this.lastResolutionHeight
    ) {
      return;
    }
    this.lastResolutionWidth = resolutionWidth;
    this.lastResolutionHeight = resolutionHeight;
    this.resolutionScratch[0] = resolutionWidth;
    this.resolutionScratch[1] = resolutionHeight;
    this.resolutionScratch[2] = 0;
    this.resolutionScratch[3] = 0;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.resolutionScratch);
  }

  uploadInstances(data: Float32Array, quadCount: number): void {
    if (this.disposed || quadCount <= 0) return;
    if (quadCount > this.instanceCapacityQuads) {
      const nextCap = Math.max(quadCount, this.instanceCapacityQuads * 2);
      const nextBuffer = this.allocateInstanceBuffer(nextCap);
      const oldBuffer = this.instanceBuffer;
      this.instanceBuffer = nextBuffer;
      this.instanceCapacityQuads = nextCap;
      try {
        oldBuffer?.destroy?.();
      } catch {
        // Mock safety
      }
    }
    const byteLength = quadCount * BYTES_PER_INSTANCE;
    this.device.queue.writeBuffer(
      this.instanceBuffer!,
      0,
      data.buffer,
      data.byteOffset,
      byteLength,
    );
    incrementPerformanceCounter("gpu.upload.bytes", byteLength);
  }

  recordPass(passEncoder: GPURenderPassEncoder, instanceCount: number, firstInstance = 0): void {
    if (this.disposed || instanceCount <= 0) return;
    passEncoder.setPipeline(this.pipeline);
    passEncoder.setBindGroup(0, this.bindGroup);
    passEncoder.setVertexBuffer(0, this.instanceBuffer);
    passEncoder.draw(6, instanceCount, 0, firstInstance);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.uniformBuffer?.destroy?.();
      this.instanceBuffer?.destroy?.();
    } catch {
      // Mock safety
    }
    this.instanceBuffer = null;
    this.sharedLease?.release();
    this.sharedLease = null;
  }
}
