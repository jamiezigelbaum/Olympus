// Atomic `applyOwnerRuleChange` and `checkOwnerRuleChange` conformance suite for Store
// (L0 Amendment 24, part C). Split from conformance/store.ts to stay under 800 lines.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { OwnerRuleChange } from '../src/contracts/store.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  type Level,
} from '../src/types.ts';
import {
  assertNoWriteDuring,
  mulberry32,
  registerStoreRuleChangeRankAndP10Conformance,
  snapshotItemTiers,
} from './store-rule-changes-ranks.ts';
import type { StoreCoreHelpers } from './store.ts';
import { allOwnerRules } from './owner-rules-pages.ts';

export function registerStoreRuleChangesConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A24/C-1,2,3: generated rules & items — tap none never lowers, check matches apply, ' +
      'check/needs_tap/not_found write nothing, opts actor/op wins, bad tier throws',
    async () => {
      for (const seed of [11, 29, 47]) {
        await withTempDir(`olympus-store-a24-c-gen-${seed}-`, async (dir) => {
          const store = await makeStore(dir, makeOptions());
          const roStore = await makeStore(dir, { ...makeOptions(), readonly: true });
          try {
            const rng = mulberry32(seed);
            const accountId = await seedAccount(store);
            const elevated = createElevatedReadScope({
              maxLevel: LEVEL_SECURE,
              callerId: `a24-c-gen-${seed}`,
              reason: 'inspect item tiers across generated rule changes',
            });
            const baseTs = Date.UTC(2026, 11, 9, 6, 0) + seed * 10_000;

            const folders = [
              await store.upsertFolder({
                account_id: accountId,
                external_id: `fld-gen-${seed}-0`,
                grouping_kind: 'folder',
                name: 'Folder Alpha',
              }),
              await store.upsertFolder({
                account_id: accountId,
                external_id: `fld-gen-${seed}-1`,
                grouping_kind: 'folder',
                name: 'Folder Beta',
              }),
            ];
            const conv = await store.upsertConversation({
              account_id: accountId,
              external_id: `conv-gen-${seed}`,
              kind: 'group',
              title: 'Gen Group',
            });

            const itemIds: string[] = [];
            for (let i = 0; i < 6; i += 1) {
              const folderIds =
                i < 2
                  ? [folders[0]!.id]
                  : i < 4
                    ? [folders[1]!.id]
                    : [folders[0]!.id, folders[1]!.id];
              const inConv = i % 2 === 0;
              const hash = `h-gen-${seed}-${i}`;
              const written = await store.upsertItem({
                account_id: accountId,
                source: 'synthetic-source',
                external_id: `ext-gen-${seed}-${i}`,
                conversation_id: inConv ? conv.id : null,
                media_kind: 'text',
                title: `Gen Item ${i}`,
                body_text: `Body ${seed}-${i}`,
                body_hash: hash,
                saved_at: baseTs + i * 1000,
                extract_status: 'ready',
                folder_ids: folderIds,
              });
              itemIds.push(written.item_id);
              if (rng() < 0.5) {
                await settlePrivateViaJudge(store, written.item_id, hash);
              } else {
                await store.recordJudgeVerdict({
                  item_id: written.item_id,
                  judged_hash: hash,
                  level: LEVEL_SECURE,
                  judge_version: 'conformance-a24-c',
                  model: 'synthetic-judge',
                });
              }
            }

            // Bad tier throws and writes nothing.
            const badChange: OwnerRuleChange = {
              kind: 'set_rule',
              rule: {
                target_kind: 'folder',
                target_id: folders[0]!.id,
                rule_kind: 'tier',
                tier: 5 as Level,
                source_origin: 'agent',
              },
            };
            await assertNoWriteDuring({
              dir,
              store,
              scope: elevated,
              itemIds,
              fn: async () => {
                await expect(store.checkOwnerRuleChange(badChange)).rejects.toThrow();
                await expect(
                  store.applyOwnerRuleChange(badChange, {
                    tap: 'given',
                    actor: 'owner_agent',
                    op: 'bad_tier',
                    nowMs: baseTs + 50_000,
                  }),
                ).rejects.toThrow();
              },
            });

            // Missing delete_rule and missing undo return not_found and write nothing.
            for (const missingChange of [
              { kind: 'delete_rule', rule_id: 'no-such-rule-id' } as const,
              { kind: 'undo', change_id: 'no-such-change-id' } as const,
              { kind: 'undo' } as const,
            ]) {
              const chk = await assertNoWriteDuring({
                dir,
                store,
                scope: elevated,
                itemIds,
                fn: () => store.checkOwnerRuleChange(missingChange),
              });
              expect(chk).toEqual({ found: false, lowers: false });
              expect(await roStore.checkOwnerRuleChange(missingChange)).toEqual(chk);

              const appNone = await assertNoWriteDuring({
                dir,
                store,
                scope: elevated,
                itemIds,
                fn: () =>
                  store.applyOwnerRuleChange(missingChange, {
                    tap: 'none',
                    actor: 'owner_agent',
                    op: 'missing_op',
                    nowMs: baseTs + 60_000,
                  }),
              });
              expect(appNone).toEqual({ status: 'not_found' });

              const appGiven = await assertNoWriteDuring({
                dir,
                store,
                scope: elevated,
                itemIds,
                fn: () =>
                  store.applyOwnerRuleChange(missingChange, {
                    tap: 'given',
                    actor: 'owner_agent',
                    op: 'missing_op_given',
                    nowMs: baseTs + 61_000,
                  }),
              });
              expect(appGiven).toEqual({ status: 'not_found' });
            }

            const targets: readonly {
              readonly kind: 'folder' | 'conversation' | 'item';
              readonly id: string;
            }[] = [
              { kind: 'folder', id: folders[0]!.id },
              { kind: 'folder', id: folders[1]!.id },
              { kind: 'conversation', id: conv.id },
              { kind: 'item', id: itemIds[0]! },
              { kind: 'item', id: itemIds[3]! },
            ];
            const tiers: readonly Level[] = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET];
            const appliedChangeIds: string[] = [];

            for (let step = 0; step < 14; step += 1) {
              const nowMs = baseTs + 100_000 + step * 1000;
              const existingRules = await allOwnerRules(store, { rule_kind: 'tier' });
              const roll = rng();

              let change: OwnerRuleChange;
              if (roll < 0.55 || (existingRules.length === 0 && appliedChangeIds.length === 0)) {
                const t = targets[Math.floor(rng() * targets.length)]!;
                const tier = tiers[Math.floor(rng() * tiers.length)]!;
                change = {
                  kind: 'set_rule',
                  rule: {
                    target_kind: t.kind,
                    target_id: t.id,
                    rule_kind: 'tier',
                    tier,
                    source_origin: 'agent',
                    change: { actor: 'owner_cli', op: 'ignored_inner_op' },
                  },
                };
              } else if (roll < 0.8 && existingRules.length > 0) {
                const pick = existingRules[Math.floor(rng() * existingRules.length)]!;
                change = { kind: 'delete_rule', rule_id: pick.id };
              } else {
                const useLatest = rng() < 0.4 || appliedChangeIds.length === 0;
                const pickId =
                  appliedChangeIds[Math.floor(rng() * appliedChangeIds.length)] ?? 'missing-id';
                change = useLatest ? { kind: 'undo' } : { kind: 'undo', change_id: pickId };
              }

              const tiersBefore = await snapshotItemTiers(store, elevated, itemIds);
              const check = await assertNoWriteDuring({
                dir,
                store,
                scope: elevated,
                itemIds,
                fn: () => store.checkOwnerRuleChange(change),
              });
              expect(await roStore.checkOwnerRuleChange(change)).toEqual(check);

              const opts = {
                tap: 'none' as const,
                actor: 'owner_agent' as const,
                op: `gen_op_${seed}_${step}`,
                nowMs,
              };

              if (!check.found) {
                const res = await assertNoWriteDuring({
                  dir,
                  store,
                  scope: elevated,
                  itemIds,
                  fn: () => store.applyOwnerRuleChange(change, opts),
                });
                expect(res).toEqual({ status: 'not_found' });
              } else if (check.lowers) {
                const res = await assertNoWriteDuring({
                  dir,
                  store,
                  scope: elevated,
                  itemIds,
                  fn: () => store.applyOwnerRuleChange(change, opts),
                });
                expect(res).toEqual({ status: 'needs_tap' });

                if (rng() < 0.5) {
                  const forced = await store.applyOwnerRuleChange(change, {
                    ...opts,
                    tap: 'given',
                    op: `gen_given_${seed}_${step}`,
                    nowMs: nowMs + 1,
                  });
                  expect(forced.status).toBe('applied');
                  if (forced.status === 'applied') {
                    appliedChangeIds.push(forced.change_id);
                    if (change.kind !== 'undo') {
                      const row = await store.getChange(forced.change_id);
                      expect(row?.actor).toBe('owner_agent');
                      expect(row?.op).toBe(`gen_given_${seed}_${step}`);
                    }
                  }
                }
              } else {
                const res = await store.applyOwnerRuleChange(change, opts);
                expect(res.status).toBe('applied');
                if (res.status === 'applied') {
                  appliedChangeIds.push(res.change_id);
                  if (change.kind !== 'undo') {
                    const row = await store.getChange(res.change_id);
                    expect(row?.actor).toBe('owner_agent');
                    expect(row?.op).toBe(`gen_op_${seed}_${step}`);
                  }
                }
                const tiersAfter = await snapshotItemTiers(store, elevated, itemIds);
                for (const id of itemIds) {
                  expect(tiersAfter.get(id)!).toBeGreaterThanOrEqual(tiersBefore.get(id)!);
                }
              }
            }
          } finally {
            await roStore.close();
            await store.close();
          }
        });
      }
    },
  );

  test(
    'A24/C-4: two store handles on one file — concurrent pairs of changes started together ' +
      'in both orders never lower any item under tap none',
    async () => {
      await withTempDir('olympus-store-a24-c-concurrent-', async (dir) => {
        const storeA = await makeStore(dir, makeOptions());
        const storeB = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(storeA);
          const elevated = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'a24-c-concurrent',
            reason: 'check item tiers across concurrent two-handle rule changes',
          });
          const baseTs = Date.UTC(2026, 11, 9, 7, 0);

          const runConcurrentPair = async (
            pairTag: string,
            setup: () => Promise<{
              readonly itemIds: readonly string[];
              readonly change1: OwnerRuleChange;
              readonly change2: OwnerRuleChange;
            }>,
          ): Promise<void> => {
            for (const reversed of [false, true]) {
              const { itemIds, change1, change2 } = await setup();
              const first = reversed ? change2 : change1;
              const second = reversed ? change1 : change2;
              const tiersBefore = await snapshotItemTiers(storeA, elevated, itemIds);

              const [resA, resB] = await Promise.all([
                storeA.applyOwnerRuleChange(first, {
                  tap: 'none',
                  actor: 'owner_agent',
                  op: `${pairTag}_a_${reversed ? 'rev' : 'fwd'}`,
                  nowMs: baseTs + 10_000,
                }),
                storeB.applyOwnerRuleChange(second, {
                  tap: 'none',
                  actor: 'owner_dashboard',
                  op: `${pairTag}_b_${reversed ? 'rev' : 'fwd'}`,
                  nowMs: baseTs + 10_001,
                }),
              ]);
              expect(['applied', 'needs_tap', 'not_found']).toContain(resA.status);
              expect(['applied', 'needs_tap', 'not_found']).toContain(resB.status);

              const tiersAfterA = await snapshotItemTiers(storeA, elevated, itemIds);
              const tiersAfterB = await snapshotItemTiers(storeB, elevated, itemIds);
              for (const id of itemIds) {
                expect(tiersAfterA.get(id)!).toBeGreaterThanOrEqual(tiersBefore.get(id)!);
                expect(tiersAfterB.get(id)!).toBe(tiersAfterA.get(id)!);
              }
            }
          };

          let seq = 0;
          await runConcurrentPair('raise_vs_delete', async () => {
            seq += 1;
            const folder = await storeA.upsertFolder({
              account_id: accountId,
              external_id: `fld-race-rd-${seq}`,
              grouping_kind: 'folder',
              name: `Race RD ${seq}`,
            });
            const item = await storeA.upsertItem({
              account_id: accountId,
              source: 'synthetic-source',
              external_id: `ext-race-rd-${seq}`,
              media_kind: 'text',
              body_text: `Race item ${seq}`,
              body_hash: `h-race-rd-${seq}`,
              saved_at: baseTs + seq * 100,
              extract_status: 'ready',
              folder_ids: [folder.id],
            });
            await settlePrivateViaJudge(storeA, item.item_id, `h-race-rd-${seq}`);
            const seeded = await storeA.applyOwnerRuleChange(
              {
                kind: 'set_rule',
                rule: {
                  target_kind: 'folder',
                  target_id: folder.id,
                  rule_kind: 'tier',
                  tier: LEVEL_PRIVATE,
                  source_origin: 'dashboard',
                },
              },
              { tap: 'given', actor: 'owner_dashboard', op: 'seed_priv', nowMs: baseTs + seq },
            );
            expect(seeded.status).toBe('applied');
            const ruleId = seeded.status === 'applied' ? seeded.rule!.id : '';
            return {
              itemIds: [item.item_id],
              change1: {
                kind: 'set_rule',
                rule: {
                  target_kind: 'folder',
                  target_id: folder.id,
                  rule_kind: 'tier',
                  tier: LEVEL_SECURE,
                  source_origin: 'agent',
                },
              },
              change2: { kind: 'delete_rule', rule_id: ruleId },
            };
          });

          const rng = mulberry32(909);
          for (let g = 0; g < 6; g += 1) {
            await runConcurrentPair(`gen_pair_${g}`, async () => {
              seq += 1;
              const folder = await storeA.upsertFolder({
                account_id: accountId,
                external_id: `fld-race-gen-${seq}`,
                grouping_kind: 'folder',
                name: `Race Gen ${seq}`,
              });
              const item = await storeA.upsertItem({
                account_id: accountId,
                source: 'synthetic-source',
                external_id: `ext-race-gen-${seq}`,
                media_kind: 'text',
                body_text: `Gen race ${seq}`,
                body_hash: `h-race-gen-${seq}`,
                saved_at: baseTs + seq * 100,
                extract_status: 'ready',
                folder_ids: [folder.id],
              });
              if (rng() < 0.5) {
                await settlePrivateViaJudge(storeA, item.item_id, `h-race-gen-${seq}`);
              }
              const initTier = rng() < 0.5 ? LEVEL_PRIVATE : LEVEL_SECURE;
              const initRes = await storeA.applyOwnerRuleChange(
                {
                  kind: 'set_rule',
                  rule: {
                    target_kind: 'folder',
                    target_id: folder.id,
                    rule_kind: 'tier',
                    tier: initTier,
                    source_origin: 'dashboard',
                  },
                },
                { tap: 'given', actor: 'owner_dashboard', op: 'seed_gen', nowMs: baseTs + seq },
              );
              const ruleId = initRes.status === 'applied' ? initRes.rule!.id : '';
              const changeId = initRes.status === 'applied' ? initRes.change_id : '';
              const tierChoices: readonly Level[] = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET];
              const pickChange = (): OwnerRuleChange => {
                const r = rng();
                if (r < 0.45) {
                  return {
                    kind: 'set_rule',
                    rule: {
                      target_kind: rng() < 0.6 ? 'folder' : 'item',
                      target_id: rng() < 0.6 ? folder.id : item.item_id,
                      rule_kind: 'tier',
                      tier: tierChoices[Math.floor(rng() * tierChoices.length)]!,
                      source_origin: 'agent',
                    },
                  };
                }
                if (r < 0.75) return { kind: 'delete_rule', rule_id: ruleId };
                return { kind: 'undo', change_id: changeId };
              };
              return { itemIds: [item.item_id], change1: pickChange(), change2: pickChange() };
            });
          }
        } finally {
          await storeB.close();
          await storeA.close();
        }
      });
    },
  );

  registerStoreRuleChangeRankAndP10Conformance(helpers);
}
