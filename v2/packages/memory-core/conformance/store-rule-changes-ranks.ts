// Helpers, rank-table (12 pairs), and P10 Secret immutability conformance for Store
// `applyOwnerRuleChange` / `checkOwnerRuleChange` (L0 Amendment 24, part C).
// Split from conformance/store-rule-changes.ts to stay well under the 800-line ceiling.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import type { OwnerRuleChange, Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type Level,
  type ReadScope,
} from '../src/types.ts';
import { canonicalBytes } from './store-scope-units-fixture.ts';
import { SCRIPTED_SECRET_CANARY, type StoreCoreHelpers } from './store.ts';
import { allOwnerRules } from './owner-rules-pages.ts';

type RuleRank = 0 | 1 | 2 | 3;

const ALL_RANKS: readonly RuleRank[] = [0, 1, 2, 3];

function tierForRank(rank: 0 | 2 | 3): Level {
  if (rank === 0) return LEVEL_PRIVATE;
  if (rank === 2) return LEVEL_SECURE;
  return LEVEL_SECRET;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export async function readEffectiveTier(
  store: Store,
  scope: ReadScope,
  itemId: string,
): Promise<Level> {
  const row = await store.getItem(scope, itemId);
  return row === null ? LEVEL_SECRET : row.tier;
}

export async function snapshotItemTiers(
  store: Store,
  scope: ReadScope,
  itemIds: readonly string[],
): Promise<ReadonlyMap<string, Level>> {
  const out = new Map<string, Level>();
  for (const id of itemIds) {
    out.set(id, await readEffectiveTier(store, scope, id));
  }
  return out;
}

async function snapshotDbFiles(dir: string): Promise<ReadonlyMap<string, Uint8Array>> {
  const entries = (await readdir(dir)).sort();
  const out = new Map<string, Uint8Array>();
  for (const name of entries) {
    if (name.endsWith('-shm')) continue;
    if (!/\.(db|sqlite|sqlite3)(-wal|-journal)?$/i.test(name)) continue;
    const raw = await readFile(join(dir, name));
    out.set(name, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  }
  return out;
}

async function snapshotAllTables(
  store: Store,
  scope: ReadScope,
  itemIds: readonly string[],
): Promise<string> {
  const [accounts, conversations, folders, items, rules, changes, spending, failures, perItem] =
    await Promise.all([
      store.listAccounts(),
      store.listConversations(scope, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
      store.listFolders(scope, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
      store.listItems(scope, { limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
      allOwnerRules(store),
      store.listChanges(DEFAULT_LIMITS.LIST_MAX_LIMIT),
      store.listSpending({ limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
      store.listWorkFailures({ limit: DEFAULT_LIMITS.LIST_MAX_LIMIT }),
      Promise.all(itemIds.map((id) => store.getItem(scope, id))),
    ]);
  return canonicalBytes({
    accounts,
    conversations,
    folders,
    items,
    rules,
    changes,
    spending,
    failures,
    perItem,
  });
}

export async function assertNoWriteDuring<T>(params: {
  readonly dir: string;
  readonly store: Store;
  readonly scope: ReadScope;
  readonly itemIds: readonly string[];
  readonly fn: () => Promise<T>;
}): Promise<T> {
  const { dir, store, scope, itemIds, fn } = params;
  await store.settleJournal();
  const beforeTables = await snapshotAllTables(store, scope, itemIds);
  const beforeFiles = canonicalBytes(await snapshotDbFiles(dir));
  const result = await fn();
  const afterTables = await snapshotAllTables(store, scope, itemIds);
  const afterFiles = canonicalBytes(await snapshotDbFiles(dir));
  expect(afterTables).toBe(beforeTables);
  expect(afterFiles).toBe(beforeFiles);
  return result;
}

export function registerStoreRuleChangeRankAndP10Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A24/C-5: the rank table row by row — all 12 before/after pairs of different rank ' +
      'for set_rule, delete_rule, and undo',
    async () => {
      await withTempDir('olympus-store-a24-c-ranks-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const elevated = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'a24-c-ranks',
            reason: 'verify all 12 rank transitions',
          });
          let nowMs = Date.UTC(2026, 11, 9, 8, 0);
          let folderSeq = 0;

          const makeFreshFolder = async (): Promise<string> => {
            folderSeq += 1;
            const folder = await store.upsertFolder({
              account_id: accountId,
              external_id: `fld-rank-${folderSeq}`,
              grouping_kind: 'folder',
              name: `Rank Folder ${folderSeq}`,
            });
            return folder.id;
          };

          const setRank = async (folderId: string, rank: RuleRank): Promise<string | null> => {
            if (rank === 1) return null;
            nowMs += 100;
            const res = await store.applyOwnerRuleChange(
              {
                kind: 'set_rule',
                rule: {
                  target_kind: 'folder',
                  target_id: folderId,
                  rule_kind: 'tier',
                  tier: tierForRank(rank),
                  source_origin: 'dashboard',
                },
              },
              { tap: 'given', actor: 'owner_dashboard', op: `setup_rank_${rank}`, nowMs },
            );
            expect(res.status).toBe('applied');
            return res.status === 'applied' ? res.rule!.id : null;
          };

          const verifyTransition = async (
            change: OwnerRuleChange,
            beforeRank: RuleRank,
            afterRank: RuleRank,
          ): Promise<void> => {
            const expectedLowers = afterRank < beforeRank;
            const chk = await assertNoWriteDuring({
              dir,
              store,
              scope: elevated,
              itemIds: [],
              fn: () => store.checkOwnerRuleChange(change),
            });
            expect(chk).toEqual({ found: true, lowers: expectedLowers });

            nowMs += 100;
            if (expectedLowers) {
              const noneRes = await assertNoWriteDuring({
                dir,
                store,
                scope: elevated,
                itemIds: [],
                fn: () =>
                  store.applyOwnerRuleChange(change, {
                    tap: 'none',
                    actor: 'owner_agent',
                    op: `rank_${beforeRank}_to_${afterRank}_none`,
                    nowMs,
                  }),
              });
              expect(noneRes).toEqual({ status: 'needs_tap' });

              nowMs += 100;
              const givenRes = await store.applyOwnerRuleChange(change, {
                tap: 'given',
                actor: 'owner_agent',
                op: `rank_${beforeRank}_to_${afterRank}_given`,
                nowMs,
              });
              expect(givenRes.status).toBe('applied');
              if (givenRes.status === 'applied') {
                if (afterRank === 1) expect(givenRes.rule).toBeNull();
                else expect(givenRes.rule?.tier).toBe(tierForRank(afterRank));
              }
            } else {
              const noneRes = await store.applyOwnerRuleChange(change, {
                tap: 'none',
                actor: 'owner_agent',
                op: `rank_${beforeRank}_to_${afterRank}_raise`,
                nowMs,
              });
              expect(noneRes.status).toBe('applied');
              if (noneRes.status === 'applied') {
                if (afterRank === 1) expect(noneRes.rule).toBeNull();
                else expect(noneRes.rule?.tier).toBe(tierForRank(afterRank));
              }
            }
          };

          let checkedPairs = 0;
          for (const beforeRank of ALL_RANKS) {
            for (const afterRank of ALL_RANKS) {
              if (beforeRank === afterRank) continue;
              checkedPairs += 1;

              const directFolder = await makeFreshFolder();
              const existingRuleId = await setRank(directFolder, beforeRank);
              if (afterRank === 1) {
                expect(existingRuleId).not.toBeNull();
                await verifyTransition(
                  { kind: 'delete_rule', rule_id: existingRuleId! },
                  beforeRank,
                  afterRank,
                );
              } else {
                await verifyTransition(
                  {
                    kind: 'set_rule',
                    rule: {
                      target_kind: 'folder',
                      target_id: directFolder,
                      rule_kind: 'tier',
                      tier: tierForRank(afterRank),
                      source_origin: 'agent',
                    },
                  },
                  beforeRank,
                  afterRank,
                );
              }

              const undoFolder = await makeFreshFolder();
              const afterRuleId = await setRank(undoFolder, afterRank);
              nowMs += 100;
              const reverseChange: OwnerRuleChange =
                beforeRank === 1
                  ? { kind: 'delete_rule', rule_id: afterRuleId! }
                  : {
                      kind: 'set_rule',
                      rule: {
                        target_kind: 'folder',
                        target_id: undoFolder,
                        rule_kind: 'tier',
                        tier: tierForRank(beforeRank),
                        source_origin: 'dashboard',
                      },
                    };
              const prep = await store.applyOwnerRuleChange(reverseChange, {
                tap: 'given',
                actor: 'owner_dashboard',
                op: `prep_undo_${beforeRank}_to_${afterRank}`,
                nowMs,
              });
              expect(prep.status).toBe('applied');
              const undoChangeId = prep.status === 'applied' ? prep.change_id : '';
              await verifyTransition(
                { kind: 'undo', change_id: undoChangeId },
                beforeRank,
                afterRank,
              );

              const secondUndo: OwnerRuleChange = { kind: 'undo', change_id: undoChangeId };
              expect(await store.checkOwnerRuleChange(secondUndo)).toEqual({
                found: false,
                lowers: false,
              });
              expect(
                await assertNoWriteDuring({
                  dir,
                  store,
                  scope: elevated,
                  itemIds: [],
                  fn: () =>
                    store.applyOwnerRuleChange(secondUndo, {
                      tap: 'given',
                      actor: 'owner_agent',
                      op: 'second_undo',
                      nowMs: nowMs + 50,
                    }),
                }),
              ).toEqual({ status: 'not_found' });
            }
          }
          expect(checkedPairs).toBe(12);
        } finally {
          await store.close();
        }
      });
    },
  );

  test('A24/C-6: P10 — a Secret item is never lowered by set_rule, delete_rule, or undo even with tap given', async () => {
    await withTempDir('olympus-store-a24-c-p10-', async (dir) => {
      const store = await makeStore(dir, makeOptions());
      try {
        const accountId = await seedAccount(store);
        const privScope = createPrivateReadScope('a24-c-p10-priv');
        const secScope = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'a24-c-p10-sec',
          reason: 'verify Secret items remain invisible after every rule change',
        });
        const baseTs = Date.UTC(2026, 11, 9, 9, 0);

        const folder = await store.upsertFolder({
          account_id: accountId,
          external_id: 'fld-p10-secret',
          grouping_kind: 'folder',
          name: 'P10 Folder',
        });

        const screenedSecret = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-p10-screened',
          media_kind: 'text',
          title: 'Screened secret',
          body_text: `token ${SCRIPTED_SECRET_CANARY}`,
          body_hash: 'h-p10-screened',
          saved_at: baseTs,
          extract_status: 'ready',
          folder_ids: [folder.id],
        });
        expect(screenedSecret.tier).toBe(LEVEL_SECRET);

        const rulePromoted = await store.upsertItem({
          account_id: accountId,
          source: 'synthetic-source',
          external_id: 'ext-p10-rule-promoted',
          media_kind: 'text',
          title: 'Promoted to Secret',
          body_text: 'Clean body promoted to Secret by folder rule',
          body_hash: 'h-p10-promoted',
          saved_at: baseTs + 1000,
          extract_status: 'ready',
          folder_ids: [folder.id],
        });
        await settlePrivateViaJudge(store, rulePromoted.item_id, 'h-p10-promoted');

        const raiseToSecret = await store.applyOwnerRuleChange(
          {
            kind: 'set_rule',
            rule: {
              target_kind: 'folder',
              target_id: folder.id,
              rule_kind: 'tier',
              tier: LEVEL_SECRET,
              source_origin: 'dashboard',
            },
          },
          {
            tap: 'none',
            actor: 'owner_dashboard',
            op: 'raise_folder_secret',
            nowMs: baseTs + 2000,
          },
        );
        expect(raiseToSecret.status).toBe('applied');
        const secretRuleId = raiseToSecret.status === 'applied' ? raiseToSecret.rule!.id : '';
        const secretChangeId = raiseToSecret.status === 'applied' ? raiseToSecret.change_id : '';

        const assertBothStillSecret = async (): Promise<void> => {
          for (const id of [screenedSecret.item_id, rulePromoted.item_id]) {
            expect(await store.getItem(privScope, id)).toBeNull();
            expect(await store.getItem(secScope, id)).toBeNull();
          }
        };
        await assertBothStillSecret();

        const loweringAttempts: readonly OwnerRuleChange[] = [
          { kind: 'undo', change_id: secretChangeId },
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
          {
            kind: 'set_rule',
            rule: {
              target_kind: 'item',
              target_id: screenedSecret.item_id,
              rule_kind: 'tier',
              tier: LEVEL_PRIVATE,
              source_origin: 'dashboard',
            },
          },
          {
            kind: 'set_rule',
            rule: {
              target_kind: 'item',
              target_id: rulePromoted.item_id,
              rule_kind: 'tier',
              tier: LEVEL_SECURE,
              source_origin: 'dashboard',
            },
          },
          { kind: 'delete_rule', rule_id: secretRuleId },
        ];

        for (let i = 0; i < loweringAttempts.length; i += 1) {
          await store.applyOwnerRuleChange(loweringAttempts[i]!, {
            tap: 'given',
            actor: 'owner_dashboard',
            op: `p10_attempt_${i}`,
            nowMs: baseTs + 3000 + i * 100,
          });
          await assertBothStillSecret();
        }
      } finally {
        await store.close();
      }
    });
  });
}
