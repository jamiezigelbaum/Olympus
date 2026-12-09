// Focused real-store edge tests for L13 privacy inspection, rule listing, and tap checks.

import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  type CallerContext,
  type Limits,
  type OwnerRuleChange,
  type ReadScope,
  type Store,
} from '../../../memory-core/src/index.ts';
import {
  EngineApiError,
  type ManageExecutor,
  type OwnerRuleWriter,
  type TapProof,
} from '../../src/contracts.ts';
import type { ManageOperation } from '../../src/engine/api-types.ts';
import { createPrivacyExecutor } from '../../src/privacy/index.ts';

const source = 'synthetic-edge-source';
const caller: CallerContext = {
  session_id: 'edge-owner-session',
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: true,
  approval_channel: 'openclaw_card',
  surface: 'openclaw',
  surface_token_id: 'edge-owner-token',
  is_secure_model_agent: false,
};

async function withEdgeStore(
  run: (ctx: {
    store: Store;
    scope: ReadScope;
    accountId: string;
    limits: Limits;
    manage: (op: ManageOperation, proof?: TapProof) => ReturnType<ManageExecutor['execute']>;
  }) => Promise<void>,
  wrapStore?: (store: Store) => Store,
) {
  const { openStore } = await import('@olympus/memory-core/store');
  await withTempDir('olympus-privacy-edges-', async (dir) => {
    const limits = DEFAULT_LIMITS;
    const store = await openStore(dir, {
      limits,
      secretScreen: {
        rulesVersion: 'edge-screen',
        screen({ title, metadata }) {
          return {
            secret_detected: false,
            masked_title: title,
            masked_metadata: metadata,
            rules_version: 'edge-screen',
          };
        },
      },
    });
    try {
      const account = await store.upsertAccount({
        source,
        external_account_id: 'edge-account',
        display_name: 'Edge account',
      });
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: caller.surface_token_id,
        reason: 'Edge owner',
      });
      let tap: TapProof = 'none';
      const ruleWriter: OwnerRuleWriter = {
        async apply(change: OwnerRuleChange) {
          const result = await store.applyOwnerRuleChange(change, {
            tap: tap === 'given' ? 'given' : 'none',
            actor: 'owner_agent',
            op: change.kind,
            nowMs: Date.now(),
          });
          if (result.status === 'needs_tap') {
            return { status: 'needs_approval', approval_id: 'edge-approval' };
          }
          if (result.status === 'not_found') return { status: 'refused', reason: 'Not found' };
          return result;
        },
      };
      const executor = createPrivacyExecutor({
        store: wrapStore?.(store) ?? store,
        ruleWriter,
        readScope: scope,
        limits,
      });
      const manage = (op: ManageOperation, proof: TapProof = 'none') => {
        tap = proof;
        return executor.execute(op, caller, proof);
      };
      await run({ store, scope, accountId: account.id, limits, manage });
    } finally {
      await store.close();
    }
  });
}

async function expectErrorCode(p: Promise<unknown>, code: EngineApiError['code']) {
  const err = await p.catch((e: unknown) => e);
  expect(err instanceof EngineApiError && err.code).toBe(code);
}

describe('Privacy manage edge cases (real store)', () => {
  test('list_rules rejects invalid limits and cursors with bad_request', async () => {
    await withEdgeStore(async ({ limits, manage }) => {
      for (const badLimit of [0, -1, 1.5, limits.LIST_MAX_LIMIT + 1]) {
        await expectErrorCode(
          manage({ action: 'privacy', op: 'list_rules', limit: badLimit }),
          'bad_request',
        );
      }
      await expectErrorCode(
        manage({ action: 'privacy', op: 'list_rules', cursor: '   ' }),
        'bad_request',
      );
      await expectErrorCode(
        manage({ action: 'privacy', op: 'list_rules', cursor: 'not-valid-base64-json!' }),
        'bad_request',
      );
      expect(await manage({ action: 'privacy', op: 'list_rules' }, 'check')).toEqual({
        status: 'no_tap_needed',
      });
    });
  });

  test('inspect_item resolves parent folder, conversation, person, account, source, ancestor, and judged items', async () => {
    const ruleCalls: Parameters<Store['listOwnerRules']>[] = [];
    await withEdgeStore(
      async ({ store, accountId, manage }) => {
        const parentFolder = await store.upsertFolder({
          account_id: accountId,
          external_id: 'parent-fld',
          grouping_kind: 'folder',
          name: 'Parent folder',
        });
        const childFolder = await store.upsertFolder({
          account_id: accountId,
          external_id: 'child-fld',
          grouping_kind: 'folder',
          name: 'Child folder',
          parent_folder_id: parentFolder.id,
        });
        const parentConv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'parent-conv',
          kind: 'channel',
          title: 'Parent channel',
        });
        const childConv = await store.upsertConversation({
          account_id: accountId,
          external_id: 'child-conv',
          kind: 'thread',
          title: 'Child thread',
          parent_conversation_id: parentConv.id,
        });
        const recipient = await store.upsertPerson({ display_name: 'Sam Recipient' });

        const item = await store.upsertItem({
          account_id: accountId,
          source,
          external_id: 'rich-item',
          media_kind: 'email',
          title: 'Rich item',
          body_text: 'Ordinary body',
          body_hash: 'h-rich',
          extract_status: 'ready',
          folder_ids: [childFolder.id],
          conversation_id: childConv.id,
          people: [{ person_id: recipient.id, role: 'recipient' }],
        });
        await store.recordJudgeVerdict({
          item_id: item.item_id,
          judged_hash: 'h-rich',
          level: LEVEL_PRIVATE,
          judge_version: 'v-edge',
          model: 'edge-judge',
        });

        // Judged item makes zero listOwnerRules calls and reports model/judge_version.
        ruleCalls.length = 0;
        const judgedRes = await manage({
          action: 'privacy',
          op: 'inspect_item',
          item_id: item.item_id,
        });
        expect(ruleCalls).toHaveLength(0);
        expect(judgedRes.status === 'settled' && judgedRes.outcome.status === 'done').toBe(true);
        if (
          judgedRes.status === 'settled' &&
          judgedRes.outcome.status === 'done' &&
          judgedRes.outcome.action === 'privacy'
        ) {
          expect(judgedRes.outcome.detail?.rule).toBeNull();
          expect(judgedRes.outcome.detail?.model).toBe('edge-judge');
          expect(judgedRes.outcome.detail?.judge_version).toBe('v-edge');
        }

        // Recipient person rule decides.
        await manage({
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'person',
          target_id: recipient.id,
          level: LEVEL_SECURE,
        });
        const byPerson = await manage({
          action: 'privacy',
          op: 'inspect_item',
          item_id: item.item_id,
        });
        if (
          byPerson.status === 'settled' &&
          byPerson.outcome.status === 'done' &&
          byPerson.outcome.action === 'privacy'
        ) {
          const rule = byPerson.outcome.detail?.rule as { target_kind: string; target_id: string };
          expect(rule.target_kind).toBe('person');
          expect(rule.target_id).toBe(recipient.id);
        }

        // Remove by target_kind + target_id; then parent folder rule decides.
        await manage(
          {
            action: 'privacy',
            op: 'remove_rule',
            target_kind: 'person',
            target_id: recipient.id,
          },
          'given',
        );
        await expectErrorCode(
          manage({
            action: 'privacy',
            op: 'remove_rule',
            target_kind: 'person',
            target_id: recipient.id,
          }),
          'not_found',
        );
        await manage({
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'folder',
          target_id: parentFolder.id,
          level: LEVEL_SECURE,
        });
        const byParentFolder = await manage({
          action: 'privacy',
          op: 'inspect_item',
          item_id: item.item_id,
        });
        if (
          byParentFolder.status === 'settled' &&
          byParentFolder.outcome.status === 'done' &&
          byParentFolder.outcome.action === 'privacy'
        ) {
          const rule = byParentFolder.outcome.detail?.rule as {
            target_kind: string;
            target_id: string;
          };
          expect(rule.target_kind).toBe('folder');
          expect(rule.target_id).toBe(parentFolder.id);
        }

        // Parent conversation rule decides once parent folder rule is removed.
        await manage(
          {
            action: 'privacy',
            op: 'remove_rule',
            target_kind: 'folder',
            target_id: parentFolder.id,
          },
          'given',
        );
        await manage({
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'conversation',
          target_id: parentConv.id,
          level: LEVEL_SECURE,
        });
        const byParentConv = await manage({
          action: 'privacy',
          op: 'inspect_item',
          item_id: item.item_id,
        });
        if (
          byParentConv.status === 'settled' &&
          byParentConv.outcome.status === 'done' &&
          byParentConv.outcome.action === 'privacy'
        ) {
          const rule = byParentConv.outcome.detail?.rule as {
            target_kind: string;
            target_id: string;
          };
          expect(rule.target_kind).toBe('conversation');
          expect(rule.target_id).toBe(parentConv.id);
        }

        // Attachment raised by parent item rule reports parent item rule.
        const child = await store.upsertItem({
          account_id: accountId,
          source,
          external_id: 'rich-attachment',
          media_kind: 'document',
          parent_item_id: item.item_id,
          title: 'Attachment',
          body_text: 'Attachment text',
          body_hash: 'h-att',
          extract_status: 'ready',
        });
        await manage(
          {
            action: 'privacy',
            op: 'remove_rule',
            target_kind: 'conversation',
            target_id: parentConv.id,
          },
          'given',
        );
        await manage({
          action: 'privacy',
          op: 'set_item_level',
          item_id: item.item_id,
          level: LEVEL_SECURE,
        });
        const byAnc = await manage({
          action: 'privacy',
          op: 'inspect_item',
          item_id: child.item_id,
        });
        if (
          byAnc.status === 'settled' &&
          byAnc.outcome.status === 'done' &&
          byAnc.outcome.action === 'privacy'
        ) {
          const rule = byAnc.outcome.detail?.rule as { target_kind: string; target_id: string };
          expect(rule.target_kind).toBe('item');
          expect(rule.target_id).toBe(item.item_id);
        }
      },
      (store) => ({
        ...store,
        listOwnerRules(...args) {
          ruleCalls.push(args);
          return store.listOwnerRules(...args);
        },
      }),
    );
  });

  test('inspect_item returns not_found if item becomes Secret between reads', async () => {
    let promoteToSecret: (() => Promise<void>) | undefined;
    let promoted = false;
    await withEdgeStore(
      async ({ store, accountId, manage }) => {
        const item = await store.upsertItem({
          account_id: accountId,
          source,
          external_id: 'raced-secret',
          media_kind: 'text',
          title: 'Soon secret',
          body_text: 'Plain body',
          body_hash: 'h-soon-secret',
          extract_status: 'ready',
        });
        await manage({
          action: 'privacy',
          op: 'set_item_level',
          item_id: item.item_id,
          level: LEVEL_SECURE,
        });
        promoteToSecret = async () => {
          await manage({
            action: 'privacy',
            op: 'set_item_level',
            item_id: item.item_id,
            level: LEVEL_SECRET,
          });
        };
        await expectErrorCode(
          manage({ action: 'privacy', op: 'inspect_item', item_id: item.item_id }),
          'not_found',
        );
        expect(promoted).toBe(true);
      },
      (store) => ({
        ...store,
        async listOwnerRules(filter, page) {
          if (!promoted && promoteToSecret) {
            promoted = true;
            await promoteToSecret();
          }
          return store.listOwnerRules(filter, page);
        },
      }),
    );
  });
});
