// Unit tests for @olympus/olympus Amendment 11 contracts, EngineApiError, and api-types updates.
// Runs green under both `bun test` and `node --test`.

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
import type {
  ApprovalKind,
  SecureSendMode as WireSecureSendMode,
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
});
