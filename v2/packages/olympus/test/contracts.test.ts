// Unit tests for @olympus/olympus Amendment 11 and Amendment 13 contracts, EngineApiError,
// api-types updates, and SurfaceClient approval-check conformance.
// Runs green under both `bun test` and `node --test`.

import { readFileSync } from 'node:fs';
import type {
  ApprovalPromptRef,
  DeleteOwnerRuleChange as CoreDeleteOwnerRuleChange,
  DisambiguationCandidate,
  IngestEnvelope as CoreIngestEnvelope,
  IngestHandler as CoreIngestHandler,
  IngestItemError as CoreIngestItemError,
  IngestResponse as CoreIngestResponse,
  NormalizedBatch,
  OwnerRuleChange as CoreOwnerRuleChange,
  ReadInput,
  SetOwnerRuleChange as CoreSetOwnerRuleChange,
  SurfaceApprovalCheck,
  SurfaceClient,
  SurfaceManageInput,
  SurfaceManageResult,
  TurnFacts,
  UndoOwnerRuleChange as CoreUndoOwnerRuleChange,
} from '@olympus/memory-core';
import { runSurfaceClientConformance } from '@olympus/memory-core/conformance/surface-client';
import ts from 'typescript';
import { describe, expect, test } from '../../../testkit.ts';
import {
  runGateManageNameConformance,
  type GateManageNameFactory,
} from '../conformance/gate-manage-names.ts';
import {
  EngineApiError,
  type DeleteOwnerRuleChange as ContractsDeleteOwnerRuleChange,
  type EnginePolicy,
  type Gate,
  type GateCaller,
  type GateEngineDeps,
  type GateModule,
  type IngestEnvelope as ContractsIngestEnvelope,
  type IngestHandler,
  type IngestItemError as ContractsIngestItemError,
  type IngestResponse as ContractsIngestResponse,
  type ManageExecution,
  type ManageExecutor,
  type OwnerRuleChange as ContractsOwnerRuleChange,
  type PolicyReader,
  type SecureSendMode,
  type SetOwnerRuleChange as ContractsSetOwnerRuleChange,
  type SignInCallbackInput,
  type SignInCallbackOutcome,
  type SignInDoor,
  type StatusParts,
  type TapProof,
  type UndoOwnerRuleChange as ContractsUndoOwnerRuleChange,
  type UnlockFacts,
} from '../src/contracts.ts';
import {
  ENGINE_V1_ROUTES,
  type ApprovalCheckRequest,
  type ApprovalCheckResponse,
  type ApprovalKind,
  type EngineReadResult,
  type IngestEnvelope as WireIngestEnvelope,
  type IngestHandler as WireIngestHandler,
  type IngestItemError as WireIngestItemError,
  type IngestRequest,
  type IngestResponse as WireIngestResponse,
  type ManageOperation,
  type ManagePeopleOp,
  type ManagePrivacyOp,
  type ManageResult,
  type ManageSetupOp,
  type SecureSendMode as WireSecureSendMode,
  type SignInSecretRequest,
  type SignInSecretResponse,
  type SignInStep,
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

  test('Amendment 15: management target name fields and candidates on setup, privacy, and people results', () => {
    const setupOp: ManageSetupOp = {
      action: 'setup',
      op: 'set_folder_sync_mode',
      folder: 'Cold Archive',
      sync_mode: 'names_only',
    };
    const privacyOp: ManagePrivacyOp = {
      action: 'privacy',
      op: 'set_rule',
      item: 'Passport Scan',
      target_kind: 'folder',
      target: 'Taxes',
    };
    const peopleOp: ManagePeopleOp = {
      action: 'people',
      op: 'tag_about',
      person: 'José',
      other_person: 'Maya',
      target_kind: 'folder',
      target: 'Family',
    };
    const cand: DisambiguationCandidate = { kind: 'folder', id: 'fld-1', title: 'Cold Archive' };
    const setupRes: ManageResult = { action: 'setup', summary: 'Choose one', candidates: [cand] };
    const privacyRes: ManageResult = {
      action: 'privacy',
      summary: 'Choose one',
      candidates: [cand],
    };
    const peopleRes: ManageResult = { action: 'people', summary: 'Choose one', candidates: [cand] };

    expect(setupOp.folder).toBe('Cold Archive');
    expect(privacyOp.item).toBe('Passport Scan');
    expect(privacyOp.target).toBe('Taxes');
    expect(peopleOp.person).toBe('José');
    expect(peopleOp.other_person).toBe('Maya');
    expect(peopleOp.target).toBe('Family');
    expect(setupRes.candidates).toHaveLength(1);
    expect(privacyRes.candidates).toHaveLength(1);
    expect(peopleRes.candidates).toHaveLength(1);
  });

  test('Amendment 21 (1/2): ingest shapes live in memory-core, re-exported identically, and api-types declares only IngestRequest', () => {
    type ExactSame<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;

    const sameHandlerContracts: ExactSame<CoreIngestHandler, IngestHandler> = true;
    const sameHandlerWire: ExactSame<CoreIngestHandler, WireIngestHandler> = true;
    const sameEnvelopeContracts: ExactSame<CoreIngestEnvelope, ContractsIngestEnvelope> = true;
    const sameEnvelopeWire: ExactSame<CoreIngestEnvelope, WireIngestEnvelope> = true;
    const sameItemErrorContracts: ExactSame<CoreIngestItemError, ContractsIngestItemError> = true;
    const sameItemErrorWire: ExactSame<CoreIngestItemError, WireIngestItemError> = true;
    const sameResponseContracts: ExactSame<CoreIngestResponse, ContractsIngestResponse> = true;
    const sameResponseWire: ExactSame<CoreIngestResponse, WireIngestResponse> = true;

    type IngestRequestExtendsEnvelope = IngestRequest extends CoreIngestEnvelope ? true : never;
    type IngestRequestKeys = ExactSame<
      keyof IngestRequest,
      'account_id' | 'source' | 'part' | 'batch'
    >;
    type IngestRequestBatchField = ExactSame<IngestRequest['batch'], NormalizedBatch>;
    const reqExtendsEnvelope: IngestRequestExtendsEnvelope = true;
    const reqKeysOk: IngestRequestKeys = true;
    const reqBatchOk: IngestRequestBatchField = true;

    expect(
      [
        sameHandlerContracts,
        sameHandlerWire,
        sameEnvelopeContracts,
        sameEnvelopeWire,
        sameItemErrorContracts,
        sameItemErrorWire,
        sameResponseContracts,
        sameResponseWire,
        reqExtendsEnvelope,
        reqKeysOk,
        reqBatchOk,
      ].every(Boolean),
    ).toBe(true);

    const collectDeclaredIngestTypes = (relPath: string): readonly string[] => {
      const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
      const declared: string[] = [];
      for (const stmt of sf.statements) {
        if (
          (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) &&
          stmt.name.text.startsWith('Ingest')
        ) {
          declared.push(stmt.name.text);
        }
      }
      return declared;
    };

    expect(collectDeclaredIngestTypes('../src/engine/api-types.ts')).toEqual(['IngestRequest']);
    expect(collectDeclaredIngestTypes('../src/contracts.ts')).toEqual([]);
  });

  test('Amendment 24 (part C): OwnerRuleChange shapes live in memory-core, re-exported identically by olympus/src/contracts.ts without declaring them', () => {
    type ExactSame<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : never;

    const sameSet: ExactSame<CoreSetOwnerRuleChange, ContractsSetOwnerRuleChange> = true;
    const sameDelete: ExactSame<CoreDeleteOwnerRuleChange, ContractsDeleteOwnerRuleChange> = true;
    const sameUndo: ExactSame<CoreUndoOwnerRuleChange, ContractsUndoOwnerRuleChange> = true;
    const sameUnion: ExactSame<CoreOwnerRuleChange, ContractsOwnerRuleChange> = true;
    expect([sameSet, sameDelete, sameUndo, sameUnion].every(Boolean)).toBe(true);

    const movedNames = new Set([
      'SetOwnerRuleChange',
      'DeleteOwnerRuleChange',
      'UndoOwnerRuleChange',
      'OwnerRuleChange',
    ]);
    const source = readFileSync(new URL('../src/contracts.ts', import.meta.url), 'utf8');
    const sf = ts.createSourceFile('contracts.ts', source, ts.ScriptTarget.Latest, true);
    const declared: string[] = [];
    for (const stmt of sf.statements) {
      if (
        (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) &&
        movedNames.has(stmt.name.text)
      ) {
        declared.push(stmt.name.text);
      }
    }
    expect(declared).toEqual([]);
  });

  test('Amendment 44: sign-in routes, secret request/reply, setup sign_in steps, and SignInDoor', async () => {
    expect(ENGINE_V1_ROUTES.signInCallback).toBe('/v1/sign-in/callback');
    expect(ENGINE_V1_ROUTES.signInSecret).toBe('/v1/sign-in/secret');

    const withSecret: SignInSecretRequest = {
      kind: 'oauth_app',
      source: 'demo-source',
      client_id: 'client-1',
      client_secret: 'secret-1',
    };
    const withoutSecret: SignInSecretRequest = {
      kind: 'oauth_app',
      source: 'demo-source',
      client_id: 'client-2',
    };
    const secretReply: SignInSecretResponse = { ok: true };

    const steps: readonly SignInStep[] = [
      { kind: 'open_address', address: 'https://auth.example.test/authorize' },
      { kind: 'show_code', form: 'qr', code: 'QR-DATA' },
      { kind: 'show_code', form: 'code', code: '1234-5678' },
      { kind: 'owner_step', step: 'app_registration_at_terminal' },
      { kind: 'done' },
    ];
    const setupResults: readonly ManageResult[] = steps.map((sign_in) => ({
      action: 'setup',
      summary: 'Next sign-in step',
      sign_in,
    }));

    const stored: SignInSecretRequest[] = [];
    const door: SignInDoor = {
      async completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome> {
        if (input.error !== undefined || !input.code) {
          return 'refused';
        }
        return 'done';
      },
      async storeSecret(request: SignInSecretRequest): Promise<void> {
        stored.push(request);
      },
    };

    expect(await door.completeCallback({ state: 'st-1', code: 'cd-1' })).toBe('done');
    expect(await door.completeCallback({ state: 'st-1', error: 'access_denied' })).toBe('refused');
    await door.storeSecret(withSecret);
    await door.storeSecret(withoutSecret);
    expect(stored).toHaveLength(2);
    expect(secretReply.ok).toBe(true);
    expect(setupResults).toHaveLength(5);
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

// Synthetic reference Gate exercising Amendment 15 target-by-name conformance.
function normalizeForExactMatch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

function pickUniqueCandidate(
  query: string,
  candidates: readonly DisambiguationCandidate[],
): DisambiguationCandidate | null {
  const normQuery = normalizeForExactMatch(query);
  const exact = candidates.filter(
    (c) => !c.possibly_same && normalizeForExactMatch(c.title) === normQuery,
  );
  if (exact.length === 1) return exact[0]!;
  if (candidates.length === 1 && !candidates[0]!.possibly_same) {
    return candidates[0]!;
  }
  return null;
}

function createSyntheticManageNameCase(): ReturnType<GateManageNameFactory> {
  const executorCalls: ManageOperation[] = [];
  const candidatesByKind: readonly DisambiguationCandidate[] = [
    { kind: 'folder', id: 'fld-cold', title: 'Cold Archive' },
    { kind: 'folder', id: 'fld-tax-25', title: 'Taxes 2025' },
    { kind: 'folder', id: 'fld-tax-26', title: 'Taxes 2026' },
    { kind: 'person', id: 'p-jose', title: 'José' },
    { kind: 'person', id: 'p-jose-m', title: 'José Martinez' },
    { kind: 'person', id: 'p-maybe', title: 'Alex Rivera', possibly_same: true },
  ];

  const resolveNames = (
    query: string,
    kinds: readonly DisambiguationCandidate['kind'][],
  ): readonly DisambiguationCandidate[] => {
    const q = normalizeForExactMatch(query);
    return candidatesByKind.filter(
      (c) => kinds.includes(c.kind) && normalizeForExactMatch(c.title).includes(q),
    );
  };

  const ownerCaller: GateCaller = {
    token: {
      id: 'tok-owner',
      surface: 'openclaw',
      label: 'openclaw',
      is_secure_model_agent: false,
      may_vouch_owner_turn: true,
      approval_channels: ['openclaw'],
      created_at: 1,
      revoked_at: null,
    },
    turn: {
      session_id: 'sess-owner',
      session_kind: 'owner_dm',
      sender_is_owner: true,
      supports_direct_send: true,
      approval_channel: 'openclaw_card',
    },
    unlock: { unlocked: false, fresh_touch: false },
  };

  const notUsed = async (): Promise<never> => {
    throw new Error('not exercised in manage-name conformance');
  };

  const gate: Gate = {
    list: notUsed,
    read: notUsed,
    search: notUsed,
    answer: notUsed,
    checkApproval: notUsed,
    listApprovals: notUsed,
    getApproval: notUsed,
    decideApproval: notUsed,
    acknowledgeDelivery: notUsed,
    needsYou: notUsed,
    async manage(_caller, op) {
      const resolvedLabels: string[] = [];
      let nextOp: ManageOperation = op;

      if (op.action === 'setup') {
        if (op.folder_id !== undefined && op.folder !== undefined) {
          throw new EngineApiError('bad_request', 'Give folder_id or folder, never both');
        }
        if (op.folder !== undefined) {
          const matches = resolveNames(op.folder, ['folder']);
          const winner = pickUniqueCandidate(op.folder, matches);
          if (!winner) {
            return {
              status: 'done',
              action: 'setup',
              summary: `Could not uniquely resolve folder "${op.folder}"`,
              candidates: matches,
            };
          }
          resolvedLabels.push(winner.title);
          const { folder: _dropped, ...rest } = op;
          nextOp = { ...rest, folder_id: winner.id };
        }
      } else if (op.action === 'privacy') {
        if (op.item_id !== undefined && op.item !== undefined) {
          throw new EngineApiError('bad_request', 'Give item_id or item, never both');
        }
        if (op.target_id !== undefined && op.target !== undefined) {
          throw new EngineApiError('bad_request', 'Give target_id or target, never both');
        }
        if (op.target !== undefined) {
          const kind: DisambiguationCandidate['kind'] =
            op.target_kind === 'person'
              ? 'person'
              : op.target_kind === 'conversation'
                ? 'conversation'
                : op.target_kind === 'item'
                  ? 'item'
                  : 'folder';
          const matches = resolveNames(op.target, [kind]);
          const winner = pickUniqueCandidate(op.target, matches);
          if (!winner) {
            return {
              status: 'done',
              action: 'privacy',
              summary: `Multiple or no matches for "${op.target}"`,
              candidates: matches,
            };
          }
          resolvedLabels.push(winner.title);
          const { target: _dropped, ...rest } = op;
          nextOp = { ...rest, target_id: winner.id };
        }
      } else if (op.action === 'people') {
        if (op.person_id !== undefined && op.person !== undefined) {
          throw new EngineApiError('bad_request', 'Give person_id or person, never both');
        }
        if (op.other_person_id !== undefined && op.other_person !== undefined) {
          throw new EngineApiError(
            'bad_request',
            'Give other_person_id or other_person, never both',
          );
        }
        if (op.target_id !== undefined && op.target !== undefined) {
          throw new EngineApiError('bad_request', 'Give target_id or target, never both');
        }
        if (op.person !== undefined) {
          const matches = resolveNames(op.person, ['person']);
          const winner = pickUniqueCandidate(op.person, matches);
          if (!winner) {
            return {
              status: 'done',
              action: 'people',
              summary: `Multiple or no matches for "${op.person}"`,
              candidates: matches,
            };
          }
          resolvedLabels.push(winner.title);
          const { person: _dropped, ...rest } = op;
          nextOp = { ...rest, person_id: winner.id };
        }
      }

      executorCalls.push(nextOp);
      const suffix = resolvedLabels.length > 0 ? ` (${resolvedLabels.join(', ')})` : '';
      if (nextOp.action === 'setup') {
        return { status: 'done', action: 'setup', summary: `Applied${suffix}` };
      }
      if (nextOp.action === 'privacy') {
        return { status: 'done', action: 'privacy', summary: `Applied${suffix}` };
      }
      if (nextOp.action === 'people') {
        return { status: 'done', action: 'people', summary: `Applied${suffix}` };
      }
      throw new EngineApiError('bad_request', 'Unsupported action');
    },
  };

  return {
    harness: {
      gate,
      ownerCaller,
      getExecutorCalls: () => executorCalls,
    },
    fixture: {
      uniqueFolder: { name: 'Cold Archive', id: 'fld-cold' },
      ambiguousFolder: { query: 'Taxes', expectedIds: ['fld-tax-25', 'fld-tax-26'] },
      exactVsPartialPerson: {
        query: 'jose',
        exactId: 'p-jose',
        exactTitle: 'José',
        partialId: 'p-jose-m',
      },
      possiblySamePerson: { query: 'Alex Rivera', id: 'p-maybe' },
    },
  };
}

runGateManageNameConformance(createSyntheticManageNameCase, 'SyntheticGate (A15)');
