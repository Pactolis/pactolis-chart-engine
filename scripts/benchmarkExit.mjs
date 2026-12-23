// @ts-check
// Exit codes shared by the GPU benchmark wrappers. A run that measured nothing must not look
// like a run that passed.
export const BENCHMARK_EXIT = Object.freeze({
  /** Measured, and every gate said GO (or the benchmark has no gate). */
  ok: 0,
  /** The benchmark itself failed. */
  failed: 1,
  /** No valid hardware or incomplete data: nothing was evaluated. */
  notEvaluated: 3,
  /** Measured, and at least one gate said NO_GO. */
  noGo: 4,
});

/**
 * @param {{ childStatus?: number | null; hardwareValid?: boolean; decisions?: readonly unknown[] }} result
 * @returns {number}
 */
export function benchmarkExitCode({ childStatus = 0, hardwareValid = false, decisions = [] }) {
  // `null` is a child that was killed or never started.
  if (childStatus !== 0) return childStatus ?? BENCHMARK_EXIT.failed;
  if (!hardwareValid || decisions.some((decision) => /^(?:NOT_EVALUATED|HARDWARE_INVALID)/.test(String(decision)))) {
    return BENCHMARK_EXIT.notEvaluated;
  }
  return decisions.some((decision) => decision === "NO_GO") ? BENCHMARK_EXIT.noGo : BENCHMARK_EXIT.ok;
}
