// Pure text normalization, URL extraction, and credential-value predicates for SecretScreen.
// All vocabulary and bounds come from declarative `pattern-data.json`.

import patternData from './pattern-data.json' with { type: 'json' };

export const B = patternData.bounds;
export const R = Object.fromEntries(
  Object.entries(patternData.regexes).map(([key, [src, fl]]) => [key, new RegExp(src!, fl)]),
) as Record<keyof typeof patternData.regexes, RegExp>;

const HTML_ENTITIES: Readonly<Record<string, string>> = patternData.htmlEntities;
export const PROSE_WORDS = new Set(patternData.proseWords);
const BARE_LITERALS = new Set(patternData.bareLiterals);
const COMMON_OBJECTS = new Set(patternData.commonObjects);
export const STRONG_QUALIFIERS = new Set([
  ...patternData.strongQualifiers,
  ...patternData.strongQualifierParts.map((parts) => parts.join('')),
]);
const CREDENTIAL_KEYS: readonly { readonly pattern: string; readonly urlOnly?: boolean }[] =
  patternData.credentialKeys;
export const CREDENTIAL_KEY_WORDS = CREDENTIAL_KEYS.filter((k) => !k.urlOnly)
  .map((k) => k.pattern)
  .join('|');
export const CREDENTIAL_QUERY_KEY = new RegExp(
  `^(?:${CREDENTIAL_KEYS.map((k) => k.pattern).join('|')})$`,
  'i',
);
export const ENV_CRED_KEY = new RegExp(CREDENTIAL_KEY_WORDS, 'i');
const PLACEHOLDER_WORDS = new RegExp(patternData.placeholderFragments.join('|'), 'i');

function decodeHtmlEntitiesStrict(input: string): string {
  if (!input.includes('&')) return input;
  return input.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g,
    (raw, dec, hex, named) => {
      if (named) return Object.hasOwn(HTML_ENTITIES, named) ? HTML_ENTITIES[named]! : raw;
      const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0) return raw;
      try {
        const ch = String.fromCodePoint(cp);
        return /^[\uD800-\uDFFF]$/.test(ch) ? raw : ch;
      } catch {
        return raw;
      }
    },
  );
}

export function canonicalizeScreeningText(value: string): string {
  for (let depth = 0; depth < B.canonicalMaxPasses; depth += 1) {
    const next = decodeHtmlEntitiesStrict(value.normalize('NFKC'))
      .replace(/(?:%[0-9a-f]{2})+/gi, (enc) => {
        try {
          return decodeURIComponent(enc);
        } catch {
          return enc.replace(/%([0-7][0-9a-f])/gi, (_, h: string) =>
            String.fromCharCode(parseInt(h, 16)),
          );
        }
      })
      .normalize('NFKC')
      .replace(/[\p{Quotation_Mark}`]/gu, (q) => (/['‘’‚‛`]/.test(q) ? "'" : '"'));
    if (next === value) break;
    value = next;
  }
  return value;
}

export function secretScreeningVariants(text: string): readonly string[] {
  const canonical = canonicalizeScreeningText(text);
  return canonical === text ? [text] : [text, canonical];
}

export function trimValueEnd(value: string): string {
  let end = value.length;
  while (end > 0 && ';,)]}'.includes(value[end - 1]!)) end -= 1;
  while (end > 0 && value[end - 1] === '.') end -= 1;
  return value.slice(0, end);
}

export function stripNonAlnum(word: string): string {
  const s = word.toLowerCase();
  let a = 0;
  let b = s.length;
  const isAlnum = (c: string): boolean => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z');
  while (a < b && !isAlnum(s[a]!)) a += 1;
  while (b > a && !isAlnum(s[b - 1]!)) b -= 1;
  return s.slice(a, b);
}

function isVariableRef(value: string): boolean {
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(value);
  if (!m) return false;
  const name = m[1]!;
  const rest = m[2] ?? '';
  if (rest) return rest.startsWith('/');
  return (
    name.includes('_') ||
    name === name.toUpperCase() ||
    (!/[0-9]/.test(name) && name === name.toLowerCase())
  );
}

export function isPlaceholderValue(value: string, lineRest = ''): boolean {
  const v = value.trim();
  if (!v) return true;
  if (v.startsWith('<') && (v.includes('>') || lineRest.includes('>'))) return true;
  if (v.startsWith('(') && (v.includes(')') || lineRest.includes(')'))) return true;
  if (
    /^[[{].*[\]}]$/.test(v) ||
    /\$\{|\{\{|<%|%\(|\$\(|^%[A-Za-z_]+%$/.test(v) ||
    isVariableRef(v) ||
    R.maskedRun.test(v) ||
    /^(.)\1+$/.test(v)
  ) {
    return true;
  }
  const bare = v.replace(/[.,;]+$/, '').toLowerCase();
  return (
    (/^[A-Za-z_-]{1,24}[.,;]*$/.test(v) && BARE_LITERALS.has(bare)) || PLACEHOLDER_WORDS.test(v)
  );
}

export function isNotLiteralCred(v: string): boolean {
  const isMember =
    R.memberChain.test(v) &&
    v.split('.').some((seg) => R.credWord.test(seg) || COMMON_OBJECTS.has(seg.toLowerCase()));
  return (
    R.codeLookup.test(v) ||
    (R.identName.test(v) && R.credWord.test(v)) ||
    R.callExpr.test(v) ||
    R.typeAnn.test(v) ||
    isMember ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ||
    /^(?:\.{0,2}\/|~\/|[A-Za-z]:[\\/])/.test(v)
  );
}

export function hasCredShape(v: string): boolean {
  return /[0-9]/.test(v) || /[^A-Za-z0-9_.\-\s]/.test(v);
}

export function isPlausiblePassphrase(value: string): boolean {
  const v = value.trim();
  if (
    !/^[^\r\n]{6,160}$/.test(v) ||
    /[?:]$/.test(v) ||
    /\bhttps?:\/\//i.test(v) ||
    isPlaceholderValue(v) ||
    isNotLiteralCred(v)
  ) {
    return false;
  }
  const words = v.split(/\s+/);
  if (words.length < 2 || words.length > B.maxPassphraseWords) return false;
  if (R.credNoun.test(stripNonAlnum(words[words.length - 1]!))) return false;
  return !words.some((w) => PROSE_WORDS.has(stripNonAlnum(w)));
}

export function urlCarriesCredential(candidate: string, userinfoOnly = false): boolean {
  try {
    const url = new URL(candidate);
    const pw = canonicalizeScreeningText(url.password);
    if (
      pw &&
      !isPlaceholderValue(pw) &&
      !/^(?:pass(?:word)?|secret|user|username|pwd)$/i.test(pw)
    ) {
      return true;
    }
    if (userinfoOnly) return false;
    const parts = [url.search.slice(1), url.hash.slice(1).replace(/^[^?]*\?/, '')];
    for (const part of parts) {
      for (const variant of secretScreeningVariants(part)) {
        for (const [k, v] of new URLSearchParams(variant)) {
          const ck = canonicalizeScreeningText(k);
          const cv = canonicalizeScreeningText(v);
          if (CREDENTIAL_QUERY_KEY.test(ck) && !isPlaceholderValue(cv)) return true;
        }
      }
    }
  } catch {
    // Not a valid URL; other patterns still apply.
  }
  return false;
}

export function credentialUrlMatches(text: string): RegExpMatchArray[] {
  const whole = text.trim();
  if (urlCarriesCredential(whole, true)) {
    return [Object.assign([whole] as [string], { index: text.indexOf(whole), input: text })];
  }
  const starts = new RegExp(R.urlScheme);
  const matches: RegExpMatchArray[] = [];
  let match: RegExpExecArray | null;
  while ((match = starts.exec(text))) {
    let end = starts.lastIndex;
    let parens = 0;
    let auth = true;
    for (; end < text.length; end += 1) {
      const ch = text[end]!;
      if (/[\s\p{Quotation_Mark}`>]/u.test(ch)) break;
      if (ch === '<') {
        R.placeholderAt.lastIndex = end;
        const ph = text[end - 1] === '=' ? R.placeholderAt.exec(text)?.[0] : undefined;
        if (!ph) break;
        end += ph.length - 1;
      } else if (ch === '[') {
        R.ipv6At.lastIndex = end;
        const host = auth ? R.ipv6At.exec(text)?.[0] : undefined;
        if (!host) break;
        end += host.length - 1;
      } else if (ch === ']') {
        break;
      } else if (ch === '(') {
        parens += 1;
      } else if (ch === ')') {
        if (parens === 0) break;
        parens -= 1;
      }
      if ('/?#'.includes(ch)) auth = false;
    }
    match[0] = text.slice(match.index, end);
    matches.push(match);
    starts.lastIndex = end;
  }
  return matches;
}

export function urlOwnedRanges(variant: string): Array<readonly [number, number]> {
  return credentialUrlMatches(variant)
    .filter((u) => URL.canParse(u[0]))
    .flatMap((u) => {
      const auth = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*@)/i.exec(u[0]);
      const userinfo: Array<readonly [number, number]> = auth
        ? [[u.index! + auth[0].length - auth[1]!.length, u.index! + auth[0].length]]
        : [];
      const paramRe = /[?#&]((?:&(?:#[xX][0-9a-f]+|#\d+|[a-z][a-z0-9]*);|[^?#&=])*)=/gi;
      const params = [...u[0].matchAll(paramRe)].flatMap((p) => {
        const key = canonicalizeScreeningText(p[1]!.replace(/^amp;/, ''));
        return CREDENTIAL_QUERY_KEY.test(key)
          ? [[u.index! + p.index! + 1, u.index! + p.index! + p[0].length] as const]
          : [];
      });
      return [...userinfo, ...params];
    });
}
