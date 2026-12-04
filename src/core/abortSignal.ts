/**
 * Cross-runtime AbortSignal helpers with leak-free cleanup.
 * Uses native AbortSignal.timeout / AbortSignal.any when available (Node >= 22, modern browsers)
 * and falls back cleanly for Safari 15.4+ / older runtimes.
 */

const cleanups = new WeakMap<AbortSignal, () => void>();

type AbortSignalStatic = typeof AbortSignal & {
  timeout?: (ms: number) => AbortSignal;
  any?: (signals: Iterable<AbortSignal>) => AbortSignal;
};

/**
 * Returns an AbortSignal that aborts with a `TimeoutError` after `ms` milliseconds.
 * Call `cleanupAbortSignal` once the guarded operation settles to cancel any fallback timer.
 */
export function timeoutSignal(ms: number): AbortSignal {
  const timeoutMs = Math.max(0, Number.isFinite(ms) ? ms : 0);
  const ctor = typeof AbortSignal !== "undefined" ? (AbortSignal as AbortSignalStatic) : undefined;
  if (ctor && typeof ctor.timeout === "function") {
    return ctor.timeout(timeoutMs);
  }

  const controller = new AbortController();
  const err = typeof DOMException === "function"
    ? new DOMException("The operation was aborted due to timeout", "TimeoutError")
    : Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const timer = setTimeout(() => {
    cleanups.delete(controller.signal);
    controller.abort(err);
  }, timeoutMs);
  cleanups.set(controller.signal, () => clearTimeout(timer));
  return controller.signal;
}

/**
 * Returns an AbortSignal that aborts as soon as any non-nullish input signal aborts,
 * propagating the first aborted signal's `.reason`.
 * Call `cleanupAbortSignal` once the guarded operation settles to detach fallback listeners
 * and clean up any composite child signals (e.g. `timeoutSignal`).
 */
export function anySignal(signals: readonly (AbortSignal | null | undefined)[]): AbortSignal {
  const unique: AbortSignal[] = [];
  for (const s of signals) {
    if (s != null && !unique.includes(s)) unique.push(s);
  }

  const ctor = typeof AbortSignal !== "undefined" ? (AbortSignal as AbortSignalStatic) : undefined;
  if (ctor && typeof ctor.any === "function") {
    const result = ctor.any(unique);
    const childCleanups = unique.filter((s) => cleanups.has(s));
    if (childCleanups.length > 0) {
      cleanups.set(result, () => {
        for (const s of childCleanups) cleanupAbortSignal(s);
      });
    }
    return result;
  }

  const controller = new AbortController();
  for (const s of unique) {
    if (s.aborted) {
      for (const sig of unique) cleanupAbortSignal(sig);
      controller.abort(s.reason);
      return controller.signal;
    }
  }

  if (unique.length === 0) return controller.signal;

  const entries: Array<{ signal: AbortSignal; listener: () => void }> = [];
  let cleaned = false;
  const detachAll = (): void => {
    if (cleaned) return;
    cleaned = true;
    cleanups.delete(controller.signal);
    for (const entry of entries) {
      entry.signal.removeEventListener("abort", entry.listener);
    }
    entries.length = 0;
    for (const sig of unique) {
      cleanupAbortSignal(sig);
    }
  };

  cleanups.set(controller.signal, detachAll);

  for (const sig of unique) {
    const onAbort = (): void => {
      detachAll();
      controller.abort(sig.reason);
    };
    entries.push({ signal: sig, listener: onAbort });
    sig.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

/**
 * Releases timers and/or parent abort listeners associated with a signal returned by
 * `timeoutSignal` or `anySignal`. Safe no-op for nullish or native signals.
 */
export function cleanupAbortSignal(signal: AbortSignal | null | undefined): void {
  if (!signal) return;
  const cleanup = cleanups.get(signal);
  if (!cleanup) return;
  cleanups.delete(signal);
  cleanup();
}
