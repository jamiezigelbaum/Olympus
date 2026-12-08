// SecretScreen implementation (Plan 3.2 step 1, R7, R8, P10).
// Pure, synchronous, zero-I/O scanner called inside Store's single write transaction.

import type {
  SecretScreen,
  SecretScreenInput,
  SecretScreenResult,
} from '../contracts/secret-screen.ts';
import {
  SECRET_PATTERNS,
  SECRET_SCREEN_RULES_VERSION,
  canonicalizeScreeningText,
  secretScreeningVariants,
  urlOwnedRanges,
  type SecretPatternSpec,
} from './patterns.ts';

export {
  SECRET_PATTERNS,
  SECRET_SCREEN_RULES_VERSION,
  canonicalizeScreeningText,
  secretScreeningVariants,
  type SecretFindingType,
  type SecretPatternSpec,
} from './patterns.ts';

const REDACTED = '[REDACTED]';
const URL_OWNED_LABELS = new Set(['credential_assignment', 'password', 'url_sas_signature']);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function collectVariantSpans(
  variant: string,
  specs: readonly SecretPatternSpec[],
  stopAtFirst: boolean,
): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  let cachedUrls: Array<readonly [number, number]> | null = null;
  for (const spec of specs) {
    const urls = URL_OWNED_LABELS.has(spec.label)
      ? (cachedUrls ??= urlOwnedRanges(variant))
      : [];
    spec.pattern.lastIndex = 0;
    let urlAt = 0;
    const matches = spec.extract ? spec.extract(variant) : variant.matchAll(spec.pattern);
    for (const match of matches) {
      const start = match.index ?? 0;
      while (urlAt < urls.length && urls[urlAt]![1] <= start) {
        urlAt += 1;
      }
      if (!match[0]?.trim() || (urls[urlAt] && start >= urls[urlAt]![0])) {
        continue;
      }
      const span = spec.resolveSpan
        ? spec.resolveSpan(match)
        : !spec.accept || spec.accept(match)
          ? ([start, start + match[0].length] as const)
          : null;
      if (span) {
        spans.push(span);
        if (stopAtFirst) {
          return spans;
        }
      }
    }
  }
  return spans;
}

function hasSecretInText(text: string, specs: readonly SecretPatternSpec[]): boolean {
  if (!text) {
    return false;
  }
  return secretScreeningVariants(text).some((v) => collectVariantSpans(v, specs, true).length > 0);
}

function maskSpans(text: string, spans: readonly (readonly [number, number])[]): string {
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) {
      if (end > prev[1]) {
        prev[1] = end;
      }
    } else {
      merged.push([start, end]);
    }
  }
  let out = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + REDACTED;
    cursor = end;
  }
  return out + text.slice(cursor);
}

function maskString(
  text: string,
  specs: readonly SecretPatternSpec[],
): { readonly masked: string; readonly hit: boolean } {
  if (!text) {
    return { masked: text, hit: false };
  }
  const direct = collectVariantSpans(text, specs, false);
  if (direct.length > 0) {
    const masked = maskSpans(text, direct);
    const canonical = canonicalizeScreeningText(masked);
    if (canonical !== masked && collectVariantSpans(canonical, specs, true).length > 0) {
      return { masked: REDACTED, hit: true };
    }
    return { masked, hit: true };
  }
  const canonical = canonicalizeScreeningText(text);
  if (canonical !== text && collectVariantSpans(canonical, specs, true).length > 0) {
    return { masked: REDACTED, hit: true };
  }
  return { masked: text, hit: false };
}

function isStructuredPairSecret(
  key: string,
  val: string,
  specs: readonly SecretPatternSpec[],
): boolean {
  if (!key || !val) {
    return false;
  }
  if (hasSecretInText(`${JSON.stringify(key)}: ${JSON.stringify(val)}`, specs)) {
    return true;
  }
  if (ENV_KEY_RE.test(key) && hasSecretInText(`${key}=${JSON.stringify(val)}`, specs)) {
    return true;
  }
  return /[\r\n]/.test(val) && hasSecretInText(`${key}:\n${val}`, specs);
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return;
  }
  target[key] = value;
}

function maskUnknown(
  value: unknown,
  specs: readonly SecretPatternSpec[],
  memo: WeakMap<object, { readonly value: unknown; readonly hit: boolean }>,
  active: WeakMap<object, object>,
): { readonly value: unknown; readonly hit: boolean } {
  if (typeof value === 'string') {
    const res = maskString(value, specs);
    return { value: res.masked, hit: res.hit };
  }
  if (value === null || typeof value !== 'object') {
    return { value, hit: false };
  }
  const cached = memo.get(value);
  if (cached) {
    return cached;
  }
  const inFlight = active.get(value);
  if (inFlight) {
    return { value: inFlight, hit: false };
  }

  let hit = false;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    active.set(value, out);
    for (const el of value) {
      const r = maskUnknown(el, specs, memo, active);
      if (r.hit) {
        hit = true;
      }
      out.push(r.value);
    }
    active.delete(value);
    const res = hit ? { value: out, hit: true } : { value, hit: false };
    memo.set(value, res);
    return res;
  }

  const out: Record<string, unknown> = {};
  active.set(value, out);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const kr = maskString(k, specs);
    const vr = maskUnknown(v, specs, memo, active);
    let fv = vr.value;
    let fh = kr.hit || vr.hit;
    if (
      typeof fv === 'string' &&
      fv !== REDACTED &&
      isStructuredPairSecret(k, fv.replaceAll(REDACTED, '_'), specs)
    ) {
      fv = REDACTED;
      fh = true;
    } else if (Array.isArray(fv)) {
      let changed = false;
      const paired = fv.map((el) => {
        if (
          typeof el === 'string' &&
          el !== REDACTED &&
          isStructuredPairSecret(k, el.replaceAll(REDACTED, '_'), specs)
        ) {
          changed = true;
          return REDACTED;
        }
        return el;
      });
      if (changed) {
        fv = paired;
        fh = true;
      }
    }
    if (fh) {
      hit = true;
    }
    setOwnProperty(out, kr.masked, fv);
  }
  active.delete(value);
  const res = hit ? { value: out, hit: true } : { value, hit: false };
  memo.set(value, res);
  return res;
}

export function createSecretScreen(
  options: {
    readonly patterns?: readonly SecretPatternSpec[];
    readonly rulesVersion?: string;
  } = {},
): SecretScreen {
  const specs = options.patterns ?? SECRET_PATTERNS;
  const rulesVersion = options.rulesVersion ?? SECRET_SCREEN_RULES_VERSION;
  return {
    rulesVersion,
    screen(input: SecretScreenInput): SecretScreenResult {
      const titleRes =
        input.title !== null ? maskString(input.title, specs) : { masked: null, hit: false };
      const metaRes =
        input.metadata !== null
          ? maskUnknown(input.metadata, specs, new WeakMap(), new WeakMap())
          : { value: null, hit: false };
      const bodyHit = input.body_text !== null && hasSecretInText(input.body_text, specs);
      return {
        secret_detected: bodyHit || titleRes.hit || metaRes.hit,
        masked_title: titleRes.masked,
        masked_metadata: metaRes.value as Readonly<Record<string, unknown>> | null,
        rules_version: rulesVersion,
      };
    },
  };
}

export const defaultSecretScreen: SecretScreen = createSecretScreen();
