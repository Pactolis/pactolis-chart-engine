import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { timeoutSignal, anySignal, cleanupAbortSignal } from "../dist/core/abortSignal.js";

function countingTimers(t) {
  const live = new Set();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (cb, ms) => {
    const id = realSet(() => {
      live.delete(id);
      cb();
    }, ms);
    live.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    live.delete(id);
    realClear(id);
  };
  t.after(() => {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  });
  return live;
}

function spyListeners(signal) {
  const counts = { added: 0, removed: 0 };
  const realAdd = signal.addEventListener.bind(signal);
  const realRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args) => {
    counts.added++;
    return realAdd(...args);
  };
  signal.removeEventListener = (...args) => {
    counts.removed++;
    return realRemove(...args);
  };
  return counts;
}

async function withRemovedNativeAbortHelpers(names, fn) {
  const saved = new Map();
  for (const name of names) {
    saved.set(name, Object.getOwnPropertyDescriptor(AbortSignal, name));
    Object.defineProperty(AbortSignal, name, {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }
  try {
    return await fn();
  } finally {
    for (const [name, desc] of saved.entries()) {
      if (desc) Object.defineProperty(AbortSignal, name, desc);
      else delete AbortSignal[name];
    }
  }
}

function waitForAbortOrDeadline(signal, deadlineMs = 250) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, deadlineMs);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

test("timeoutSignal fallback aborts with TimeoutError", async () => {
  await withRemovedNativeAbortHelpers(["timeout", "any"], async () => {
    const sig = timeoutSignal(20);
    assert.equal(sig.aborted, false);
    await waitForAbortOrDeadline(sig, 250);
    assert.equal(sig.aborted, true, "timeoutSignal(20) must abort after delay");
    assert.equal(sig.reason?.name, "TimeoutError");
  });
});

test("timeoutSignal fallback clamps negative/non-finite delays and cleanupAbortSignal cancels timer early", async (t) => {
  await withRemovedNativeAbortHelpers(["timeout", "any"], async () => {
    const live = countingTimers(t);
    const sig = timeoutSignal(60_000);
    assert.equal(live.size, 1);
    cleanupAbortSignal(sig);
    assert.equal(live.size, 0, "cleanupAbortSignal must clear pending timeout timer");
    assert.equal(sig.aborted, false);

    // Safe no-op on repeated cleanup, null/undefined, and plain AbortSignal.
    cleanupAbortSignal(sig);
    cleanupAbortSignal(null);
    cleanupAbortSignal(undefined);
    cleanupAbortSignal(new AbortController().signal);

    const clamped = timeoutSignal(-5);
    await waitForAbortOrDeadline(clamped, 100);
    assert.equal(clamped.aborted, true, "negative timeout must clamp to 0ms and abort");
    assert.equal(clamped.reason?.name, "TimeoutError");
  });
});

test("anySignal fallback aborts immediately on already-aborted input with zero listeners", async () => {
  await withRemovedNativeAbortHelpers(["timeout", "any"], async () => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    const reason = new Error("already aborted");
    c1.abort(reason);

    const spy1 = spyListeners(c1.signal);
    const spy2 = spyListeners(c2.signal);

    const combined = anySignal([null, c1.signal, undefined, c2.signal]);
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason, reason);
    assert.equal(spy1.added, 0);
    assert.equal(spy2.added, 0);
  });
});

test("anySignal fallback propagates abort + reason and removes listeners from all sibling signals", async () => {
  await withRemovedNativeAbortHelpers(["timeout", "any"], async () => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();

    const spy1 = spyListeners(c1.signal);
    const spy2 = spyListeners(c2.signal);
    const spy3 = spyListeners(c3.signal);

    const combined = anySignal([c1.signal, c2.signal, c3.signal]);
    assert.equal(combined.aborted, false);
    assert.equal(spy1.added, 1);
    assert.equal(spy2.added, 1);
    assert.equal(spy3.added, 1);

    const reason = new Error("second failed");
    c2.abort(reason);
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason, reason);

    assert.equal(spy1.removed, spy1.added, "must detach listener from sibling signal 1");
    assert.equal(spy2.removed, spy2.added, "must detach listener from aborted signal 2");
    assert.equal(spy3.removed, spy3.added, "must detach listener from sibling signal 3");

    // Subsequent abort on another parent does not overwrite reason.
    c1.abort(new Error("later"));
    assert.equal(combined.reason, reason);
  });
});

test("cleanupAbortSignal detaches all listeners from still-live parent signals", async () => {
  await withRemovedNativeAbortHelpers(["timeout", "any"], async () => {
    const c1 = new AbortController();
    const c2 = new AbortController();

    const spy1 = spyListeners(c1.signal);
    const spy2 = spyListeners(c2.signal);

    const combined = anySignal([c1.signal, c2.signal]);
    assert.equal(spy1.added, 1);
    assert.equal(spy2.added, 1);
    assert.equal(spy1.removed, 0);
    assert.equal(spy2.removed, 0);

    cleanupAbortSignal(combined);
    assert.equal(combined.aborted, false);
    assert.equal(spy1.removed, spy1.added, "cleanupAbortSignal must remove all listeners from parent 1");
    assert.equal(spy2.removed, spy2.added, "cleanupAbortSignal must remove all listeners from parent 2");

    c1.abort(new Error("after cleanup"));
    assert.equal(combined.aborted, false, "cleaned-up signal must no longer react to parents");
  });
});

test("composite [parentController.signal, timeoutSignal(ms)] cleanup stops fallback timer cleanly", async (t) => {
  await withRemovedNativeAbortHelpers(["timeout", "any"], async () => {
    const live = countingTimers(t);
    const parent = new AbortController();
    const parentSpy = spyListeners(parent.signal);

    const ts = timeoutSignal(60_000);
    const combined = anySignal([parent.signal, ts]);
    assert.equal(live.size, 1);
    assert.equal(parentSpy.added, 1);

    cleanupAbortSignal(combined);
    assert.equal(live.size, 0, "cleaning up composite signal must cancel fallback timeout timer");
    assert.equal(parentSpy.removed, parentSpy.added);

    // Also verify parent abort cleans up child timeout timer.
    const parent2 = new AbortController();
    const combined2 = anySignal([parent2.signal, timeoutSignal(60_000)]);
    assert.equal(live.size, 1);
    parent2.abort("cancelled");
    assert.equal(combined2.aborted, true);
    assert.equal(combined2.reason, "cancelled");
    assert.equal(live.size, 0, "aborting parent must cancel sibling fallback timeout timer");
  });
});

test("native AbortSignal.any wrapping fallback timeoutSignal still cleans up timer", async (t) => {
  if (typeof AbortSignal.any !== "function") return;
  await withRemovedNativeAbortHelpers(["timeout"], async () => {
    const live = countingTimers(t);
    const parent = new AbortController();
    const combined = anySignal([parent.signal, timeoutSignal(60_000)]);
    assert.equal(live.size, 1);
    cleanupAbortSignal(combined);
    assert.equal(live.size, 0);
  });
});

test("native AbortSignal delegation works cleanly when available", async () => {
  const c = new AbortController();
  const ts = timeoutSignal(50);
  const combined = anySignal([c.signal, ts]);
  assert.equal(combined.aborted, false);
  c.abort("manual");
  assert.equal(combined.aborted, true);
  assert.equal(combined.reason, "manual");
  cleanupAbortSignal(combined);
  cleanupAbortSignal(ts);
});

async function collectTsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectTsFiles(full)));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("src/ contains no direct AbortSignal.any( or AbortSignal.timeout( outside src/core/abortSignal.ts", async () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const files = await collectTsFiles(srcRoot);
  const forbidden = /\bAbortSignal\.(?:any|timeout)\s*\(/;
  const offenders = [];
  for (const file of files) {
    const rel = relative(srcRoot, file).replaceAll("\\", "/");
    if (rel === "core/abortSignal.ts") continue;
    const text = await readFile(file, "utf8");
    if (forbidden.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `Direct AbortSignal.any/timeout found outside core/abortSignal.ts: ${offenders.join(", ")}`);
});
