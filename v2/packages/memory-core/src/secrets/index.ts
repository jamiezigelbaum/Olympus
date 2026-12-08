// SecretScreen implementation (Plan 3.2 step 1, R7, R8, P10).
// Pure, synchronous, zero-I/O scanner called inside Store's single write transaction.

import type { SecretScreen, SecretScreenInput, SecretScreenResult } from '../contracts/secret-screen.ts';
import { SECRET_PATTERNS, SECRET_SCREEN_RULES_VERSION, canonicalizeScreeningText, secretScreeningVariants, urlOwnedRanges, type SecretPatternSpec } from './patterns.ts';
export { SECRET_PATTERNS, SECRET_SCREEN_RULES_VERSION, canonicalizeScreeningText, secretScreeningVariants, type SecretFindingType, type SecretPatternSpec } from './patterns.ts';

const REDACTED = '[REDACTED]';
const URL_OWNED_LABELS = new Set(['credential_assignment', 'password', 'azure_sas_signature']);

function collectVariantSpans(variant: string, specs: readonly SecretPatternSpec[], stopAtFirst: boolean): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  let cachedUrls: Array<readonly [number, number]> | null = null;
  for (const spec of specs) {
    const urls = URL_OWNED_LABELS.has(spec.label) ? (cachedUrls ??= urlOwnedRanges(variant)) : [];
    spec.pattern.lastIndex = 0;
    let urlAt = 0;
    for (const match of spec.extract ? spec.extract(variant) : variant.matchAll(spec.pattern)) {
      const start = match.index ?? 0;
      while (urlAt < urls.length && urls[urlAt]![1] <= start) urlAt++;
      if (!match[0]?.trim() || (urls[urlAt] && start >= urls[urlAt]![0])) continue;
      if (!spec.accept || spec.accept(match)) {
        spans.push([start, start + match[0].length]);
        if (stopAtFirst) return spans;
      }
    }
  }
  return spans;
}

const hasSecretInText = (text: string, specs: readonly SecretPatternSpec[]): boolean =>
  Boolean(text) && secretScreeningVariants(text).some((v) => collectVariantSpans(v, specs, true).length > 0);

function maskSpans(text: string, spans: readonly (readonly [number, number])[]): string {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) { if (end > prev[1]) prev[1] = end; }
    else merged.push([start, end]);
  }
  let out = ''; let cursor = 0;
  for (const [start, end] of merged) { out += text.slice(cursor, start) + REDACTED; cursor = end; }
  return out + text.slice(cursor);
}

function maskString(text: string, specs: readonly SecretPatternSpec[]): { masked: string; hit: boolean } {
  if (!text) return { masked: text, hit: false };
  const direct = collectVariantSpans(text, specs, false);
  if (direct.length > 0) {
    const masked = maskSpans(text, direct);
    const canonical = canonicalizeScreeningText(masked);
    if (canonical !== masked && collectVariantSpans(canonical, specs, true).length > 0) return { masked: REDACTED, hit: true };
    return { masked, hit: true };
  }
  const canonical = canonicalizeScreeningText(text);
  if (canonical !== text && collectVariantSpans(canonical, specs, true).length > 0) return { masked: REDACTED, hit: true };
  return { masked: text, hit: false };
}

function maskUnknown(value: unknown, specs: readonly SecretPatternSpec[], seen: WeakSet<object>): { value: unknown; hit: boolean } {
  if (typeof value === 'string') { const r = maskString(value, specs); return { value: r.masked, hit: r.hit }; }
  if (value === null || typeof value !== 'object' || seen.has(value)) return { value, hit: false };
  seen.add(value);
  let hit = false;
  if (Array.isArray(value)) {
    const out = value.map((el) => { const r = maskUnknown(el, specs, seen); if (r.hit) hit = true; return r.value; });
    return hit ? { value: out, hit: true } : { value, hit: false };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const kr = maskString(k, specs);
    const vr = maskUnknown(v, specs, seen);
    if (kr.hit || vr.hit) hit = true;
    out[kr.masked] = vr.value;
  }
  return hit ? { value: out, hit: true } : { value, hit: false };
}

export function createSecretScreen(
  options: { readonly patterns?: readonly SecretPatternSpec[]; readonly rulesVersion?: string } = {},
): SecretScreen {
  const specs = options.patterns ?? SECRET_PATTERNS;
  const rulesVersion = options.rulesVersion ?? SECRET_SCREEN_RULES_VERSION;
  return {
    rulesVersion,
    screen(input: SecretScreenInput): SecretScreenResult {
      const titleRes = input.title !== null ? maskString(input.title, specs) : { masked: null, hit: false };
      const metaRes = input.metadata !== null ? maskUnknown(input.metadata, specs, new WeakSet<object>()) : { value: null, hit: false };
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
