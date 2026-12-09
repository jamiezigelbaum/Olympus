// Unit tests for @olympus/olympus Amendment 11 and Amendment 13 contracts, EngineApiError,
// api-types updates, and SurfaceClient approval-check conformance.
// Runs green under both `bun test` and `node --test`.

import type {
  ApprovalPromptRef,
  ReadInput,
  SurfaceApprovalCheck,
  SurfaceClient,
  SurfaceManageInput,
  SurfaceManageResult,
  TurnFacts,
} from '@olympus/memory-core';
import { runSurfaceClientConformance } from '@olympus/memory-core/conformance/surface-client';
import { describe, expect, test } from '../../../testkit.ts';
import {
  EngineApiError,
  type EnginePolicy,
  type Gate,
  type GateCaller,
  type GateEngineDeps,
  type GateModule,
  type IngestHandler,
  type ManageExecution,
  type ManageExecutor,
  type PolicyReader,
  type SecureSendMode,
  type StatusParts,
  type TapProof,
  type UnlockFacts,
} from '../src/contracts.ts';
import {
  ENGINE_V1_ROUTES,
  type ApprovalCheckRequest,
  type ApprovalCheckResponse,
  type ApprovalKind,
  type EngineReadResult,
  type SecureSendMode as WireSecureSendMode,
} from '../src/engine/api-types.ts';

describe('Amendment 11: olympus engine meeting places and api-types', () => {
  test('EngineApiError preserves code, message, optional detail, and cause', () => {
    const bare = new EngineApiError('bad_request', 'Missing op');
    expect(bare instanceof Error).toBe(true);
    expect(bare instanceof EngineApiError).toBe(true);
    expect(bare.name).toBe('EngineApiError');
    expect(bare.code).toBe('bad_request');
    expect(bare.message).toBe('Missing op');
    expect(bare.detail).toBeUndefined();

    const rootCause = new Error('root cause');
    const detailed = new EngineApiError(
      'fresh_touch_required',
      'Fresh touch needed',
      { op: 'set_policy' },
      { cause: rootCause },
    );
    expect(detailed.code).toBe('fresh_touch_required');
    expect(detailed.detail).toEqual({ op: 'set_policy' });
    expect(detailed.cause).toBe(rootCause);
  });

  test('ApprovalKind includes switch_to_send_it and api-types re-exports SecureSendMode', () => {
    const kind: ApprovalKind = 'switch_to_send_it';
    expect(kind).toBe('switch_to_send_it');

    type ModeSame = [SecureSendMode] extends [WireSecureSendMode]
      ? [WireSecureSendMode] extends [SecureSendMode]
        ? true
        : never
      : never;
    const modeSame: ModeSame = true;
    const mode: WireSecureSendMode = 'ask_me_first';
    expect(modeSame).toBe(true);
    expect(mode).toBe('ask_me_first');
  });

  test('all Amendment 11 contract types compose cleanly', () => {
    const unlock: UnlockFacts = { unlocked: false, fresh_touch: false };
    const caller: GateCaller = {
      token: {
        id: 'tok-1',
        surface: 'cli',
        label: 'local cli',
        is_secure_model_agent: false,
        may_vouch_owner_turn: true,
        approval_channels: ['dashboard_touch'],
        created_at: 1,
        revoked_at: null,
      },
      turn: null,
      unlock,
    };
    const policy: EnginePolicy = {
      version: 1,
      policy_prompt: '',
      secure_send_mode: 'send_it',
      owner_direct_send_target: null,
      spending_caps_microusd: {},
      approved_limit_raises: {},
      updated_at: 1,
    };
    const reader: PolicyReader = { get: () => policy };
    const tap: TapProof = 'none';
    const needsTap: ManageExecution = {
      status: 'needs_tap',
      kind: 'switch_to_send_it',
      summary: 'Switch secure send mode to Send it',
    };

    const typeChecks: {
      gate?: Gate;
      gateEngineDeps?: GateEngineDeps;
      gateModule?: GateModule;
      manageExecutor?: ManageExecutor;
      ingestHandler?: IngestHandler;
      statusParts?: StatusParts;
    } = {};

    expect(caller.turn).toBeNull();
    expect(reader.get().version).toBe(1);
    expect(tap).toBe('none');
    expect(needsTap.status).toBe('needs_tap');
    expect(Object.keys(typeChecks)).toHaveLength(0);
  });

  test('Amendment 13: approvalCheck route, request/response types, TapProof check, ManageExecution no_tap_needed, and SurfaceClient TReadRes', () => {
    expect(ENGINE_V1_ROUTES.approvalCheck).toBe('/v1/approvals/check');

    const turn: TurnFacts = {
      session_id: 'sess-1',
      session_kind: 'owner_dm',
      sender_is_owner: true,
      supports_direct_send: true,
      approval_channel: 'openclaw_card',
    };
    const readCheck: ApprovalCheckRequest = {
      verb: 'read',
      input: { item_ids: ['item-1'] },
      turn,
    };
    const answerCheck: ApprovalCheckRequest = {
      verb: 'answer',
      input: { question: 'Summary?' },
      turn,
    };
    const manageCheck: ApprovalCheckRequest = {
      verb: 'manage',
      operation: { action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' },
      turn,
    };
    const response: ApprovalCheckResponse = {
      approval_required: {
        approval_id: 'apr-1',
        approval_url: 'http://127.0.0.1:4173/approvals/apr-1',
        expires_at: 2_000_000,
        summary: 'Read Secure item',
      },
    };
    const tapCheck: TapProof = 'check';
    const noTapNeeded: ManageExecution = { status: 'no_tap_needed' };
    const gateCheckRef: Gate['checkApproval'] | undefined = undefined;
    const surfaceCheck: SurfaceApprovalCheck = { verb: 'read', input: { item_ids: ['item-1'] } };
    const hostClientRef:
      | SurfaceClient<SurfaceManageInput, SurfaceManageResult, EngineReadResult>
      | undefined = undefined;

    expect(readCheck.verb).toBe('read');
    expect(answerCheck.verb).toBe('answer');
    expect(manageCheck.verb).toBe('manage');
    expect(response.approval_required?.approval_id).toBe('apr-1');
    expect(tapCheck).toBe('check');
    expect(noTapNeeded.status).toBe('no_tap_needed');
    expect(gateCheckRef).toBeUndefined();
    expect(surfaceCheck.verb).toBe('read');
    expect(hostClientRef).toBeUndefined();
  });
});

// Synthetic fake engine client exercising Amendment 13 SurfaceClient conformance
// (hash-and-caller-bound approvals, one-shot consumption, distinct session and input hashes).
function createSyntheticApprovalSurfaceClient(): SurfaceClient<
  SurfaceManageInput,
  SurfaceManageResult,
  EngineReadResult
> {
  const tokenId = 'tok-synthetic-openclaw';
  const heldItemIds = new Set(['item-secure-1', 'item-secure-2']);
  let nextApprovalNum = 0;

  interface FakeApproval {
    readonly id: string;
    readonly key: string;
    status: 'pending' | 'approved' | 'denied';
    consumed: boolean;
    readonly prompt: ApprovalPromptRef;
  }

  const approvalsById = new Map<string, FakeApproval>();

  function requestHash(verb: string, input: unknown): string {
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const stripped: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        if (key === 'call_id') continue;
        stripped[key] = (input as Record<string, unknown>)[key];
      }
      return `${verb}:${JSON.stringify(stripped)}`;
    }
    return `${verb}:${JSON.stringify(input)}`;
  }

  function bindingKey(verb: string, input: unknown, turn: TurnFacts): string {
    return `${tokenId}|${turn.session_id}|${requestHash(verb, input)}`;
  }

  function isHeldRead(input: ReadInput): boolean {
    return (input.item_ids ?? []).some((id) => heldItemIds.has(id));
  }

  function decideHeldRead(
    input: ReadInput,
    turn: TurnFacts,
    consume: boolean,
  ): ApprovalPromptRef | null {
    if (!turn.sender_is_owner) return null;
    if (!isHeldRead(input)) return null;
    const key = bindingKey('read', input, turn);
    for (const rec of approvalsById.values()) {
      if (rec.key === key && rec.status === 'approved' && !rec.consumed) {
        if (consume) {
          rec.consumed = true;
          return null;
        }
        return null;
      }
    }
    for (const rec of approvalsById.values()) {
      if (rec.key === key && rec.status === 'pending') {
        return rec.prompt;
      }
    }
    nextApprovalNum += 1;
    const id = `apr-synth-${nextApprovalNum}`;
    const prompt: ApprovalPromptRef = {
      approval_id: id,
      approval_url: `http://127.0.0.1:4173/approvals/${id}`,
      expires_at: Date.UTC(2026, 11, 10),
      summary: 'Approve Secure read',
    };
    approvalsById.set(id, { id, key, status: 'pending', consumed: false, prompt });
    return prompt;
  }

  return {
    surfaceKind: 'openclaw',
    async health() {
      return { reachable: true, status: 'ok', engine_version: '2.0.0-alpha.0' };
    },
    async list(input, turn) {
      return {
        status: 'done',
        kind: input.kind ?? 'items',
        items: turn.sender_is_owner ? [] : [],
        total_matching: 0,
        next_cursor: null,
      };
    },
    async read(input, turn) {
      if (!turn.sender_is_owner) {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }
      const held = decideHeldRead(input, turn, true);
      if (held) {
        return {
          status: 'done',
          items: [],
          omitted_secure_count: 1,
          approval_required: held,
        };
      }
      return { status: 'done', items: [], omitted_secure_count: 0 };
    },
    async search(_input, _turn) {
      return {
        status: 'done',
        hits: [],
        total_matching: 0,
        facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
        pool_capped: false,
      };
    },
    async answer(_input, _turn) {
      return {
        status: 'done',
        answer: '',
        citations: [],
        coverage: {
          searched_sources: [],
          items_considered: 0,
          pending_extract_count: 0,
          pending_judge_count: 0,
          parked_failure_count: 0,
          unreadable_count: 0,
          partial_extract_count: 0,
          names_only_count: 0,
          stale_accounts: [],
        },
        model_used: 'synthetic',
        secure: false,
      };
    },
    async manage(operation) {
      return { status: 'done', action: operation.action, summary: 'ok' };
    },
    async checkApproval(check, turn) {
      if (check.verb === 'read') {
        return decideHeldRead(check.input, turn, false);
      }
      return null;
    },
    async decideApproval(input) {
      const rec = approvalsById.get(input.approval_id);
      if (!rec) {
        throw new EngineApiError('not_found', 'Approval not found');
      }
      rec.status = input.decision === 'approve' ? 'approved' : 'denied';
      return { approval_id: rec.id, status: rec.status };
    },
  };
}

runSurfaceClientConformance(
  () => createSyntheticApprovalSurfaceClient(),
  'SyntheticSurfaceClient (A13)',
  {
    approvalCheck: {
      heldRead: { item_ids: ['item-secure-1'] },
      otherHeldRead: { item_ids: ['item-secure-2'] },
      decisionChannel: 'openclaw',
    },
  },
);
