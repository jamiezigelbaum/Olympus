// SurfaceClient contract conformance suite (Plan 4.2, 6, 11.8, R18, R27, R37, freeze review C).

import { describe, expect, test } from '../../../testkit.ts';
import type { SurfaceClient, TurnFacts } from '../src/contracts/surface-client.ts';
import { DEFAULT_LIMITS, type Limits } from '../src/limits.ts';
import type { VerbOutcome } from '../src/types.ts';

export interface SurfaceClientFactoryOptions {
  readonly limits: Limits;
}

export type SurfaceClientFactory = (
  options: SurfaceClientFactoryOptions,
) => SurfaceClient | Promise<SurfaceClient>;

function ownerTurn(surface: SurfaceClient['surfaceKind']): TurnFacts {
  return {
    session_id: 'sess-owner',
    turn_id: 'turn-1',
    session_kind: surface === 'mcp' ? 'local_mcp' : 'owner_dm',
    sender_is_owner: true,
    supports_direct_send: surface === 'openclaw',
    approval_channel: surface === 'openclaw' ? 'openclaw_card' : 'approval_page',
  };
}

function nonOwnerGroupTurn(): TurnFacts {
  return {
    session_id: 'sess-group',
    turn_id: 'turn-group-1',
    session_kind: 'group',
    sender_is_owner: false,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };
}

const MAX_POLL_STEPS = 5;

async function awaitDone<T>(
  invoke: (callId?: string) => Promise<VerbOutcome<T>>,
): Promise<{ readonly status: 'done' } & T> {
  let callId: string | undefined;
  for (let step = 0; step < MAX_POLL_STEPS; step += 1) {
    const res = await invoke(callId);
    if (res.status === 'done') {
      return res;
    }
    expect(res.status).toBe('running');
    expect(typeof res.call_id).toBe('string');
    expect(res.call_id.length).toBeGreaterThan(0);
    callId = res.call_id;
  }
  throw new Error(`Verb did not reach status: 'done' within ${MAX_POLL_STEPS} polls`);
}

export function runSurfaceClientConformance(
  makeClient: SurfaceClientFactory,
  label = 'SurfaceClient',
): void {
  const makeOptions = (): SurfaceClientFactoryOptions => ({
    limits: Object.freeze({ ...DEFAULT_LIMITS }),
  });

  describe(`${label} conformance`, () => {
    test('health reports reachable status through engine API', async () => {
      const client = await makeClient(makeOptions());
      expect(['openclaw', 'mcp', 'cli', 'dashboard', 'relay']).toContain(client.surfaceKind);
      const health = await client.health();
      expect(typeof health.reachable).toBe('boolean');
    });

    test('four verbs and manage take TurnFacts only and complete to status: done', async () => {
      const client = await makeClient(makeOptions());
      const turn = ownerTurn(client.surfaceKind);
      expect('surface' in turn).toBe(false);
      expect('surface_token_id' in turn).toBe(false);
      expect('is_secure_model_agent' in turn).toBe(false);

      const listRes = await awaitDone((call_id) => client.list({ kind: 'items', call_id }, turn));
      expect(listRes.status).toBe('done');

      const readRes = await awaitDone((call_id) => client.read({ item_ids: [], call_id }, turn));
      expect(readRes.status).toBe('done');

      const searchRes = await awaitDone((call_id) =>
        client.search({ query: 'synthetic', call_id }, turn),
      );
      expect(searchRes.status).toBe('done');

      const answerRes = await awaitDone((call_id) =>
        client.answer({ question: 'synthetic question', call_id }, turn),
      );
      expect(answerRes.status).toBe('done');

      const manageRes = await awaitDone((call_id) =>
        client.manage({ action: 'status' }, turn, call_id),
      );
      expect(manageRes.status).toBe('done');
    });

    test('R18: non-owner / group caller completes with empty denial (other people get nothing)', async () => {
      const client = await makeClient(makeOptions());
      const other = nonOwnerGroupTurn();

      const listRes = await awaitDone((call_id) => client.list({ kind: 'items', call_id }, other));
      expect(listRes.items ?? []).toHaveLength(0);

      const searchRes = await awaitDone((call_id) =>
        client.search({ query: 'anything', call_id }, other),
      );
      expect(searchRes.hits).toHaveLength(0);
    });
  });
}
