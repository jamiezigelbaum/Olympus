// Single conversation external_id/alias resolver and atomic conversation join (L0 Amendment 18).

import { randomUUID } from 'node:crypto';
import type { UpsertConversationInput } from '../contracts/store.ts';
import type { Conversation, OwnerRule } from '../types.ts';
import { deleteChunksForMembers } from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import { parseJsonObject } from './helpers.ts';
import { queryItemDescendants, recomputeConversationSubtree } from './rules.ts';
import { createVectorOps, type VectorOps } from './vectors.ts';

export interface ResolvedConversation {
  readonly conversation: Conversation;
  readonly viaAlias: boolean;
}

export interface UpsertConversationOutcome {
  readonly conversation: Conversation;
  readonly vectorOps: VectorOps;
}

const ALIAS_TABLE_DBS = new WeakSet<SqliteDatabase>();

function hasAliasTable(db: SqliteDatabase): boolean {
  if (ALIAS_TABLE_DBS.has(db)) return true;
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'conversation_aliases'",
      'conv_has_aliases',
    )
    .get<{ ok: number }>();
  if (row !== undefined) {
    ALIAS_TABLE_DBS.add(db);
    return true;
  }
  return false;
}

/** Sole resolver of `(account_id, external_id)` across canonical ids and recorded aliases. */
export function resolveConversationByExternalId(
  db: SqliteDatabase,
  accountId: string,
  externalId: string,
): ResolvedConversation | null {
  const direct = db
    .prepare(
      'SELECT * FROM conversations WHERE account_id = ? AND external_id = ?',
      'conv_res_direct',
    )
    .get<Conversation>(accountId, externalId);
  if (direct) return { conversation: direct, viaAlias: false };
  if (!hasAliasTable(db)) return null;
  const aliased = db
    .prepare(
      `SELECT c.*
       FROM conversation_aliases ca
       JOIN conversations c ON c.id = ca.conversation_id
       WHERE ca.account_id = ? AND ca.external_id = ?`,
      'conv_res_alias',
    )
    .get<Conversation>(accountId, externalId);
  return aliased ? { conversation: aliased, viaAlias: true } : null;
}

function mergeParticipantsJson(stayRaw: string, goRaw: string): string | null {
  const goObj = parseJsonObject(goRaw);
  const goParts = goObj.participants;
  if (!Array.isArray(goParts) || goParts.length === 0) return null;
  const stayObj = parseJsonObject(stayRaw);
  const stayParts = Array.isArray(stayObj.participants) ? stayObj.participants : [];
  const seen = new Set(stayParts.map((p) => JSON.stringify(p)));
  const merged = [...stayParts];
  for (const part of goParts) {
    const key = JSON.stringify(part);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(part);
    }
  }
  return JSON.stringify({ ...stayObj, participants: merged });
}

function mergeConversationRules(
  db: SqliteDatabase,
  stayId: string,
  goId: string,
  now: number,
): void {
  const goRules = db
    .prepare(
      "SELECT * FROM owner_rules WHERE target_kind = 'conversation' AND target_id = ?",
      'conv_join_rules_go',
    )
    .all<OwnerRule>(goId);
  if (goRules.length === 0) return;

  const findStay = db.prepare(
    "SELECT * FROM owner_rules WHERE target_kind = 'conversation' AND target_id = ? AND rule_kind = ?",
    'conv_join_rule_stay',
  );
  const moveRule = db.prepare(
    'UPDATE owner_rules SET target_id = ?, updated_at = ? WHERE id = ?',
    'conv_join_rule_move',
  );
  const raiseRule = db.prepare(
    'UPDATE owner_rules SET tier = ?, value_json = ?, source_origin = ?, updated_at = ? WHERE id = ?',
    'conv_join_rule_raise',
  );
  const delRule = db.prepare('DELETE FROM owner_rules WHERE id = ?', 'conv_join_rule_del');

  for (const goRule of goRules) {
    const stayRule = findStay.get<OwnerRule>(stayId, goRule.rule_kind);
    if (!stayRule) {
      moveRule.run(stayId, now, goRule.id);
      continue;
    }
    if (
      goRule.rule_kind === 'tier' &&
      goRule.tier !== null &&
      (stayRule.tier === null || Number(goRule.tier) > Number(stayRule.tier))
    ) {
      raiseRule.run(goRule.tier, goRule.value_json, goRule.source_origin, now, stayRule.id);
    }
    delRule.run(goRule.id);
  }
}

/**
 * Sole function that moves a conversation's items (and following descendants) to another
 * conversation, dropping any chunk with a moved member so derived embed work re-queues.
 */
function moveItemsToConversation(
  db: SqliteDatabase,
  stayId: string,
  goId: string,
  now: number,
  vectorOps: VectorOps,
): void {
  const direct = db
    .prepare('SELECT id FROM items WHERE conversation_id = ?', 'conv_join_items')
    .all<{ id: string }>(goId);
  if (direct.length === 0) return;

  const movedIds = new Set<string>();
  for (const row of direct) {
    movedIds.add(row.id);
    const follows = new Set<string>([row.id]);
    for (const desc of queryItemDescendants(db, row.id)) {
      if (desc.follows_conv === 1 && follows.has(desc.parent_item_id)) {
        follows.add(desc.id);
        movedIds.add(desc.id);
      }
    }
  }

  deleteChunksForMembers(db, [...movedIds], vectorOps);
  const updItem = db.prepare(
    'UPDATE items SET conversation_id = ?, updated_at = ? WHERE id = ?',
    'conv_join_move_item',
  );
  for (const id of movedIds) {
    updItem.run(stayId, now, id);
  }
}

function joinConversationInto(
  db: SqliteDatabase,
  stay: Conversation,
  go: Conversation,
  now: number,
  vectorOps: VectorOps,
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
  moveItemsToConversation(db, stay.id, go.id, now, vectorOps);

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
  let nextMetaJson = stay.metadata_json;
  const mergedMeta = mergeParticipantsJson(stay.metadata_json, go.metadata_json);
  if (mergedMeta !== null) {
    nextMetaJson = mergedMeta;
    db.prepare('UPDATE conversations SET metadata_json = ? WHERE id = ?', 'conv_join_meta').run(
      mergedMeta,
      stay.id,
    );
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
    metadata_json: nextMetaJson,
  };
}

export function applyUpsertConversation(
  db: SqliteDatabase,
  input: UpsertConversationInput,
): UpsertConversationOutcome {
  const now = Date.now();
  const vectorOps = createVectorOps();
  const conversation = db.transaction(() => {
    const aliases = [...new Set(input.alias_external_ids ?? [])];
    if (aliases.includes(input.external_id)) {
      throw new Error(`Conversation alias cannot equal external_id: ${input.external_id}`);
    }

    const primary = resolveConversationByExternalId(db, input.account_id, input.external_id);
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
      stay = db
        .prepare(
          `UPDATE conversations SET
             parent_conversation_id = CASE WHEN ? = 1 THEN ? ELSE parent_conversation_id END,
             kind = ?,
             title = ?,
             last_item_at = CASE WHEN ? = 1 THEN ? ELSE last_item_at END,
             metadata_json = COALESCE(?, metadata_json)
           WHERE id = ? RETURNING *`,
          'conv_update_own',
        )
        .get<Conversation>(
          input.parent_conversation_id !== undefined ? 1 : 0,
          input.parent_conversation_id ?? null,
          input.kind,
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
      stay = joinConversationInto(db, stay, go, now, vectorOps);
    }
    if (joined.length > 0) {
      recomputeConversationSubtree(db, stay.id, now, vectorOps);
    }

    if (aliases.length > 0 && hasAliasTable(db)) {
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

  return { conversation, vectorOps };
}
