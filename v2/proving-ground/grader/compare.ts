/**
 * Wall 2 (One compare): three comparison primitives (sameSet, sameSequence,
 * sameNumber) and one tokenizer used identically on item text and facts.
 * Corrected Wall 2 rule: a span never cuts a token (start and end may fall on
 * whitespace or token boundaries, never strictly inside a token).
 */
export type TokenKind = 'link' | 'number' | 'invalid_number' | 'word' | 'punct';
export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

const VALID_GROUPED_NUM_RE = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const TOKEN_RE =
  /https?:\/\/[^\s<>()[\]{}"']+|(?<![\p{L}\p{N}_])-?\d+(?:,\d+)*(?:\.\d+)?(?![\p{L}\p{N}_])|[\p{L}\p{N}_]+|[^\s]/gu;
const tokenKey = (t: Token): string => `${t.kind}:${t.value}`;

export function sameSet<T>(
  expected: readonly T[],
  actual: readonly T[],
  keyOf: (v: T) => string = String,
): boolean {
  const exp = new Set(expected.map(keyOf));
  const act = new Set(actual.map(keyOf));
  if (exp.size !== expected.length || act.size !== actual.length || exp.size !== act.size) {
    return false;
  }
  for (const k of exp) {
    if (!act.has(k)) return false;
  }
  return true;
}

export function sameSequence<T>(
  expected: readonly T[],
  actual: readonly T[],
  keyOf: (v: T) => string = String,
  unique = false,
): boolean {
  if (expected.length !== actual.length) return false;
  if (
    unique &&
    (new Set(expected.map(keyOf)).size !== expected.length ||
      new Set(actual.map(keyOf)).size !== actual.length)
  ) {
    return false;
  }
  return expected.every((e, i) => keyOf(e) === keyOf(actual[i]!));
}

export function sameNumber(expected: number, actual: unknown): boolean {
  return (
    typeof actual === 'number' &&
    Number.isFinite(expected) &&
    Number.isFinite(actual) &&
    actual === expected
  );
}

export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const re = new RegExp(TOKEN_RE.source, TOKEN_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let raw = m[0];
    const start = m.index;
    if (/^https?:\/\//i.test(raw)) {
      const trimmed = raw.replace(/[.,;:!?]+$/, '');
      if (trimmed.length < raw.length) {
        re.lastIndex = start + trimmed.length;
        raw = trimmed;
      }
      tokens.push({ kind: 'link', value: raw.normalize('NFC'), start, end: start + raw.length });
      continue;
    }
    if (/^-?\d/.test(raw) && !/[\p{L}_]/u.test(raw)) {
      const grouped = !raw.includes(',') || VALID_GROUPED_NUM_RE.test(raw);
      const kind: TokenKind = grouped ? 'number' : 'invalid_number';
      const value = grouped ? raw.replaceAll(',', '') : raw;
      tokens.push({ kind, value, start, end: start + raw.length });
      continue;
    }
    const kind: TokenKind = /^[\p{L}\p{N}_]+$/u.test(raw) ? 'word' : 'punct';
    tokens.push({ kind, value: raw.normalize('NFC'), start, end: start + raw.length });
  }
  return tokens;
}

/** True iff [start, end) is within body and neither endpoint falls strictly inside a token. */
export function spanCutsNoToken(
  body: string,
  start: number,
  end: number,
  bodyTokens?: readonly Token[],
): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    return false;
  }
  if (end > body.length) return false;
  return (bodyTokens ?? tokenize(body)).every(
    (t) => !(t.start < start && start < t.end) && !(t.start < end && end < t.end),
  );
}

export const isSpanOnTokenEdges = spanCutsNoToken;

export function matchFactInSpan(
  body: string,
  start: number,
  end: number,
  fact: string,
  bodyTokens?: readonly Token[],
): boolean {
  const all = bodyTokens ?? tokenize(body);
  if (!spanCutsNoToken(body, start, end, all)) return false;
  const span = all.filter((t) => t.start >= start && t.end <= end);
  const want = tokenize(fact);
  if (!want.length || want.length > span.length) return false;
  for (let i = 0; i <= span.length - want.length; i++) {
    if (sameSequence(want, span.slice(i, i + want.length), tokenKey)) return true;
  }
  return false;
}
