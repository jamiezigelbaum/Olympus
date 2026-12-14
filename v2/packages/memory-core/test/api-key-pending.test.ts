// Verifies pending api_key sign-in attaches the configured Authorization header.

import { describe, expect, test } from '../../../testkit.ts';
import { createConnectorContext } from '../src/connectors/context.ts';
import type { CredentialRecord, CredentialStore, SourceDescriptor, Store } from '../src/index.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';

const TEST_API_KEY_DESCRIPTOR: SourceDescriptor = Object.freeze<SourceDescriptor>({
  sourceId: 'sample-api-key',
  displayName: 'Sample API Key',
  logoSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>',
  auth: {
    kind: 'api_key',
    label: 'Sample Access Token',
    placement: { in: 'header', name: 'Authorization', prefix: 'Token ' },
    help_url: 'https://example.test/token',
  },
  http: { signed: ['https://example.test'] },
  capabilities: {
    folders: false,
    conversations: false,
    labels: false,
    senders: false,
    media: false,
    children: false,
  },
  ruleGroupings: ['source', 'account', 'item'],
  parts: [
    {
      partId: 'items',
      displayName: 'Items',
      recordKind: 'bookmark',
      freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
      costModel: { kind: 'free' },
    },
  ],
});

describe('pending api_key connector context', () => {
  test('attaches api_key Authorization header during pending identify check', async () => {
    const creds = new Map<string, CredentialRecord>([
      [
        'acct_pending_1.api_key',
        { key: 'acct_pending_1.api_key', secret: 'secret-tok-123', updated_at: 0 },
      ],
    ]);
    const credentialStore = {
      get: async (k: string) => creds.get(k) ?? null,
      set: async (k: string, secret: string) =>
        void creds.set(k, { key: k, secret, updated_at: 0 }),
      delete: async (k: string) => void creds.delete(k),
      listKeys: async () => [...creds.keys()],
      withRefreshLock: async <T>(_id: string, fn: () => Promise<T>) => fn(),
    } as unknown as CredentialStore;

    const seen: { auth: string | null } = { auth: null };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.auth = h.get('authorization');
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    try {
      const ctx = createConnectorContext({
        store: {} as Store,
        account: {
          id: 'acct_pending_1',
          source: TEST_API_KEY_DESCRIPTOR.sourceId,
          part: 'items',
          external_account_id: '',
          display_name: '',
          status: 'paused',
          cursor_json: '{}',
          config_json: '{}',
          last_success_at: null,
          last_attempt_at: null,
          next_attempt_at: null,
          consecutive_failures: 0,
          last_error: null,
          created_at: 0,
          updated_at: 0,
        },
        descriptor: TEST_API_KEY_DESCRIPTOR,
        part: TEST_API_KEY_DESCRIPTOR.parts[0],
        pending: true,
        credentialStore,
        limits: DEFAULT_LIMITS,
        signal: new AbortController().signal,
      });

      const res = await ctx.http({ method: 'GET', url: 'https://example.test/api/v2/auth/' });
      expect(res.outcome).toBe('ok');
      if (res.outcome === 'ok') expect(res.status).toBe(204);
      expect(seen.auth).toBe('Token secret-tok-123');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
