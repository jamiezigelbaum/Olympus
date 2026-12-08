// Pure, synchronous secret-detection patterns carried from v1 `src/core/secret-patterns.ts`
// as declarative data (`pattern-data.json`, Plan 3.2, 4.1 carry-over list, R7, R8, P10).

import patternData from './pattern-data.json' with { type: 'json' };

export const SECRET_SCREEN_RULES_VERSION = patternData.rulesVersion;

export type SecretFindingType =
  | 'private_key_material' | 'aws_access_key_id' | 'slack_token' | 'api_secret_token' | 'credential_assignment';

export interface SecretPatternSpec {
  readonly findingType: SecretFindingType;
  readonly label: string;
  readonly pattern: RegExp;
  readonly extract?: (text: string) => RegExpMatchArray[];
  readonly accept?: (match: RegExpMatchArray) => boolean;
}

const CANONICAL_MAX_PASSES = 4; // number-ok: bounded HTML/percent decode passes
const MIN_SECRET_LEN = 6; // number-ok: minimum literal secret length
const MIN_SHAPED_LEN = 8; // number-ok: minimum digit/symbol-bearing token length
const MIN_STRONG_LEN = 12; // number-ok: minimum unshaped credential length
const MAX_PASSPHRASE_WORDS = 14; // number-ok: maximum words in a passphrase
const LEAD_WINDOW = 80; // number-ok: bounded lookbehind slice for qualifier/code checks
const LINE_WINDOW = 200; // number-ok: bounded same-line lookahead slice
const MULTILINE_WINDOW = 600; // number-ok: bounded multi-line lookahead slice
const MULTILINE_MAX_LINES = 16; // number-ok: bounded YAML/recovery line scan

const HTML_ENTITIES: Readonly<Record<string, string>> = patternData.htmlEntities;
const PROSE_WORDS = new Set(patternData.proseWords);
const BARE_LITERALS = new Set(patternData.bareLiterals);
const COMMON_OBJECTS = new Set(patternData.commonObjects);
const STRONG_QUALIFIERS = new Set(patternData.strongQualifiers);
const CREDENTIAL_KEYS: readonly { readonly pattern: string; readonly legacy?: boolean; readonly urlOnly?: boolean }[] =
  patternData.credentialKeys;

const CREDENTIAL_KEY_WORDS = CREDENTIAL_KEYS.filter((k) => !k.urlOnly).map((k) => k.pattern).join('|');
const LEGACY_KEY_WORDS = CREDENTIAL_KEYS.filter((k) => k.legacy).map((k) => k.pattern).join('|');
const CREDENTIAL_QUERY_KEY = new RegExp(`^(?:${CREDENTIAL_KEYS.map((k) => k.pattern).join('|')})$`, 'i');
const URL_SCHEME = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//gi;
const PLACEHOLDER_AT = /<[\w-]{1,64}>/y;
const IPV6_AT = /\[[a-f0-9:.]{2,45}\]/iy;
const MASKED_RUN = /(?:\*{3,}|•{3,}|…|\.{3,}|[xX]{5,})/;
const PLACEHOLDER_WORDS = new RegExp(patternData.placeholderFragments.join('|'), 'i');
const CODE_LOOKUP =
  /^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|system\.getenv|deno\.env|getenv|environ|env|config|settings|secrets?|self|this|args|opts|options|params|req|request|ctx|vault|input)[.[(]/i;
const CALL_EXPR = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(/;
const MEMBER_CHAIN = /^[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)+$/;
const TYPE_ANN =
  /^(?:secretstr(?:ing)?|optional[[<]|option<|union[[<]|promise<|record<|array<|string\s*\||[a-z]+\s*\|\s*(?:undefined|null))/i;
const BARE_IDENT = /^[A-Za-z_$][A-Za-z_$]*$/;
const CRED_WORD = /pass(?:word|wd|phrase|code)|secret|token|api[_-]?key|credential/i;
const CRED_NOUN = /^(?:pass(?:word|phrase|code)|passwd|secret|token|credential)s?$/;
const IDENT_NAME = /^[A-Za-z]+(?:[_-][A-Za-z]+)+$/;
const NON_CRED_PREFIX = /(?:page|sync|cursor|continuation|resume|batch|delta|csrf|xsrf|nonce)[_ .-]?$/i;
const CODE_LEAD =
  /(?:^|[^\w$])(?:const|let|var|val|final|static|public|private|protected|readonly|def)\s+[^=:\n]*$|[\w$]+\.[\w$]*$/;
const ENV_CRED_KEY = new RegExp(CREDENTIAL_KEY_WORDS, 'i');
const NON_CRED_TAIL =
  /[_.-](?:file|path|dir|url|uri|hash|hashed|salt|type|length|len|ttl|expiry|expires|expiration|policy|field|header|endpoint|name|label|count|size|min|max|regex|pattern|prefix|id)$/i;
const NON_CRED_CAMEL =
  /[a-z](?:File|Path|Dir|Url|Uri|Hash|Hashed|Salt|Type|Length|Ttl|Expiry|Expires|Name|Label|Count|Size|Min|Max|Regex|Pattern|Prefix|Id)$/;

function decodeHtmlEntitiesStrict(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (raw, dec, hex, named) => {
    if (named) return HTML_ENTITIES[named.toLowerCase()] ?? raw;
    const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp <= 0) return raw;
    try { const ch = String.fromCodePoint(cp); return /^[\uD800-\uDFFF]$/.test(ch) ? raw : ch; }
    catch { return raw; }
  });
}

export function canonicalizeScreeningText(value: string): string {
  for (let depth = 0; depth < CANONICAL_MAX_PASSES; depth++) {
    const next = decodeHtmlEntitiesStrict(value.normalize('NFKC'))
      .replace(/(?:%[0-9a-f]{2})+/gi, (enc) => {
        try { return decodeURIComponent(enc); } catch {
          return enc.replace(/%([0-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
        }
      })
      .normalize('NFKC')
      .replace(/[\p{Quotation_Mark}`]/gu, (q) => (/['‘’‚‛`]/.test(q) ? "'" : '"'));
    if (next === value) break;
    value = next;
  }
  return value;
}

export const secretScreeningVariants = (text: string): readonly string[] => {
  const c = canonicalizeScreeningText(text);
  return c === text ? [text] : [text, c];
};

function trimValueEnd(value: string): string {
  let end = value.length;
  while (end > 0 && ';,)]}'.includes(value[end - 1]!)) end -= 1;
  while (end > 0 && value[end - 1] === '.') end -= 1;
  return value.slice(0, end);
}

function stripNonAlnum(word: string): string {
  const s = word.toLowerCase();
  const ok = (c: string) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z');
  let a = 0; let b = s.length;
  while (a < b && !ok(s[a]!)) a += 1;
  while (b > a && !ok(s[b - 1]!)) b -= 1;
  return s.slice(a, b);
}

function isVariableRef(value: string): boolean {
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(value);
  if (!m) return false;
  const n = m[1]!;
  return m[2] ? m[2].startsWith('/') : n.includes('_') || n === n.toUpperCase() || (!/[0-9]/.test(n) && n === n.toLowerCase());
}

export function isPlaceholderValue(value: string, lineRest = ''): boolean {
  const v = value.trim();
  if (!v) return true;
  if ((v.startsWith('<') && (v.includes('>') || lineRest.includes('>'))) ||
      (v.startsWith('(') && (v.includes(')') || lineRest.includes(')')))) return true;
  if (/^[[{].*[\]}]$/.test(v) || /\$\{|\{\{|<%|%\(|\$\(|^%[A-Za-z_]+%$/.test(v)) return true;
  if (isVariableRef(v) || MASKED_RUN.test(v) || /^(.)\1+$/.test(v)) return true;
  if (/^[A-Za-z_-]{1,24}[.,;]*$/.test(v) && BARE_LITERALS.has(v.replace(/[.,;]+$/, '').toLowerCase())) return true;
  return PLACEHOLDER_WORDS.test(v);
}

const isNotLiteralCred = (v: string): boolean =>
  CODE_LOOKUP.test(v) || (IDENT_NAME.test(v) && CRED_WORD.test(v)) || CALL_EXPR.test(v) || TYPE_ANN.test(v) ||
  (MEMBER_CHAIN.test(v) && v.split('.').some((s) => CRED_WORD.test(s) || COMMON_OBJECTS.has(s.toLowerCase()))) ||
  /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^(?:\.{0,2}\/|~\/|[A-Za-z]:[\\/])/.test(v);

const hasCredShape = (v: string): boolean => /[0-9]/.test(v) || /[^A-Za-z0-9_.\-\s]/.test(v);

function isPlausiblePassphrase(value: string): boolean {
  const v = value.trim();
  if (!/^[^\r\n]{6,160}$/.test(v) || /[?:]$/.test(v) || /\bhttps?:\/\//i.test(v)) return false;
  if (isPlaceholderValue(v) || isNotLiteralCred(v)) return false;
  const words = v.split(/\s+/);
  if (words.length < 2 || words.length > MAX_PASSPHRASE_WORDS) return false;
  return !CRED_NOUN.test(stripNonAlnum(words[words.length - 1]!)) && !words.some((w) => PROSE_WORDS.has(stripNonAlnum(w)));
}

function urlCarriesCredential(candidate: string, userinfoOnly = false): boolean {
  try {
    const url = new URL(candidate);
    const pw = canonicalizeScreeningText(url.password);
    if (pw && !isPlaceholderValue(pw) && !/^(?:pass(?:word)?|secret|user|username|pwd)$/i.test(pw)) return true;
    if (userinfoOnly) return false;
    for (const part of [url.search.slice(1), url.hash.slice(1).replace(/^[^?]*\?/, '')]) {
      for (const variant of secretScreeningVariants(part)) {
        for (const [k, v] of new URLSearchParams(variant)) {
          if (CREDENTIAL_QUERY_KEY.test(canonicalizeScreeningText(k)) && !isPlaceholderValue(canonicalizeScreeningText(v))) return true;
        }
      }
    }
  } catch { /* Not a valid URL; other patterns still apply. */ }
  return false;
}

function credentialUrlMatches(text: string): RegExpMatchArray[] {
  const whole = text.trim();
  if (urlCarriesCredential(whole, true)) return [Object.assign([whole] as [string], { index: text.indexOf(whole), input: text })];
  const starts = new RegExp(URL_SCHEME);
  const matches: RegExpMatchArray[] = [];
  let match: RegExpExecArray | null;
  while ((match = starts.exec(text))) {
    let end = starts.lastIndex; let parens = 0; let auth = true;
    for (; end < text.length; end++) {
      const ch = text[end]!;
      if (/[\s\p{Quotation_Mark}`>]/u.test(ch)) break;
      if (ch === '<') { PLACEHOLDER_AT.lastIndex = end; const ph = text[end - 1] === '=' ? PLACEHOLDER_AT.exec(text)?.[0] : undefined; if (!ph) break; end += ph.length - 1; }
      else if (ch === '[') { IPV6_AT.lastIndex = end; const h = auth ? IPV6_AT.exec(text)?.[0] : undefined; if (!h) break; end += h.length - 1; }
      else if (ch === ']') break;
      else if (ch === '(') parens++;
      else if (ch === ')') { if (parens === 0) break; parens--; }
      if ('/?#'.includes(ch)) auth = false;
    }
    match[0] = text.slice(match.index, end);
    matches.push(match);
    starts.lastIndex = end;
  }
  return matches;
}

const leadBefore = (input: string, idx: number, lim: number): string => {
  const w = input.slice(Math.max(0, idx - lim), idx);
  const nl = Math.max(w.lastIndexOf('\n'), w.lastIndexOf('\r'));
  return nl === -1 ? w : w.slice(nl + 1);
};
const restOfLine = (m: RegExpMatchArray): string => {
  const w = (m.input ?? '').slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + LINE_WINDOW);
  const nl = w.search(/[\r\n]/);
  return nl === -1 ? w : w.slice(0, nl);
};

function extractAssigned(g: Record<string, string | undefined>): { value: string; quoted: boolean; tail: string } {
  const qv = g.dq ?? g.sq ?? g.bq;
  if (qv !== undefined) return { value: qv.trim(), quoted: true, tail: '' };
  const raw = g.uv ?? '';
  const value = trimValueEnd(raw).trim();
  return { value, quoted: false, tail: raw.slice(value.length) };
}

const isIdentHandOff = (m: RegExpMatchArray, a: { value: string; quoted: boolean; tail: string }): boolean =>
  !a.quoted && BARE_IDENT.test(a.value) &&
  (CODE_LEAD.test(leadBefore(m.input ?? '', m.index ?? 0, LEAD_WINDOW)) ||
    (/[;)]/.test(a.tail) && (a.value.includes('_') || /[a-z][A-Z]/.test(a.value))));

function assignmentAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {}; const kw = (g.kw ?? '').toLowerCase();
  const a = extractAssigned(g); const { value, quoted } = a;
  if (!value) return false;
  const rest = value.startsWith('<') || value.startsWith('(') ? restOfLine(m) : '';
  if (isPlaceholderValue(value, quoted ? '' : rest) || isNotLiteralCred(value)) return false;
  const isPass = kw.startsWith('pass') || kw === 'pwd';
  const isSec = isPass || kw.includes('secret');
  if (/\s/.test(value)) return isSec && isPlausiblePassphrase(value);
  if (PROSE_WORDS.has(stripNonAlnum(value))) return false;
  if (quoted && isSec) return value.length >= MIN_SECRET_LEN;
  if (isIdentHandOff(m, a)) return false;
  let strong = true;
  if (kw === 'secret' || kw === 'token') {
    const start = m.index ?? 0;
    const lead = (m.input ?? '').slice(Math.max(0, start - LEAD_WINDOW), start);
    if (kw === 'token' && NON_CRED_PREFIX.test(lead)) return false;
    if (!/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(lead)) {
      const prev = /([A-Za-z]+) $/.exec(lead)?.[1]?.toLowerCase();
      strong = prev !== undefined && STRONG_QUALIFIERS.has(prev);
      if (!strong && /[?&]$/.test(lead)) return false;
    }
  }
  if (!strong) return value.length >= MIN_STRONG_LEN && hasCredShape(value);
  if (value.length >= MIN_STRONG_LEN || (value.length >= MIN_SHAPED_LEN && hasCredShape(value))) return true;
  const r = restOfLine(m).trim();
  return isPass && !g.nl && value.length >= MIN_SECRET_LEN && (r === '' || /^(?:#|\/\/|;|--)/.test(r));
}

function envAssignmentAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {}; const key = g.ek ?? '';
  if (!ENV_CRED_KEY.test(key) || NON_CRED_TAIL.test(key) || NON_CRED_CAMEL.test(key)) return false;
  const a = extractAssigned(g); const { value, quoted } = a;
  if (value.replace(/\s+/g, '').length < MIN_SECRET_LEN) return false;
  const rest = value.startsWith('<') || value.startsWith('(') ? restOfLine(m) : '';
  if (isPlaceholderValue(value, quoted ? '' : rest) || isNotLiteralCred(value)) return false;
  if (/\s/.test(value) ? !isPlausiblePassphrase(value) : PROSE_WORDS.has(stripNonAlnum(value))) return false;
  return !isIdentHandOff(m, a);
}

function blockScalarAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {}; const kw = (g.kw ?? '').toLowerCase();
  const keyIndent = (/^[ \t]*/.exec(leadBefore(m.input ?? '', m.index ?? 0, LINE_WINDOW))?.[0] ?? '').length;
  if ((g.ind ?? '').length <= keyIndent) return false;
  const isSec = kw.startsWith('pass') || kw === 'pwd' || kw.includes('secret');
  const lines = [(g.bv ?? '').trim()];
  const end = (m.index ?? 0) + m[0].length;
  for (const line of (m.input ?? '').slice(end, end + MULTILINE_WINDOW).split(/\r?\n/).slice(1)) {
    if (lines.length >= MULTILINE_MAX_LINES) break;
    const t = line.trim();
    if (!t) continue;
    if (line.length - line.trimStart().length <= keyIndent) break;
    lines.push(t);
  }
  const data = lines.filter((l) => l && !/^#(?:\s|$)/.test(l));
  const judge = (v: string): boolean => !(!v || isPlaceholderValue(v) || isNotLiteralCred(v)) &&
    (/\s/.test(v) ? isSec && isPlausiblePassphrase(v) : !PROSE_WORDS.has(stripNonAlnum(v)) && v.length >= (isSec ? MIN_SECRET_LEN : MIN_SHAPED_LEN));
  return data.length > 0 && (judge(data[0]!) || (data.length > 1 && judge(data.join(' '))));
}

const RECOVERY_VAL = /^(?:\d{3,5}(?: \d{3,5}){1,3}|[A-Za-z0-9]{2,40}(?:-[A-Za-z0-9]{2,40}){0,7})(?=$|[\s,;.)\]"'\x60*_])/;
const isRecoveryEntry = (entry: string): boolean => {
  const code = RECOVERY_VAL.exec(entry.trim().replace(/^[ \t]*(?:[-*•]|\d{1,2}[.)])[ \t]+/, '').replace(/^[*_]{0,2}["'\x60]?/, ''))?.[0];
  if (!code || !/[0-9]/.test(code) || code.replace(/[^A-Za-z0-9]/g, '').length < MIN_SECRET_LEN) return false;
  return code.split(/[- ]/).every((g) => !(/^[a-z]+$/.test(g) && /[g-z]/.test(g)) && !/^(.)\1+$/.test(g));
};

function recoveryCodeAccepted(m: RegExpMatchArray): boolean {
  const hasLine = (l: string) => l.split(/[,;]|[ \t]{2,}/).some(isRecoveryEntry);
  if (hasLine(m.groups?.rest ?? '')) return true;
  const end = (m.index ?? 0) + m[0].length;
  let started = false;
  for (const line of (m.input ?? '').slice(end, end + MULTILINE_WINDOW).split(/\r?\n|\r/, MULTILINE_MAX_LINES + 1).slice(1)) {
    if (!line.trim()) { if (started) break; continue; }
    started = true;
    if (hasLine(line)) return true;
  }
  return false;
}

function recoveryKeyphraseAccepted(m: RegExpMatchArray): boolean {
  const g = m.groups ?? {};
  if (g.tok !== undefined) return g.tok.length >= MIN_SHAPED_LEN && /[0-9]/.test(g.tok) && !isPlaceholderValue(g.tok);
  const rest = trimValueEnd((g.rest ?? '').trim());
  if (!rest || isPlaceholderValue(rest) || isNotLiteralCred(rest)) return false;
  return /\s/.test(rest) ? isPlausiblePassphrase(rest) : rest.length >= MIN_SECRET_LEN && hasCredShape(rest) && !PROSE_WORDS.has(stripNonAlnum(rest));
}

const VAL_EXPR = String.raw`(?:"(?<dq>(?:[^"\\\n\r]|\\.)*)"|'(?<sq>(?:[^'\\\n\r]|\\.)*)'|\x60(?<bq>[^\x60\n\r]*)\x60|(?<uv>[^\s"'\x60]+))`;
const ACCEPTORS: Readonly<Record<string, (m: RegExpMatchArray) => boolean>> = {
  url: (m) => urlCarriesCredential(m[0]),
  unmasked: (m) => { const b = m[0].replace(/^(?:github_pat_|[A-Za-z]+[_-])+/, ''); return Boolean(b) && !MASKED_RUN.test(b) && !/^(.)\1+$/.test(b) && !/example|your|placeholder/i.test(b); },
  assignment: assignmentAccepted,
  env: envAssignmentAccepted,
  block: blockScalarAccepted,
  passphrase: (m) => isPlausiblePassphrase(m.groups?.mv ?? ''),
  userinfo: (m) => { const pw = canonicalizeScreeningText(m.groups?.pw ?? ''); return !isPlaceholderValue(pw) && !/^(?:pass(?:word)?|secret|user|username|pwd)$/i.test(pw); },
  groupTok: (m) => !isPlaceholderValue(m.groups?.tok ?? ''),
  recoveryCode: recoveryCodeAccepted,
  recoveryPhrase: recoveryKeyphraseAccepted,
  groupKey: (m) => !isPlaceholderValue(m.groups?.key ?? ''),
  groupSig: (m) => !isPlaceholderValue(m.groups?.sig ?? ''),
};

export const SECRET_PATTERNS: readonly SecretPatternSpec[] = patternData.rules.map((r) => {
  const source = r.source.replace('${LEGACY_KEYS}', LEGACY_KEY_WORDS).replace('${CRED_KEYS}', CREDENTIAL_KEY_WORDS).replace('${VAL}', VAL_EXPR);
  const accept = r.accept ? ACCEPTORS[r.accept] : undefined;
  return {
    findingType: r.findingType as SecretFindingType,
    label: r.label,
    pattern: new RegExp(source, r.flags),
    ...(r.extract === 'url' ? { extract: credentialUrlMatches } : {}),
    ...(accept ? { accept } : {}),
  };
});

export function urlOwnedRanges(variant: string): Array<readonly [number, number]> {
  return credentialUrlMatches(variant).filter((u) => URL.canParse(u[0])).flatMap((u) => {
    const auth = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*@)/i.exec(u[0]);
    const userinfo: Array<readonly [number, number]> = auth ? [[u.index! + auth[0].length - auth[1]!.length, u.index! + auth[0].length]] : [];
    const params = [...u[0].matchAll(/[?#&]((?:&(?:#[xX][0-9a-f]+|#\d+|[a-z][a-z0-9]*);|[^?#&=])*)=/gi)].flatMap((p) =>
      CREDENTIAL_QUERY_KEY.test(canonicalizeScreeningText(p[1]!.replace(/^amp;/, ''))) ? [[u.index! + p.index! + 1, u.index! + p.index! + p[0].length] as const] : [],
    );
    return [...userinfo, ...params];
  });
}
