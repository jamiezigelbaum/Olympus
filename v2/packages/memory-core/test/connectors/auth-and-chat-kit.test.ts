// Unit tests for API-key placement, OAuth2 PKCE/DCR/revoke, custom_session store, file: refusal,
// and the generic chat kit helpers.

import { describe, expect, test } from '../../../../testkit.ts';
import {
  mapChatConversation,
  mapChatEdit,
  mapChatMessage,
  mapChatReaction,
  mapChatSender,
} from '../../src/connectors/chat-kit.ts';
import { createConnectorContext } from '../../src/connectors/context.ts';
import {
  apiKeyCredentialKey,
  beginOAuth2,
  completeOAuth2,
  revokeOAuth2,
} from '../../src/connectors/oauth.ts';
import { FORWARDED_ORIGIN_UNKNOWN, type SourceDescriptor } from '../../src/contracts/connector.ts';
import {
  addAccount,
  descriptor,
  elevatedScope,
  epoch,
  limits,
  makeCredentials,
  part,
  storedItems,
  withStore,
} from '../queue/fixture.ts';

describe('L11 connector auth and chat kit', () => {
  test('api_key placement signs header/query, refuses file: URLs, and hides sessionStore on declarative auth', async () => {
    await withStore(async (store) => {
      const acct = await addAccount(store);
      const creds = makeCredentials();
      await creds.set(apiKeyCredentialKey(acct.id), 'secret-key-val');

      const seenHeaders: string[] = [];
      const seenUrls: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const req = new Request(input, init);
          seenUrls.push(req.url);
          seenHeaders.push(req.headers.get('x-api-key') ?? '');
          return new Response('ok', { status: 200 });
        },
        originalFetch,
      );

      try {
        const headerDesc: SourceDescriptor = {
          ...descriptor,
          http: { signed: ['https://fixture.invalid'] },
          auth: {
            kind: 'api_key',
            label: 'API key',
            placement: { in: 'header', name: 'x-api-key', prefix: 'Key ' },
          },
        };
        const headerCtx = createConnectorContext({
          store,
          account: acct,
          descriptor: headerDesc,
          credentialStore: creds,
          limits,
          signal: new AbortController().signal,
          nowMs: () => epoch,
        });
        expect('sessionStore' in headerCtx).toBe(false);
        expect((await headerCtx.http({ method: 'GET', url: 'file:///etc/passwd' })).outcome).toBe(
          'item_bad',
        );
        const r1 = await headerCtx.http({ method: 'GET', url: 'https://fixture.invalid/items' });
        expect(r1.outcome).toBe('ok');
        expect(seenHeaders[0]).toBe('Key secret-key-val');

        const queryDesc: SourceDescriptor = {
          ...descriptor,
          http: { signed: ['https://fixture.invalid'] },
          auth: {
            kind: 'api_key',
            label: 'API key',
            placement: { in: 'query', name: 'token' },
          },
        };
        const queryCtx = createConnectorContext({
          store,
          account: acct,
          descriptor: queryDesc,
          credentialStore: creds,
          limits,
          signal: new AbortController().signal,
          nowMs: () => epoch,
        });
        const r2 = await queryCtx.http({ method: 'GET', url: 'https://fixture.invalid/items' });
        expect(r2.outcome).toBe('ok');
        expect(seenUrls[1]).toContain('token=secret-key-val');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  test('OAuth2 PKCE + DCR begin/complete/revoke lifecycle and custom_session store isolation', async () => {
    const creds = makeCredentials();
    const originalFetch = globalThis.fetch;
    let revoked = false;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const req = new Request(input, init);
        if (req.url.endsWith('/register')) {
          return Response.json({ client_id: 'dcr-client', client_secret: 'dcr-secret' });
        }
        if (req.url.endsWith('/token')) {
          return Response.json({
            access_token: 'tok-1',
            refresh_token: 'ref-1',
            expires_in: 600,
          });
        }
        if (req.url.endsWith('/revoke')) {
          revoked = true;
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
      originalFetch,
    );

    const oauthAuth = {
      kind: 'oauth2' as const,
      authUrl: 'https://fixture.invalid/auth',
      tokenUrl: 'https://fixture.invalid/token',
      revocationUrl: 'https://fixture.invalid/revoke',
      scopes: ['read'],
      pkce: true,
      clientAuth: 'body' as const,
      dcr: true,
    };

    try {
      const begun = await beginOAuth2(oauthAuth, {
        redirectUri: 'http://127.0.0.1/cb',
        registrationUrl: 'https://fixture.invalid/register',
        limits,
      });
      expect(begun.clientId).toBe('dcr-client');
      expect(begun.codeVerifier).toBeDefined();
      expect(begun.authorizeUrl).toContain('code_challenge_method=S256');

      await completeOAuth2(oauthAuth, creds, 'acct-oauth', {
        code: 'code-123',
        redirectUri: 'http://127.0.0.1/cb',
        codeVerifier: begun.codeVerifier,
        clientId: begun.clientId,
        clientSecret: begun.clientSecret,
        limits,
        nowMs: () => epoch,
      });
      expect((await creds.listKeys('acct-oauth.oauth.')).length).toBe(3);

      const revocation = await revokeOAuth2(oauthAuth, creds, 'acct-oauth', limits);
      expect(revoked).toBe(true);
      expect(await creds.listKeys('acct-oauth.oauth.')).toEqual([]);
      expect(revocation).toEqual('confirmed');
    } finally {
      globalThis.fetch = originalFetch;
    }

    await withStore(async (store) => {
      const acct = await addAccount(store);
      const customDesc: SourceDescriptor = {
        ...descriptor,
        auth: { kind: 'custom_session', label: 'Session' },
      };
      const ctx = createConnectorContext({
        store,
        account: acct,
        descriptor: customDesc,
        credentialStore: creds,
        limits,
        signal: new AbortController().signal,
      });
      expect(ctx.sessionStore).toBeDefined();
      await ctx.sessionStore!.set('cookie', 'sess-xyz');
      expect(await ctx.sessionStore!.get('cookie')).toBe('sess-xyz');
      expect(await ctx.sessionStore!.keys()).toEqual(['cookie']);
      expect(await ctx.sessionStore!.delete('cookie')).toBe(true);
    });
  });

  test('chat kit builds conversations, senders, replies, reactions, and edits cleanly', async () => {
    await withStore(async (store) => {
      const acct = await addAccount(store);
      const ctx = createConnectorContext({
        store,
        account: acct,
        descriptor,
        credentialStore: makeCredentials(),
        limits,
        signal: new AbortController().signal,
        nowMs: () => epoch,
      });
      const sender = mapChatSender(
        [{ kind: 'handle', value_norm: 'alex-1', display_name: 'Alex', name_source: 'contact' }],
        false,
        { forwarded: true, quotedAuthor: 'Sam' },
      );
      expect(sender.forwarded_from).toBe(FORWARDED_ORIGIN_UNKNOWN);

      const conv = mapChatConversation('room-1', 'group', 'Ops Room', {
        participants: [
          { kind: 'handle', value_norm: 'sam-1', display_name: 'Sam', name_source: 'profile' },
        ],
      });
      const m1 = mapChatMessage({
        part,
        externalId: 'msg-1',
        conversationExternalId: 'room-1',
        bodyText: 'Original text',
        sender,
        savedAt: epoch,
      });
      const r1 = mapChatReaction(part, 'react-1', 'msg-1', 'room-1', sender, '👍', epoch + 1);
      const e1 = mapChatEdit(part, 'msg-1', 'Edited text', epoch + 2, 'room-1');

      const out = await ctx.emit({ conversations: [conv], items: [m1, r1, e1] });
      expect(out.accepted).toBe(3);

      const rows = await storedItems(store);
      const edited = rows.find((r) => r.external_id === 'msg-1');
      const reaction = rows.find((r) => r.external_id === 'react-1');
      expect(edited?.body_text).toBe('Edited text');
      expect(edited?.message_kind).toBe('message');
      expect(reaction?.parent_item_id).toBeNull();
      const edges = await store.getReplyEdges(elevatedScope, [reaction!.id], limits.READ_MAX_ITEMS);
      expect(edges.some((e) => e.dst_id === edited!.id)).toBe(true);
    });
  });
});
