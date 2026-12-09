// SurfaceClient contract conformance suite (Plan 4.2, 6, 11.8, R18, R27, R37, freeze review C, A13).

import { describe, expect, test } from '../../../testkit.ts';
import type {
  ApprovalDecisionChannel,
  SurfaceClient,
  SurfaceManageInput,
  SurfaceManageResult,
  TurnFacts,
} from '../src/contracts/surface-client.ts';
import { DEFAULT_LIMITS, type Limits } from '../src/limits.ts';
import type { ReadInput, ReadResult, VerbOutcome } from '../src/types.ts';

export interface SurfaceClientFactoryOptions {
  readonly limits: Limits;
}

export type SurfaceClientFactory<
  TManageOp = SurfaceManageInput,
  TManageRes = SurfaceManageResult,
  TReadRes extends ReadResult = ReadResult,
> = (
  options: SurfaceClientFactoryOptions,
) =>
  | SurfaceClient<TManageOp, TManageRes, TReadRes>
  | Promise<SurfaceClient<TManageOp, TManageRes, TReadRes>>;

export interface SurfaceApprovalCheckFixture {
  /** Read input that the engine or fake holds for the owner's tap until approved. */
  readonly heldRead: ReadInput;
  /** A second held read with changed input (different request hash, therefore its own approval). */
  readonly otherHeldRead: ReadInput;
  /** Decision channel accepted by the client's token for `decideApproval`. */
  readonly decisionChannel?: ApprovalDecisionChannel;
}

export interface SurfaceClientConformanceOptions {
  readonly approvalCheck?: SurfaceApprovalCheckFixture;
}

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

function defaultDecisionChannel(surface: SurfaceClient['surfaceKind']): ApprovalDecisionChannel {
  if (surface === 'openclaw') return 'openclaw';
  if (surface === 'mcp') return 'mcp_elicitation';
  return 'dashboard_touch';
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

export function runSurfaceClientConformance<TReadRes extends ReadResult = ReadResult>(
  makeClient: SurfaceClientFactory<SurfaceManageInput, SurfaceManageResult, TReadRes>,
  label = 'SurfaceClient',
  options?: SurfaceClientConformanceOptions,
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

      if (typeof client.checkApproval === 'function') {
        const prompt = await client.checkApproval({ verb: 'read', input: { item_ids: [] } }, other);
        expect(prompt).toBeNull();
      }
    });

    if (options?.approvalCheck) {
      const fixture = options.approvalCheck;
      test(
        'A13: checkApproval reports held reads before any call, consumes each approval once,' +
          ' and separates approvals by session and request hash',
        async () => {
          const client = await makeClient(makeOptions());
          expect(typeof client.checkApproval).toBe('function');
          const checkApproval = client.checkApproval!;
          const turnA = ownerTurn(client.surfaceKind);
          const turnB: TurnFacts = {
            ...turnA,
            session_id: 'sess-owner-other',
            turn_id: 'turn-other-1',
          };
          const other = nonOwnerGroupTurn();
          const channel = fixture.decisionChannel ?? defaultDecisionChannel(client.surfaceKind);

          // Non-owner never receives an approval prompt from checkApproval.
          expect(await checkApproval({ verb: 'read', input: fixture.heldRead }, other)).toBeNull();

          // A held read is reported by checkApproval before any read call.
          const promptA1 = await checkApproval({ verb: 'read', input: fixture.heldRead }, turnA);
          expect(promptA1).not.toBeNull();
          expect(typeof promptA1?.approval_id).toBe('string');
          expect((promptA1?.approval_id ?? '').length).toBeGreaterThan(0);
          expect(typeof promptA1?.approval_url).toBe('string');
          expect(typeof promptA1?.summary).toBe('string');
          expect(typeof promptA1?.expires_at).toBe('number');

          // Same hash (ignoring call_id) and same caller returns the same pending approval.
          const promptA1Same = await checkApproval(
            { verb: 'read', input: { ...fixture.heldRead, call_id: 'call-ignored-for-hash' } },
            turnA,
          );
          expect(promptA1Same?.approval_id).toBe(promptA1?.approval_id);

          // Identical call from another session is held on its own distinct approval.
          const promptB = await checkApproval({ verb: 'read', input: fixture.heldRead }, turnB);
          expect(promptB).not.toBeNull();
          expect(promptB?.approval_id).not.toBe(promptA1?.approval_id);

          // Changed input hashes differently and gets its own distinct approval.
          const promptOther = await checkApproval(
            { verb: 'read', input: fixture.otherHeldRead },
            turnA,
          );
          expect(promptOther).not.toBeNull();
          expect(promptOther?.approval_id).not.toBe(promptA1?.approval_id);
          expect(promptOther?.approval_id).not.toBe(promptB?.approval_id);

          // Approve session A's held read by id.
          const decided = await client.decideApproval({
            approval_id: promptA1!.approval_id,
            decision: 'approve',
            channel,
          });
          expect(decided.approval_id).toBe(promptA1!.approval_id);
          expect(decided.status).toBe('approved');

          // Session B and changed input remain held on their own approvals.
          const stillHeldB = await checkApproval({ verb: 'read', input: fixture.heldRead }, turnB);
          expect(stillHeldB?.approval_id).toBe(promptB?.approval_id);
          const stillHeldOther = await checkApproval(
            { verb: 'read', input: fixture.otherHeldRead },
            turnA,
          );
          expect(stillHeldOther?.approval_id).toBe(promptOther?.approval_id);

          // After approval, session A's read flows once.
          const firstRead = await awaitDone((call_id) =>
            client.read({ ...fixture.heldRead, call_id }, turnA),
          );
          expect(firstRead.approval_required).toBeUndefined();

          // An identical second call from session A is held again on a fresh approval.
          const secondRead = await awaitDone((call_id) =>
            client.read({ ...fixture.heldRead, call_id }, turnA),
          );
          expect(secondRead.approval_required).toBeDefined();
          expect(secondRead.approval_required?.approval_id).not.toBe(promptA1?.approval_id);

          const promptA2 = await checkApproval({ verb: 'read', input: fixture.heldRead }, turnA);
          expect(promptA2?.approval_id).toBe(secondRead.approval_required?.approval_id);

          // Session B's read is still held on its own approval.
          const readB = await awaitDone((call_id) =>
            client.read({ ...fixture.heldRead, call_id }, turnB),
          );
          expect(readB.approval_required?.approval_id).toBe(promptB?.approval_id);
        },
      );
    }
  });
}
