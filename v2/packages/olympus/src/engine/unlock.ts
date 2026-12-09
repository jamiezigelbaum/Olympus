// Engine-side passkey (@simplewebauthn/server) + phrase unlock, cookie sessions,
// fresh-touch, durable single-use links, and terminal reset (Plan 11.11, freeze review C.4, Wall 2).

import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { type Schema, Validator } from '@cfworker/json-schema';
import type { Limits } from '@olympus/memory-core';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { EngineApiError } from '../contracts.ts';
import type {
  PasskeySummary,
  RedeemOneTimeLinkResponse,
  UnlockChallengeResponse,
  UnlockMethod,
  UnlockSessionResponse,
  UnlockStatusResponse,
} from './api-types.ts';
import { commitHolderWrites, type HolderWrite } from './policy.ts';

const ENTROPY_BYTES = 32; // number-ok: 256-bit challenge/session/link entropy
const SCRYPT_CFG = { saltBytes: 16, keyBytes: 64, N: 16_384, r: 8, p: 1 } as const; // number-ok: RFC 7914 scrypt parameters

export interface StoredPasskey {
  readonly credential_id: string;
  readonly rp_id: string;
  readonly public_key: string;
  readonly counter: number;
  readonly label: string;
  readonly created_at: number;
  readonly last_used_at: number | null;
}

export interface PasskeyVerifier {
  verifyRegistration(p: {
    readonly responseJson: string;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRpId: string;
  }): Promise<{
    readonly credential_id: string;
    readonly public_key: string;
    readonly counter: number;
  }>;
  verifyAuthentication(p: {
    readonly responseJson: string;
    readonly credential: StoredPasskey;
    readonly expectedChallenge: string;
    readonly expectedOrigin: string;
    readonly expectedRpId: string;
  }): Promise<{ readonly new_counter: number }>;
}

let webAuthnModule: Promise<typeof import('@simplewebauthn/server')> | null = null;
const loadWebAuthn = (): Promise<typeof import('@simplewebauthn/server')> =>
  (webAuthnModule ??= import('@simplewebauthn/server'));

/** Production WebAuthn verifier backed by @simplewebauthn/server (MIT). */
export function createSimpleWebAuthnVerifier(): PasskeyVerifier {
  return {
    async verifyRegistration({ responseJson, expectedChallenge, expectedOrigin, expectedRpId }) {
      const { verifyRegistrationResponse } = await loadWebAuthn();
      const response = JSON.parse(responseJson) as RegistrationResponseJSON;
      const res = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin,
        expectedRPID: expectedRpId,
        requireUserVerification: true,
      });
      if (!res.verified || !res.registrationInfo) {
        throw new Error('Passkey registration verification failed');
      }
      const { credential } = res.registrationInfo;
      return {
        credential_id: credential.id,
        public_key: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
      };
    },
    async verifyAuthentication({
      responseJson,
      credential,
      expectedChallenge,
      expectedOrigin,
      expectedRpId,
    }) {
      const { verifyAuthenticationResponse } = await loadWebAuthn();
      const response = JSON.parse(responseJson) as AuthenticationResponseJSON;
      const res = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin,
        expectedRPID: expectedRpId,
        requireUserVerification: true,
        credential: {
          id: credential.credential_id,
          publicKey: Buffer.from(credential.public_key, 'base64url'),
          counter: credential.counter,
        },
      });
      if (!res.verified) {
        throw new Error('Passkey authentication verification failed');
      }
      return { new_counter: res.authenticationInfo.newCounter };
    },
  };
}

interface StoredPhrase {
  readonly salt_b64u: string;
  readonly hash_b64u: string;
  readonly created_at: number;
}
interface StoredSession {
  readonly id_hash: string;
  readonly method: UnlockMethod;
  readonly created_at: number;
  readonly expires_at: number;
  readonly last_touch_at: number;
  readonly fresh_touch_expires_at: number;
}
interface StoredLink {
  readonly token_hash: string;
  readonly target_path: string;
  readonly requires_fresh_touch: boolean;
  readonly expires_at: number;
}
interface DiskState {
  readonly version: 1;
  readonly passkeys: readonly StoredPasskey[];
  readonly phrase: StoredPhrase | null;
  readonly sessions: readonly StoredSession[];
  readonly links: readonly StoredLink[];
}
interface PendingChallenge {
  readonly challenge_id: string;
  readonly challenge: string;
  readonly purpose: 'register' | 'authenticate' | 'fresh_touch';
  readonly origin: string;
  readonly rp_id: string;
  readonly label?: string;
  readonly expires_at: number;
}

export interface UnlockSessionCheck {
  readonly unlocked: boolean;
  readonly fresh_touch: boolean;
  readonly session: UnlockSessionResponse | null;
  readonly renewed: boolean;
}

export interface UnlockManager {
  getStatus(
    sessionCookie: string | null,
    renew?: boolean,
  ): Promise<{ readonly status: UnlockStatusResponse; readonly renewed: boolean }>;
  checkSession(sessionCookie: string | null, renew?: boolean): Promise<UnlockSessionCheck>;
  listPasskeys(): readonly PasskeySummary[];
  createChallenge(p: {
    readonly purpose: 'register' | 'authenticate' | 'fresh_touch';
    readonly origin: string;
    readonly label?: string;
    readonly sessionCookie: string | null;
  }): Promise<UnlockChallengeResponse>;
  verifyPasskey(p: {
    readonly challenge_id: string;
    readonly response_json: string;
    readonly label?: string;
    readonly sessionCookie: string | null;
  }): Promise<{ readonly sessionCookie: string; readonly session: UnlockSessionResponse }>;
  verifyPhrase(p: {
    readonly purpose: 'setup' | 'authenticate' | 'fresh_touch';
    readonly phrase: string;
    readonly sessionCookie: string | null;
  }): Promise<{ readonly sessionCookie: string; readonly session: UnlockSessionResponse }>;
  createOneTimeLink(
    targetPath: string,
    requiresFreshTouch?: boolean,
    sessionCookie?: string | null,
  ): Promise<{ readonly token: string; readonly expires_at: number; readonly renewed: boolean }>;
  redeemOneTimeLink(
    token: string,
    sessionCookie: string | null,
  ): Promise<{ readonly response: RedeemOneTimeLinkResponse; readonly renewed: boolean }>;
  revokeSession(sessionCookie: string | null, all?: boolean): Promise<boolean>;
  withSessionRenewalWrite<T>(
    sessionCookie: string | null,
    fn: (renewalWrite: HolderWrite | null) => Promise<T>,
  ): Promise<{ readonly value: T; readonly renewed: boolean }>;
}

const NON_EMPTY_STR: Schema = { type: 'string', minLength: 1, pattern: '\\S' };
const HEX_STR: Schema = { type: 'string', pattern: '^([0-9a-fA-F]{2})+$' };
const UNLOCK_STATE_VALIDATOR = new Validator(
  {
    type: 'object',
    additionalProperties: false,
    required: ['version', 'passkeys', 'phrase', 'sessions', 'links'],
    properties: {
      version: { const: 1 },
      passkeys: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'credential_id',
            'rp_id',
            'public_key',
            'counter',
            'label',
            'created_at',
            'last_used_at',
          ],
          properties: {
            credential_id: NON_EMPTY_STR,
            rp_id: NON_EMPTY_STR,
            public_key: NON_EMPTY_STR,
            counter: { type: 'integer', minimum: 0 },
            label: NON_EMPTY_STR,
            created_at: { type: 'number' },
            last_used_at: { type: ['number', 'null'] },
          },
        },
      },
      phrase: {
        oneOf: [
          { type: 'null' },
          {
            type: 'object',
            additionalProperties: false,
            required: ['salt_b64u', 'hash_b64u', 'created_at'],
            properties: {
              salt_b64u: NON_EMPTY_STR,
              hash_b64u: NON_EMPTY_STR,
              created_at: { type: 'number' },
            },
          },
        ],
      },
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id_hash',
            'method',
            'created_at',
            'expires_at',
            'last_touch_at',
            'fresh_touch_expires_at',
          ],
          properties: {
            id_hash: HEX_STR,
            method: { type: 'string', enum: ['passkey', 'phrase'] },
            created_at: { type: 'number' },
            expires_at: { type: 'number' },
            last_touch_at: { type: 'number' },
            fresh_touch_expires_at: { type: 'number' },
          },
        },
      },
      links: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['token_hash', 'target_path', 'requires_fresh_touch', 'expires_at'],
          properties: {
            token_hash: HEX_STR,
            target_path: { type: 'string' },
            requires_fresh_touch: { type: 'boolean' },
            expires_at: { type: 'number' },
          },
        },
      },
    },
  },
  '7',
  true,
);

const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

const safeEq = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

const derivePhrase = (phrase: string, salt: Buffer): Promise<Buffer> =>
  new Promise((res, rej) => {
    scrypt(
      phrase,
      salt,
      SCRYPT_CFG.keyBytes,
      { N: SCRYPT_CFG.N, r: SCRYPT_CFG.r, p: SCRYPT_CFG.p },
      (err, key) => (err ? rej(err) : res(key)),
    );
  });

function damagedUnlock(filePath: string, reason: string, cause?: unknown): Error {
  return new Error(
    `Damaged unlock file ${filePath}: ${reason}. Repair it or run the terminal unlock reset before starting the engine.`,
    cause !== undefined ? { cause } : undefined,
  );
}

function parseUnlockState(raw: unknown, filePath: string): DiskState {
  const res = UNLOCK_STATE_VALIDATOR.validate(raw);
  if (!res.valid) {
    throw damagedUnlock(filePath, res.errors[0]?.error ?? 'invalid unlock state');
  }
  return raw as DiskState;
}

/** Validates origin against allowlist and derives RP ID; refuses IPs and non-HTTPS remote origins. */
export function resolveAllowedRpId(origin: string, allowedOrigins: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new EngineApiError('bad_request', 'Invalid origin URL');
  }
  if (!allowedOrigins.includes(parsed.origin)) {
    throw new EngineApiError('forbidden', 'Origin not allowed');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || isIP(host) !== 0) {
    throw new EngineApiError('bad_request', 'IP address cannot be an RP ID');
  }
  if (host !== 'localhost' && parsed.protocol !== 'https:') {
    throw new EngineApiError('bad_request', 'Non-localhost origin must use HTTPS');
  }
  return host;
}

export async function createUnlockManager(opts: {
  readonly dataDir: string;
  readonly limits: Limits;
  readonly allowedOrigins: readonly string[];
  readonly verifier?: PasskeyVerifier;
  readonly nowMs?: () => number;
}): Promise<UnlockManager> {
  const filePath = join(opts.dataDir, 'unlock.json');
  const nowMs = opts.nowMs ?? Date.now;
  const verifier = opts.verifier ?? createSimpleWebAuthnVerifier();
  const challenges = new Map<string, PendingChallenge>();
  let state: DiskState = { version: 1, passkeys: [], phrase: null, sessions: [], links: [] };

  let rawText: string | null = null;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
      throw damagedUnlock(filePath, err instanceof Error ? err.message : String(err), err);
    }
  }
  if (rawText !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw damagedUnlock(filePath, 'invalid JSON', err);
    }
    state = parseUnlockState(parsed, filePath);
  }

  let lock: Promise<void> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const persistState = async (next: DiskState): Promise<void> => {
    await commitHolderWrites(opts.dataDir, [
      { filePath, content: `${JSON.stringify(next, null, 2)}\n` },
    ]);
    state = next;
  };
  const claimed = (): boolean => state.passkeys.length > 0 || state.phrase !== null;
  const toSummary = (p: StoredPasskey): PasskeySummary => ({
    credential_id: p.credential_id,
    rp_id: p.rp_id,
    label: p.label,
    created_at: p.created_at,
    last_used_at: p.last_used_at,
  });
  const toResp = (s: StoredSession): UnlockSessionResponse => ({
    method: s.method,
    created_at: s.created_at,
    expires_at: s.expires_at,
    last_touch_at: s.last_touch_at,
    fresh_touch_expires_at: s.fresh_touch_expires_at,
  });

  const liveSessions = (now: number): StoredSession[] =>
    state.sessions.filter((s) => s.expires_at > now);

  const findLiveSessionIdx = (
    sessions: readonly StoredSession[],
    cookie: string | null,
  ): number => {
    if (!cookie) return -1;
    const target = Buffer.from(sha256Hex(cookie), 'hex');
    return sessions.findIndex((s) => safeEq(Buffer.from(s.id_hash, 'hex'), target));
  };

  const evaluateSession = (
    cookie: string | null,
    renew: boolean,
  ): UnlockSessionCheck & { readonly nextSessions: readonly StoredSession[] } => {
    const now = nowMs();
    const live = liveSessions(now);
    const idx = findLiveSessionIdx(live, cookie);
    if (idx < 0) {
      return {
        unlocked: false,
        fresh_touch: false,
        session: null,
        renewed: false,
        nextSessions: live,
      };
    }
    const cur = live[idx]!;
    const nextExpires = now + opts.limits.DASHBOARD_SESSION_TTL_MS;
    const updated = renew ? { ...cur, expires_at: nextExpires } : cur;
    const renewed = renew && updated.expires_at !== cur.expires_at;
    const nextSessions = renewed ? live.map((s, i) => (i === idx ? updated : s)) : live;
    return {
      unlocked: true,
      fresh_touch: now <= updated.fresh_touch_expires_at,
      session: toResp(updated),
      renewed,
      nextSessions,
    };
  };

  const checkSessionInLane = async (
    cookie: string | null,
    renew = true,
  ): Promise<UnlockSessionCheck> => {
    const res = evaluateSession(cookie, renew);
    if (res.renewed) {
      await persistState({ ...state, sessions: res.nextSessions });
    }
    return {
      unlocked: res.unlocked,
      fresh_touch: res.fresh_touch,
      session: res.session,
      renewed: res.renewed,
    };
  };

  const requireFreshIfClaimed = (cookie: string | null): void => {
    if (!claimed()) return;
    const chk = evaluateSession(cookie, false);
    if (!chk.unlocked) {
      throw new EngineApiError('unlock_required', 'Engine already claimed; unlock first');
    }
    if (!chk.fresh_touch) {
      throw new EngineApiError('fresh_touch_required', 'Fresh touch required');
    }
  };

  const issueSessionWithState = async (
    base: DiskState,
    method: UnlockMethod,
    existing: string | null,
  ): Promise<{ sessionCookie: string; session: UnlockSessionResponse }> => {
    const now = nowMs();
    const live = base.sessions.filter((s) => s.expires_at > now);
    const idx = findLiveSessionIdx(live, existing);
    if (idx >= 0 && existing) {
      const upd: StoredSession = {
        ...live[idx]!,
        method,
        expires_at: now + opts.limits.DASHBOARD_SESSION_TTL_MS,
        last_touch_at: now,
        fresh_touch_expires_at: now + opts.limits.UNLOCK_FRESH_TOUCH_MS,
      };
      const nextSessions = live.map((s, i) => (i === idx ? upd : s));
      await persistState({ ...base, sessions: nextSessions });
      return { sessionCookie: existing, session: toResp(upd) };
    }
    const rawCookie = randomBytes(ENTROPY_BYTES).toString('base64url');
    const created: StoredSession = {
      id_hash: sha256Hex(rawCookie),
      method,
      created_at: now,
      expires_at: now + opts.limits.DASHBOARD_SESSION_TTL_MS,
      last_touch_at: now,
      fresh_touch_expires_at: now + opts.limits.UNLOCK_FRESH_TOUCH_MS,
    };
    await persistState({ ...base, sessions: [...live, created] });
    return { sessionCookie: rawCookie, session: toResp(created) };
  };

  return {
    listPasskeys: () => state.passkeys.map(toSummary),
    checkSession: (cookie, renew = true) => serialize(() => checkSessionInLane(cookie, renew)),
    getStatus: (cookie, renew = true) =>
      serialize(async () => {
        const chk = await checkSessionInLane(cookie, renew);
        const methods: UnlockMethod[] = [
          ...(state.passkeys.length > 0 ? ['passkey' as const] : []),
          ...(state.phrase ? ['phrase' as const] : []),
        ];
        return {
          status: {
            claimed: claimed(),
            unlocked: chk.unlocked,
            fresh_touch: chk.fresh_touch,
            session_expires_at: chk.session?.expires_at ?? null,
            fresh_touch_expires_at: chk.session?.fresh_touch_expires_at ?? null,
            methods,
            passkeys: state.passkeys.map(toSummary),
          },
          renewed: chk.renewed,
        };
      }),
    createChallenge: ({ purpose, origin, label, sessionCookie }) =>
      serialize(async () => {
        const rpId = resolveAllowedRpId(origin, opts.allowedOrigins);
        if (purpose === 'register') {
          requireFreshIfClaimed(sessionCookie);
        } else if (!state.passkeys.some((p) => p.rp_id === rpId)) {
          throw new EngineApiError('bad_request', `No passkey for RP ID "${rpId}"`);
        }
        const challenge_id = `ch_${randomUUID()}`;
        const challengeBytes = randomBytes(ENTROPY_BYTES);
        const expires_at = nowMs() + opts.limits.ONE_TIME_DASHBOARD_LINK_TTL_MS;
        const matching = state.passkeys
          .filter((p) => p.rp_id === rpId)
          .map((p) => ({ id: p.credential_id }));
        const { generateAuthenticationOptions, generateRegistrationOptions } = await loadWebAuthn();
        const options =
          purpose === 'register'
            ? await generateRegistrationOptions({
                rpName: 'Olympus',
                rpID: rpId,
                userName: 'owner',
                userDisplayName: 'Owner',
                challenge: challengeBytes,
                attestationType: 'none',
                authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
                excludeCredentials: matching,
              })
            : await generateAuthenticationOptions({
                rpID: rpId,
                challenge: challengeBytes,
                userVerification: 'required',
                allowCredentials: matching,
              });
        challenges.set(challenge_id, {
          challenge_id,
          challenge: options.challenge,
          purpose,
          origin: new URL(origin).origin,
          rp_id: rpId,
          label,
          expires_at,
        });
        return {
          challenge_id,
          challenge: options.challenge,
          rp_id: rpId,
          options_json: JSON.stringify(options),
          expires_at,
        };
      }),
    verifyPasskey: ({ challenge_id, response_json, label, sessionCookie }) =>
      serialize(async () => {
        const ch = challenges.get(challenge_id);
        challenges.delete(challenge_id);
        if (!ch || ch.expires_at < nowMs()) {
          throw new EngineApiError('unauthorized', 'Challenge missing or expired');
        }
        if (ch.purpose === 'register') {
          requireFreshIfClaimed(sessionCookie);
          let verified: Awaited<ReturnType<PasskeyVerifier['verifyRegistration']>>;
          try {
            verified = await verifier.verifyRegistration({
              responseJson: response_json,
              expectedChallenge: ch.challenge,
              expectedOrigin: ch.origin,
              expectedRpId: ch.rp_id,
            });
          } catch (err) {
            throw new EngineApiError(
              'unauthorized',
              err instanceof Error ? err.message : 'Registration verification failed',
            );
          }
          if (state.passkeys.some((p) => p.credential_id === verified.credential_id)) {
            throw new EngineApiError('bad_request', 'Passkey already registered');
          }
          const now = nowMs();
          const keyLabel = (label ?? ch.label ?? ch.rp_id).trim() || ch.rp_id;
          const entry: StoredPasskey = {
            credential_id: verified.credential_id,
            rp_id: ch.rp_id,
            public_key: verified.public_key,
            counter: verified.counter,
            label: keyLabel,
            created_at: now,
            last_used_at: now,
          };
          return issueSessionWithState(
            { ...state, passkeys: [...state.passkeys, entry] },
            'passkey',
            sessionCookie,
          );
        }
        let credId: string | undefined;
        try {
          credId = (JSON.parse(response_json) as { id?: string }).id;
        } catch {
          throw new EngineApiError('bad_request', 'Invalid passkey JSON');
        }
        const idx = state.passkeys.findIndex(
          (p) => p.credential_id === credId && p.rp_id === ch.rp_id,
        );
        if (idx < 0) throw new EngineApiError('unauthorized', 'Unknown passkey for this RP ID');
        const cred = state.passkeys[idx]!;
        let verified: Awaited<ReturnType<PasskeyVerifier['verifyAuthentication']>>;
        try {
          verified = await verifier.verifyAuthentication({
            responseJson: response_json,
            credential: cred,
            expectedChallenge: ch.challenge,
            expectedOrigin: ch.origin,
            expectedRpId: ch.rp_id,
          });
        } catch (err) {
          throw new EngineApiError(
            'unauthorized',
            err instanceof Error ? err.message : 'Authentication verification failed',
          );
        }
        const nextPasskeys = state.passkeys.map((p, i) =>
          i === idx ? { ...cred, counter: verified.new_counter, last_used_at: nowMs() } : p,
        );
        return issueSessionWithState(
          { ...state, passkeys: nextPasskeys },
          'passkey',
          sessionCookie,
        );
      }),
    verifyPhrase: ({ purpose, phrase, sessionCookie }) =>
      serialize(async () => {
        if (!phrase.trim()) throw new EngineApiError('bad_request', 'Phrase must be non-empty');
        if (purpose === 'setup') {
          requireFreshIfClaimed(sessionCookie);
          const salt = randomBytes(SCRYPT_CFG.saltBytes);
          const hash = (await derivePhrase(phrase, salt)).toString('base64url');
          const nextPhrase: StoredPhrase = {
            salt_b64u: salt.toString('base64url'),
            hash_b64u: hash,
            created_at: nowMs(),
          };
          return issueSessionWithState({ ...state, phrase: nextPhrase }, 'phrase', sessionCookie);
        }
        if (!state.phrase) throw new EngineApiError('unauthorized', 'No unlock phrase configured');
        const derived = await derivePhrase(
          phrase,
          Buffer.from(state.phrase.salt_b64u, 'base64url'),
        );
        const expected = Buffer.from(state.phrase.hash_b64u, 'base64url');
        if (!safeEq(derived, expected)) {
          throw new EngineApiError('unauthorized', 'Invalid unlock phrase');
        }
        return issueSessionWithState(state, 'phrase', sessionCookie);
      }),
    createOneTimeLink: (targetPath, requiresFreshTouch = false, sessionCookie = null) =>
      serialize(async () => {
        const now = nowMs();
        const token = randomBytes(ENTROPY_BYTES).toString('base64url');
        const expires_at = now + opts.limits.ONE_TIME_DASHBOARD_LINK_TTL_MS;
        const entry: StoredLink = {
          token_hash: sha256Hex(token),
          target_path: targetPath,
          requires_fresh_touch: requiresFreshTouch,
          expires_at,
        };
        const liveLinks = state.links.filter((l) => l.expires_at >= now);
        const chk = sessionCookie ? evaluateSession(sessionCookie, true) : null;
        const nextSessions = chk?.renewed ? chk.nextSessions : state.sessions;
        await persistState({ ...state, sessions: nextSessions, links: [...liveLinks, entry] });
        return { token, expires_at, renewed: chk?.renewed ?? false };
      }),
    redeemOneTimeLink: (token, sessionCookie) =>
      serialize(async () => {
        const now = nowMs();
        const target = Buffer.from(sha256Hex(token), 'hex');
        const idx = state.links.findIndex((l) => safeEq(Buffer.from(l.token_hash, 'hex'), target));
        const rec = idx >= 0 ? state.links[idx] : undefined;
        if (!rec || rec.expires_at < now) {
          return {
            response: { valid: false, unlocked: false, fresh_touch_required: false },
            renewed: false,
          };
        }
        const chk = evaluateSession(sessionCookie, true);
        if (!chk.unlocked) {
          return {
            response: {
              valid: true,
              target_path: rec.target_path,
              unlocked: false,
              fresh_touch_required: true,
              expires_at: rec.expires_at,
            },
            renewed: false,
          };
        }
        const nextLinks = state.links.filter((l, i) => i !== idx && l.expires_at >= now);
        await persistState({ ...state, sessions: chk.nextSessions, links: nextLinks });
        return {
          response: {
            valid: true,
            target_path: rec.target_path,
            unlocked: true,
            fresh_touch_required: rec.requires_fresh_touch && !chk.fresh_touch,
            expires_at: rec.expires_at,
          },
          renewed: chk.renewed,
        };
      }),
    revokeSession: (cookie, all = false) =>
      serialize(async () => {
        const now = nowMs();
        if (all) {
          const had = state.sessions.length > 0;
          await persistState({ ...state, sessions: [] });
          return had;
        }
        const live = liveSessions(now);
        const idx = findLiveSessionIdx(live, cookie);
        if (idx < 0) return false;
        await persistState({ ...state, sessions: live.filter((_, i) => i !== idx) });
        return true;
      }),
    withSessionRenewalWrite: <T>(
      cookie: string | null,
      fn: (renewalWrite: HolderWrite | null) => Promise<T>,
    ): Promise<{ readonly value: T; readonly renewed: boolean }> =>
      serialize(async () => {
        const chk = evaluateSession(cookie, true);
        if (!chk.renewed) {
          return { value: await fn(null), renewed: false };
        }
        const nextState: DiskState = { ...state, sessions: chk.nextSessions };
        const value = await fn({ filePath, content: `${JSON.stringify(nextState, null, 2)}\n` });
        state = nextState;
        return { value, renewed: true };
      }),
  };
}

/** Terminal-only reset run under the engine's OS account; reachable from no HTTP API route. */
export async function resetEngineUnlock(dataDir: string): Promise<{
  readonly cleared_passkeys: number;
  readonly cleared_phrase: boolean;
  readonly cleared_sessions: number;
}> {
  if (!isAbsolute(dataDir)) {
    throw new Error(`data folder must be an absolute path: ${dataDir}`);
  }
  const filePath = join(dataDir, 'unlock.json');
  let prev: Partial<DiskState> | null = null;
  try {
    prev = JSON.parse(await readFile(filePath, 'utf8')) as Partial<DiskState>;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') {
      // Allow terminal reset to clear even a damaged unlock.json file.
      prev = null;
    }
  }
  try {
    await unlink(filePath);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
  }
  return {
    cleared_passkeys: Array.isArray(prev?.passkeys) ? prev.passkeys.length : 0,
    cleared_phrase: Boolean(prev?.phrase),
    cleared_sessions: Array.isArray(prev?.sessions) ? prev.sessions.length : 0,
  };
}
