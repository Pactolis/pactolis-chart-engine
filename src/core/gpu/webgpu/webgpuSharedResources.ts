export interface SharedWebGpuLease<T> {
  readonly value: T;
  release(): void;
}

interface RefCountedEntry<T> {
  readonly value: T;
  refCount: number;
  readonly bytes: number;
  readonly destroyOnZeroRef: boolean;
  /** Called with this entry's own value only; method syntax lets one map hold entries of every type. */
  destroy?(value: T): void;
  destroyed: boolean;
}

interface FormatSharedBucket {
  readonly entries: Map<string, RefCountedEntry<unknown>>;
  readonly inFlight: Map<string, Promise<RefCountedEntry<unknown>>>;
}

interface DeviceSharedState {
  evicted: boolean;
  readonly formats: Map<string, FormatSharedBucket>;
  readonly deviceEntries: Map<string, RefCountedEntry<unknown>>;
  readonly deviceInFlight: Map<string, Promise<RefCountedEntry<unknown>>>;
  lostSubscribed: boolean;
}

const deviceCache = new WeakMap<object, DeviceSharedState>();
let sharedReservedBytes = 0;

/** Diagnostic/test helper for verifying shared WebGPU resource VRAM budget accounting. */
export function getWebGpuSharedResourceReservedBytesForTest(): number {
  return sharedReservedBytes;
}

/** Diagnostic/test helper for inspecting active reference count on a shared device/format entry. */
export function getWebGpuSharedResourceRefCountForTest(
  device: object | null | undefined,
  key: string,
  format?: string,
): number {
  if (!device || typeof device !== "object") return 0;
  const state = deviceCache.get(device);
  if (!state || state.evicted) return 0;
  if (format === undefined) {
    const entry = state.deviceEntries.get(key);
    return entry && !entry.destroyed ? entry.refCount : 0;
  }
  const bucket = state.formats.get(format);
  const entry = bucket?.entries.get(key);
  return entry && !entry.destroyed ? entry.refCount : 0;
}

function releaseSharedBytes(bytes: number): void {
  if (bytes <= 0) return;
  sharedReservedBytes = Math.max(0, sharedReservedBytes - bytes);
}

function destroyEntry<T>(entry: RefCountedEntry<T>): void {
  if (entry.destroyed) return;
  entry.destroyed = true;
  if (entry.bytes > 0) {
    releaseSharedBytes(entry.bytes);
  }
  try {
    entry.destroy?.(entry.value);
  } catch {
    // Mock safety
  }
}

function getOrCreateDeviceState(device: object): DeviceSharedState {
  let state = deviceCache.get(device);
  if (!state) {
    state = {
      evicted: false,
      formats: new Map(),
      deviceEntries: new Map(),
      deviceInFlight: new Map(),
      lostSubscribed: false,
    };
    deviceCache.set(device, state);
  }
  if (!state.lostSubscribed) {
    const lost = (device as { lost?: Promise<unknown> }).lost;
    if (lost && typeof lost.then === "function") {
      state.lostSubscribed = true;
      lost.then(
        () => {
          evictSharedWebGpuDeviceResources(device);
        },
        () => {
          evictSharedWebGpuDeviceResources(device);
        },
      );
    }
  }
  return state;
}

function getOrCreateFormatBucket(state: DeviceSharedState, format: GPUTextureFormat): FormatSharedBucket {
  let bucket = state.formats.get(format);
  if (!bucket) {
    bucket = {
      entries: new Map(),
      inFlight: new Map(),
    };
    state.formats.set(format, bucket);
  }
  return bucket;
}

function makeLease<T>(
  state: DeviceSharedState,
  entriesMap: Map<string, RefCountedEntry<unknown>>,
  key: string,
  entry: RefCountedEntry<T>,
): SharedWebGpuLease<T> {
  let released = false;
  return {
    value: entry.value,
    release: () => {
      if (released) return;
      released = true;
      if (state.evicted || entry.destroyed) return;
      entry.refCount = Math.max(0, entry.refCount - 1);
      if (entry.refCount === 0 && entry.destroyOnZeroRef) {
        if (entriesMap.get(key) === entry) {
          entriesMap.delete(key);
        }
        destroyEntry(entry);
      }
    },
  };
}

/**
 * Evicts and destroys all cached shared WebGPU resources associated with `device`.
 * Safe to invoke multiple times or on mock devices.
 */
export function evictSharedWebGpuDeviceResources(device: object | null | undefined): void {
  if (!device || typeof device !== "object") return;
  const state = deviceCache.get(device);
  if (!state) return;
  state.evicted = true;
  deviceCache.delete(device);

  for (const entry of state.deviceEntries.values()) {
    destroyEntry(entry);
  }
  state.deviceEntries.clear();
  state.deviceInFlight.clear();

  for (const bucket of state.formats.values()) {
    for (const entry of bucket.entries.values()) {
      destroyEntry(entry);
    }
    bucket.entries.clear();
    bucket.inFlight.clear();
  }
  state.formats.clear();
}

export interface AcquireSharedResourceOptions<T> {
  readonly scope?: "device" | "format";
  readonly bytes?: number;
  readonly destroyOnZeroRef?: boolean;
  readonly destroy?: (value: T) => void;
}

export function acquireSharedWebGpuResourceSync<T>(
  device: object,
  format: GPUTextureFormat,
  key: string,
  create: () => T,
  options?: AcquireSharedResourceOptions<T>,
): SharedWebGpuLease<T> {
  const state = getOrCreateDeviceState(device);
  const scope = options?.scope ?? "format";
  const entriesMap = scope === "device"
    ? state.deviceEntries
    : getOrCreateFormatBucket(state, format).entries;

  const existing = entriesMap.get(key) as RefCountedEntry<T> | undefined;
  if (existing && !existing.destroyed) {
    existing.refCount++;
    return makeLease(state, entriesMap, key, existing);
  }

  const value = create();
  const bytes = options?.bytes ?? 0;
  if (bytes > 0) {
    sharedReservedBytes += bytes;
  }
  const entry: RefCountedEntry<T> = {
    value,
    refCount: 1,
    bytes,
    destroyOnZeroRef: options?.destroyOnZeroRef ?? false,
    destroy: options?.destroy,
    destroyed: false,
  };
  entriesMap.set(key, entry);
  return makeLease(state, entriesMap, key, entry);
}

export async function acquireSharedWebGpuResourceAsync<T>(
  device: object,
  format: GPUTextureFormat,
  key: string,
  createAsync: () => Promise<T>,
  options?: AcquireSharedResourceOptions<T>,
): Promise<SharedWebGpuLease<T>> {
  const state = getOrCreateDeviceState(device);
  const scope = options?.scope ?? "format";
  const bucket = scope === "device" ? null : getOrCreateFormatBucket(state, format);
  const entriesMap = scope === "device" ? state.deviceEntries : bucket!.entries;
  const inFlightMap = scope === "device" ? state.deviceInFlight : bucket!.inFlight;

  const existing = entriesMap.get(key) as RefCountedEntry<T> | undefined;
  if (existing && !existing.destroyed) {
    existing.refCount++;
    return makeLease(state, entriesMap, key, existing);
  }

  let compilePromise = inFlightMap.get(key) as Promise<RefCountedEntry<T>> | undefined;
  if (!compilePromise) {
    compilePromise = (async (): Promise<RefCountedEntry<T>> => {
      const value = await createAsync();
      if (state.evicted) {
        try {
          options?.destroy?.(value);
        } catch {
          // Mock safety
        }
        throw new Error("WebGpuSharedResources: device lost during async resource creation");
      }
      const existingNow = entriesMap.get(key) as RefCountedEntry<T> | undefined;
      if (existingNow && !existingNow.destroyed) {
        try {
          options?.destroy?.(value);
        } catch {
          // Mock safety
        }
        return existingNow;
      }
      const bytes = options?.bytes ?? 0;
      if (bytes > 0) {
        sharedReservedBytes += bytes;
      }
      const entry: RefCountedEntry<T> = {
        value,
        refCount: 0,
        bytes,
        destroyOnZeroRef: options?.destroyOnZeroRef ?? false,
        destroy: options?.destroy,
        destroyed: false,
      };
      entriesMap.set(key, entry);
      return entry;
    })();

    inFlightMap.set(key, compilePromise);
    const clearInFlight = (): void => {
      if (inFlightMap.get(key) === compilePromise) {
        inFlightMap.delete(key);
      }
    };
    compilePromise.then(clearInFlight, clearInFlight);
  }

  const entry = await compilePromise;
  if (state.evicted || entry.destroyed) {
    destroyEntry(entry);
    throw new Error("WebGpuSharedResources: device evicted before lease acquisition");
  }
  entry.refCount++;
  return makeLease(state, entriesMap, key, entry);
}
