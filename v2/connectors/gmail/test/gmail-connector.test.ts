// Gmail live connector unit + L0 conformance tests (zero network calls).
import { describe, expect, test } from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  createConnectorRegistry,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type NormalizedItem,
} from '@olympus/memory-core';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
} from '@olympus/memory-core/conformance/connector';
import {
  GMAIL_API_MAX_RESULTS,
  GMAIL_INLINE_TEXT_MAX_BYTES,
  GMAIL_SOURCE_DESCRIPTOR,
  createGmailConnector,
  gmailConnector,
  htmlToText,
} from '../src/index.ts';

function b64u(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function okJson(body: unknown): ConnectorHttpResponse {
  return { outcome: 'ok', status: 200, headers: {}, bodyText: JSON.stringify(body) };
}

interface MockMailbox {
  readonly email: string;
  readonly historyId: string;
  readonly labels: readonly {
    readonly id: string;
    readonly name: string;
    readonly type?: string;
  }[];
  readonly listPages: readonly {
    readonly pageToken?: string;
    readonly messages: readonly { readonly id: string; readonly threadId: string }[];
    readonly nextPageToken?: string;
  }[];
  readonly historyPages?: readonly {
    readonly pageToken?: string;
    readonly historyId: string;
    readonly history?: readonly Record<string, unknown>[];
    readonly nextPageToken?: string;
  }[];
  readonly history404?: boolean;
  readonly messages: Readonly<Record<string, Record<string, unknown>>>;
  readonly attachments?: Readonly<
    Record<string, { readonly data: string; readonly size?: number }>
  >;
}

function makeGmailHandler(mb: MockMailbox): (req: ConnectorHttpRequest) => ConnectorHttpResponse {
  return (req) => {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === '/gmail/v1/users/me/profile') {
      return okJson({ emailAddress: mb.email, historyId: mb.historyId });
    }
    if (p === '/gmail/v1/users/me/labels') {
      return okJson({ labels: mb.labels });
    }
    if (p === '/gmail/v1/users/me/history') {
      if (mb.history404) {
        return { outcome: 'item_bad', status: 404, message: 'Requested entity was not found.' };
      }
      const tok = url.searchParams.get('pageToken') ?? undefined;
      const page = (mb.historyPages ?? []).find((h) => h.pageToken === tok);
      if (!page) return okJson({ historyId: mb.historyId });
      return okJson({
        historyId: page.historyId,
        ...(page.history ? { history: page.history } : {}),
        ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      });
    }
    if (p === '/gmail/v1/users/me/messages') {
      const tok = url.searchParams.get('pageToken') ?? undefined;
      const page = mb.listPages.find((l) => l.pageToken === tok);
      return okJson({
        messages: page?.messages ?? [],
        ...(page?.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
      });
    }
    const attMatch = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(p);
    if (attMatch) {
      const key = `${decodeURIComponent(attMatch[1]!)}:${decodeURIComponent(attMatch[2]!)}`;
      const att = mb.attachments?.[key];
      if (!att) return { outcome: 'item_bad', status: 404, message: 'Attachment not found' };
      return okJson(att);
    }
    const msgMatch = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(p);
    if (msgMatch) {
      const id = decodeURIComponent(msgMatch[1]!);
      const msg = mb.messages[id];
      if (!msg) return { outcome: 'item_bad', status: 404, message: `Message ${id} not found` };
      return okJson(msg);
    }
    return { outcome: 'item_bad', status: 404, message: `Unhandled ${req.method} ${p}` };
  };
}

function makeSimpleMessage(opts: {
  readonly id: string;
  readonly threadId: string;
  readonly from: string;
  readonly to: string;
  readonly cc?: string;
  readonly subject: string;
  readonly date?: string;
  readonly internalDate: string;
  readonly labelIds: readonly string[];
  readonly bodyText: string;
  readonly messageId?: string;
  readonly inReplyTo?: string;
  readonly references?: string;
}): Record<string, unknown> {
  const headers = [
    { name: 'From', value: opts.from },
    { name: 'To', value: opts.to },
    ...(opts.cc ? [{ name: 'Cc', value: opts.cc }] : []),
    { name: 'Subject', value: opts.subject },
    ...(opts.date ? [{ name: 'Date', value: opts.date }] : []),
    ...(opts.messageId ? [{ name: 'Message-ID', value: opts.messageId }] : []),
    ...(opts.inReplyTo ? [{ name: 'In-Reply-To', value: opts.inReplyTo }] : []),
    ...(opts.references ? [{ name: 'References', value: opts.references }] : []),
  ];
  return {
    id: opts.id,
    threadId: opts.threadId,
    labelIds: opts.labelIds,
    internalDate: opts.internalDate,
    historyId: '500',
    payload: {
      mimeType: 'text/plain',
      headers,
      body: { data: b64u(opts.bodyText) },
    },
  };
}

const SAMPLE_MAILBOX: MockMailbox = {
  email: 'Owner@Example.com',
  historyId: '10042',
  labels: [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'SENT', name: 'SENT', type: 'system' },
    { id: 'Label_7', name: 'Receipts', type: 'user' },
  ],
  listPages: [
    {
      messages: [
        { id: '18f0a1b2c3d4e501', threadId: 't-100' },
        { id: '18f0a1b2c3d4e502', threadId: 't-100' },
      ],
    },
  ],
  historyPages: [
    {
      historyId: '10045',
      history: [
        {
          id: '10044',
          messagesDeleted: [{ message: { id: '18f0a1b2c3d4e599', threadId: 't-999' } }],
        },
      ],
    },
  ],
  messages: {
    '18f0a1b2c3d4e501': makeSimpleMessage({
      id: '18f0a1b2c3d4e501',
      threadId: 't-100',
      from: '"Ada Lovelace" <ada@analytical.example>',
      to: 'Owner <owner@example.com>',
      cc: 'Charles Babbage <charles@analytical.example>',
      subject: 'Engine notes',
      date: 'Fri, 09 Jan 2026 14:00:00 +0000',
      internalDate: String(Date.UTC(2026, 0, 9, 14, 0, 1)),
      labelIds: ['INBOX', 'Label_7'],
      bodyText: 'Attached are the latest Bernoulli numbers.',
      messageId: '<m-1@analytical.example>',
    }),
    '18f0a1b2c3d4e502': makeSimpleMessage({
      id: '18f0a1b2c3d4e502',
      threadId: 't-100',
      from: 'Owner <owner@example.com>',
      to: 'ada@analytical.example',
      subject: 'Re: Engine notes',
      date: 'Fri, 09 Jan 2026 15:00:00 +0000',
      internalDate: String(Date.UTC(2026, 0, 9, 15, 0, 0)),
      labelIds: ['SENT'],
      bodyText: 'Thanks Ada, reviewing now.',
      inReplyTo: '<m-1@analytical.example>',
      references: '<m-0@analytical.example> <m-1@analytical.example>',
    }),
  },
};

// 1. Official L0 Connector conformance suite.
runConnectorConformance(
  () => ({
    connector: createGmailConnector({ pageSize: 10 }),
    script: {
      partId: 'email',
      expectedMinItems: 2,
      httpHandler: makeGmailHandler(SAMPLE_MAILBOX),
    },
    tombstoneScript: {
      partId: 'email',
      initialCursor: { historyId: '10042' },
      httpHandler: makeGmailHandler(SAMPLE_MAILBOX),
    },
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => {
        const msgs: Record<string, Record<string, unknown>> = {
          'new-1': makeSimpleMessage({
            id: 'new-1',
            threadId: 't-new-1',
            from: 'alice@example.com',
            to: 'owner@example.com',
            subject: 'New 1',
            internalDate: String(Date.UTC(2026, 0, 10, 1, 0, 0)),
            labelIds: ['INBOX'],
            bodyText: 'First new email',
          }),
          'new-2': makeSimpleMessage({
            id: 'new-2',
            threadId: 't-new-2',
            from: 'bob@example.com',
            to: 'owner@example.com',
            subject: 'New 2',
            internalDate: String(Date.UTC(2026, 0, 10, 0, 30, 0)),
            labelIds: ['INBOX'],
            bodyText: 'Second new email on page 2',
          }),
        };
        return {
          partId: 'email',
          knownExternalIds: new Set(['k-1', 'k-2', 'k-3', 'k-4', 'k-5']),
          httpHandler: makeGmailHandler({
            email: 'owner@example.com',
            historyId: '20000',
            labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }],
            listPages: [
              {
                messages: [
                  { id: 'new-1', threadId: 't-new-1' },
                  { id: 'k-1', threadId: 't-k-1' },
                  { id: 'k-2', threadId: 't-k-2' },
                ],
                nextPageToken: 'p2',
              },
              {
                pageToken: 'p2',
                messages: [
                  { id: 'new-2', threadId: 't-new-2' },
                  { id: 'k-3', threadId: 't-k-3' },
                  { id: 'k-4', threadId: 't-k-4' },
                  { id: 'k-5', threadId: 't-k-5' },
                ],
              },
            ],
            messages: msgs,
          }),
        };
      },
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.outcome).toBe('ok');
        expect(overridden.result.items_emitted).toBe(1);
        expect(
          overridden.handle.httpCalls.some(
            (c) => new URL(c.url).searchParams.get('pageToken') === 'p2',
          ),
        ).toBe(false);
        expect(baseline.result.outcome).toBe('ok');
        expect(baseline.result.items_emitted).toBe(2);
        expect(
          baseline.handle.httpCalls.some(
            (c) => new URL(c.url).searchParams.get('pageToken') === 'p2',
          ),
        ).toBe(true);
      },
    },
  }),
  'Gmail connector',
);

describe('Gmail live connector', () => {
  test('descriptor registers cleanly with OAuth 2.0 PKCE, scopes, capabilities, and custom origin', () => {
    const registry = createConnectorRegistry([gmailConnector.descriptor]);
    expect(registry.find('gmail')).toBe(GMAIL_SOURCE_DESCRIPTOR);
    expect(gmailConnector.session).toBeUndefined();
    expect(GMAIL_SOURCE_DESCRIPTOR.auth).toEqual({
      kind: 'oauth2',
      pkce: true,
      clientAuth: 'body',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      revocationUrl: 'https://oauth2.googleapis.com/revoke',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'openid'],
      extraAuthParams: { access_type: 'offline', prompt: 'consent' },
      defaultClientId: '1027907846009-bsl76vuivvlt8hk4d073emj825tei5kd.apps.googleusercontent.com',
      defaultClientSecret: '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',
    });
    expect(GMAIL_SOURCE_DESCRIPTOR.http).toEqual({
      signed: ['https://gmail.googleapis.com'],
      open: ['https://oauth2.googleapis.com'],
    });
    expect(GMAIL_SOURCE_DESCRIPTOR.capabilities).toEqual({
      folders: true,
      conversations: true,
      labels: true,
      senders: true,
      media: true,
      children: true,
    });
    expect(GMAIL_SOURCE_DESCRIPTOR.ruleGroupings).toEqual([
      'source',
      'account',
      'folder',
      'person',
      'item',
    ]);
    expect(GMAIL_SOURCE_DESCRIPTOR.parts).toEqual([
      {
        partId: 'email',
        displayName: 'Email',
        recordKind: 'email',
        freshness: { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ]);

    const standIn = createGmailConnector({ apiBaseUrl: 'http://127.0.0.1:9191/gmail/v1' });
    expect(standIn.descriptor.http).toEqual({ signed: ['http://127.0.0.1:9191'] });
  });

  test('identify resolves lowercased emailAddress as external_account_id and preserves display_name', async () => {
    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: makeGmailHandler(SAMPLE_MAILBOX),
    });
    const identity = await gmailConnector.identify!(handle.ctx);
    expect(identity).toEqual({
      external_account_id: 'owner@example.com',
      display_name: 'Owner@Example.com',
    });
    expect(new URL(handle.httpCalls[0]!.url).pathname).toBe('/gmail/v1/users/me/profile');

    const failHandle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'Token revoked' }),
    });
    await expect(gmailConnector.identify!(failHandle.ctx)).rejects.toThrow(/auth_expired/);
  });

  test('initial list catch-up emits labels, threads, senders, recipients, replies, and stops on overlap', async () => {
    const connector = createGmailConnector({ pageSize: 999 });
    const knownIds = new Set(['k-1', 'k-2', 'k-3', 'k-4', 'k-5']);
    const mailbox: MockMailbox = {
      ...SAMPLE_MAILBOX,
      listPages: [
        {
          messages: [
            { id: '18f0a1b2c3d4e501', threadId: 't-100' },
            { id: '18f0a1b2c3d4e502', threadId: 't-100' },
            { id: 'k-1', threadId: 't-old' },
            { id: 'k-2', threadId: 't-old' },
            { id: 'k-3', threadId: 't-old' },
            { id: 'k-4', threadId: 't-old' },
            { id: 'k-5', threadId: 't-old' },
          ],
          nextPageToken: 'should-not-fetch',
        },
      ],
    };

    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      knownExternalIds: knownIds,
      httpHandler: makeGmailHandler(mailbox),
    });

    const res = await connector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);
    expect(res.items_skipped).toBe(5);

    // Clamps maxResults at Gmail API max (500) and never fetches known IDs or page 2.
    const listCall = handle.httpCalls.find(
      (c) => new URL(c.url).pathname === '/gmail/v1/users/me/messages',
    );
    expect(new URL(listCall!.url).searchParams.get('maxResults')).toBe(
      String(GMAIL_API_MAX_RESULTS),
    );
    expect(handle.httpCalls.some((c) => c.url.includes('/messages/k-'))).toBe(false);
    expect(handle.httpCalls.some((c) => c.url.includes('should-not-fetch'))).toBe(false);

    // Folders (labels) emitted.
    const folders = handle.emittedBatches.flatMap((b) => b.folders ?? []);
    expect(folders.map((f) => [f.external_id, f.grouping_kind, f.name])).toEqual([
      ['INBOX', 'label', 'INBOX'],
      ['SENT', 'label', 'SENT'],
      ['Label_7', 'label', 'Receipts'],
    ]);

    // Thread conversation merged once across both messages.
    const convs = handle.emittedBatches.flatMap((b) => b.conversations ?? []);
    expect(convs).toHaveLength(1);
    expect(convs[0]!.external_id).toBe('t-100');
    expect(convs[0]!.kind).toBe('thread');
    expect(convs[0]!.title).toBe('Engine notes');

    // Items normalized with raw hex external_id, sender/is_from_me, recipients, reply links.
    const items = handle.emittedBatches.flatMap((b) => b.items);
    const [m1, m2] = items as [NormalizedItem, NormalizedItem];
    expect(m1.external_id).toBe('18f0a1b2c3d4e501');
    expect(m1.conversation_external_id).toBe('t-100');
    expect(m1.folder_external_ids).toEqual(['INBOX', 'Label_7']);
    expect(m1.sender?.is_from_me).toBe(false);
    expect(m1.sender?.identities[0]).toEqual({
      kind: 'email',
      value_norm: 'ada@analytical.example',
      display_name: 'Ada Lovelace',
      name_source: 'profile',
    });
    expect(m1.recipients?.map((r) => r.value_norm)).toEqual([
      'owner@example.com',
      'charles@analytical.example',
    ]);

    expect(m2.external_id).toBe('18f0a1b2c3d4e502');
    expect(m2.sender?.is_from_me).toBe(true);
    expect(m2.reply_to_external_ids).toEqual(['m-1@analytical.example', 'm-0@analytical.example']);

    // Final cursor stores profile historyId.
    expect(await handle.ctx.getCursor()).toEqual({ historyId: '10042' });
    expect(handle.emittedBatches.at(-1)?.done).toBe(true);
  });

  test('incremental historyId sync handles added, relabeled, deleted tombstones, and pagination', async () => {
    const addedMsg = makeSimpleMessage({
      id: '18f0added001',
      threadId: 't-201',
      from: 'billing@acme.example',
      to: 'owner@example.com',
      subject: 'New invoice',
      internalDate: String(Date.UTC(2026, 0, 10, 9, 0, 0)),
      labelIds: ['INBOX'],
      bodyText: 'Invoice ready.',
    });
    const relabeledMsg = makeSimpleMessage({
      id: '18f0relabel02',
      threadId: 't-202',
      from: 'team@acme.example',
      to: 'owner@example.com',
      subject: 'Archived thread',
      internalDate: String(Date.UTC(2026, 0, 9, 8, 0, 0)),
      labelIds: ['Label_7'],
      bodyText: 'Moved out of inbox.',
    });

    const mailbox: MockMailbox = {
      email: 'owner@example.com',
      historyId: '10100',
      labels: [
        { id: 'INBOX', name: 'INBOX', type: 'system' },
        { id: 'Label_7', name: 'Receipts', type: 'user' },
      ],
      listPages: [],
      historyPages: [
        {
          historyId: '10090',
          nextPageToken: 'h-page-2',
          history: [
            {
              id: '10085',
              messagesAdded: [
                { message: { id: '18f0added001' } },
                { message: { id: '18f0ephemeral03' } },
              ],
              labelsAdded: [{ message: { id: '18f0relabel02' }, labelIds: ['Label_7'] }],
            },
          ],
        },
        {
          pageToken: 'h-page-2',
          historyId: '10105',
          history: [
            {
              id: '10095',
              labelsRemoved: [{ message: { id: '18f0relabel02' }, labelIds: ['INBOX'] }],
              messagesDeleted: [
                { message: { id: '18f0ephemeral03' } },
                { message: { id: '18f0deleted04' } },
              ],
            },
          ],
        },
      ],
      messages: {
        '18f0added001': addedMsg,
        '18f0relabel02': relabeledMsg,
      },
    };

    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      initialCursor: { historyId: '10042' },
      httpHandler: makeGmailHandler(mailbox),
    });

    const res = await gmailConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(4);

    // Verified repeated historyTypes query params were passed.
    const histUrl = new URL(
      handle.httpCalls.find((c) => new URL(c.url).pathname === '/gmail/v1/users/me/history')!.url,
    );
    expect(histUrl.searchParams.get('startHistoryId')).toBe('10042');
    expect(histUrl.searchParams.getAll('historyTypes')).toEqual([
      'messageAdded',
      'messageDeleted',
      'labelAdded',
      'labelRemoved',
    ]);
    // Ephemeral message (added then deleted in same window) was never fetched.
    expect(handle.httpCalls.some((c) => c.url.includes('18f0ephemeral03'))).toBe(false);

    const byId = new Map(
      handle.emittedBatches.flatMap((b) => b.items).map((i) => [i.external_id, i]),
    );
    expect(byId.get('18f0added001')?.status).toBe('live');
    expect(byId.get('18f0relabel02')?.folder_external_ids).toEqual(['Label_7']);
    expect(byId.get('18f0ephemeral03')?.status).toBe('deleted');
    expect(byId.get('18f0ephemeral03')?.body_text).toBeNull();
    expect(byId.get('18f0deleted04')?.status).toBe('deleted');
    expect(await handle.ctx.getCursor()).toEqual({ historyId: '10105' });
  });

  test('404 expired historyId falls back cleanly to list catch-up and commits fresh historyId', async () => {
    const mailbox: MockMailbox = {
      ...SAMPLE_MAILBOX,
      historyId: '99999',
      history404: true,
    };
    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      initialCursor: { historyId: '1' },
      httpHandler: makeGmailHandler(mailbox),
    });

    const res = await gmailConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(2);
    expect(
      handle.httpCalls.some((c) => new URL(c.url).pathname === '/gmail/v1/users/me/history'),
    ).toBe(true);
    expect(
      handle.httpCalls.some((c) => new URL(c.url).pathname === '/gmail/v1/users/me/messages'),
    ).toBe(true);
    expect(await handle.ctx.getCursor()).toEqual({ historyId: '99999' });
  });

  test('HTML fallback preserves table rows with | separators and rewrites links as label (URL)', async () => {
    const html = [
      '<html><head><style>body{color:red}</style></head><body>',
      '<p>Order summary for <b>Ada</b>:</p>',
      '<table>',
      '<tr><th>Item</th><th>Qty</th><th>Total</th></tr>',
      '<tr><td>Brass Gear</td><td>2</td><td>$40.00</td></tr>',
      '<tr><td>Invoice</td><td>1</td><td><a href="https://pay.example/inv?id=42&amp;ok=1">Pay Now</a></td></tr>',
      '</table>',
      '<p>Track here: <a href="https://track.example/99">Track shipment</a> or <a href="#top">Back to top</a></p>',
      '</body></html>',
    ].join('');

    const text = htmlToText(html);
    expect(text).toContain('Item | Qty | Total');
    expect(text).toContain('Brass Gear | 2 | $40.00');
    expect(text).toContain('Invoice | 1 | Pay Now (https://pay.example/inv?id=42&ok=1)');
    expect(text).toContain('Track shipment (https://track.example/99)');
    expect(text).not.toContain('#top');
    expect(text).not.toContain('color:red');

    // Message with empty text/plain falls back to text/html; non-empty text/plain is preferred.
    const htmlFallbackMsg = {
      id: 'html-only-1',
      threadId: 't-html',
      labelIds: ['INBOX'],
      internalDate: String(Date.UTC(2026, 0, 10, 10, 0, 0)),
      payload: {
        mimeType: 'multipart/alternative',
        headers: [
          { name: 'From', value: 'orders@shop.example' },
          { name: 'To', value: 'owner@example.com' },
          { name: 'Subject', value: 'Receipt #42' },
        ],
        parts: [
          { mimeType: 'text/plain', body: { data: b64u('   ') } },
          { mimeType: 'text/html', body: { data: b64u(html) } },
        ],
      },
    };
    const plainPreferredMsg = {
      id: 'plain-pref-2',
      threadId: 't-plain',
      labelIds: ['INBOX'],
      internalDate: String(Date.UTC(2026, 0, 10, 10, 5, 0)),
      payload: {
        mimeType: 'multipart/alternative',
        headers: [
          { name: 'From', value: 'hello@shop.example' },
          { name: 'To', value: 'owner@example.com' },
          { name: 'Subject', value: 'Plain preferred' },
        ],
        parts: [
          { mimeType: 'text/plain', body: { data: b64u('Canonical plain text body.') } },
          { mimeType: 'text/html', body: { data: b64u('<p>HTML version ignored</p>') } },
        ],
      },
    };

    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: makeGmailHandler({
        email: 'owner@example.com',
        historyId: '300',
        labels: [{ id: 'INBOX', name: 'INBOX' }],
        listPages: [
          {
            messages: [
              { id: 'html-only-1', threadId: 't-html' },
              { id: 'plain-pref-2', threadId: 't-plain' },
            ],
          },
        ],
        messages: { 'html-only-1': htmlFallbackMsg, 'plain-pref-2': plainPreferredMsg },
      }),
    });

    const res = await gmailConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    const byId = new Map(
      handle.emittedBatches.flatMap((b) => b.items).map((i) => [i.external_id, i]),
    );
    expect(byId.get('html-only-1')?.body_text).toContain('Brass Gear | 2 | $40.00');
    expect(byId.get('html-only-1')?.body_text).toContain(
      'Pay Now (https://pay.example/inv?id=42&ok=1)',
    );
    expect(byId.get('plain-pref-2')?.body_text).toBe('Canonical plain text body.');
  });

  test('attachment child items map media_kind, parent_external_id, and fetch small UTF-8 text attachments', async () => {
    const msgWithAtts = {
      id: 'att-msg-1',
      threadId: 't-att',
      labelIds: ['INBOX'],
      internalDate: String(Date.UTC(2026, 0, 10, 12, 0, 0)),
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: '"Sender, Jane" <jane@example.com>' },
          { name: 'To', value: 'owner@example.com' },
          { name: 'Subject', value: 'Files enclosed' },
        ],
        parts: [
          { partId: '0', mimeType: 'text/plain', body: { data: b64u('See attached files.') } },
          {
            partId: '1',
            filename: 'summary.csv',
            mimeType: 'text/csv',
            body: { attachmentId: 'att-csv', size: 24 },
          },
          {
            partId: '2',
            filename: 'config.json',
            mimeType: 'application/json',
            body: { attachmentId: 'att-json', size: 18 },
          },
          {
            partId: '3',
            filename: 'photo.png',
            mimeType: 'image/png',
            body: { attachmentId: 'att-img', size: 4200 },
          },
          {
            partId: '4',
            filename: 'memo.mp3',
            mimeType: 'audio/mpeg',
            body: { attachmentId: 'att-aud', size: 12000 },
          },
          {
            partId: '5',
            filename: 'clip.mp4',
            mimeType: 'video/mp4',
            body: { attachmentId: 'att-vid', size: 80000 },
          },
          {
            partId: '',
            filename: 'huge.txt',
            mimeType: 'text/plain',
            body: { attachmentId: 'att-huge', size: GMAIL_INLINE_TEXT_MAX_BYTES + 1 },
          },
          {
            partId: '7',
            filename: 'contract.pdf',
            mimeType: 'application/pdf',
            body: { attachmentId: 'att-pdf', size: 55000 },
          },
        ],
      },
    };

    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: makeGmailHandler({
        email: 'owner@example.com',
        historyId: '400',
        labels: [{ id: 'INBOX', name: 'INBOX' }],
        listPages: [{ messages: [{ id: 'att-msg-1', threadId: 't-att' }] }],
        messages: { 'att-msg-1': msgWithAtts },
        attachments: {
          'att-msg-1:att-csv': { data: b64u('colA,colB\n1,2'), size: 13 },
          'att-msg-1:att-json': { data: b64u('{"ok":true}'), size: 11 },
        },
      }),
    });

    const res = await gmailConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(8); // 1 email + 7 attachments

    // Only the two small text attachments were fetched via /attachments/.
    const attCalls = handle.httpCalls
      .map((c) => new URL(c.url).pathname)
      .filter((p) => p.includes('/attachments/'));
    expect(attCalls).toEqual([
      '/gmail/v1/users/me/messages/att-msg-1/attachments/att-csv',
      '/gmail/v1/users/me/messages/att-msg-1/attachments/att-json',
    ]);

    const byId = new Map(
      handle.emittedBatches.flatMap((b) => b.items).map((i) => [i.external_id, i]),
    );
    expect(byId.get('att-msg-1')?.sender?.identities[0]?.display_name).toBe('Sender, Jane');
    const csvItem = byId.get('att-msg-1:att:1');
    expect(csvItem?.parent_external_id).toBe('att-msg-1');
    expect(csvItem?.media_kind).toBe('document');
    expect(csvItem?.title).toBe('summary.csv');
    expect(csvItem?.body_text).toBe('colA,colB\n1,2');
    expect(csvItem?.attachment_ref).toEqual({
      mime_type: 'text/csv',
      filename: 'summary.csv',
      size_bytes: 24,
    });
    expect(byId.get('att-msg-1:att:2')?.body_text).toBe('{"ok":true}');
    expect(byId.get('att-msg-1:att:3')?.media_kind).toBe('image');
    expect(byId.get('att-msg-1:att:3')?.body_text).toBeNull();
    expect(byId.get('att-msg-1:att:4')?.media_kind).toBe('audio');
    expect(byId.get('att-msg-1:att:5')?.media_kind).toBe('video');
    expect(byId.get('att-msg-1:att:7')?.media_kind).toBe('document');
    expect(byId.get('att-msg-1:att:7')?.title).toBe('contract.pdf');
    const hugeAtt = handle.emittedBatches
      .flatMap((b) => b.items)
      .find((i) => i.title === 'huge.txt');
    expect(hugeAtt?.parent_external_id).toBe('att-msg-1');
    expect(hugeAtt?.media_kind).toBe('document');
    expect(hugeAtt?.body_text).toBeNull();
    expect(hugeAtt?.external_id).not.toBe('att-msg-1:att:5');
  });

  test('auth_expired, transient, rate_limited resume across list pages, and cursor idempotency', async () => {
    // 1. auth_expired and transient stop immediately with 0 items.
    const authHandle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'Invalid Credentials' }),
    });
    const authRes = await gmailConnector.sync(authHandle.ctx);
    expect(authRes.outcome).toBe('auth_expired');
    expect(authRes.items_emitted).toBe(0);

    const transientHandle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: () => ({ outcome: 'transient', status: 503, message: 'Backend unavailable' }),
    });
    const transientRes = await gmailConnector.sync(transientHandle.ctx);
    expect(transientRes.outcome).toBe('transient');
    expect(transientRes.items_emitted).toBe(0);

    // 2. rate_limited on page 2 saves listPageToken cursor; resuming finishes cleanly.
    const p1Msg = makeSimpleMessage({
      id: 'p1-msg',
      threadId: 't-p1',
      from: 'a@example.com',
      to: 'owner@example.com',
      subject: 'Page 1',
      internalDate: String(Date.UTC(2026, 0, 10, 2, 0, 0)),
      labelIds: ['INBOX'],
      bodyText: 'Page 1 body',
    });
    const p2Msg = makeSimpleMessage({
      id: 'p2-msg',
      threadId: 't-p2',
      from: 'b@example.com',
      to: 'owner@example.com',
      subject: 'Page 2',
      internalDate: String(Date.UTC(2026, 0, 10, 1, 0, 0)),
      labelIds: ['INBOX'],
      bodyText: 'Page 2 body',
    });
    const twoPageMailbox: MockMailbox = {
      email: 'owner@example.com',
      historyId: '7777',
      labels: [{ id: 'INBOX', name: 'INBOX' }],
      listPages: [
        { messages: [{ id: 'p1-msg', threadId: 't-p1' }], nextPageToken: 'tok-p2' },
        { pageToken: 'tok-p2', messages: [{ id: 'p2-msg', threadId: 't-p2' }] },
      ],
      messages: { 'p1-msg': p1Msg, 'p2-msg': p2Msg },
    };
    const baseHandler = makeGmailHandler(twoPageMailbox);
    let hit429 = false;
    const rateOnceHandler = (req: ConnectorHttpRequest): ConnectorHttpResponse => {
      if (!hit429 && new URL(req.url).searchParams.get('pageToken') === 'tok-p2') {
        hit429 = true;
        return {
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: DEFAULT_LIMITS.WORK_RETRY_BASE_MS,
          message: 'User-rate limit exceeded',
        };
      }
      return baseHandler(req);
    };

    const run1 = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: rateOnceHandler,
    });
    const res1 = await gmailConnector.sync(run1.ctx);
    expect(res1.outcome).toBe('rate_limited');
    expect(res1.items_emitted).toBe(1);
    expect(res1.retry_after_ms).toBe(DEFAULT_LIMITS.WORK_RETRY_BASE_MS);
    const pausedCursor = await run1.ctx.getCursor();
    expect(pausedCursor).toEqual({
      listPageToken: 'tok-p2',
      pendingHistoryId: '7777',
      consecutiveKnown: 0,
    });

    const run2 = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      initialCursor: pausedCursor,
      httpHandler: rateOnceHandler,
    });
    const res2 = await gmailConnector.sync(run2.ctx);
    expect(res2.outcome).toBe('ok');
    expect(res2.items_emitted).toBe(1);
    expect(await run2.ctx.getCursor()).toEqual({ historyId: '7777' });

    // 3. Idempotent re-sync at steady historyId emits 0 items and keeps cursor unchanged.
    const run3 = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      initialCursor: await run2.ctx.getCursor(),
      httpHandler: makeGmailHandler({
        email: 'owner@example.com',
        historyId: '7777',
        labels: [{ id: 'INBOX', name: 'INBOX' }],
        listPages: [],
        historyPages: [{ historyId: '7777' }],
        messages: {},
      }),
    });
    const res3 = await gmailConnector.sync(run3.ctx);
    expect(res3.outcome).toBe('ok');
    expect(res3.items_emitted).toBe(0);
    expect(await run3.ctx.getCursor()).toEqual({ historyId: '7777' });
  });

  test('fetchOriginal resolves orphaned migrated attachment via canonical_url message id', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const b64 = Buffer.from(pdfBytes).toString('base64url');
    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const u = new URL(req.url);
        if (
          u.pathname === '/gmail/v1/users/me/messages/1907a1b2c3d4e5f6' &&
          u.searchParams.get('format') === 'full'
        ) {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              id: '1907a1b2c3d4e5f6',
              payload: {
                parts: [
                  {
                    partId: '1',
                    filename: 'invoice.pdf',
                    mimeType: 'application/pdf',
                    body: { attachmentId: 'ATT_123' },
                  },
                ],
              },
            }),
          };
        }
        if (u.pathname === '/gmail/v1/users/me/messages/1907a1b2c3d4e5f6/attachments/ATT_123') {
          return {
            outcome: 'ok',
            status: 200,
            headers: {},
            bodyText: JSON.stringify({ data: b64 }),
          };
        }
        return { outcome: 'item_bad', status: 404, message: 'not found' };
      },
    });
    const res = await gmailConnector.fetchOriginal!(handle.ctx, {
      external_id: 'v1NonHexParentId22Char:1',
      parent_external_id: null,
      part: 'email',
      media_kind: 'document',
      title: 'invoice.pdf',
      metadata_json: null,
      canonical_url: 'https://mail.google.com/mail/u/0/#all/1907a1b2c3d4e5f6',
    });
    expect(res).not.toBeNull();
    expect(res!.mime_type).toBe('application/pdf');
    expect(res!.filename).toBe('invoice.pdf');
    expect(Array.from(res!.bytes)).toEqual(Array.from(pdfBytes));
  });

  test('defaults SPAM and TRASH labels to skip and respects owner label sync_mode overrides during history sync', async () => {
    const fetchedAttachments: string[] = [];
    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      initialCursor: { historyId: '900' },
      httpHandler: (req) => {
        const u = new URL(req.url);
        if (u.pathname === '/gmail/v1/users/me/profile') {
          return okJson({ emailAddress: 'owner@example.com', historyId: '950' });
        }
        if (u.pathname === '/gmail/v1/users/me/labels') {
          return okJson({
            labels: [
              { id: 'INBOX', name: 'INBOX', type: 'system' },
              { id: 'SPAM', name: 'SPAM', type: 'system' },
              { id: 'TRASH', name: 'TRASH', type: 'system' },
              { id: 'CATEGORY_PROMOTIONS', name: 'CATEGORY_PROMOTIONS', type: 'system' },
            ],
          });
        }
        if (u.pathname === '/gmail/v1/users/me/history') {
          return okJson({
            historyId: '950',
            history: [
              {
                messagesAdded: [
                  { message: { id: 'm-spam' } },
                  { message: { id: 'm-promo' } },
                  { message: { id: 'm-good' } },
                ],
              },
            ],
          });
        }
        if (u.pathname === '/gmail/v1/users/me/messages/m-spam') {
          return okJson({
            id: 'm-spam',
            threadId: 't-spam',
            labelIds: ['SPAM'],
            internalDate: '1767225600000',
            payload: {
              headers: [
                { name: 'From', value: 'spammer@bad.example' },
                { name: 'Subject', value: 'Spam offer' },
              ],
              parts: [
                {
                  partId: '1',
                  filename: 'spam.txt',
                  mimeType: 'text/plain',
                  body: { attachmentId: 'ATT_SPAM', size: 10 },
                },
              ],
            },
          });
        }
        if (u.pathname === '/gmail/v1/users/me/messages/m-promo') {
          return okJson({
            id: 'm-promo',
            threadId: 't-promo',
            labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
            internalDate: '1767225600000',
            payload: {
              headers: [
                { name: 'From', value: 'deals@shop.example' },
                { name: 'Subject', value: 'Big sale' },
              ],
              parts: [
                {
                  partId: '1',
                  filename: 'promo.txt',
                  mimeType: 'text/plain',
                  body: { attachmentId: 'ATT_PROMO', size: 10 },
                },
              ],
            },
          });
        }
        if (u.pathname === '/gmail/v1/users/me/messages/m-good') {
          return okJson({
            id: 'm-good',
            threadId: 't-good',
            labelIds: ['INBOX'],
            internalDate: '1767225600000',
            snippet: 'Real human email',
            payload: {
              headers: [
                { name: 'From', value: 'friend@example.com' },
                { name: 'Subject', value: 'Dinner tonight' },
              ],
            },
          });
        }
        if (u.pathname.includes('/attachments/')) {
          fetchedAttachments.push(u.pathname);
          return okJson({ data: 'aGVsbG8=' });
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected' };
      },
    });
    const ctxWithModes = {
      ...handle.ctx,
      async getFolderSyncMode(labelId: string) {
        if (labelId === 'CATEGORY_PROMOTIONS') return 'skip' as const;
        return null;
      },
    };
    const res = await gmailConnector.sync(ctxWithModes);
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(1);
    expect(res.items_skipped).toBe(2);
    expect(fetchedAttachments).toEqual([]);
    const labels = handle.emittedBatches.flatMap((b) => b.folders ?? []);
    expect(labels.find((l) => l.external_id === 'SPAM')?.default_sync_mode).toBe('skip');
    expect(labels.find((l) => l.external_id === 'TRASH')?.default_sync_mode).toBe('skip');
    expect(labels.find((l) => l.external_id === 'INBOX')?.default_sync_mode).toBeUndefined();
    const items = handle.emittedBatches.flatMap((b) => b.items);
    expect(items.map((i) => i.external_id)).toEqual(['m-good']);
  });

  test('decodes quoted-printable MIME parts cleanly (soft line breaks, =3D, UTF-8 multibyte)', async () => {
    const qpBody = 'Summary:=20don=E2=80=99t miss =\r\nhttps://example.com/?a=3D1&b=3D2';
    const b64 = Buffer.from(qpBody, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      auth: GMAIL_SOURCE_DESCRIPTOR.auth,
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      initialCursor: { historyId: '50' },
      httpHandler: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === '/gmail/v1/users/me/profile') {
          return okJson({ emailAddress: 'owner@example.com', historyId: '51' });
        }
        if (u.pathname === '/gmail/v1/users/me/labels') {
          return okJson({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] });
        }
        if (u.pathname === '/gmail/v1/users/me/history') {
          return okJson({
            historyId: '51',
            history: [{ id: '51', messagesAdded: [{ message: { id: 'm-qp' } }] }],
          });
        }
        if (u.pathname === '/gmail/v1/users/me/messages/m-qp') {
          return okJson({
            id: 'm-qp',
            threadId: 't-qp',
            labelIds: ['INBOX'],
            internalDate: '1767225600000',
            payload: {
              mimeType: 'multipart/alternative',
              headers: [
                { name: 'From', value: 'notes@otter.example' },
                { name: 'Subject', value: 'Meeting summary' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  headers: [{ name: 'Content-Transfer-Encoding', value: 'quoted-printable' }],
                  body: { data: b64 },
                },
              ],
            },
          });
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected' };
      },
    });
    const res = await gmailConnector.sync(handle.ctx);
    expect(res.outcome).toBe('ok');
    const [item] = handle.emittedBatches.flatMap((b) => b.items);
    expect(item?.body_text).toBe('Summary: don’t miss https://example.com/?a=1&b=2');
  });

  test('Wave 2: history sync streams deltas incrementally without advancing historyId on mid-sync 429', async () => {
    const conn = createGmailConnector({ pageSize: 1 });
    const handle = createScriptedConnectorContext('gmail', {
      partId: 'email',
      initialCursor: { historyId: '100' },
      http: GMAIL_SOURCE_DESCRIPTOR.http,
      httpHandler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/profile')) {
          return okJson({ emailAddress: 'owner@example.test', historyId: '200' });
        }
        if (url.pathname.endsWith('/labels')) {
          return okJson({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] });
        }
        if (url.pathname.endsWith('/history')) {
          return okJson({
            historyId: '200',
            history: [
              { messagesAdded: [{ message: { id: 'm-ok' } }] },
              { messagesAdded: [{ message: { id: 'm-429' } }] },
            ],
          });
        }
        if (url.pathname.endsWith('/messages/m-ok')) {
          return okJson({
            id: 'm-ok',
            threadId: 't-ok',
            labelIds: ['INBOX'],
            internalDate: '1767225600000',
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'alice@example.test' },
                { name: 'Subject', value: 'First delta' },
              ],
              body: { data: Buffer.from('saved before 429', 'utf8').toString('base64url') },
            },
          });
        }
        if (url.pathname.endsWith('/messages/m-429')) {
          return {
            outcome: 'rate_limited',
            status: 429,
            retryAfterMs: 5_000,
            message: 'slow down',
          };
        }
        return { outcome: 'item_bad', status: 404, message: 'unexpected' };
      },
    });
    const res = await conn.sync(handle.ctx);
    expect(res.outcome).toBe('rate_limited');
    expect(res.items_emitted).toBe(1);
    expect(handle.emittedBatches).toHaveLength(1);
    expect(handle.emittedBatches[0]?.items[0]?.external_id).toBe('m-ok');
    expect(handle.emittedBatches[0]?.cursor).toBeUndefined();
    expect(await handle.ctx.getCursor()).toEqual({ historyId: '100' });
  });
});
