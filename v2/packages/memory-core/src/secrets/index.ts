// SecretScreen adapter over carried v1 patterns (Plan 3.2 step 1, R7, R8, P10).
// Pure, synchronous, zero-I/O scanner called inside Store's single write transaction.
// Whole-field redaction only: no span arithmetic and no detection rules beyond `patterns.ts`.

import type {
  SecretScreen,
  SecretScreenInput,
  SecretScreenResult,
} from '../contracts/secret-screen.ts';
import {
  SECRETS_FLOOR_VERSION,
  SHARED_SECRET_PATTERNS,
  hasSecretPatternHit,
  secretScreeningVariants,
  type SharedSecretPattern,
} from './patterns.ts';

export {
  SECRETS_FLOOR_VERSION as SECRET_SCREEN_RULES_VERSION,
  SHARED_SECRET_PATTERNS as SECRET_PATTERNS,
  canonicalizeScreeningText,
  hasSecretPatternHit,
  secretPatternHits,
  secretScreeningVariants,
  type SecretFindingType,
  type SharedSecretPattern as SecretPatternSpec,
} from './patterns.ts';

const REDACTED = '[REDACTED]';
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

interface MaskResult {
  readonly value: unknown;
  readonly hit: boolean;
}

interface WalkState {
  readonly objectMemo: WeakMap<object, MaskResult>;
  readonly objectActive: WeakMap<object, Record<string, unknown>>;
  readonly arrayMemo: Map<string, WeakMap<object, MaskResult>>;
  readonly arrayActive: Map<string, WeakMap<object, unknown[]>>;
}

function getArrayMap<V>(store: Map<string, WeakMap<object, V>>, key: string): WeakMap<object, V> {
  let map = store.get(key);
  if (!map) {
    map = new WeakMap();
    store.set(key, map);
  }
  return map;
}

function hasSecretInText(text: string, specs: readonly SharedSecretPattern[]): boolean {
  if (!text) return false;
  const variants = secretScreeningVariants(text);
  return specs.some((spec) => hasSecretPatternHit(text, spec, variants));
}

function pairHasSecret(key: string, val: string, specs: readonly SharedSecretPattern[]): boolean {
  if (!key || !val) return false;
  if (hasSecretInText(`${key}: ${val}`, specs)) return true;
  return ENV_KEY_RE.test(key) && hasSecretInText(`${key}=${JSON.stringify(val)}`, specs);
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

function maskMetadata(
  value: unknown,
  nearestKey: string | null,
  specs: readonly SharedSecretPattern[],
  state: WalkState,
): MaskResult {
  if (typeof value === 'string') {
    const hit =
      hasSecretInText(value, specs) ||
      (nearestKey !== null && pairHasSecret(nearestKey, value, specs));
    return hit ? { value: REDACTED, hit: true } : { value, hit: false };
  }
  if (typeof value === 'number') {
    const hit = nearestKey !== null && pairHasSecret(nearestKey, String(value), specs);
    return hit ? { value: REDACTED, hit: true } : { value, hit: false };
  }
  if (value === null || typeof value !== 'object') {
    return { value, hit: false };
  }

  if (Array.isArray(value)) {
    const keyTag = nearestKey === null ? '' : `k:${nearestKey}`;
    const memo = getArrayMap(state.arrayMemo, keyTag);
    const cached = memo.get(value);
    if (cached) return cached;
    const active = getArrayMap(state.arrayActive, keyTag);
    const inFlight = active.get(value);
    if (inFlight) return { value: inFlight, hit: false };

    const out: unknown[] = [];
    active.set(value, out);
    let hit = false;
    for (const el of value) {
      const r = maskMetadata(el, nearestKey, specs, state);
      if (r.hit) hit = true;
      out.push(r.value);
    }
    active.delete(value);
    const res: MaskResult = hit ? { value: out, hit: true } : { value, hit: false };
    memo.set(value, res);
    return res;
  }

  const cached = state.objectMemo.get(value);
  if (cached) return cached;
  const inFlight = state.objectActive.get(value);
  if (inFlight) return { value: inFlight, hit: false };

  const out: Record<string, unknown> = {};
  state.objectActive.set(value, out);
  let hit = false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const keyHit = hasSecretInText(k, specs);
    const vr = maskMetadata(v, keyHit ? null : k, specs, state);
    if (keyHit || vr.hit) hit = true;
    setOwnProperty(out, keyHit ? REDACTED : k, vr.value);
  }
  state.objectActive.delete(value);
  const res: MaskResult = hit ? { value: out, hit: true } : { value, hit: false };
  state.objectMemo.set(value, res);
  return res;
}

export function createSecretScreen(
  options: {
    readonly patterns?: readonly SharedSecretPattern[];
    readonly rulesVersion?: string;
  } = {},
): SecretScreen {
  const specs = options.patterns ?? SHARED_SECRET_PATTERNS;
  const rulesVersion = options.rulesVersion ?? SECRETS_FLOOR_VERSION;
  return {
    rulesVersion,
    screen(input: SecretScreenInput): SecretScreenResult {
      const titleHit = input.title !== null && hasSecretInText(input.title, specs);
      const maskedTitle = titleHit ? REDACTED : input.title;
      const metaRes =
        input.metadata !== null
          ? maskMetadata(input.metadata, null, specs, {
              objectMemo: new WeakMap(),
              objectActive: new WeakMap(),
              arrayMemo: new Map(),
              arrayActive: new Map(),
            })
          : { value: null, hit: false };
      const bodyHit = input.body_text !== null && hasSecretInText(input.body_text, specs);
      return {
        secret_detected: bodyHit || titleHit || metaRes.hit,
        masked_title: maskedTitle,
        masked_metadata: metaRes.value as Readonly<Record<string, unknown>> | null,
        rules_version: rulesVersion,
      };
    },
  };
}

export const defaultSecretScreen: SecretScreen = createSecretScreen();
