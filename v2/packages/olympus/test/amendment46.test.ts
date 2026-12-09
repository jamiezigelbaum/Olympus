// L0 unit tests for Amendment 46 parts 1 to 4 in @olympus/olympus.

import {
  mergeLimitsOverrides,
  type LimitsResponse as CoreLimitsResponse,
  type ReadResult,
} from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import {
  EngineApiError,
  type SignInCallbackInput,
  type SignInCallbackOutcome,
  type SignInDoor,
  type SignInOpenInput,
  type SignInOpenOutcome,
} from '../src/contracts.ts';
import {
  DELIVERY_ACK_REFUSAL_CODES,
  ENGINE_V1_ROUTES,
  type DeliveryAckRefusalCode,
  type DeliveryAckResponse,
  type EngineReadResult,
  type LimitsResponse,
  type SignInStep,
} from '../src/engine/api-types.ts';
import {
  DELIVERY_ACK_REFUSAL_CODES as PUBLIC_DELIVERY_ACK_REFUSAL_CODES,
  ENGINE_V1_ROUTES as PUBLIC_ROUTES,
} from '../src/index.ts';

type ExactSame<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;

describe('L0 Amendment 46 (olympus contracts)', () => {
  test('part 1 & 2: limits route, LimitsResponse identity, and status route', () => {
    expect(ENGINE_V1_ROUTES.limits).toBe('/v1/limits');
    expect(PUBLIC_ROUTES.limits).toBe('/v1/limits');
    expect(ENGINE_V1_ROUTES.status).toBe('/v1/status');

    const sameLimitsType: ExactSame<CoreLimitsResponse, LimitsResponse> = true;
    const reply: LimitsResponse = {
      engine_version: '2.0.0-alpha.0',
      limits: mergeLimitsOverrides({}).entries,
    };

    expect(sameLimitsType).toBe(true);
    expect(reply.limits.length).toBeGreaterThan(0);
  });

  test('part 3: DeliveryAckResponse carries ReadResult and refusal codes are closed', () => {
    expect(PUBLIC_DELIVERY_ACK_REFUSAL_CODES).toBe(DELIVERY_ACK_REFUSAL_CODES);
    const codes = Object.keys(DELIVERY_ACK_REFUSAL_CODES) as readonly DeliveryAckRefusalCode[];
    expect(codes).toEqual(['unknown_delivery', 'expired', 'caller_mismatch']);

    const unconfirmedRead: EngineReadResult = {
      items: [],
      omitted_secure_count: 0,
      direct_send_handoff: {
        delivery_id: 'del-1',
        owner_target: 'chat:owner',
        mode: 'inline_parts',
        parts: [{ index: 1, total: 1, text: 'hello' }],
      },
    };
    const confirmedResult: ReadResult = {
      items: [],
      omitted_secure_count: 0,
      direct_send: { sent: true, chars: 5, parts: 1 },
    };
    const ackReply: DeliveryAckResponse = {
      acknowledged: true,
      result: confirmedResult,
    };
    const refusal = new EngineApiError('not_found', 'Unknown delivery', {
      reason: 'unknown_delivery' satisfies DeliveryAckRefusalCode,
    });

    expect(unconfirmedRead.direct_send).toBeUndefined();
    expect(ackReply.acknowledged).toBe(true);
    expect(ackReply.result.direct_send?.sent).toBe(true);
    expect(refusal.detail?.reason).toBe('unknown_delivery');
  });

  test('part 4: signInOpen route, engine-owned open_address, and SignInDoor.openSignIn + cookie', async () => {
    expect(ENGINE_V1_ROUTES.signInOpen).toBe('/v1/sign-in/open');
    expect(PUBLIC_ROUTES.signInOpen).toBe('/v1/sign-in/open');
    expect(ENGINE_V1_ROUTES.signInCallback).toBe('/v1/sign-in/callback');

    const openStep: SignInStep = {
      kind: 'open_address',
      address: 'http://127.0.0.1:41900/v1/sign-in/open?token=open-tok-1',
    };
    expect(openStep.kind).toBe('open_address');

    const activeTokens = new Map<string, { readonly location: string; readonly state: string }>([
      ['open-tok-1', { location: 'https://provider.example.test/auth', state: 'st-1' }],
    ]);
    const activeCookies = new Map<string, string>();

    const door: SignInDoor = {
      async openSignIn(input: SignInOpenInput): Promise<SignInOpenOutcome> {
        const pending = activeTokens.get(input.token);
        if (!pending) {
          return { kind: 'refused' };
        }
        activeTokens.delete(input.token);
        const cookieValue = 'rand-cookie-1';
        activeCookies.set(pending.state, cookieValue);
        return {
          kind: 'redirect',
          location: pending.location,
          cookie_value: cookieValue,
          expires_at: Date.UTC(2026, 11, 10),
        };
      },
      async completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome> {
        const expectedCookie = activeCookies.get(input.state);
        if (!expectedCookie || input.cookie !== expectedCookie || !input.code || input.error) {
          return 'refused';
        }
        activeCookies.delete(input.state);
        return 'done';
      },
      async storeSecret() {},
    };

    const opened = await door.openSignIn({ token: 'open-tok-1' });
    expect(opened.kind).toBe('redirect');
    if (opened.kind !== 'redirect') {
      throw new Error('Expected redirect outcome');
    }
    expect(opened.location).toBe('https://provider.example.test/auth');
    expect(opened.cookie_value).toBe('rand-cookie-1');

    // Open token is single-use.
    expect((await door.openSignIn({ token: 'open-tok-1' })).kind).toBe('refused');

    // Callback without the cookie or with a mismatched cookie is refused without consuming state.
    expect(await door.completeCallback({ state: 'st-1', cookie: null, code: 'cd-1' })).toBe(
      'refused',
    );
    expect(
      await door.completeCallback({ state: 'st-1', cookie: 'wrong-cookie', code: 'cd-1' }),
    ).toBe('refused');

    // Callback with the matching cookie succeeds once.
    expect(
      await door.completeCallback({ state: 'st-1', cookie: opened.cookie_value, code: 'cd-1' }),
    ).toBe('done');
    expect(
      await door.completeCallback({ state: 'st-1', cookie: opened.cookie_value, code: 'cd-1' }),
    ).toBe('refused');
  });
});
