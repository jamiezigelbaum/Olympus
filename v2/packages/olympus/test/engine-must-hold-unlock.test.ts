import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test } from '../../../testkit.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApiErrorResponse,
  type UnlockChallengeRequest,
  type UnlockChallengeResponse,
  type UnlockSessionResponse,
  type UnlockStatusResponse,
  type UnlockVerifyPasskeyRequest,
  type UnlockVerifyPhraseRequest,
} from '../src/engine/api-types.ts';
import { request, responseJson, withEngine } from './engine-must-hold-fixture.ts';
import { extractSessionCookie } from './engine-test-helpers.ts';

function softwarePasskey(rpId: string, origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const point = publicKey.export({ format: 'jwk' });
  if (!point.x || !point.y) throw new Error('Missing P-256 public key coordinates');
  const credentialId = randomBytes(16);
  const id = credentialId.toString('base64url');
  const rpHash = createHash('sha256').update(rpId).digest();
  const clientData = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  // CBOR COSE_Key: EC2, ES256, P-256 followed by the two coordinate byte strings.
  const coseKey = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    Buffer.from(point.x, 'base64url'),
    Buffer.from('225820', 'hex'),
    Buffer.from(point.y, 'base64url'),
  ]);
  const attestedAuthData = Buffer.concat([
    rpHash,
    Buffer.from('4500000000', 'hex'), // UP, UV, AT and initial signature counter.
    Buffer.alloc(16), // AAGUID.
    Buffer.from([0, credentialId.length]),
    credentialId,
    coseKey,
  ]);
  // CBOR map { fmt: "none", attStmt: {}, authData: <bytes> }.
  const attestation = Buffer.concat([
    Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'),
    Buffer.from([attestedAuthData.length]),
    attestedAuthData,
  ]);

  return {
    registration(challenge: string) {
      return JSON.stringify({
        id,
        rawId: id,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientData('webauthn.create', challenge).toString('base64url'),
          attestationObject: attestation.toString('base64url'),
        },
      });
    },
    assertion(challenge: string, userVerified = true) {
      const data = clientData('webauthn.get', challenge);
      const flagsAndCounter = userVerified ? '0500000001' : '0100000001';
      const authData = Buffer.concat([rpHash, Buffer.from(flagsAndCounter, 'hex')]);
      const clientHash = createHash('sha256').update(data).digest();
      const signature = sign('sha256', Buffer.concat([authData, clientHash]), privateKey);
      return JSON.stringify({
        id,
        rawId: id,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: data.toString('base64url'),
          authenticatorData: authData.toString('base64url'),
          signature: signature.toString('base64url'),
        },
      });
    },
  };
}

const dashboard = { surface: 'dashboard', label: 'Dashboard fixture' } as const;

test('must-hold: production passkey registration and assertion', async () => {
  await withEngine(async (engine) => {
    const token = (await engine.tokens.issue(dashboard)).token;
    const origin = `http://localhost:${engine.port}`;
    const challenge = async (purpose: UnlockChallengeRequest['purpose']) => {
      const response = await request(engine.url, routes.unlockChallenge, token, {
        purpose,
        origin,
      } satisfies UnlockChallengeRequest);
      expect(response.ok).toBe(true);
      const body = await responseJson<UnlockChallengeResponse>(response);
      return body;
    };
    const register = await challenge('register');
    const options = JSON.parse(register.options_json);
    expect(
      options.pubKeyCredParams?.some(
        (entry: { type: string; alg: number }) => entry.type === 'public-key' && entry.alg === -7,
      ),
    ).toBe(true);
    expect(options.authenticatorSelection?.userVerification).toBe('required');
    const authenticator = softwarePasskey(register.rp_id, origin);
    const registered = await request(engine.url, routes.unlockVerifyPasskey, token, {
      challenge_id: register.challenge_id,
      response_json: authenticator.registration(register.challenge),
    } satisfies UnlockVerifyPasskeyRequest);
    expect(registered.ok).toBe(true);
    expect(registered.headers.has('set-cookie')).toBe(true);

    const assertion = async (userVerified: boolean) => {
      const authenticate = await challenge('authenticate');
      return request(engine.url, routes.unlockVerifyPasskey, token, {
        challenge_id: authenticate.challenge_id,
        response_json: authenticator.assertion(authenticate.challenge, userVerified),
      } satisfies UnlockVerifyPasskeyRequest);
    };
    const unverified = await assertion(false);
    expect(unverified.ok).toBe(false);
    expect(unverified.headers.has('set-cookie')).toBe(false);
    const authenticated = await assertion(true);
    expect(authenticated.ok).toBe(true);
    expect(authenticated.headers.has('set-cookie')).toBe(true);
    expect((await responseJson<UnlockSessionResponse>(authenticated)).method).toBe('passkey');
  });
});

test('must-hold: two concurrent setup requests can claim only once', async () => {
  for (const competingMethod of ['phrase', 'passkey']) {
    await withEngine(async (engine) => {
      const token = (await engine.tokens.issue(dashboard)).token;
      const setupPhrase = (phrase: string) =>
        request(engine.url, routes.unlockVerifyPhrase, token, {
          purpose: 'setup',
          phrase,
        } satisfies UnlockVerifyPhraseRequest);
      const competingSetup = async () => {
        if (competingMethod === 'phrase') return () => setupPhrase('synthetic phrase B');
        const origin = `http://localhost:${engine.port}`;
        const challenge = await request(engine.url, routes.unlockChallenge, token, {
          purpose: 'register',
          origin,
        } satisfies UnlockChallengeRequest);
        expect(challenge.ok).toBe(true);
        const registration = await responseJson<UnlockChallengeResponse>(challenge);
        const authenticator = softwarePasskey(registration.rp_id, origin);
        return () =>
          request(engine.url, routes.unlockVerifyPasskey, token, {
            challenge_id: registration.challenge_id,
            response_json: authenticator.registration(registration.challenge),
          } satisfies UnlockVerifyPasskeyRequest);
      };
      const compete = await competingSetup();
      const responses = await Promise.all([setupPhrase('synthetic phrase A'), compete()]);
      expect(responses.filter((response) => response.ok)).toHaveLength(1);
      expect(responses.filter((response) => response.headers.has('set-cookie'))).toHaveLength(1);
      const rejected = responses.find((response) => !response.ok);
      if (!rejected) throw new Error('Both setup responses were acknowledged');
      const error = await responseJson<ApiErrorResponse>(rejected);
      expect(error.error?.code).toBe('unlock_required');
    });
  }
});

test('must-hold: renewing a session refreshes its cookie', async () => {
  let now = Date.now();
  await withEngine(
    async (engine) => {
      const token = (await engine.tokens.issue(dashboard)).token;
      const setup = await request(engine.url, routes.unlockVerifyPhrase, token, {
        purpose: 'setup',
        phrase: 'synthetic fixture phrase',
      } satisfies UnlockVerifyPhraseRequest);
      const cookie = extractSessionCookie(setup.headers.get('set-cookie'));
      now += DEFAULT_LIMITS.UNLOCK_FRESH_TOUCH_MS;
      const response = await request(engine.url, routes.unlockStatus, token, undefined, cookie);
      expect(response.ok).toBe(true);
      const status = await responseJson<UnlockStatusResponse>(response);
      expect(status.unlocked).toBe(true);
      expect(status.session_expires_at).toBe(now + DEFAULT_LIMITS.DASHBOARD_SESSION_TTL_MS);
      expect(response.headers.has('set-cookie')).toBe(true);
      expect(response.headers.get('set-cookie')).toContain(
        `Max-Age=${DEFAULT_LIMITS.DASHBOARD_SESSION_TTL_MS / 1000}`,
      );
    },
    { nowMs: () => now },
  );
});
