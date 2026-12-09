// Contract tests for Gate (Amendments 9, 11, 13, 15), OwnerRuleWriter, standing jobs, caps, CLI, and Argus.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../../memory-core/conformance/store.ts';
import {
  DEFAULT_LIMITS,
  isMintedReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ModelRouter,
} from '../../../memory-core/src/index.ts';
import {
  EngineApiError,
  type EnginePolicy,
  type GateCaller,
  type ManageExecutor,
} from '../../src/contracts.ts';
import {
  approvedUnitsOf,
  createApprovalStore,
  createGateBundle,
  getOwnerTapSpec,
  mintEngineBackgroundReadScope,
  OWNER_TAP_OPS,
} from '../../src/gate/index.ts';
import { openLaneStore } from './harness/open-store.ts';
import { createLocalFallbackVerbs } from './harness/store-backed-verbs.ts';
import { done, owner, required, secureText, secretText, topic } from './must-hold/fixture.ts';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function withBundle(
  opts: {
    readonly mode?: EnginePolicy['secure_send_mode'];
    readonly answerText?: string;
    readonly settings?: ManageExecutor;
    readonly clock?: () => number;
  },
  run: (ctx: {
    readonly bundle: ReturnType<typeof createGateBundle>;
    readonly store: Awaited<ReturnType<typeof openLaneStore>>;
    readonly dataDir: string;
    readonly accountId: string;
    put(
      key: string,
      text: string,
      extra?: { readonly conversation_id?: string },
    ): ReturnType<Awaited<ReturnType<typeof openLaneStore>>['upsertItem']>;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir('olympus-l12-contract-', async (dataDir) => {
    const limits = Object.freeze({ ...DEFAULT_LIMITS });
    const store = await openLaneStore(dataDir, {
      limits,
      secretScreen: createScriptedSecretScreen(secretText),
    });
    try {
      const account = await store.upsertAccount({
        source: 'synthetic-source',
        external_account_id: 'contract-acct',
        display_name: 'Contract Account',
      });
      const models: ModelRouter = {
        async run(job, input) {
          if (job !== 'answer') throw new Error(`Unexpected job: ${job}`);
          const ansInput = input as {
            readonly evidence: readonly {
              readonly item_id: string;
              readonly start_char: number;
              readonly end_char: number;
              readonly text: string;
            }[];
          };
          return {
            job,
            output: {
              text: opts.answerText ?? ansInput.evidence.map((e) => e.text).join('\n'),
              citations: ansInput.evidence.map((e) => ({
                item_id: e.item_id,
                start_char: e.start_char,
                end_char: e.end_char,
              })),
            } as never,
            model_short_name: 'test-model',
            provider: 'test',
            latency_ms: 0,
            spend: { bucket: 'test', cost_microusd: 0 },
          };
        },
        getActiveModel: () => null,
        listJobAssignments: () => [],
      };
      const verbs = createLocalFallbackVerbs({ store, models, limits });
      const bundle = createGateBundle({
        verbs,
        policy: {
          get: (): EnginePolicy => ({
            version: 1,
            policy_prompt: '',
            secure_send_mode: opts.mode ?? 'ask_me_first',
            owner_direct_send_target: 'owner:test',
            spending_caps_microusd: {},
            approved_limit_raises: {},
            updated_at: 0,
          }),
        },
        settings: opts.settings ?? {
          handles: () => false,
          execute: () => Promise.reject(new Error('Unexpected settings op')),
        },
        limits,
        nowMs: opts.clock ?? Date.now,
        store,
        dataDir,
      });
      await run({
        bundle,
        store,
        dataDir,
        accountId: account.id,
        put(key, text, extra) {
          const hash = sha256(text);
          return store.upsertItem({
            account_id: account.id,
            source: 'synthetic-source',
            external_id: key,
            conversation_id: extra?.conversation_id ?? null,
            media_kind: 'document',
            title: key,
            body_text: text,
            body_hash: hash,
            extract_status: 'ready',
            chunks: [
              {
                chunk_index: 0,
                start_char: 0,
                end_char: text.length,
                text,
                text_hash: hash,
                index_version: 'test',
              },
            ],
          });
        },
      });
    } finally {
      await store.close();
    }
  });
}

describe('Gate Amendment 13 checkApproval and TapProof check', () => {
  test('checkApproval mirrors read/manage/answer, creates one pending per (caller, hash), consumes once, and writes no audit', async () => {
    const writes: string[] = [];
    const settings: ManageExecutor = {
      handles: (op) => op.action === 'setup' && op.op === 'connect_source',
      async execute(_op, _caller, tap) {
        if (tap === 'check' || tap === 'none') {
          return { status: 'needs_tap', kind: 'connect_source', summary: 'Connect source' };
        }
        writes.push('connected');
        return { status: 'settled', outcome: { status: 'done', action: 'setup', summary: 'Done' } };
      },
    };
    const longAnswer = 'A'.repeat(DEFAULT_LIMITS.PRIVATE_MODEL_ANSWER_FLOW_CHARS + 50);

    await withBundle(
      { mode: 'ask_me_first', answerText: longAnswer, settings },
      async ({ bundle, dataDir, put }) => {
        const { gate } = bundle;
        const item = await put('secure-doc', `${topic} ${secureText}`);
        const caller = owner();
        const turn = required(caller.turn);

        // 1. checkApproval for read returns pending, idempotent for same (caller, hash), no audit line.
        const check1 = await gate.checkApproval(caller, {
          verb: 'read',
          input: { item_ids: [item.item_id] },
          turn,
        });
        const check2 = await gate.checkApproval(caller, {
          verb: 'read',
          input: { item_ids: [item.item_id], call_id: 'different-call-id' },
          turn,
        });
        expect(check1).not.toBeNull();
        expect(check2?.approval_id).toBe(check1?.approval_id);
        await expect(readFile(join(dataDir, 'audit.jsonl'), 'utf8')).rejects.toThrow();

        // Non-owner gets null from checkApproval.
        const nonOwner = owner({ sender_is_owner: false });
        expect(
          await gate.checkApproval(nonOwner, {
            verb: 'read',
            input: { item_ids: [item.item_id] },
            turn: required(nonOwner.turn),
          }),
        ).toBeNull();

        // Approve once: checkApproval now says null; first read flows; second read is held again.
        await gate.decideApproval(caller, required(check1).approval_id, 'approve', 'openclaw');
        expect(
          await gate.checkApproval(caller, {
            verb: 'read',
            input: { item_ids: [item.item_id] },
            turn,
          }),
        ).toBeNull();
        const firstRead = done(await gate.read(caller, { item_ids: [item.item_id] }));
        expect(firstRead.items[0]?.text).toContain(secureText);
        const secondCheck = await gate.checkApproval(caller, {
          verb: 'read',
          input: { item_ids: [item.item_id] },
          turn,
        });
        expect(secondCheck).not.toBeNull();
        expect(secondCheck?.approval_id).not.toBe(check1?.approval_id);

        // Different session gets its own approval id.
        const otherSession = owner({ session_id: 'other-session' });
        const otherCheck = await gate.checkApproval(otherSession, {
          verb: 'read',
          input: { item_ids: [item.item_id] },
          turn: required(otherSession.turn),
        });
        expect(otherCheck).not.toBeNull();
        expect(otherCheck?.approval_id).not.toBe(secondCheck?.approval_id);

        // 2. checkApproval for manage uses TapProof 'check' and writes nothing.
        const manageOp = {
          action: 'setup',
          op: 'connect_source',
          source: 'synthetic-source',
        } as const;
        const mCheck = await gate.checkApproval(caller, {
          verb: 'manage',
          operation: manageOp,
          turn,
        });
        expect(mCheck).not.toBeNull();
        expect(writes).toHaveLength(0);

        // Dashboard fresh touch needs no tap on checkApproval.
        const dashboardCaller: GateCaller = {
          token: {
            ...caller.token,
            id: 'dash',
            surface: 'dashboard',
            approval_channels: ['dashboard_touch'],
          },
          turn: null,
          unlock: { unlocked: true, fresh_touch: true },
        };
        expect(
          await gate.checkApproval(dashboardCaller, { verb: 'manage', operation: manageOp, turn }),
        ).toBeNull();

        // 3. checkApproval for answer returns null before held, and returns existing pending once held.
        const ansInput = { question: 'Summarize', item_ids: [item.item_id] };
        expect(
          await gate.checkApproval(caller, { verb: 'answer', input: ansInput, turn }),
        ).toBeNull();
        const heldAns = done(await gate.answer(caller, ansInput));
        expect(heldAns.answer).toBe('');
        expect(heldAns.approval_required).toBeDefined();
        const ansCheck = await gate.checkApproval(caller, {
          verb: 'answer',
          input: ansInput,
          turn,
        });
        expect(ansCheck?.approval_id).toBe(heldAns.approval_required?.approval_id);
      },
    );
  });
});

describe('OwnerRuleWriter and Wall 2 serialization', () => {
  test('raises immediately, holds lowers/deletes/undo-of-raise for approval, refuses non-owner', async () => {
    await withBundle({ mode: 'send_it' }, async ({ bundle, store, put }) => {
      const writer = required(bundle.ownerRuleWriter);
      const item = await put('rule-target', `${topic} plain text`);
      await store.recordJudgeVerdict({
        item_id: item.item_id,
        judged_hash: required(item.body_hash),
        level: LEVEL_PRIVATE,
        judge_version: 'test',
        model: 'test',
      });

      const ownerCtx = {
        ...required(owner().turn),
        surface: 'openclaw' as const,
        surface_token_id: 'registered-host',
        is_secure_model_agent: false,
      };
      const nonOwnerCtx = { ...ownerCtx, sender_is_owner: false };

      const refused = await writer.apply(
        {
          kind: 'set_rule',
          rule: {
            target_kind: 'item',
            target_id: item.item_id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'agent',
          },
        },
        nonOwnerCtx,
      );
      expect(refused.status).toBe('refused');

      // Raise applies immediately with undo change_id.
      const raised = await writer.apply(
        {
          kind: 'set_rule',
          rule: {
            target_kind: 'item',
            target_id: item.item_id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'agent',
          },
        },
        ownerCtx,
      );
      expect(raised.status).toBe('applied');
      if (raised.status !== 'applied') throw new Error('expected applied');
      expect(raised.change_id).toBeTruthy();

      // Undoing a raise needs approval.
      const undoHeld = await writer.apply({ kind: 'undo', change_id: raised.change_id }, ownerCtx);
      expect(undoHeld.status).toBe('needs_approval');
      if (undoHeld.status !== 'needs_approval') throw new Error('expected needs_approval');

      await bundle.gate.decideApproval(owner(), undoHeld.approval_id, 'approve', 'openclaw');
      const undoDone = await writer.apply({ kind: 'undo', change_id: raised.change_id }, ownerCtx);
      expect(undoDone.status).toBe('applied');

      // Setting a source rule by target_id succeeds; by target name fails with bad_request.
      const srcRule = done(
        await bundle.gate.manage(owner(), {
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'source',
          target_id: 'synthetic-source',
          level: LEVEL_SECURE,
        }),
      );
      expect(srcRule.action).toBe('privacy');
      await expect(
        bundle.gate.manage(owner(), {
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'source',
          target: 'synthetic-source',
          level: LEVEL_SECURE,
        }),
      ).rejects.toThrow(/target_id/i);
    });
  });
});

describe('Scheduled jobs, turn fallback window, whole-chat counting, CLI, and secure-model agents', () => {
  test('scheduled job gets Private only until standing grant approved, then lapses when instructions_hash changes', async () => {
    await withBundle({ mode: 'ask_me_first' }, async ({ bundle, put }) => {
      const { gate } = bundle;
      const item = await put('job-secure-note', `${topic} ${secureText}`);
      const jobCaller = owner({
        session_kind: 'cron',
        scheduled_job: { job_id: 'morning-brief', instructions_hash: 'hash-v1' },
      });

      // Before grant: Private only, and creates a scheduled_job_grant pending approval.
      const first = done(await gate.read(jobCaller, { item_ids: [item.item_id] }));
      expect(first.items[0]?.text).toBeNull();
      const grantPrompt = required(first.approval_required);
      const record = required(await gate.getApproval(owner(), grantPrompt.approval_id));
      expect(record.kind).toBe('scheduled_job_grant');

      // Direct send is refused on a job turn even with standing grant.
      await gate.decideApproval(owner(), grantPrompt.approval_id, 'approve', 'openclaw');
      const directAttempt = done(
        await gate.read(jobCaller, { item_ids: [item.item_id], send_to_owner: true }),
      );
      expect(directAttempt.direct_send_handoff).toBeUndefined();
      expect(directAttempt.denied_reason).toMatch(/owner turn/i);

      // With matching job_id + instructions_hash, read flows without per-call ask_me_first prompt.
      const granted = done(await gate.read(jobCaller, { item_ids: [item.item_id] }));
      expect(granted.items[0]?.text).toContain(secureText);

      // Changed instructions_hash revokes access immediately.
      const changedJob = owner({
        session_kind: 'cron',
        scheduled_job: { job_id: 'morning-brief', instructions_hash: 'hash-v2' },
      });
      const revoked = done(await gate.read(changedJob, { item_ids: [item.item_id] }));
      expect(revoked.items[0]?.text).toBeNull();
    });
  });

  test('whole chat counts as 1 unit and missing turn_id falls back to TURN_FALLBACK_WINDOW_MS', async () => {
    let now = 1_000_000;
    await withBundle(
      { mode: 'send_it', clock: () => now },
      async ({ bundle, store, accountId, put }) => {
        const { gate } = bundle;
        const conv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'chat-1',
          kind: 'dm',
          title: 'Private Chat',
        });
        const m1 = await put('chat-msg-1', 'Secure msg 1', { conversation_id: conv.id });
        const m2 = await put('chat-msg-2', 'Secure msg 2', { conversation_id: conv.id });
        const d2 = await put('doc-2', 'Secure doc 2');
        const d3 = await put('doc-3', 'Secure doc 3');
        const d4 = await put('doc-4', 'Secure doc 4');

        const noTurnCaller = owner({ turn_id: undefined });
        // Reading both messages in conv counts as 1 unit, plus d2 (2nd), d3 (3rd).
        expect(
          done(await gate.read(noTurnCaller, { item_ids: [m1.item_id, m2.item_id] })).items[1]
            ?.text,
        ).toBe('Secure msg 2');
        expect(done(await gate.read(noTurnCaller, { item_ids: [d2.item_id] })).items[0]?.text).toBe(
          'Secure doc 2',
        );
        expect(done(await gate.read(noTurnCaller, { item_ids: [d3.item_id] })).items[0]?.text).toBe(
          'Secure doc 3',
        );
        // 4th distinct unit refused within TURN_FALLBACK_WINDOW_MS.
        const blocked = done(await gate.read(noTurnCaller, { item_ids: [d4.item_id] }));
        expect(blocked.items[0]?.text).toBeNull();
        expect(blocked.denied_reason).toMatch(/answer/i);

        // Advance clock past TURN_FALLBACK_WINDOW_MS -> window resets.
        now += DEFAULT_LIMITS.TURN_FALLBACK_WINDOW_MS + 1;
        expect(done(await gate.read(noTurnCaller, { item_ids: [d4.item_id] })).items[0]?.text).toBe(
          'Secure doc 4',
        );
      },
    );
  });

  test('CLI requires dashboard_touch approval even in send_it mode; Argus has zero private-model limits', async () => {
    const hugeAnswer = 'Z'.repeat(DEFAULT_LIMITS.PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS + 500);
    await withBundle({ mode: 'send_it', answerText: hugeAnswer }, async ({ bundle, put }) => {
      const { gate } = bundle;
      const items = [];
      for (let i = 0; i < DEFAULT_LIMITS.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN + 2; i += 1) {
        items.push(await put(`item-${i}`, `Secure body ${i}`));
      }

      // CLI caller in send_it mode is still held for approval.
      const cliCaller: GateCaller = {
        token: {
          id: 'cli-token',
          surface: 'cli',
          label: 'CLI',
          is_secure_model_agent: false,
          may_vouch_owner_turn: true,
          approval_channels: [],
          created_at: 0,
          revoked_at: null,
        },
        turn: {
          session_id: 'cli-sess',
          session_kind: 'cli',
          sender_is_owner: true,
          supports_direct_send: false,
          approval_channel: 'approval_page',
        },
        unlock: { unlocked: false, fresh_touch: false },
      };
      const held = done(await gate.read(cliCaller, { item_ids: [items[0]!.item_id] }));
      expect(held.items[0]?.text).toBeNull();
      const prompt = required(held.approval_required);

      // Dashboard without fresh_touch is rejected with fresh_touch_required.
      const staleDash: GateCaller = {
        token: {
          id: 'dash-token',
          surface: 'dashboard',
          label: 'Dashboard',
          is_secure_model_agent: false,
          may_vouch_owner_turn: true,
          approval_channels: ['dashboard_touch'],
          created_at: 0,
          revoked_at: null,
        },
        turn: null,
        unlock: { unlocked: true, fresh_touch: false },
      };
      let err: unknown;
      try {
        await gate.decideApproval(staleDash, prompt.approval_id, 'approve', 'dashboard_touch');
      } catch (e) {
        err = e;
      }
      expect(err instanceof EngineApiError).toBe(true);
      expect((err as EngineApiError).code).toBe('fresh_touch_required');

      // Fresh dashboard touch approves CLI read.
      const freshDash: GateCaller = { ...staleDash, unlock: { unlocked: true, fresh_touch: true } };
      await gate.decideApproval(freshDash, prompt.approval_id, 'approve', 'dashboard_touch');
      const released = done(await gate.read(cliCaller, { item_ids: [items[0]!.item_id] }));
      expect(released.items[0]?.text).toBe('Secure body 0');

      // Secure-model agent reads > 3 items and > 6,000-char answer with no marker or cap.
      const argus: GateCaller = {
        ...owner(),
        token: { ...owner().token, id: 'argus', is_secure_model_agent: true },
      };
      const argusRead = done(await gate.read(argus, { item_ids: items.map((x) => x.item_id) }));
      expect(argusRead.items).toHaveLength(items.length);
      expect(argusRead.secure_marker).toBeUndefined();
      const argusAns = done(
        await gate.answer(argus, { question: 'All', item_ids: [items[0]!.item_id] }),
      );
      expect(argusAns.answer).toBe(hugeAnswer);
      expect(argusAns.truncated_at_turn_cap).toBeUndefined();
      expect(argusAns.secure_marker).toBeUndefined();

      // Background scope singleton is minted at LEVEL_SECURE (< Secret).
      const bg1 = mintEngineBackgroundReadScope();
      const bg2 = mintEngineBackgroundReadScope();
      expect(bg1).toBe(bg2);
      expect(isMintedReadScope(bg1)).toBe(true);
      expect(bg1.maxLevel).toBe(LEVEL_SECURE);
      expect(bg1.maxLevel).toBeLessThan(LEVEL_SECRET);

      // OWNER_TAP_OPS table lookup covers required ops and returns null for ask_me_first tightening.
      expect(OWNER_TAP_OPS.length).toBeGreaterThanOrEqual(8);
      expect(
        getOwnerTapSpec({ action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' }),
      ).toBeNull();
      expect(
        getOwnerTapSpec({ action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' })?.kind,
      ).toBe('switch_to_send_it');
    });
  });
});

describe('Approval units, absolute path checks, and Wall 1 structural invariants', () => {
  test('approval record preserves its units immutably through decide and claimApproved', () => {
    const store = createApprovalStore({
      limits: DEFAULT_LIMITS,
      dashboardBaseUrl: 'http://127.0.0.1:41900',
    });
    const pending = store.getOrCreatePending({
      callerKey: 'tok|sess',
      callerLabel: 'Fixture host',
      requestHash: 'hash-1',
      kind: 'send_secure',
      summary: 'Send Secure content',
      units: ['item:a', 'conv:c1', 'item:a'],
      nowMs: 1000,
    });
    expect(approvedUnitsOf(pending)).toEqual(['item:a', 'conv:c1']);

    // Re-requesting the same pending card never widens its units.
    const repeat = store.getOrCreatePending({
      callerKey: 'tok|sess',
      callerLabel: 'Fixture host',
      requestHash: 'hash-1',
      kind: 'send_secure',
      summary: 'Send Secure content',
      units: ['item:a', 'conv:c1', 'item:extra'],
      nowMs: 1001,
    });
    expect(repeat.approval_id).toBe(pending.approval_id);
    expect(approvedUnitsOf(repeat)).toEqual(['item:a', 'conv:c1']);

    const approved = store.decide(pending.approval_id, 'approve', 'openclaw', 1002);
    expect(approvedUnitsOf(approved)).toEqual(['item:a', 'conv:c1']);

    const claimed = required(store.claimApproved('tok|sess', 'hash-1', 1003));
    expect(approvedUnitsOf(claimed)).toEqual(['item:a', 'conv:c1']);
    expect(store.claimApproved('tok|sess', 'hash-1', 1004)).toBeNull();
  });

  test('createGateBundle stops at start on a relative importRoot or dataDir naming the setting', () => {
    const unused = () => Promise.reject(new Error('unexpected'));
    const base = {
      verbs: {
        list: unused,
        read: unused,
        search: unused,
        answer: unused,
        resolveNames: unused,
      },
      policy: {
        get: (): EnginePolicy => ({
          version: 1,
          policy_prompt: '',
          secure_send_mode: 'ask_me_first',
          owner_direct_send_target: null,
          spending_caps_microusd: {},
          approved_limit_raises: {},
          updated_at: 0,
        }),
      },
      settings: { handles: () => false, execute: unused },
      limits: DEFAULT_LIMITS,
      nowMs: Date.now,
    };
    expect(() => createGateBundle({ ...base, importRoot: 'relative/imports' })).toThrow(
      /import_root.*absolute/i,
    );
    expect(() => createGateBundle({ ...base, dataDir: 'relative/data' })).toThrow(
      /dataDir.*absolute/i,
    );
  });

  test('Walls 1-3 structural invariants hold across gate/ source files', async () => {
    const gateDir = fileURLToPath(new URL('../../src/gate/', import.meta.url));
    const files = (await readdir(gateDir)).filter((name) => name.endsWith('.ts'));
    const rawCallerReaders: string[] = [];
    let elevatedScopeCalls = 0;
    let verbsReadCalls = 0;
    const forbiddenMatches: string[] = [];
    const forbiddenTokens = [
      'inspectSecureReadMetadata',
      'executePartialRead',
      'restrictReadToAllowedUnits',
      'willSetRuleLower',
      'willUndoLower',
      'withRuleLock',
      'upsertOwnerRule',
      'deleteOwnerRule',
      'undoOwnerRuleChange',
      'store.getItem',
      'store.getItems',
      'store.getConversationWindow',
      'store.listItems',
    ];

    for (const file of files) {
      const text = await readFile(join(gateDir, file), 'utf8');
      if (/\bcaller\.(token|turn|unlock)\b/.test(text)) rawCallerReaders.push(file);
      elevatedScopeCalls += (text.match(/\bcreateElevatedReadScope\(/g) ?? []).length;
      verbsReadCalls += (text.match(/\bverbs\.read\(/g) ?? []).length;
      for (const token of forbiddenTokens) {
        if (text.includes(token)) forbiddenMatches.push(`${file}:${token}`);
      }
    }

    expect(rawCallerReaders).toEqual(['turn.ts']);
    expect(elevatedScopeCalls).toBe(1);
    expect(verbsReadCalls).toBe(1);
    expect(forbiddenMatches).toEqual([]);
  });

  test('Amendment 41: list_rules forwards limit/cursor, validates bounds, and drops omitted_reason', async () => {
    await withBundle({ mode: 'send_it' }, async ({ store, dataDir }) => {
      const ids: string[] = [];
      for (const title of ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']) {
        const { rule } = await store.upsertOwnerRule({
          target_kind: 'item',
          target_id: title,
          rule_kind: 'tier',
          tier: LEVEL_SECURE,
          source_origin: 'dashboard',
        });
        ids.push(rule.id);
      }
      const receivedPages: Array<{ readonly limit: number; readonly cursor?: string }> = [];
      const pagedStore: typeof store = {
        ...store,
        async listOwnerRules(filter, page) {
          receivedPages.push(page);
          const raw = await store.listOwnerRules(filter, page);
          const all = (Array.isArray(raw) ? raw : raw.rules)
            .slice()
            .sort((a, b) => a.id.localeCompare(b.id));
          const start = page.cursor ? Number(page.cursor) : 0;
          const slice = all.slice(start, start + page.limit);
          const next = start + page.limit < all.length ? String(start + page.limit) : null;
          return { rules: slice, next_cursor: next };
        },
      };
      const unused = () => Promise.reject(new Error('unexpected'));
      const { gate } = createGateBundle({
        verbs: {
          list: unused,
          read: unused,
          search: unused,
          answer: unused,
          resolveNames: unused,
        },
        policy: {
          get: (): EnginePolicy => ({
            version: 1,
            policy_prompt: '',
            secure_send_mode: 'send_it',
            owner_direct_send_target: 'owner:test',
            spending_caps_microusd: {},
            approved_limit_raises: {},
            updated_at: 0,
          }),
        },
        settings: { handles: () => false, execute: unused },
        limits: DEFAULT_LIMITS,
        nowMs: Date.now,
        store: pagedStore,
        dataDir,
      });
      const caller = owner();

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const out = await gate.manage(caller, {
          action: 'privacy',
          op: 'list_rules',
          limit: 2,
          ...(cursor ? { cursor } : {}),
        });
        expect(out.status).toBe('done');
        if (out.status !== 'done' || out.action !== 'privacy') throw new Error('expected privacy');
        expect('omitted_reason' in out).toBe(false);
        for (const r of out.rules ?? []) seen.push(r.id);
        cursor = out.next_cursor;
      } while (cursor !== undefined);
      expect(seen.sort()).toEqual(ids.sort());

      await gate.manage(caller, { action: 'privacy', op: 'list_rules' });
      expect(receivedPages.at(-1)).toEqual({ limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT });

      for (const badLimit of [0, -1, 1.5, DEFAULT_LIMITS.LIST_MAX_LIMIT + 1]) {
        await expect(
          gate.manage(caller, { action: 'privacy', op: 'list_rules', limit: badLimit }),
        ).rejects.toThrow(/limit/i);
      }
    });
  });
});
