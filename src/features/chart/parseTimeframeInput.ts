import {
  parseTimeframeInputResult,
  type TimeframeParseErrorCode,
  type TimeframeParseResult,
} from "../../core/timeframes.js";

export {
  parseTimeframeInputResult,
  type TimeframeParseErrorCode,
  type TimeframeParseResult,
};

/**
 * Convert keyboard timeframe input into a canonical listed or custom timeframe label.
 * Bare numbers are minutes. Suffixes follow the chart's timeframe labels:
 * m = minutes, M = months (case matters); h, d and w are case-insensitive.
 */
export function parseTimeframeInput(raw: string): string | null {
  const result = parseTimeframeInputResult(raw);
  return result.ok ? result.label : null;
}

export interface TimeframeKeyboardEventLike {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

export interface TimeframeInputState {
  buffer: string;
  invalid: boolean;
}

export interface TimeframeInputSubmission {
  raw: string;
  label: string | null;
  error?: string;
  message?: string;
}

export interface TimeframeInputTransition {
  handled: boolean;
  state: TimeframeInputState;
  submission?: TimeframeInputSubmission;
}

const EMPTY_INPUT: TimeframeInputState = { buffer: "", invalid: false };

function isPrintableKey(key: string): boolean {
  return key.length === 1;
}

export function isTimeframeInputSyntax(raw: string): boolean {
  return /^(\d+)([hHdDwWmM]?)$/.test(raw);
}

function hasUnitSuffix(raw: string): boolean {
  return /^(\d+)[hHdDwWmM]$/.test(raw);
}

export function nextTimeframeInputState(
  state: TimeframeInputState,
  event: TimeframeKeyboardEventLike,
): TimeframeInputTransition {
  if (event.ctrlKey || event.altKey || event.metaKey) return { handled: false, state };

  if (event.key === "Escape") {
    if (!state.buffer) return { handled: false, state };
    return { handled: true, state: { ...EMPTY_INPUT } };
  }

  if (event.key === "Backspace") {
    if (!state.buffer) return { handled: false, state };
    const buffer = state.buffer.slice(0, -1);
    return {
      handled: true,
      state: buffer ? { buffer, invalid: !isTimeframeInputSyntax(buffer) } : { ...EMPTY_INPUT },
    };
  }

  if (event.key === "Enter") {
    if (!state.buffer) return { handled: false, state };
    const raw = state.buffer;
    if (state.invalid) {
      const message = `Invalid timeframe input "${raw}".`;
      return {
        handled: true,
        state: { ...EMPTY_INPUT },
        submission: { raw, label: null, error: message, message },
      };
    }
    const parsed = parseTimeframeInputResult(raw);
    if (!parsed.ok) {
      return {
        handled: true,
        state: { ...EMPTY_INPUT },
        submission: { raw, label: null, error: parsed.message, message: parsed.message },
      };
    }
    return { handled: true, state: { ...EMPTY_INPUT }, submission: { raw, label: parsed.label } };
  }

  if (/^[0-9hHdDwWmM]$/.test(event.key)) {
    if (!state.buffer && !/^[0-9]$/.test(event.key)) return { handled: false, state };
    if (state.invalid || hasUnitSuffix(state.buffer)) {
      return { handled: true, state: { buffer: state.buffer, invalid: true } };
    }
    const buffer = state.buffer + event.key;
    return {
      handled: true,
      state: { buffer, invalid: !isTimeframeInputSyntax(buffer) },
    };
  }

  if (state.buffer && isPrintableKey(event.key)) {
    return {
      handled: true,
      state: { buffer: state.buffer, invalid: true },
    };
  }

  return { handled: false, state };
}
