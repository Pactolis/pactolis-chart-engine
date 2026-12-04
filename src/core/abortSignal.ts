export function timeoutSignal(_ms: number): AbortSignal {
  return new AbortController().signal;
}

export function anySignal(_signals: readonly (AbortSignal | null | undefined)[]): AbortSignal {
  return new AbortController().signal;
}

export function cleanupAbortSignal(_signal: AbortSignal | null | undefined): void {}
