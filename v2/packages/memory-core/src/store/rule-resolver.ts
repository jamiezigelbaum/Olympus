// Single owner-rule precedence resolver (Plan 3.2, R8, R40, A5).
// Called by both single-item writes and bulk rule mutations via RuleLookup.

import type { Limits } from '../limits.ts';
import { LEVEL_SECURE, type Level, type OwnerRuleTargetKind, type TierSource } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';

export interface ItemRuleContext {
  readonly itemId: string;
  readonly accountId: string;
  readonly source: string;
  readonly parentItemId: string | null;
  readonly conversationId: string | null;
  readonly senderIdentityId: string | null;
  readonly folderIds: readonly string[];
  readonly personIds: readonly string[];
  readonly bodyHash: string | null;
  readonly senderPersonId?: string | null;
}

export interface ResolvedRuleTier {
  readonly tier: Level;
  readonly tierSource: 'manual' | 'owner_rule';
}

export interface ResolvedEffectiveTier {
  readonly tier: Level;
  readonly tierSource: TierSource;
  readonly tierModel: string | null;
  readonly judgeVersion: string | null;
  readonly judgedHash: string | null;
  readonly judgedAt: number | null;
}

type BucketKind = 'item' | 'folder' | 'conversation' | 'person' | 'account' | 'source';

export interface RuleLookup {
  readonly rules: Readonly<Record<BucketKind, Map<string, Level>>>;
  readonly hasAny: boolean;
  readonly folderCache: Map<string, Level | null>;
  readonly convCache: Map<string, Level | null>;
  readonly parentItemCache: Map<string, Level | null>;
}

interface VerdictRow {
  readonly level: Level;
  readonly judge_version: string;
  readonly tier_model: string;
  readonly judged_hash: string;
  readonly judged_at: number;
}

const NULL_VERDICT = { tierModel: null, judgeVersion: null, judgedHash: null, judgedAt: null };

export interface TierRuleRow {
  readonly id?: string;
  readonly target_kind: OwnerRuleTargetKind;
  readonly target_id: string;
  readonly tier: number;
}

export function buildRuleLookup(rows: readonly TierRuleRow[]): RuleLookup {
  const rules: Record<BucketKind, Map<string, Level>> = {
    item: new Map(),
    folder: new Map(),
    conversation: new Map(),
    person: new Map(),
    account: new Map(),
    source: new Map(),
  };
  for (const r of rows) {
    const k = r.target_kind;
    const bucket = rules[k === 'label' || k === 'tag' || k === 'notebook' ? 'folder' : k];
    const tier = Number(r.tier) as Level;
    const prev = bucket.get(r.target_id);
    if (prev === undefined || tier > prev) bucket.set(r.target_id, tier);
  }
  return {
    rules,
    hasAny: rows.length > 0,
    folderCache: new Map(),
    convCache: new Map(),
    parentItemCache: new Map(),
  };
}

export function loadRuleLookup(db: SqliteDatabase, limits: Limits): RuleLookup {
  const rows = db
    .prepare(
      'SELECT target_kind, target_id, tier FROM owner_rules ' +
        "WHERE rule_kind = 'tier' AND tier IS NOT NULL",
      'rule_load_all',
    )
    .all<TierRuleRow>(limits.TOTAL_MATCHING_CAP);
  return buildRuleLookup(rows);
}

function chainRuleCached(
  db: SqliteDatabase,
  table: 'conversations' | 'folders',
  startId: string,
  rules: ReadonlyMap<string, Level>,
  cache: Map<string, Level | null>,
): Level | null {
  if (rules.size === 0) return null;
  const hit = cache.get(startId);
  if (hit !== undefined) return hit;
  const pCol = table === 'conversations' ? 'parent_conversation_id' : 'parent_folder_id';
  const parentSt = db.prepare(`SELECT ${pCol} AS pid FROM ${table} WHERE id = ?`, 'rule_parent');
  const visited: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = startId;
  let found: Level | null = null;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const cached = cache.get(cur);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    const direct = rules.get(cur);
    visited.push(cur);
    if (direct !== undefined) {
      found = direct;
      break;
    }
    cur = parentSt.get<{ pid: string | null }>(cur)?.pid ?? null;
  }
  for (const id of visited) cache.set(id, found);
  return found;
}

function resolveParentItemRuleTierWithLookup(
  db: SqliteDatabase,
  parentItemId: string | null,
  lookup: RuleLookup,
): Level | null {
  if (!parentItemId || lookup.rules.item.size === 0) return null;
  const hit = lookup.parentItemCache.get(parentItemId);
  if (hit !== undefined) return hit;
  const st = db.prepare('SELECT parent_item_id AS pid FROM items WHERE id = ?', 'rule_parent_item');
  const seen = new Set<string>();
  let cur: string | null = parentItemId;
  let maxTier: Level | null = null;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const direct = lookup.rules.item.get(cur);
    if (direct !== undefined && (maxTier === null || direct > maxTier)) maxTier = direct;
    cur = st.get<{ pid: string | null }>(cur)?.pid ?? null;
  }
  lookup.parentItemCache.set(parentItemId, maxTier);
  return maxTier;
}

export function resolveParentItemRuleTier(
  db: SqliteDatabase,
  limits: Limits,
  parentItemId: string | null,
): Level | null {
  if (!parentItemId) return null;
  return resolveParentItemRuleTierWithLookup(db, parentItemId, loadRuleLookup(db, limits));
}

function resolveOwnRuleTierWithLookup(
  db: SqliteDatabase,
  lookup: RuleLookup,
  ctx: Omit<ItemRuleContext, 'parentItemId' | 'bodyHash'>,
): ResolvedRuleTier | null {
  if (!lookup.hasAny) return null;
  const itemTier = lookup.rules.item.get(ctx.itemId);
  if (itemTier !== undefined) return { tier: itemTier, tierSource: 'manual' };
  let maxGrp: Level | null = null;
  const take = (t: Level | null): void => {
    if (t !== null && (maxGrp === null || t > maxGrp)) maxGrp = t;
  };
  if (ctx.conversationId) {
    take(
      chainRuleCached(
        db,
        'conversations',
        ctx.conversationId,
        lookup.rules.conversation,
        lookup.convCache,
      ),
    );
  }
  if (lookup.rules.folder.size > 0) {
    for (const fid of ctx.folderIds) {
      take(chainRuleCached(db, 'folders', fid, lookup.rules.folder, lookup.folderCache));
    }
  }
  if (lookup.rules.person.size > 0) {
    for (const pid of ctx.personIds) take(lookup.rules.person.get(pid) ?? null);
    const senderPid =
      ctx.senderPersonId !== undefined
        ? ctx.senderPersonId
        : ctx.senderIdentityId
          ? (db
              .prepare('SELECT person_id FROM identities WHERE id = ?', 'rule_sender')
              .get<{ person_id: string }>(ctx.senderIdentityId)?.person_id ?? null)
          : null;
    if (senderPid) take(lookup.rules.person.get(senderPid) ?? null);
  }
  if (maxGrp !== null) return { tier: maxGrp, tierSource: 'owner_rule' };
  const acct = lookup.rules.account.get(ctx.accountId);
  if (acct !== undefined) return { tier: acct, tierSource: 'owner_rule' };
  const src = lookup.rules.source.get(ctx.source);
  return src !== undefined ? { tier: src, tierSource: 'owner_rule' } : null;
}

export function resolveOwnRuleTier(
  db: SqliteDatabase,
  limits: Limits,
  ctx: Omit<ItemRuleContext, 'parentItemId' | 'bodyHash'>,
): ResolvedRuleTier | null {
  return resolveOwnRuleTierWithLookup(db, loadRuleLookup(db, limits), ctx);
}

export function resolveEffectiveTierWithLookup(
  db: SqliteDatabase,
  lookup: RuleLookup,
  ctx: ItemRuleContext,
): ResolvedEffectiveTier {
  const own = resolveOwnRuleTierWithLookup(db, lookup, ctx);
  let base: ResolvedEffectiveTier;
  if (own) {
    base = { tier: own.tier, tierSource: own.tierSource, ...NULL_VERDICT };
  } else {
    const v =
      ctx.bodyHash !== null
        ? db
            .prepare(
              'SELECT level, judge_version, tier_model, judged_hash, judged_at ' +
                'FROM item_judge_verdicts WHERE item_id = ? AND judged_hash = ?',
              'rule_verdict',
            )
            .get<VerdictRow>(ctx.itemId, ctx.bodyHash)
        : undefined;
    base = v
      ? {
          tier: Number(v.level) as Level,
          tierSource: 'judge',
          tierModel: v.tier_model,
          judgeVersion: v.judge_version,
          judgedHash: v.judged_hash,
          judgedAt: v.judged_at,
        }
      : { tier: LEVEL_SECURE, tierSource: 'pending', ...NULL_VERDICT };
  }
  if (!ctx.parentItemId) return base;
  const pTier = resolveParentItemRuleTierWithLookup(db, ctx.parentItemId, lookup);
  if (
    pTier !== null &&
    (pTier > base.tier || (base.tierSource === 'pending' && pTier >= base.tier))
  ) {
    return { tier: pTier, tierSource: 'owner_rule', ...NULL_VERDICT };
  }
  return base;
}

export function resolveEffectiveTierForItem(
  db: SqliteDatabase,
  limits: Limits,
  ctx: ItemRuleContext,
): ResolvedEffectiveTier {
  return resolveEffectiveTierWithLookup(db, loadRuleLookup(db, limits), ctx);
}
