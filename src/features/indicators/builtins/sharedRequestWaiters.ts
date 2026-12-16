/**
 * Charts waiting on a shared in-flight request (CE #640).
 *
 * Built-in indicators such as Options GEX Wall and Options Expected Move share one request per
 * cache key across every chart in the same JavaScript context. Each chart that asks while the
 * request is loading is recorded here under its indicator instance id, so that every one of them
 * is refreshed once when the request settles, whether it succeeded or failed.
 *
 * - The owner is the instance id, not the callback: hosts build a new `requestRefresh` closure
 *   on every frame, so a chart redrawn 100 times while loading is still one waiter. The latest
 *   callback replaces the earlier one.
 * - An owner waits on at most one request. Asking for another key, or calling `release`, drops
 *   it from the old one.
 * - Hiding, removing, restoring away, a market switch or disposing the chart runs the instance's
 *   cleanup in the shared state registry, which releases the owner here as well.
 */
import { registerIndicatorCleanup } from "./stateRegistry.js";

type Owner = string | (() => void);

export interface SharedRequestWaiters<R extends object> {
  /** Record `owner` as waiting on `request`; a later call for the same owner replaces it. */
  wait(owner: Owner, request: R, onUpdate: () => void): void;
  /** Stop `owner` from waiting on whatever request it was waiting on. */
  release(owner: Owner): void;
  /** Refresh every owner still waiting on `request` once and forget them. */
  settle(request: R): void;
  /** Owners waiting on `request` (or on any request when omitted). For tests and diagnostics. */
  waiterCount(request?: R): number;
}

/**
 * Owner for a draw context: the indicator instance id. Contexts without an id (direct calls
 * outside IndicatorManager) fall back to the callback itself, which keeps them distinct.
 */
export function waiterOwner(instanceId: string | undefined, onUpdate: () => void): Owner {
  return typeof instanceId === "string" && instanceId !== "" ? instanceId : onUpdate;
}

export function createSharedRequestWaiters<R extends object>(): SharedRequestWaiters<R> {
  const byRequest = new Map<R, Map<Owner, () => void>>();
  const requestByOwner = new Map<Owner, R>();
  const cleanups = new Map<string, () => void>();

  const release = (owner: Owner): void => {
    const request = requestByOwner.get(owner);
    if (request === undefined) return;
    requestByOwner.delete(owner);
    const waiters = byRequest.get(request);
    if (!waiters) return;
    waiters.delete(owner);
    if (waiters.size === 0) byRequest.delete(request);
  };

  const ensureCleanup = (owner: Owner): void => {
    if (typeof owner !== "string" || cleanups.has(owner)) return;
    const cleanup = (): void => {
      if (cleanups.get(owner) === cleanup) cleanups.delete(owner);
      release(owner);
    };
    cleanups.set(owner, cleanup);
    registerIndicatorCleanup(owner, cleanup);
  };

  return {
    wait(owner, request, onUpdate) {
      if (requestByOwner.get(owner) !== request) release(owner);
      let waiters = byRequest.get(request);
      if (!waiters) {
        waiters = new Map();
        byRequest.set(request, waiters);
      }
      waiters.set(owner, onUpdate);
      requestByOwner.set(owner, request);
      ensureCleanup(owner);
    },
    release,
    settle(request) {
      const waiters = byRequest.get(request);
      if (!waiters) return;
      byRequest.delete(request);
      const callbacks: Array<() => void> = [];
      for (const [owner, onUpdate] of waiters) {
        if (requestByOwner.get(owner) === request) requestByOwner.delete(owner);
        callbacks.push(onUpdate);
      }
      // One failing refresh must not keep the other charts waiting; the first error is
      // rethrown once everyone has been told.
      let firstError: unknown;
      let failed = false;
      for (const onUpdate of callbacks) {
        try {
          onUpdate();
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
        }
      }
      if (failed) throw firstError;
    },
    waiterCount(request) {
      if (request !== undefined) return byRequest.get(request)?.size ?? 0;
      return requestByOwner.size;
    },
  };
}
