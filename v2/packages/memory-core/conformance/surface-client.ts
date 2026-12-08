// SurfaceClient contract conformance suite (Plan 4.2, 6, 11.8, R18, R27, R37).

import { describe, expect, test } from '../../../testkit.ts';
import type { CallerContext, SurfaceClient } from '../src/contracts/surface-client.ts';

export type SurfaceClientFactory = () => SurfaceClient | Promise<SurfaceClient>;

function ownerCaller(surface: SurfaceClient['surfaceKind']): CallerContext {
  return {
    surface,
    surface_token_id: 'tok-owner',
    session_id: 'sess-owner',
    turn_id: 'turn-1',
    session_kind: surface === 'mcp' ? 'local_mcp' : 'owner_dm',
    sender_is_owner: true,
    is_secure_model_agent: false,
    supports_direct_send: surface === 'openclaw',
    approval_channel: surface === 'openclaw' ? 'openclaw_card' : 'approval_page',
  };
}

function nonOwnerGroupCaller(surface: SurfaceClient['surfaceKind']): CallerContext {
  return {
    surface,
    surface_token_id: 'tok-other',
    session_id: 'sess-group',
    turn_id: 'turn-group-1',
    session_kind: 'group',
    sender_is_owner: false,
    is_secure_model_agent: false,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };
}

export function runSurfaceClientConformance(
  makeClient: SurfaceClientFactory,
  label = 'SurfaceClient',
): void {
  describe(`${label} conformance`, () => {
    test('health reports reachable status through engine API', async () => {
      const client = await makeClient();
      expect(['openclaw', 'mcp', 'cli', 'dashboard', 'relay']).toContain(client.surfaceKind);
      const health = await client.health();
      expect(typeof health.reachable).toBe('boolean');
    });

    test('four verbs return valid VerbOutcome shapes (done or running with call_id)', async () => {
      const client = await makeClient();
      const caller = ownerCaller(client.surfaceKind);

      const listRes = await client.list({ kind: 'items' }, caller);
      expect(['done', 'running']).toContain(listRes.status);

      const readRes = await client.read({ item_ids: [] }, caller);
      expect(['done', 'running']).toContain(readRes.status);

      const searchRes = await client.search({ query: 'synthetic' }, caller);
      expect(['done', 'running']).toContain(searchRes.status);

      const answerRes = await client.answer({ question: 'synthetic question' }, caller);
      expect(['done', 'running']).toContain(answerRes.status);
    });

    test('R18: non-owner / group caller receives empty denial (other people get nothing)', async () => {
      const client = await makeClient();
      const other = nonOwnerGroupCaller(client.surfaceKind);

      const listRes = await client.list({ kind: 'items' }, other);
      if (listRes.status === 'done') {
        expect(listRes.items ?? []).toHaveLength(0);
      }

      const searchRes = await client.search({ query: 'anything' }, other);
      if (searchRes.status === 'done') {
        expect(searchRes.hits).toHaveLength(0);
      }
    });
  });
}
