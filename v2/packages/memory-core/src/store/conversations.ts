// Single conversation external_id/alias resolver and atomic conversation join
// (L0 Amendments 18, 32 & 33).

import { randomUUID } from 'node:crypto';
import type { UpsertConversationInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { LEVEL_PRIVATE, type Conversation } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { recomputeConversationSubtree } from './rules.ts';

export interface ResolvedConversation {
  readonly conversation: Conversation;
  readonly viaAlias: boolean;
}

/** Sole resolver of `(account_id, external_id)` across canonical ids and aliases; reads one row. */
export function resolveConversationByExternalId(
  db: SqliteDatabase,
  accountId: string,
  externalId: string,
): ResolvedConversation | null {
  const row = db
    .prepare(
      `SELECT c.*, 0 AS _via_alias
       FROM conversations c
       WHERE c.account_id = ? AND c.external_id = ?
       UNION ALL
       SELECT c.*, 1 AS _via_alias
       FROM conversation_aliases ca
       JOIN conversations c ON c.id = ca.conversation_id
       WHERE ca.account_id = ? AND ca.external_id = ?
       ORDER BY _via_alias DESC
       LIMIT 1`,
      'conv_res_one',
    )
    .get<Conversation & { readonly _via_alias: number }>(
      accountId,
      externalId,
      accountId,
      externalId,
    );
  if (!row) return null;
  const { _via_alias, ...conversation } = row;
  return { conversation, viaAlias: Number(_via_alias) === 1 };
}

const RANK_SQL = (col: string): string =>
  `CASE WHEN ${col} IS NULL THEN 1 WHEN ${col} = ${LEVEL_PRIVATE} THEN 0 ELSE ${col} END`;

function mergeConversationRules(
  db: SqliteDatabase,
  stayId: string,
  goId: string,
  now: number,
): void {
  // 1. If `go` has no tier rule and `stay` has a Private rule, no-rule (rank 1) wins over Private (0).
  db.prepare(
    `DELETE FROM owner_rules
     WHERE target_kind = 'conversation' AND target_id = ? AND rule_kind = 'tier'
       AND tier = ${LEVEL_PRIVATE}
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules g
         WHERE g.target_kind = 'conversation' AND g.target_id = ? AND g.rule_kind = 'tier'
       )`,
    'conv_join_tier_drop_priv',
  ).run(stayId, goId);

  // 2. If both have a tier rule and `go` outranks `stay`, raise `stay` from `go`.
  db.prepare(
    `UPDATE owner_rules
     SET tier = (SELECT g.tier FROM owner_rules g
                 WHERE g.target_kind = 'conversation' AND g.target_id = ? AND g.rule_kind = 'tier'),
         value_json = (SELECT g.value_json FROM owner_rules g
                       WHERE g.target_kind = 'conversation' AND g.target_id = ? AND g.rule_kind = 'tier'),
         source_origin = (SELECT g.source_origin FROM owner_rules g
                          WHERE g.target_kind = 'conversation' AND g.target_id = ? AND g.rule_kind = 'tier'),
         updated_at = ?
     WHERE target_kind = 'conversation' AND target_id = ? AND rule_kind = 'tier'
       AND EXISTS (
         SELECT 1 FROM owner_rules g
         WHERE g.target_kind = 'conversation' AND g.target_id = ? AND g.rule_kind = 'tier'
           AND ${RANK_SQL('g.tier')} > ${RANK_SQL('owner_rules.tier')}
       )`,
    'conv_join_rule_raise',
  ).run(goId, goId, goId, now, stayId, goId);

  // 3. If only `go` has a tier rule and it outranks no-rule (> Private), move it to `stay`.
  db.prepare(
    `UPDATE owner_rules SET target_id = ?, updated_at = ?
     WHERE target_kind = 'conversation' AND target_id = ? AND rule_kind = 'tier'
       AND tier IS NOT NULL AND tier > ${LEVEL_PRIVATE}
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules s
         WHERE s.target_kind = 'conversation' AND s.target_id = ? AND s.rule_kind = 'tier'
       )`,
    'conv_join_tier_move',
  ).run(stayId, now, goId, stayId);

  // 4. Move non-tier conversation rules when `stay` does not already hold that `rule_kind`.
  db.prepare(
    `UPDATE owner_rules SET target_id = ?, updated_at = ?
     WHERE target_kind = 'conversation' AND target_id = ? AND rule_kind != 'tier'
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules s
         WHERE s.target_kind = 'conversation' AND s.target_id = ? AND s.rule_kind = owner_rules.rule_kind
       )`,
    'conv_join_rule_move',
  ).run(stayId, now, goId, stayId);

  // 5. Remove any remaining rules targeting `goId`.
  db.prepare(
    "DELETE FROM owner_rules WHERE target_kind = 'conversation' AND target_id = ?",
    'conv_join_rule_del',
  ).run(goId);
}

const MOVED_ITEMS_CTE =
  'WITH RECURSIVE moved(id) AS (' +
  'SELECT id FROM items WHERE conversation_id = ? ' +
  'UNION ' +
  'SELECT i.id FROM items i ' +
  'JOIN moved m ON i.parent_item_id = m.id ' +
  'JOIN child_inheritance ci ON ci.item_id = i.id AND ci.follows_conv = 1)';

/**
 * Sole function that moves a conversation's items (and following descendants) to another
 * conversation, dropping any chunk with a moved member so derived embed work re-queues.
 */
function moveItemsToConversation(
  db: SqliteDatabase,
  stayId: string,
  goId: string,
  now: number,
): void {
  db.prepare(
    `${MOVED_ITEMS_CTE}
     DELETE FROM chunks
     WHERE item_id IN (SELECT id FROM moved)
        OR id IN (SELECT chunk_id FROM chunk_members WHERE item_id IN (SELECT id FROM moved))`,
    'conv_join_del_chunks',
  ).run(goId);
  db.prepare(
    `${MOVED_ITEMS_CTE}
     UPDATE items SET conversation_id = ?, updated_at = ?
     WHERE id IN (SELECT id FROM moved)`,
    'conv_join_move_items',
  ).run(goId, stayId, now);
}

function joinConversationInto(
  db: SqliteDatabase,
  stay: Conversation,
  go: Conversation,
  now: number,
): Conversation {
  let nextParent = stay.parent_conversation_id;
  if (stay.parent_conversation_id === go.id) {
    nextParent = go.parent_conversation_id === stay.id ? null : go.parent_conversation_id;
    db.prepare(
      'UPDATE conversations SET parent_conversation_id = ? WHERE id = ?',
      'conv_join_lift_parent',
    ).run(nextParent, stay.id);
  }
  db.prepare(
    'UPDATE conversations SET parent_conversation_id = ? WHERE parent_conversation_id = ? AND id != ?',
    'conv_join_reparent',
  ).run(stay.id, go.id, stay.id);

  mergeConversationRules(db, stay.id, go.id, now);
  moveItemsToConversation(db, stay.id, go.id, now);

  let nextLastItemAt = stay.last_item_at;
  if (go.last_item_at !== null) {
    if (nextLastItemAt === null || go.last_item_at > nextLastItemAt) {
      nextLastItemAt = go.last_item_at;
    }
    db.prepare(
      `UPDATE conversations
       SET last_item_at = CASE WHEN last_item_at IS NULL OR ? > last_item_at THEN ? ELSE last_item_at END
       WHERE id = ?`,
      'conv_join_last_at',
    ).run(go.last_item_at, go.last_item_at, stay.id);
  }

  db.prepare(
    'UPDATE conversation_aliases SET conversation_id = ? WHERE conversation_id = ?',
    'conv_join_repoint_aliases',
  ).run(stay.id, go.id);
  db.prepare(
    'INSERT OR REPLACE INTO conversation_aliases(account_id, external_id, conversation_id) VALUES (?, ?, ?)',
    'conv_join_rec_go_ext',
  ).run(stay.account_id, go.external_id, stay.id);
  db.prepare('DELETE FROM conversations WHERE id = ?', 'conv_join_del_go').run(go.id);
  return {
    ...stay,
    parent_conversation_id: nextParent,
    last_item_at: nextLastItemAt,
  };
}

export function applyUpsertConversation(
  db: SqliteDatabase,
  limits: Limits,
  input: UpsertConversationInput,
): Conversation {
  const now = Date.now();
  return db.transaction(() => {
    const aliases = [...new Set(input.alias_external_ids ?? [])];
    if (aliases.includes(input.external_id)) {
      throw new Error(`Conversation alias cannot equal external_id: ${input.external_id}`);
    }

    const primary = resolveConversationByExternalId(db, input.account_id, input.external_id);
    const prevParentId = primary ? primary.conversation.parent_conversation_id : null;
    const stayKind = primary
      ? primary.viaAlias
        ? primary.conversation.kind
        : input.kind
      : input.kind;

    const toJoinById = new Map<string, Conversation>();
    for (const alias of aliases) {
      const resolved = resolveConversationByExternalId(db, input.account_id, alias);
      if (!resolved) continue;
      if (primary && resolved.conversation.id === primary.conversation.id) continue;
      if (resolved.conversation.kind !== stayKind) {
        throw new Error(
          `Cannot join conversations of different kind (${stayKind} vs ${resolved.conversation.kind})`,
        );
      }
      toJoinById.set(resolved.conversation.id, resolved.conversation);
    }

    let stay: Conversation;
    if (primary && primary.viaAlias) {
      if (input.last_item_at !== undefined && input.last_item_at !== null) {
        stay = db
          .prepare(
            `UPDATE conversations
             SET last_item_at = CASE WHEN last_item_at IS NULL OR ? > last_item_at THEN ? ELSE last_item_at END
             WHERE id = ? RETURNING *`,
            'conv_alias_touch',
          )
          .get<Conversation>(input.last_item_at, input.last_item_at, primary.conversation.id)!;
      } else {
        stay = primary.conversation;
      }
    } else if (primary) {
      const hasTitle = input.title.trim().length > 0 ? 1 : 0;
      stay = db
        .prepare(
          `UPDATE conversations SET
             parent_conversation_id = CASE WHEN ? = 1 THEN ? ELSE parent_conversation_id END,
             kind = ?,
             title = CASE WHEN ? = 1 THEN ? ELSE title END,
             last_item_at = CASE WHEN ? = 1 THEN ? ELSE last_item_at END,
             metadata_json = COALESCE(?, metadata_json)
           WHERE id = ? RETURNING *`,
          'conv_update_own',
        )
        .get<Conversation>(
          input.parent_conversation_id !== undefined ? 1 : 0,
          input.parent_conversation_id ?? null,
          input.kind,
          hasTitle,
          input.title,
          input.last_item_at !== undefined ? 1 : 0,
          input.last_item_at ?? null,
          input.metadata_json ?? null,
          primary.conversation.id,
        )!;
    } else {
      stay = db
        .prepare(
          `INSERT INTO conversations(id, account_id, external_id, parent_conversation_id,
             kind, title, last_item_at, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          'conv_insert_new',
        )
        .get<Conversation>(
          input.id ?? randomUUID(),
          input.account_id,
          input.external_id,
          input.parent_conversation_id ?? null,
          input.kind,
          input.title,
          input.last_item_at ?? null,
          input.metadata_json ?? '{}',
        )!;
    }

    const joined = [...toJoinById.values()];
    for (const go of joined) {
      stay = joinConversationInto(db, stay, go, now);
    }
    const parentChanged =
      primary !== null && !primary.viaAlias && prevParentId !== stay.parent_conversation_id;
    if (joined.length > 0 || parentChanged) {
      recomputeConversationSubtree(db, limits, stay.id, now);
    }

    if (aliases.length > 0) {
      const insAlias = db.prepare(
        'INSERT OR REPLACE INTO conversation_aliases(account_id, external_id, conversation_id) VALUES (?, ?, ?)',
        'conv_alias_ins',
      );
      for (const alias of aliases) {
        if (alias !== stay.external_id) {
          insAlias.run(input.account_id, alias, stay.id);
        }
      }
    }

    return db
      .prepare('SELECT * FROM conversations WHERE id = ?', 'conv_get_final')
      .get<Conversation>(stay.id)!;
  })();
}
