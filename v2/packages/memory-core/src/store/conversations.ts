// Single conversation external_id/alias resolver and atomic conversation join
// (L0 Amendments 18, 32 & 33).

import { randomUUID } from 'node:crypto';
import type {
  UpsertConversationInput,
  UpsertConversationParticipantsInput,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { LEVEL_SECRET, type Conversation } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import {
  hasActiveTierRuleForConversation,
  itemDescendantsCte,
  mergeTargetRules,
  recomputeTarget,
} from './rules.ts';

function mergeMetadataJson(
  existingJson: string | null | undefined,
  incomingJson: string | undefined,
): string | null {
  if (incomingJson === undefined) return null;
  try {
    const incoming = JSON.parse(incomingJson) as unknown;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return incomingJson;
    }
    const existing = existingJson ? (JSON.parse(existingJson) as unknown) : {};
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      return incomingJson;
    }
    return JSON.stringify({
      ...(existing as Record<string, unknown>),
      ...(incoming as Record<string, unknown>),
    });
  } catch {
    return incomingJson;
  }
}

const RAW_CONV_JID_RE = /@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)$/i;
const RAW_PHONE_TITLE_RE = /^\+?\d[\d\s\-()]{5,}$/;
const UNSAVED_WA_LID_RE = /^Unsaved WhatsApp contact\b/i;
const ATTACHMENT_FILENAME_TITLE_RE =
  /^(?:(?:IMG|VID|AUD|PTT|DOC|WA)[-_][A-Za-z0-9_-]+|[^\n/\\]{1,180}\.(?:jpe?g|png|gif|webp|heic|heif|bmp|tiff?|mp4|mov|m4v|avi|mkv|webm|mp3|m4a|ogg|opus|wav|aac|flac|pdf|docx?|xlsx?|pptx?|csv|txt|rtf|zip|tar|gz|7z|vcf|ics))$/i;

/** True when a conversation title is empty, an attachment filename, or a raw JID/phone/LID fallback. */
export function isFallbackConversationTitle(raw: string | null | undefined): boolean {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return true;
  return (
    RAW_CONV_JID_RE.test(s) ||
    UNSAVED_WA_LID_RE.test(s) ||
    RAW_PHONE_TITLE_RE.test(s) ||
    ATTACHMENT_FILENAME_TITLE_RE.test(s)
  );
}

function resolveRealDmNameForConversation(
  db: SqliteDatabase,
  conversationId: string,
): string | null {
  const partCandidates = db
    .prepare(
      `SELECT p.display_name
       FROM conversation_participants cp
       JOIN people p ON p.id = cp.person_id
       WHERE cp.conversation_id = ?
         AND p.is_owner = 0
         AND NOT EXISTS (
           SELECT 1 FROM owner_rules r
           WHERE r.rule_kind = 'tier' AND r.tier = ?
             AND r.target_kind = 'person' AND r.target_id = cp.person_id
         )
       ORDER BY LOWER(p.display_name) ASC, cp.person_id ASC
       LIMIT 5`,
      'conv_dm_title_candidates',
    )
    .all<{ display_name: string }>(5, conversationId, LEVEL_SECRET);
  const fromPart = partCandidates
    .map((c) => c.display_name.trim())
    .find((name) => !isFallbackConversationTitle(name));
  if (fromPart) return fromPart;

  // Fallback for migrated 1.x DMs whose items have sender_identity_id before any roster sync.
  const senderCandidates = db
    .prepare(
      `SELECT COALESCE(p.display_name, sid.display_name) AS display_name
       FROM items i
       JOIN identities sid ON sid.id = i.sender_identity_id
       LEFT JOIN people p ON p.id = sid.person_id
       WHERE i.conversation_id = ?
         AND i.status = 'live'
         AND i.tier != ?
         AND i.is_from_me = 0
         AND (p.is_owner IS NULL OR p.is_owner = 0)
         AND (
           sid.person_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM owner_rules r
             WHERE r.rule_kind = 'tier' AND r.tier = ?
               AND r.target_kind = 'person' AND r.target_id = sid.person_id
           )
         )
       ORDER BY COALESCE(i.authored_at, i.saved_at) DESC, i.id DESC
       LIMIT 10`,
      'conv_dm_title_item_senders',
    )
    .all<{ display_name: string | null }>(10, conversationId, LEVEL_SECRET, LEVEL_SECRET);
  for (const row of senderCandidates) {
    const clean = row.display_name?.trim() ?? '';
    if (!isFallbackConversationTitle(clean)) return clean;
  }
  return null;
}

/**
 * Heals existing DM conversations whose stored title is empty, a raw JID/phone, or an
 * attachment filename by resolving a real non-owner, non-Secret participant/sender name.
 */
export function backfillFallbackDmTitles(db: SqliteDatabase, pageSize: number): number {
  const selectDmStmt = db.prepare(
    `SELECT c.id, c.title
     FROM conversations c
     JOIN accounts a ON a.id = c.account_id
     WHERE c.kind = 'dm' AND c.id > ?
       AND NOT EXISTS (
         SELECT 1 FROM owner_rules r
         WHERE r.rule_kind = 'tier' AND r.tier = ?
           AND ((r.target_kind = 'conversation' AND r.target_id = c.id)
             OR (r.target_kind = 'account' AND r.target_id = c.account_id)
             OR (r.target_kind = 'source' AND r.target_id = a.source))
       )
     ORDER BY c.id ASC
     LIMIT ?`,
    'conv_dm_backfill_page',
  );
  const updateTitleStmt = db.prepare(
    'UPDATE conversations SET title = ? WHERE id = ?',
    'conv_dm_title_backfill',
  );
  let lastId = '';
  let updated = 0;
  for (;;) {
    const rows = selectDmStmt.all<{ readonly id: string; readonly title: string }>(
      pageSize,
      lastId,
      LEVEL_SECRET,
      pageSize,
    );
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1]!.id;
    const toFix = rows.filter((r) => isFallbackConversationTitle(r.title));
    if (toFix.length > 0) {
      db.transaction(() => {
        for (const row of toFix) {
          const realName = resolveRealDmNameForConversation(db, row.id);
          if (realName) {
            updateTitleStmt.run(realName, row.id);
            updated += 1;
          }
        }
      })();
    }
    if (rows.length < pageSize) break;
  }
  return updated;
}

const ROLE_RANK_CASE = `CASE role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 ELSE 1 END`;
const EXCL_ROLE_RANK_CASE = `CASE excluded.role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 ELSE 1 END`;

export function applyUpsertConversationParticipants(
  db: SqliteDatabase,
  input: UpsertConversationParticipantsInput,
): void {
  const now = input.updated_at ?? Date.now();
  db.transaction(() => {
    const dedup = new Map<
      string,
      { role: 'owner' | 'admin' | 'member'; joined_at: number | null }
    >();
    const rank = (r: 'owner' | 'admin' | 'member'): number =>
      r === 'owner' ? 3 : r === 'admin' ? 2 : 1;
    for (const p of input.participants) {
      const role = p.role ?? 'member';
      const joinedAt = typeof p.joined_at === 'number' ? p.joined_at : null;
      const prev = dedup.get(p.person_id);
      if (!prev) {
        dedup.set(p.person_id, { role, joined_at: joinedAt });
      } else {
        if (rank(role) > rank(prev.role)) prev.role = role;
        if (joinedAt !== null && (prev.joined_at === null || joinedAt < prev.joined_at)) {
          prev.joined_at = joinedAt;
        }
      }
    }
    const upsertStmt = db.prepare(
      `INSERT INTO conversation_participants(conversation_id, person_id, role, source, updated_at, joined_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, person_id) DO UPDATE SET
         role = CASE
           WHEN excluded.source = 'roster' THEN excluded.role
           WHEN conversation_participants.source = 'roster' THEN conversation_participants.role
           WHEN ${EXCL_ROLE_RANK_CASE} > ${ROLE_RANK_CASE.replace(/role/g, 'conversation_participants.role')}
             THEN excluded.role
           ELSE conversation_participants.role
         END,
         source = CASE
           WHEN conversation_participants.source = 'roster' OR excluded.source = 'roster'
             THEN 'roster'
           ELSE 'observed'
         END,
         updated_at = MAX(conversation_participants.updated_at, excluded.updated_at),
         joined_at = COALESCE(
           CASE
             WHEN conversation_participants.joined_at IS NOT NULL AND excluded.joined_at IS NOT NULL
               THEN MIN(conversation_participants.joined_at, excluded.joined_at)
             ELSE COALESCE(excluded.joined_at, conversation_participants.joined_at)
           END,
           conversation_participants.joined_at
         )`,
      'conv_part_upsert',
    );
    for (const [personId, entry] of dedup) {
      upsertStmt.run(
        input.conversation_id,
        personId,
        entry.role,
        input.source,
        now,
        entry.joined_at,
      );
    }
    if (input.source === 'roster' && input.replace_roster === true) {
      const keepIds = [...dedup.keys()];
      if (keepIds.length === 0) {
        db.prepare(
          "DELETE FROM conversation_participants WHERE conversation_id = ? AND source = 'roster'",
          'conv_part_prune_all',
        ).run(input.conversation_id);
      } else {
        const placeholders = keepIds.map(() => '?').join(',');
        db.prepare(
          `DELETE FROM conversation_participants
           WHERE conversation_id = ? AND source = 'roster' AND person_id NOT IN (${placeholders})`,
          'conv_part_prune',
        ).run(input.conversation_id, ...keepIds);
      }
    }
    // Backfill empty or raw-ID DM titles once a non-owner participant with a real display name is linked.
    const convRow = db
      .prepare('SELECT kind, title FROM conversations WHERE id = ?', 'conv_dm_title_check')
      .get<{ kind: string; title: string }>(input.conversation_id);
    if (convRow?.kind === 'dm' && isFallbackConversationTitle(convRow.title)) {
      const realName = resolveRealDmNameForConversation(db, input.conversation_id);
      if (realName) {
        db.prepare('UPDATE conversations SET title = ? WHERE id = ?', 'conv_dm_title_backfill').run(
          realName,
          input.conversation_id,
        );
      }
    }
  })();
}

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

const MOVED_ITEMS_CTE = itemDescendantsCte(
  'moved',
  'SELECT id FROM items WHERE conversation_id = ?',
  { follow: 'follows_conv' },
);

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

  mergeTargetRules(db, 'conversation', stay.id, go.id, now);
  moveItemsToConversation(db, stay.id, go.id, now);

  db.prepare(
    `INSERT INTO conversation_participants(conversation_id, person_id, role, source, updated_at, joined_at)
     SELECT ?, person_id, role, source, updated_at, joined_at
     FROM conversation_participants
     WHERE conversation_id = ?
     ON CONFLICT(conversation_id, person_id) DO UPDATE SET
       role = CASE
         WHEN ${EXCL_ROLE_RANK_CASE} > ${ROLE_RANK_CASE.replace(/role/g, 'conversation_participants.role')}
           THEN excluded.role
         ELSE conversation_participants.role
       END,
       source = CASE
         WHEN conversation_participants.source = 'roster' OR excluded.source = 'roster'
           THEN 'roster'
         ELSE 'observed'
       END,
       updated_at = MAX(conversation_participants.updated_at, excluded.updated_at),
       joined_at = CASE
         WHEN conversation_participants.joined_at IS NOT NULL AND excluded.joined_at IS NOT NULL
           THEN MIN(conversation_participants.joined_at, excluded.joined_at)
         ELSE COALESCE(conversation_participants.joined_at, excluded.joined_at)
       END`,
    'conv_join_merge_parts',
  ).run(stay.id, go.id);
  db.prepare(
    'DELETE FROM conversation_participants WHERE conversation_id = ?',
    'conv_join_del_parts',
  ).run(go.id);

  const mergedMeta = mergeMetadataJson(go.metadata_json, stay.metadata_json);
  if (mergedMeta !== null && mergedMeta !== stay.metadata_json) {
    db.prepare('UPDATE conversations SET metadata_json = ? WHERE id = ?', 'conv_join_meta').run(
      mergedMeta,
      stay.id,
    );
  }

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
      const incomingTrimmed = input.title.trim();
      const hasTitle =
        incomingTrimmed.length > 0 &&
        (!isFallbackConversationTitle(incomingTrimmed) ||
          isFallbackConversationTitle(primary.conversation.title))
          ? 1
          : 0;
      const mergedMetadata = mergeMetadataJson(
        primary.conversation.metadata_json,
        input.metadata_json,
      );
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
          mergedMetadata,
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
    if ((joined.length > 0 || parentChanged) && hasActiveTierRuleForConversation(db)) {
      recomputeTarget(db, limits, 'conversation', stay.id, now);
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
