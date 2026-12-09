// Unlock tests against a real ECDSA P-256 software authenticator:
// claim, UV enforcement, origin/RP ID rules, cookie session + renewal + expiry,
// fresh-touch rule vs stricter changes, single-use links without session, phrase fallback, terminal reset.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS, type TurnFacts } from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type RedeemOneTimeLinkResponse,
  type UnlockChallengeResponse,
  type UnlockStatusResponse,
} from '../src/engine/api-types.ts';
import { resetEngineUnlock, startEngineDaemon } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
  createSoftAuthenticator,
  createTestWebAuthnVerifier,
  extractSessionCookie,
} from './engine-test-helpers.ts';

function dashTurn(): TurnFacts {
  return {
    session_id: 'dash-1',
    turn_id: 't1',
    session_kind: 'dashboard',
    sender_is_owner: true,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };
}

async function req(
  url: string,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body?: unknown,
  cookie?: string,
): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  return fetch(`${url}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Engine unlock (Plan 11.11, software authenticator)', () => {
  test('claim, UV required, origin/RP ID rules, session renewal, fresh-touch, stricter-no-touch, expiry, link without session, reset', async () => {
    await withTempDir('olympus-l4-unlock-', async (dir) => {
      let now = 1_760_000_000_000;
      const harness = createFakeEngineHarness({ dataDir: dir });
      harness.approvals.set('apr-touch', {
        approval_id: 'apr-touch',
        kind: 'send_secure',
        status: 'pending',
        request_hash: 'h1',
        caller_label: 'MCP',
        summary: 'Read secure doc',
        metadata: {},
        created_at: now,
        expires_at: now + 600_000,
        decided_at: null,
      });
      harness.approvals.set('apr-deny', {
        approval_id: 'apr-deny',
        kind: 'send_secure',
        status: 'pending',
        request_hash: 'h2',
        caller_label: 'MCP',
        summary: 'Deny test',
        metadata: {},
        created_at: now,
        expires_at: now + 600_000,
        decided_at: null,
      });

      const remoteOrigin = 'https://sparta.tailnet.ts.net';
      const holdDataFolder = createMemoryFolderHolder();
      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder,
        allowedOrigins: [remoteOrigin, 'http://127.0.0.1:9999', 'http://sparta.tailnet.ts.net'],
        passkeyVerifier: createTestWebAuthnVerifier(),
        deps: harness.deps,
        nowMs: () => now,
      });

      try {
        const dashTok = (await daemon.tokens.issue({ surface: 'dashboard', label: 'Dashboard' }))
          .token;
        const pluginTok = (await daemon.tokens.issue({ surface: 'openclaw', label: 'Plugin' }))
          .token;
        const localOrigin = `http://localhost:${daemon.port}`;

        // 0. Non-dashboard token cannot access unlock endpoints.
        expect(
          (await req(daemon.url, 'GET', ENGINE_V1_ROUTES.unlockStatus, pluginTok)).status,
        ).toBe(403);
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, pluginTok, {
              purpose: 'register',
              origin: localOrigin,
            })
          ).status,
        ).toBe(403);

        // 1. Initial status is unclaimed & locked.
        const st0 = (await (
          await req(daemon.url, 'GET', ENGINE_V1_ROUTES.unlockStatus, dashTok)
        ).json()) as UnlockStatusResponse;
        expect(st0.claimed).toBe(false);
        expect(st0.unlocked).toBe(false);
        expect(st0.passkeys).toHaveLength(0);

        // 2. Origin / RP ID defenses: rp_id in request refused, unlisted origin refused, IP refused, non-HTTPS remote refused.
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
              purpose: 'register',
              origin: localOrigin,
              rp_id: 'localhost',
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
              purpose: 'register',
              origin: 'https://evil.example',
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
              purpose: 'register',
              origin: 'http://127.0.0.1:9999',
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
              purpose: 'register',
              origin: 'http://sparta.tailnet.ts.net',
            })
          ).status,
        ).toBe(400);

        // 3. UV=false is rejected during registration.
        const localAuth = createSoftAuthenticator('localhost', localOrigin);
        const chBadUv = (await (
          await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
            purpose: 'register',
            origin: localOrigin,
          })
        ).json()) as UnlockChallengeResponse;
        const badUvRes = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          dashTok,
          {
            challenge_id: chBadUv.challenge_id,
            response_json: localAuth.register(chBadUv.challenge, { uv: false }),
          },
        );
        expect(badUvRes.status).toBe(401);

        // 4. First passkey claims the engine and returns HttpOnly cookie (no session id in JSON).
        const chClaim = (await (
          await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
            purpose: 'register',
            origin: localOrigin,
            label: 'MacBook Touch ID',
          })
        ).json()) as UnlockChallengeResponse;
        expect(chClaim.rp_id).toBe('localhost');
        const claimRes = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          dashTok,
          {
            challenge_id: chClaim.challenge_id,
            response_json: localAuth.register(chClaim.challenge, { uv: true }),
          },
        );
        expect(claimRes.status).toBe(200);
        const setCookie = claimRes.headers.get('set-cookie');
        expect(setCookie).toContain('HttpOnly');
        expect(setCookie).toContain('SameSite=Strict');
        const cookie = extractSessionCookie(setCookie);
        const claimJson = (await claimRes.json()) as Record<string, unknown>;
        expect('session_id' in claimJson).toBe(false);
        expect('unlock_session_id' in claimJson).toBe(false);
        expect(claimJson.method).toBe('passkey');

        // Engine stores public key only in unlock.json.
        const disk = await readFile(join(dir, 'unlock.json'), 'utf8');
        expect(disk).toContain('MacBook Touch ID');
        expect(disk).not.toContain('PRIVATE KEY');

        // 5. Engine is now claimed: another browser without session cannot register a second passkey.
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
              purpose: 'register',
              origin: remoteOrigin,
            })
          ).status,
        ).toBe(403);

        // With unlocked fresh-touch session, adding a passkey for the private-network HTTPS origin succeeds!
        const remoteAuth = createSoftAuthenticator('sparta.tailnet.ts.net', remoteOrigin);
        const chRemote = (await (
          await req(
            daemon.url,
            'POST',
            ENGINE_V1_ROUTES.unlockChallenge,
            dashTok,
            { purpose: 'register', origin: remoteOrigin, label: 'Phone Passkey' },
            cookie,
          )
        ).json()) as UnlockChallengeResponse;
        expect(chRemote.rp_id).toBe('sparta.tailnet.ts.net');
        const regRemote = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          dashTok,
          {
            challenge_id: chRemote.challenge_id,
            response_json: remoteAuth.register(chRemote.challenge, { uv: true }),
          },
          cookie,
        );
        expect(regRemote.status).toBe(200);

        // 6. Single-use dashboard link carries NO unlock of its own.
        const link = await daemon.unlock.createOneTimeLink('/approvals/apr-touch', true);
        const redeemNoSession = (await (
          await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockRedeemLink, dashTok, {
            token: link.token,
          })
        ).json()) as RedeemOneTimeLinkResponse;
        expect(redeemNoSession.valid).toBe(true);
        expect(redeemNoSession.unlocked).toBe(false);
        expect(redeemNoSession.fresh_touch_required).toBe(true);

        // Redeeming with remembered session opens unlocked and consumes single-use link.
        const redeemWithSession = (await (
          await req(
            daemon.url,
            'POST',
            ENGINE_V1_ROUTES.unlockRedeemLink,
            dashTok,
            { token: link.token },
            cookie,
          )
        ).json()) as RedeemOneTimeLinkResponse;
        expect(redeemWithSession.valid).toBe(true);
        expect(redeemWithSession.unlocked).toBe(true);
        expect(redeemWithSession.fresh_touch_required).toBe(false);

        // Second redemption of same link fails (single-use).
        const redeemAgain = (await (
          await req(
            daemon.url,
            'POST',
            ENGINE_V1_ROUTES.unlockRedeemLink,
            dashTok,
            { token: link.token },
            cookie,
          )
        ).json()) as RedeemOneTimeLinkResponse;
        expect(redeemAgain.valid).toBe(false);

        // 7. Advance clock past UNLOCK_FRESH_TOUCH_MS (but well within DASHBOARD_SESSION_TTL_MS):
        //    - Looking still works & renews session.
        //    - Stricter actions (deny approval, switch to ask_me_first) succeed without fresh touch.
        //    - Taps that prove it is him (approve send, register secure agent) require fresh touch!
        now += DEFAULT_LIMITS.UNLOCK_FRESH_TOUCH_MS + 1_000;
        const stStale = (await (
          await req(daemon.url, 'GET', ENGINE_V1_ROUTES.unlockStatus, dashTok, undefined, cookie)
        ).json()) as UnlockStatusResponse;
        expect(stStale.unlocked).toBe(true);
        expect(stStale.fresh_touch).toBe(false);

        // Approve refused with fresh_touch_required.
        const approveStale = await req(
          daemon.url,
          'POST',
          '/v1/approvals/apr-touch/decide',
          dashTok,
          { decision: 'approve', channel: 'dashboard_touch' },
          cookie,
        );
        expect(approveStale.status).toBe(403);
        expect(((await approveStale.json()) as { error: { code: string } }).error.code).toBe(
          'fresh_touch_required',
        );

        // Stricter actions succeed without fresh touch: deny approval & set ask_me_first!
        const denyOk = await req(
          daemon.url,
          'POST',
          '/v1/approvals/apr-deny/decide',
          dashTok,
          { decision: 'deny', channel: 'dashboard_touch' },
          cookie,
        );
        expect(denyOk.status).toBe(200);
        const strictModeOk = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.manage,
          dashTok,
          {
            operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' },
            turn: dashTurn(),
          },
          cookie,
        );
        expect(strictModeOk.status).toBe(200);
        expect(daemon.policy.get().secure_send_mode).toBe('ask_me_first');

        // Switching back to send_it (less strict) refused without fresh touch.
        const relaxStale = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.manage,
          dashTok,
          {
            operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
            turn: dashTurn(),
          },
          cookie,
        );
        expect(relaxStale.status).toBe(403);

        // 8. Complete a fresh_touch challenge -> approval & switch_to_send_it now succeed!
        const chFresh = (await (
          await req(
            daemon.url,
            'POST',
            ENGINE_V1_ROUTES.unlockChallenge,
            dashTok,
            { purpose: 'fresh_touch', origin: localOrigin },
            cookie,
          )
        ).json()) as UnlockChallengeResponse;
        const freshRes = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          dashTok,
          {
            challenge_id: chFresh.challenge_id,
            response_json: localAuth.authenticate(chFresh.challenge, { uv: true }),
          },
          cookie,
        );
        expect(freshRes.status).toBe(200);

        const approveOk = await req(
          daemon.url,
          'POST',
          '/v1/approvals/apr-touch/decide',
          dashTok,
          { decision: 'approve', channel: 'dashboard_touch' },
          cookie,
        );
        expect(approveOk.status).toBe(200);

        const relaxOk = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.manage,
          dashTok,
          {
            operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
            turn: dashTurn(),
          },
          cookie,
        );
        expect(relaxOk.status).toBe(200);
        expect(daemon.policy.get().secure_send_mode).toBe('send_it');

        // 9. Advance past DASHBOARD_SESSION_TTL_MS -> session expires!
        now += DEFAULT_LIMITS.DASHBOARD_SESSION_TTL_MS + 1_000;
        const stExpired = (await (
          await req(daemon.url, 'GET', ENGINE_V1_ROUTES.unlockStatus, dashTok, undefined, cookie)
        ).json()) as UnlockStatusResponse;
        expect(stExpired.claimed).toBe(true);
        expect(stExpired.unlocked).toBe(false);

        // Re-authenticate with passkey to unlock again.
        const chAuth = (await (
          await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
            purpose: 'authenticate',
            origin: localOrigin,
          })
        ).json()) as UnlockChallengeResponse;
        const reAuth = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          dashTok,
          {
            challenge_id: chAuth.challenge_id,
            response_json: localAuth.authenticate(chAuth.challenge, { uv: true }),
          },
        );
        expect(reAuth.status).toBe(200);

        // 10. No HTTP reset route exists!
        expect(
          (await req(daemon.url, 'POST', '/v1/unlock/reset', dashTok, {}, cookie)).status,
        ).toBe(404);
      } finally {
        await daemon.stop();
      }

      // 11. Terminal-only reset clears passkeys and sessions; restarted daemon is unclaimed.
      const cleared = await resetEngineUnlock(dir, holdDataFolder);
      expect(cleared.cleared_passkeys).toBe(2);
      expect(cleared.cleared_sessions).toBeGreaterThan(0);

      const daemon2 = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder,
        passkeyVerifier: createTestWebAuthnVerifier(),
        deps: harness.deps,
        nowMs: () => now,
      });
      try {
        const dashTok2 = (await daemon2.tokens.issue({ surface: 'dashboard', label: 'Dash2' }))
          .token;
        const afterReset = (await (
          await req(daemon2.url, 'GET', ENGINE_V1_ROUTES.unlockStatus, dashTok2)
        ).json()) as UnlockStatusResponse;
        expect(afterReset.claimed).toBe(false);
        expect(afterReset.passkeys).toHaveLength(0);
      } finally {
        await daemon2.stop();
      }
    });
  });

  test('phrase fallback stores salted slow hash only (never plaintext) and supports unlock + revoke', async () => {
    await withTempDir('olympus-l4-phrase-', async (dir) => {
      const harness = createFakeEngineHarness({ dataDir: dir });
      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: harness.deps,
      });
      try {
        const dashTok = (await daemon.tokens.issue({ surface: 'dashboard', label: 'Dash' })).token;
        const secretPhrase = 'correct-horse-battery-staple-synthetic';

        const setup = await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockVerifyPhrase, dashTok, {
          purpose: 'setup',
          phrase: secretPhrase,
        });
        expect(setup.status).toBe(200);
        const cookie = extractSessionCookie(setup.headers.get('set-cookie'));

        const disk = await readFile(join(dir, 'unlock.json'), 'utf8');
        expect(disk).not.toContain(secretPhrase);
        expect(disk).toContain('salt_b64u');
        expect(disk).toContain('hash_b64u');

        // Wrong phrase -> 401.
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockVerifyPhrase, dashTok, {
              purpose: 'authenticate',
              phrase: 'wrong-phrase',
            })
          ).status,
        ).toBe(401);

        // Right phrase -> 200.
        expect(
          (
            await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockVerifyPhrase, dashTok, {
              purpose: 'authenticate',
              phrase: secretPhrase,
            })
          ).status,
        ).toBe(200);

        // Revoke session -> locked.
        const rev = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockRevoke,
          dashTok,
          { all: true },
          cookie,
        );
        expect(rev.status).toBe(200);
        const st = (await (
          await req(daemon.url, 'GET', ENGINE_V1_ROUTES.unlockStatus, dashTok, undefined, cookie)
        ).json()) as UnlockStatusResponse;
        expect(st.unlocked).toBe(false);
      } finally {
        await daemon.stop();
      }
    });
  });

  test('expired pending passkey challenges are dropped whenever a new challenge is added', async () => {
    await withTempDir('olympus-l4-ch-prune-', async (dir) => {
      let now = 1_770_000_000_000;
      const harness = createFakeEngineHarness({ dataDir: dir });
      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        passkeyVerifier: createTestWebAuthnVerifier(),
        deps: harness.deps,
        nowMs: () => now,
      });
      try {
        const dashTok = (await daemon.tokens.issue({ surface: 'dashboard', label: 'Dash' })).token;
        const origin = `http://localhost:${daemon.port}`;
        const firstRes = await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
          purpose: 'register',
          origin,
        });
        expect(firstRes.status).toBe(200);
        const first = (await firstRes.json()) as UnlockChallengeResponse;

        // Advance past expiry and issue a second challenge; the expired first challenge is pruned.
        now += DEFAULT_LIMITS.ONE_TIME_DASHBOARD_LINK_TTL_MS + 1;
        const secondRes = await req(daemon.url, 'POST', ENGINE_V1_ROUTES.unlockChallenge, dashTok, {
          purpose: 'register',
          origin,
        });
        expect(secondRes.status).toBe(200);

        // Even if the clock moves back before first.expires_at, first was already dropped on add.
        now = first.expires_at - 1;
        const auth = createSoftAuthenticator('localhost', origin);
        const verifyExpired = await req(
          daemon.url,
          'POST',
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          dashTok,
          {
            challenge_id: first.challenge_id,
            response_json: auth.register(first.challenge),
          },
        );
        expect(verifyExpired.status).toBe(401);
      } finally {
        await daemon.stop();
      }
    });
  });
});
