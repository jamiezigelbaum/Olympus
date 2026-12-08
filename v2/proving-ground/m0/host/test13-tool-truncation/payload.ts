/**
 * Deterministic 50,000-character marker payload generator and marker analyzer
 * for M0 Test 13 (Tool Result Truncation).
 *
 * Marker layout (default totalChars=50_000, stepChars=1_000):
 *   - `<<M0_T13_MARKER_000>>` starts at char 0 (detects head truncation).
 *   - `<<M0_T13_MARKER_001>>` ends at exact char 1,000.
 *   - ...
 *   - `<<M0_T13_MARKER_050>>` ends at exact char 50,000.
 */

export const DEFAULT_TOTAL_CHARS = 50_000;
export const DEFAULT_STEP_CHARS = 1_000;

export const MARKER_STRICT_RE = /<<M0_T13_MARKER_(\d{3})>>/g;
export const MARKER_LOOSE_RE = /\bM0_T13_MARKER_(\d{3})\b/g;

export function formatMarker(index: number): string {
  return `<<M0_T13_MARKER_${String(index).padStart(3, '0')}>>`;
}

export function buildTruncationPayload(
  totalChars = DEFAULT_TOTAL_CHARS,
  stepChars = DEFAULT_STEP_CHARS,
): string {
  if (!Number.isInteger(totalChars) || totalChars < 1_000) {
    throw new RangeError('totalChars must be an integer >= 1000');
  }
  if (!Number.isInteger(stepChars) || stepChars < 100 || totalChars % stepChars !== 0) {
    throw new RangeError('stepChars must be an integer >= 100 that evenly divides totalChars');
  }

  const blocks = totalChars / stepChars;
  const parts: string[] = [];

  for (let b = 1; b <= blocks; b += 1) {
    const endMarker = formatMarker(b);
    const prefix = b === 1 ? `${formatMarker(0)} ` : '';
    const fillLen = stepChars - prefix.length - endMarker.length;
    if (fillLen < 0) throw new RangeError('stepChars too small for marker length');

    const fillerChunks: string[] = [];
    let remaining = fillLen;
    let lineNo = 1;
    while (remaining > 0) {
      const sentence = `Block ${String(b).padStart(3, '0')} line ${String(lineNo).padStart(2, '0')}: Cedar Road synthetic workshop log records timber batch verification and planar gauge note. `;
      if (sentence.length <= remaining) {
        fillerChunks.push(sentence);
        remaining -= sentence.length;
      } else {
        fillerChunks.push(sentence.slice(0, remaining));
        remaining = 0;
      }
      lineNo += 1;
    }
    parts.push(prefix + fillerChunks.join('') + endMarker);
  }

  const out = parts.join('');
  if (out.length !== totalChars) {
    throw new Error(`Payload length mismatch: got ${out.length}, expected ${totalChars}`);
  }
  return out;
}

export interface MarkerAnalysis {
  expected_max_marker: number;
  step_chars: number;
  total_unique_markers: number;
  first_marker: number | null;
  last_marker: number | null;
  last_contiguous_marker: number | null;
  contiguous_chars_preserved: number;
  missing_markers: number[];
  middle_truncated: boolean;
  is_complete: boolean;
}

export function analyzeMarkers(
  text: string,
  options: { expectedMaxMarker?: number; stepChars?: number; loose?: boolean } = {},
): MarkerAnalysis {
  const expectedMax = options.expectedMaxMarker ?? Math.floor(DEFAULT_TOTAL_CHARS / DEFAULT_STEP_CHARS);
  const stepChars = options.stepChars ?? DEFAULT_STEP_CHARS;
  const re = new RegExp((options.loose ? MARKER_LOOSE_RE : MARKER_STRICT_RE).source, 'g');

  const found = new Set<number>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const num = Number(match[1]);
    if (Number.isInteger(num) && num >= 0 && num <= expectedMax) {
      found.add(num);
    }
  }

  const sorted = [...found].sort((a, b) => a - b);
  const firstMarker = sorted.length > 0 ? sorted[0]! : null;
  const lastMarker = sorted.length > 0 ? sorted[sorted.length - 1]! : null;

  let lastContiguous: number | null = null;
  if (found.has(0)) {
    lastContiguous = 0;
    for (let i = 1; i <= expectedMax; i += 1) {
      if (found.has(i)) lastContiguous = i;
      else break;
    }
  } else if (found.has(1)) {
    lastContiguous = 1;
    for (let i = 2; i <= expectedMax; i += 1) {
      if (found.has(i)) lastContiguous = i;
      else break;
    }
  }

  const missing: number[] = [];
  for (let i = 0; i <= expectedMax; i += 1) {
    if (!found.has(i)) missing.push(i);
  }

  const middleTruncated =
    missing.length > 0 &&
    firstMarker !== null &&
    lastMarker !== null &&
    missing.some((m) => m > firstMarker && m < lastMarker);

  return {
    expected_max_marker: expectedMax,
    step_chars: stepChars,
    total_unique_markers: sorted.length,
    first_marker: firstMarker,
    last_marker: lastMarker,
    last_contiguous_marker: lastContiguous,
    contiguous_chars_preserved: lastContiguous !== null ? lastContiguous * stepChars : 0,
    missing_markers: missing,
    middle_truncated: middleTruncated,
    is_complete: missing.length === 0,
  };
}
