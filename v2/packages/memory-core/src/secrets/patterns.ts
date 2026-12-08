// Pure, synchronous secret-detection patterns carried from v1 `src/core/secret-patterns.ts`
// as declarative data (`pattern-data.json`, Plan 3.2, 4.1 carry-over list, R7, R8, P10).

import patternData from './pattern-data.json' with { type: 'json' };
import {
  B,
  CREDENTIAL_KEY_WORDS,
  ENV_CRED_KEY,
  PROSE_WORDS,
  R,
  STRONG_QUALIFIERS,
  canonicalizeScreeningText,
  credentialUrlMatches,
  hasCredShape,
  isNotLiteralCred,
  isPlaceholderValue,
  isPlausiblePassphrase,
  stripNonAlnum,
  trimValueEnd,
  urlCarriesCredential,
} from './values.ts';

export {
  canonicalizeScreeningText,
  isPlaceholderValue,
  secretScreeningVariants,
  urlOwnedRanges,
} from './values.ts';

export const SECRET_SCREEN_RULES_VERSION = patternData.rulesVersion;

export type SecretFindingType =
  | 'private_key_material'
  | 'prefixed_access_key_id'
  | 'prefixed_workspace_token'
  | 'api_secret_token'
  | 'credential_assignment';

export interface SecretPatternSpec {
  readonly findingType: SecretFindingType;
  readonly label: string;
  readonly pattern: RegExp;
  readonly extract?: (text: string) => RegExpMatchArray[];
  readonly accept?: (match: RegExpMatchArray) => boolean;
  readonly resolveSpan?: (match: RegExpMatchArray) => readonly [number, number] | null;
}

function leadBefore(input: string, idx: number, lim: number): string {
  const w = input.slice(Math.max(0, idx - lim), idx);
  const nl = Math.max(w.lastIndexOf('\n'), w.lastIndexOf('\r'));
  return nl === -1 ? w : w.slice(nl + 1);
}

function restOfLine(m: RegExpMatchArray): string {
  const after = (m.index ?? 0) + m[0].length;
  const w = (m.input ?? '').slice(after, after + B.lineWindow);
  const nl = w.search(/[\r\n]/);
  return nl === -1 ? w : w.slice(0, nl);
}

function* followingLines(
  input: string,
  fromEnd: number,
): Generator<{ readonly line: string; readonly end: number }> {
  let pos = fromEnd;
  while (pos < input.length && input[pos] !== '\n' && input[pos] !== '\r') pos += 1;
  if (input[pos] === '\r') pos += 1;
  if (input[pos] === '\n') pos += 1;
  while (pos < input.length) {
    let end = pos;
    while (end < input.length && input[end] !== '\n' && input[end] !== '\r') end += 1;
    yield { line: input.slice(pos, end), end };
    pos = end + (input[end] === '\r' && input[end + 1] === '\n' ? 2 : 1);
  }
}

interface AssignedValue {
  readonly value: string;
  readonly quoted: boolean;
  readonly tail: string;
}

function extractAssigned(g: Record<string, string | undefined>): AssignedValue {
  const qv = g.dq ?? g.sq ?? g.bq;
  if (qv !== undefined) return { value: qv.trim(), quoted: true, tail: '' };
  const raw = g.uv ?? '';
  const value = trimValueEnd(raw).trim();
  return { value, quoted: false, tail: raw.slice(value.length) };
}

function isIdentHandOff(m: RegExpMatchArray, a: AssignedValue): boolean {
  if (a.quoted || !R.bareIdent.test(a.value)) return false;
  if (R.codeLead.test(leadBefore(m.input ?? '', m.index ?? 0, B.leadWindow))) return true;
  return /[;)]/.test(a.tail) && (a.value.includes('_') || /[a-z][A-Z]/.test(a.value));
}

function assignmentAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {};
  const kw = (g.kw ?? '').toLowerCase();
  const a = extractAssigned(g);
  const { value, quoted } = a;
  if (!value) return false;
  const rest = value.startsWith('<') || value.startsWith('(') ? restOfLine(m) : '';
  if (isPlaceholderValue(value, quoted ? '' : rest) || isNotLiteralCred(value)) return false;
  const isPass = kw.startsWith('pass') || kw === 'pwd';
  const isSec = isPass || kw.includes('secret');
  if (/\s/.test(value)) return isSec && isPlausiblePassphrase(value);
  if (PROSE_WORDS.has(stripNonAlnum(value))) return false;
  if (quoted && isSec) return value.length >= B.minSecretLen;
  if (isIdentHandOff(m, a)) return false;
  let strong = true;
  if (kw === 'secret' || kw === 'token') {
    const start = m.index ?? 0;
    const lead = (m.input ?? '').slice(Math.max(0, start - B.leadWindow), start);
    if (kw === 'token' && R.nonCredPrefix.test(lead)) return false;
    if (!/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(lead)) {
      const prev = /([A-Za-z]+)[ \t]+$/.exec(lead)?.[1]?.toLowerCase();
      strong = prev !== undefined && STRONG_QUALIFIERS.has(prev);
      if (!strong && /[?&]$/.test(lead)) return false;
    }
  }
  if (!strong) return value.length >= B.minStrongLen && hasCredShape(value);
  if (value.length >= B.minStrongLen || (value.length >= B.minShapedLen && hasCredShape(value))) {
    return true;
  }
  const tail = restOfLine(m).trim();
  return (
    isPass &&
    !g.nl &&
    value.length >= B.minSecretLen &&
    (tail === '' || /^(?:#|\/\/|;|--)/.test(tail))
  );
}

function envAssignmentAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {};
  const key = g.ek ?? '';
  if (
    !ENV_CRED_KEY.test(key) ||
    R.nonCredTail.test(key) ||
    R.nonCredCamel.test(key) ||
    R.nonCredTokenKey.test(key)
  ) {
    return false;
  }
  const a = extractAssigned(g);
  const { value, quoted } = a;
  if (value.replace(/\s+/g, '').length < B.minSecretLen) return false;
  const rest = value.startsWith('<') || value.startsWith('(') ? restOfLine(m) : '';
  if (isPlaceholderValue(value, quoted ? '' : rest) || isNotLiteralCred(value)) return false;
  const badProse = /\s/.test(value)
    ? !isPlausiblePassphrase(value)
    : PROSE_WORDS.has(stripNonAlnum(value));
  if (badProse) return false;
  return !isIdentHandOff(m, a);
}

function privateKeySpan(m: RegExpMatchArray): readonly [number, number] {
  const input = m.input ?? '';
  const start = m.index ?? 0;
  const after = start + m[0].length;
  R.pemEnd.lastIndex = after;
  const endMatch = R.pemEnd.exec(input);
  if (endMatch) {
    R.pemBegin.lastIndex = after;
    const nextBegin = R.pemBegin.exec(input);
    if (!nextBegin || endMatch.index < nextBegin.index) {
      return [start, endMatch.index + endMatch[0].length];
    }
  }
  let spanEnd = after;
  let sawHeader = false;
  for (const row of followingLines(input, after)) {
    if (!row.line.trim()) {
      if (sawHeader) {
        sawHeader = false;
        continue;
      }
      break;
    }
    if (R.pemHeaderLine.test(row.line)) {
      sawHeader = true;
      spanEnd = row.end;
      continue;
    }
    if (R.pemB64Line.test(row.line)) {
      sawHeader = false;
      spanEnd = row.end;
      continue;
    }
    break;
  }
  return [start, spanEnd];
}

function blockScalarSpan(m: RegExpMatchArray): readonly [number, number] | null {
  const input = m.input ?? '';
  const start = m.index ?? 0;
  const g = m.groups ?? {};
  const kw = (g.kw ?? '').toLowerCase();
  const lead = leadBefore(input, start, B.lineWindow);
  const keyIndent = (/^[ \t]*/.exec(lead)?.[0] ?? '').length;
  if ((g.ind ?? '').length <= keyIndent) return null;
  const isSec = kw.startsWith('pass') || kw === 'pwd' || kw.includes('secret');
  const lines = [(g.bv ?? '').trim()];
  const matchEnd = start + m[0].length;
  let spanEnd = matchEnd;
  let accepted = false;
  const judge = (v: string): boolean => {
    if (!v || isPlaceholderValue(v) || isNotLiteralCred(v)) return false;
    if (/\s/.test(v)) return isSec && isPlausiblePassphrase(v);
    if (PROSE_WORDS.has(stripNonAlnum(v))) return false;
    return v.length >= (isSec ? B.minSecretLen : B.minShapedLen);
  };
  const evalLines = (): boolean => {
    const data = lines.filter((l) => l && !/^#(?:\s|$)/.test(l));
    return data.length > 0 && (judge(data[0]!) || (data.length > 1 && judge(data.join(' '))));
  };
  for (const row of followingLines(input, matchEnd)) {
    const trimmed = row.line.trim();
    if (!trimmed) continue;
    if (row.line.length - row.line.trimStart().length <= keyIndent) break;
    if (lines.length < B.multilineMaxLines && row.end - matchEnd <= B.multilineWindow) {
      lines.push(trimmed);
    } else if (!accepted) {
      accepted = evalLines();
      if (!accepted) return null;
    }
    spanEnd = row.end;
  }
  return accepted || evalLines() ? [start, spanEnd] : null;
}

function isRecoveryEntry(entry: string): boolean {
  const stripped = entry
    .trim()
    .replace(/^[ \t]*(?:[-*•]|\d{1,2}[.)])[ \t]+/, '')
    .replace(/^[*_]{0,2}["'`]?/, '');
  const code = R.recoveryVal.exec(stripped)?.[0];
  if (!code || !/[0-9]/.test(code) || code.replace(/[^A-Za-z0-9]/g, '').length < B.minSecretLen) {
    return false;
  }
  return code
    .split(/[- ]/)
    .every((seg) => !(/^[a-z]+$/.test(seg) && /[g-z]/.test(seg)) && !/^(.)\1+$/.test(seg));
}

function recoveryCodeSpan(m: RegExpMatchArray): readonly [number, number] | null {
  const hasLine = (line: string): boolean => line.split(/[,;]|[ \t]{2,}/).some(isRecoveryEntry);
  const isMasked = (line: string): boolean =>
    line
      .split(/[,;]|[ \t]{2,}/)
      .some((e) =>
        R.maskedCodeEntry.test(e.trim().replace(/^[ \t]*(?:[-*•]|\d{1,2}[.)])[ \t]+/, '')),
      );
  const input = m.input ?? '';
  const start = m.index ?? 0;
  const end = start + m[0].length;
  let hit = hasLine(m.groups?.rest ?? '');
  let spanEnd = end;
  let started = false;
  let seen = 0;
  for (const row of followingLines(input, end)) {
    if (!hit && (row.end - end > B.multilineWindow || seen >= B.multilineMaxLines)) break;
    if (!row.line.trim()) {
      if (started) break;
      continue;
    }
    started = true;
    seen += 1;
    if (hasLine(row.line)) {
      hit = true;
      spanEnd = row.end;
      continue;
    }
    if (hit && !isMasked(row.line)) break;
  }
  return hit ? [start, spanEnd] : null;
}

function recoveryKeyphraseAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {};
  if (g.tok !== undefined) {
    return g.tok.length >= B.minShapedLen && /[0-9]/.test(g.tok) && !isPlaceholderValue(g.tok);
  }
  const rest = trimValueEnd((g.rest ?? '').trim());
  if (!rest || isPlaceholderValue(rest) || isNotLiteralCred(rest)) return false;
  if (/\s/.test(rest)) return isPlausiblePassphrase(rest);
  return (
    rest.length >= B.minSecretLen &&
    hasCredShape(rest) &&
    !PROSE_WORDS.has(stripNonAlnum(rest))
  );
}

function defaultSpan(
  pred: (m: RegExpMatchArray) => boolean,
): (m: RegExpMatchArray) => readonly [number, number] | null {
  return (m: RegExpMatchArray) =>
    pred(m) ? [m.index ?? 0, (m.index ?? 0) + m[0].length] : null;
}

function isUnmaskedPrefixedToken(m: RegExpMatchArray): boolean {
  const full = m[0];
  const body = full.replace(R.tokenPrefixStrip, '');
  return (
    Boolean(body) &&
    !R.maskedRun.test(full) &&
    !/^(.)\1+$/.test(body) &&
    !isPlaceholderValue(full) &&
    !/example|your|placeholder/i.test(full)
  );
}

const SPAN_RESOLVERS: Readonly<
  Record<string, (m: RegExpMatchArray) => readonly [number, number] | null>
> = {
  url: defaultSpan((m) => urlCarriesCredential(m[0])),
  privateKey: privateKeySpan,
  unmasked: defaultSpan(isUnmaskedPrefixedToken),
  assignment: defaultSpan(assignmentAccepted),
  env: defaultSpan(envAssignmentAccepted),
  block: blockScalarSpan,
  passphrase: defaultSpan((m) => isPlausiblePassphrase(m.groups?.mv ?? '')),
  userinfo: defaultSpan((m) => {
    const pw = canonicalizeScreeningText(m.groups?.pw ?? '');
    return !isPlaceholderValue(pw) && !/^(?:pass(?:word)?|secret|user|username|pwd)$/i.test(pw);
  }),
  groupTok: defaultSpan((m) => !isPlaceholderValue(m.groups?.tok ?? '')),
  recoveryCode: recoveryCodeSpan,
  recoveryPhrase: defaultSpan(recoveryKeyphraseAccepted),
  groupKey: defaultSpan((m) => !isPlaceholderValue(m.groups?.key ?? '')),
  groupSig: defaultSpan((m) => !isPlaceholderValue(m.groups?.sig ?? '')),
};

export const SECRET_PATTERNS: readonly SecretPatternSpec[] = patternData.rules.map((r) => ({
  findingType: r.findingType as SecretFindingType,
  label: r.label,
  pattern: new RegExp(
    r.source.replace('${CRED_KEYS}', CREDENTIAL_KEY_WORDS).replace('${VAL}', patternData.valExpr),
    r.flags,
  ),
  ...(r.extract === 'url' ? { extract: credentialUrlMatches } : {}),
  ...(r.accept && Object.hasOwn(SPAN_RESOLVERS, r.accept)
    ? { resolveSpan: SPAN_RESOLVERS[r.accept] }
    : {}),
}));
