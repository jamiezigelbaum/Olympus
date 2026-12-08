// Engine-side passkey (@simplewebauthn/server) + phrase unlock, cookie sessions,
// fresh-touch, one-time links, and terminal reset (Plan 11.11, freeze review C.4).
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Limits } from '@olympus/memory-core';
import type {
  PasskeySummary,
  RedeemOneTimeLinkResponse,
  UnlockChallengeResponse,
  UnlockMethod,
  UnlockSessionResponse,
  UnlockStatusResponse,
} from './api-types.ts';
import { writeFileAtomic } from './policy.ts';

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

/** Production WebAuthn verifier backed by @simplewebauthn/server (MIT). */
export function createSimpleWebAuthnVerifier(): PasskeyVerifier {
  return {
    async verifyRegistration({
      responseJson,
      expectedChallenge,
      expectedOrigin,
      expectedRpId,
    }) {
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
interface DiskState {
  readonly version: 1;
  readonly passkeys: readonly StoredPasskey[];
  readonly phrase: StoredPhrase | null;
  readonly sessions: readonly StoredSession[];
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
interface LinkRecord {
  readonly target_path: string;
  readonly requires_fresh_touch: boolean;
  readonly expires_at: number;
  consumed: boolean;
}

export type UnlockErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'unlock_required'
  | 'fresh_touch_required'
  | 'approval_required'
  | 'forbidden'
  | 'not_found';

export class UnlockError extends Error {
  readonly code: UnlockErrorCode;
  constructor(code: UnlockErrorCode, message: string) {
    super(message);
    this.code = code;
  }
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
  ): { readonly token: string; readonly expires_at: number };
  redeemOneTimeLink(
    token: string,
    sessionCookie: string | null,
  ): Promise<{ readonly response: RedeemOneTimeLinkResponse; readonly renewed: boolean }>;
  revokeSession(sessionCookie: string | null, all?: boolean): Promise<boolean>;
}

const sha256Hex = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex');

const safeEq = (a: Buffer, b: Buffer): boolean =>
  a.length === b.length && timingSafeEqual(a, b);

const derivePhrase = (phrase: string, salt: Buffer): Promise<Buffer> =>
  new Promise((res, rej) => {
    scrypt(
      phrase,
      salt,
      SCRYPT_CFG.keyBytes,
      { N: SCRYPT_CFG.N, r: SCRYPT_CFG.r, p: SCRYPT_CFG.p },
      (e, k) => (e ? rej(e) : res(k)),
    );
  });

/** Validates origin against allowlist and derives RP ID; refuses IPs and non-HTTPS remote origins. */
export function resolveAllowedRpId(origin: string, allowedOrigins: readonly string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new UnlockError('bad_request', 'Invalid origin URL');
  }
  if (!allowedOrigins.includes(parsed.origin)) {
    throw new UnlockError('forbidden', 'Origin not allowed');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || isIP(host) !== 0) {
    throw new UnlockError('bad_request', 'IP address cannot be an RP ID');
  }
  if (host !== 'localhost' && parsed.protocol !== 'https:') {
    throw new UnlockError('bad_request', 'Non-localhost origin must use HTTPS');
  }
  return host;
}

export async function createUnlockManager(opts: {
  readonly dataDir: string;
  readonly getLimits: () => Limits;
  readonly allowedOrigins: readonly string[];
  readonly verifier?: PasskeyVerifier;
  readonly nowMs?: () => number;
}): Promise<UnlockManager> {
  const filePath = join(opts.dataDir, 'unlock.json');
  const nowMs = opts.nowMs ?? Date.now;
  const verifier = opts.verifier ?? createSimpleWebAuthnVerifier();
  const challenges = new Map<string, PendingChallenge>();
  const links = new Map<string, LinkRecord>();
  let state: DiskState = { version: 1, passkeys: [], phrase: null, sessions: [] };

  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as DiskState;
    if (raw?.version === 1 && Array.isArray(raw.passkeys) && Array.isArray(raw.sessions)) {
      state = raw;
    }
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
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
  const persist = (): Promise<void> =>
    writeFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`);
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

  const findSessionIdx = (cookie: string | null): number => {
    const live = state.sessions.filter((s) => s.expires_at > nowMs());
    if (live.length !== state.sessions.length) state = { ...state, sessions: live };
    if (!cookie) return -1;
    const target = Buffer.from(sha256Hex(cookie), 'hex');
    return state.sessions.findIndex((s) => safeEq(Buffer.from(s.id_hash, 'hex'), target));
  };

  const checkSessionUnlocked = async (
    cookie: string | null,
    renew = true,
  ): Promise<UnlockSessionCheck> => {
    const idx = findSessionIdx(cookie);
    if (idx < 0) {
      return { unlocked: false, fresh_touch: false, session: null, renewed: false };
    }
    const now = nowMs();
    const cur = state.sessions[idx]!;
    const nextExpires = now + opts.getLimits().DASHBOARD_SESSION_TTL_MS;
    const updated = renew ? { ...cur, expires_at: nextExpires } : cur;
    const renewed = renew && updated.expires_at !== cur.expires_at;
    if (renewed) {
      const next = [...state.sessions];
      next[idx] = updated;
      state = { ...state, sessions: next };
      await persist();
    }
    return {
      unlocked: true,
      fresh_touch: now <= updated.fresh_touch_expires_at,
      session: toResp(updated),
      renewed,
    };
  };

  const checkSession = (cookie: string | null, renew = true): Promise<UnlockSessionCheck> =>
    renew ? serialize(() => checkSessionUnlocked(cookie, true)) : checkSessionUnlocked(cookie, false);

  const requireFreshIfClaimed = async (cookie: string | null): Promise<void> => {
    if (!claimed()) return;
    const chk = await checkSessionUnlocked(cookie, false);
    if (!chk.unlocked) {
      throw new UnlockError('unlock_required', 'Engine already claimed; unlock first');
    }
    if (!chk.fresh_touch) {
      throw new UnlockError('fresh_touch_required', 'Fresh touch required');
    }
  };

  const issueSession = async (
    method: UnlockMethod,
    existing: string | null,
  ): Promise<{ sessionCookie: string; session: UnlockSessionResponse }> => {
    const now = nowMs();
    const lim = opts.getLimits();
    const idx = findSessionIdx(existing);
    if (idx >= 0 && existing) {
      const upd: StoredSession = {
        ...state.sessions[idx]!,
        method,
        expires_at: now + lim.DASHBOARD_SESSION_TTL_MS,
        last_touch_at: now,
        fresh_touch_expires_at: now + lim.UNLOCK_FRESH_TOUCH_MS,
      };
      const next = [...state.sessions];
      next[idx] = upd;
      state = { ...state, sessions: next };
      await persist();
      return { sessionCookie: existing, session: toResp(upd) };
    }
    const rawCookie = randomBytes(ENTROPY_BYTES).toString('base64url');
    const created: StoredSession = {
      id_hash: sha256Hex(rawCookie),
      method,
      created_at: now,
      expires_at: now + lim.DASHBOARD_SESSION_TTL_MS,
      last_touch_at: now,
      fresh_touch_expires_at: now + lim.UNLOCK_FRESH_TOUCH_MS,
    };
    state = { ...state, sessions: [...state.sessions, created] };
    await persist();
    return { sessionCookie: rawCookie, session: toResp(created) };
  };

  return {
    listPasskeys: () => state.passkeys.map(toSummary),
    checkSession,
    async getStatus(cookie, renew = true) {
      const chk = await checkSession(cookie, renew);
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
    },
    async createChallenge({ purpose, origin, label, sessionCookie }) {
      const rpId = resolveAllowedRpId(origin, opts.allowedOrigins);
      if (purpose === 'register') {
        await requireFreshIfClaimed(sessionCookie);
      } else if (!state.passkeys.some((p) => p.rp_id === rpId)) {
        throw new UnlockError('bad_request', `No passkey for RP ID "${rpId}"`);
      }
      const challenge_id = `ch_${randomUUID()}`;
      const challengeBytes = randomBytes(ENTROPY_BYTES);
      const expires_at = nowMs() + opts.getLimits().ONE_TIME_DASHBOARD_LINK_TTL_MS;
      const matching = state.passkeys
        .filter((p) => p.rp_id === rpId)
        .map((p) => ({ id: p.credential_id }));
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
    },
    verifyPasskey: ({ challenge_id, response_json, label, sessionCookie }) =>
      serialize(async () => {
        const ch = challenges.get(challenge_id);
        challenges.delete(challenge_id);
        if (!ch || ch.expires_at < nowMs()) {
          throw new UnlockError('unauthorized', 'Challenge missing or expired');
        }
        if (ch.purpose === 'register') {
          await requireFreshIfClaimed(sessionCookie);
          let v: Awaited<ReturnType<PasskeyVerifier['verifyRegistration']>>;
          try {
            v = await verifier.verifyRegistration({
              responseJson: response_json,
              expectedChallenge: ch.challenge,
              expectedOrigin: ch.origin,
              expectedRpId: ch.rp_id,
            });
          } catch (e) {
            throw new UnlockError(
              'unauthorized',
              e instanceof Error ? e.message : 'Registration verification failed',
            );
          }
          if (state.passkeys.some((p) => p.credential_id === v.credential_id)) {
            throw new UnlockError('bad_request', 'Passkey already registered');
          }
          const now = nowMs();
          const keyLabel = (label ?? ch.label ?? ch.rp_id).trim() || ch.rp_id;
          const entry: StoredPasskey = {
            credential_id: v.credential_id,
            rp_id: ch.rp_id,
            public_key: v.public_key,
            counter: v.counter,
            label: keyLabel,
            created_at: now,
            last_used_at: now,
          };
          state = { ...state, passkeys: [...state.passkeys, entry] };
          return issueSession('passkey', sessionCookie);
        }
        let credId: string | undefined;
        try {
          credId = (JSON.parse(response_json) as { id?: string }).id;
        } catch {
          throw new UnlockError('bad_request', 'Invalid passkey JSON');
        }
        const idx = state.passkeys.findIndex(
          (p) => p.credential_id === credId && p.rp_id === ch.rp_id,
        );
        if (idx < 0) throw new UnlockError('unauthorized', 'Unknown passkey for this RP ID');
        const cred = state.passkeys[idx]!;
        let v: Awaited<ReturnType<PasskeyVerifier['verifyAuthentication']>>;
        try {
          v = await verifier.verifyAuthentication({
            responseJson: response_json,
            credential: cred,
            expectedChallenge: ch.challenge,
            expectedOrigin: ch.origin,
            expectedRpId: ch.rp_id,
          });
        } catch (e) {
          throw new UnlockError(
            'unauthorized',
            e instanceof Error ? e.message : 'Authentication verification failed',
          );
        }
        const next = [...state.passkeys];
        next[idx] = { ...cred, counter: v.new_counter, last_used_at: nowMs() };
        state = { ...state, passkeys: next };
        return issueSession('passkey', sessionCookie);
      }),
    verifyPhrase: ({ purpose, phrase, sessionCookie }) =>
      serialize(async () => {
        if (!phrase.trim()) throw new UnlockError('bad_request', 'Phrase must be non-empty');
        if (purpose === 'setup') {
          await requireFreshIfClaimed(sessionCookie);
          const salt = randomBytes(SCRYPT_CFG.saltBytes);
          const hash = (await derivePhrase(phrase, salt)).toString('base64url');
          state = {
            ...state,
            phrase: { salt_b64u: salt.toString('base64url'), hash_b64u: hash, created_at: nowMs() },
          };
          return issueSession('phrase', sessionCookie);
        }
        if (!state.phrase) throw new UnlockError('unauthorized', 'No unlock phrase configured');
        const derived = await derivePhrase(phrase, Buffer.from(state.phrase.salt_b64u, 'base64url'));
        const expected = Buffer.from(state.phrase.hash_b64u, 'base64url');
        if (!safeEq(derived, expected)) {
          throw new UnlockError('unauthorized', 'Invalid unlock phrase');
        }
        return issueSession('phrase', sessionCookie);
      }),
    createOneTimeLink(targetPath, requiresFreshTouch = false) {
      const token = randomBytes(ENTROPY_BYTES).toString('base64url');
      const expires_at = nowMs() + opts.getLimits().ONE_TIME_DASHBOARD_LINK_TTL_MS;
      links.set(sha256Hex(token), {
        target_path: targetPath,
        requires_fresh_touch: requiresFreshTouch,
        expires_at,
        consumed: false,
      });
      return { token, expires_at };
    },
    async redeemOneTimeLink(token, sessionCookie) {
      const rec = links.get(sha256Hex(token));
      if (!rec || rec.consumed || rec.expires_at < nowMs()) {
        return {
          response: { valid: false, unlocked: false, fresh_touch_required: false },
          renewed: false,
        };
      }
      const chk = await checkSession(sessionCookie, true);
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
      rec.consumed = true;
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
    },
    revokeSession: (cookie, all = false) =>
      serialize(async () => {
        if (all) {
          const had = state.sessions.length > 0;
          state = { ...state, sessions: [] };
          await persist();
          return had;
        }
        const idx = findSessionIdx(cookie);
        if (idx < 0) return false;
        state = { ...state, sessions: state.sessions.filter((_, i) => i !== idx) };
        await persist();
        return true;
      }),
  };
}

/** Terminal-only reset run under the engine's OS account; reachable from no HTTP API route. */
export async function resetEngineUnlock(
  dataDir: string,
): Promise<{
  readonly cleared_passkeys: number;
  readonly cleared_phrase: boolean;
  readonly cleared_sessions: number;
}> {
  const filePath = join(dataDir, 'unlock.json');
  let prev: DiskState | null = null;
  try {
    prev = JSON.parse(await readFile(filePath, 'utf8')) as DiskState;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
  }
  await rm(filePath, { force: true });
  return {
    cleared_passkeys: prev?.passkeys?.length ?? 0,
    cleared_phrase: Boolean(prev?.phrase),
    cleared_sessions: prev?.sessions?.length ?? 0,
  };
}
