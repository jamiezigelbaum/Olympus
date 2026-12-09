// Temp-dir file-backed L0 Store + Verbs test harness used only when L1/L10 are not yet merged on v2-m1.

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertMintedReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Account,
  type Change,
  type Chunk,
  type Conversation,
  type DisambiguationCandidate,
  type Edge,
  type Folder,
  type Identity,
  type Item,
  type ItemFilter,
  type Level,
  type OpenStore,
  type OwnerRule,
  type PeopleExclusion,
  type Person,
  type ReadItemPayload,
  type ReadScope,
  type ScopedItem,
  type Spending,
  type Store,
  type StoreDeps,
  type StoreFtsHit,
  type TierSource,
  type UpsertItemInput,
  type UpsertItemResult,
  type Verbs,
  type VerbsDeps,
  type WorkFailure,
} from '../../../../memory-core/src/index.ts';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function norm(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

interface StoredItemRow extends Item {
  folder_ids: string[];
  judged_tier: Level | null;
}

export const openLocalFallbackStore: OpenStore = async (
  dataDir: string,
  deps: StoreDeps,
): Promise<Store> => {
  await mkdir(dataDir, { recursive: true });
  const statePath = join(dataDir, 'fallback-store.json');

  const accounts = new Map<string, Account>();
  const conversations = new Map<string, Conversation>();
  const folders = new Map<string, Folder>();
  const people = new Map<string, Person>();
  const identities = new Map<string, Identity>();
  const exclusions: PeopleExclusion[] = [];
  const items = new Map<string, StoredItemRow>();
  const chunksByItem = new Map<string, Chunk[]>();
  const edges: Edge[] = [];
  const rules = new Map<string, OwnerRule>();
  const changes = new Map<string, Change>();
  const workFailures = new Map<string, WorkFailure>();
  const spendings: Spending[] = [];

  const persist = async (): Promise<void> => {
    await writeFile(
      statePath,
      JSON.stringify({
        accounts: Array.from(accounts.values()),
        items: Array.from(items.values()),
        rules: Array.from(rules.values()),
        changes: Array.from(changes.values()),
      }),
      'utf8',
    );
  };

  const resolveItemTier = (
    row: StoredItemRow,
  ): { readonly tier: Level; readonly tier_source: TierSource } => {
    if (row.tier_source === 'secret_screen' || row.tier === LEVEL_SECRET) {
      return { tier: LEVEL_SECRET, tier_source: 'secret_screen' };
    }
    const allRules = Array.from(rules.values()).filter(
      (r) => r.rule_kind === 'tier' && r.tier !== null,
    );
    const itemRule = allRules.find((r) => r.target_kind === 'item' && r.target_id === row.id);
    if (itemRule && itemRule.tier !== null) {
      return { tier: itemRule.tier, tier_source: 'owner_rule' };
    }
    const matchingGroupRules = allRules.filter(
      (r) =>
        (r.target_kind === 'conversation' && row.conversation_id === r.target_id) ||
        ((r.target_kind === 'folder' ||
          r.target_kind === 'label' ||
          r.target_kind === 'tag' ||
          r.target_kind === 'notebook') &&
          row.folder_ids.includes(r.target_id)) ||
        (r.target_kind === 'account' && row.account_id === r.target_id) ||
        (r.target_kind === 'source' && row.source === r.target_id),
    );
    if (matchingGroupRules.length > 0) {
      const highest = Math.max(...matchingGroupRules.map((r) => r.tier!)) as Level;
      return { tier: highest, tier_source: 'owner_rule' };
    }
    if (row.judged_tier !== null) {
      return { tier: row.judged_tier, tier_source: 'judge' };
    }
    return { tier: LEVEL_SECURE, tier_source: 'pending' };
  };

  const reevaluateAllItems = (): number => {
    let affected = 0;
    for (const [id, row] of items.entries()) {
      if (row.status !== 'live' || row.tier === LEVEL_SECRET) continue;
      const next = resolveItemTier(row);
      if (next.tier !== row.tier || next.tier_source !== row.tier_source) {
        items.set(id, { ...row, tier: next.tier, tier_source: next.tier_source });
        affected += 1;
      }
    }
    return affected;
  };

  const matchesFilter = (row: StoredItemRow, filter?: ItemFilter): boolean => {
    if (!filter) return true;
    if (filter.source) {
      const sources = Array.isArray(filter.source) ? filter.source : [filter.source];
      if (!sources.includes(row.source)) return false;
    }
    if (filter.account_id && row.account_id !== filter.account_id) return false;
    if (filter.conversation_id && row.conversation_id !== filter.conversation_id) return false;
    if (filter.parent_item_id && row.parent_item_id !== filter.parent_item_id) return false;
    if (filter.from_me !== undefined && row.is_from_me !== filter.from_me) return false;
    if (filter.media_kind) {
      const kinds = Array.isArray(filter.media_kind) ? filter.media_kind : [filter.media_kind];
      if (!kinds.includes(row.media_kind)) return false;
    }
    if (filter.folder && !row.folder_ids.includes(filter.folder)) return false;
    return true;
  };

  const toScopedItem = (scope: ReadScope, row: StoredItemRow): ScopedItem => {
    const withheld = row.tier > scope.maxLevel;
    const conv = row.conversation_id ? conversations.get(row.conversation_id) : null;
    const folderNames = row.folder_ids
      .map((fid) => folders.get(fid)?.name)
      .filter((name): name is string => Boolean(name));
    return {
      ...row,
      body_text: withheld ? null : row.body_text,
      content_withheld: withheld,
      resolved_sender: null,
      conversation_title: conv?.title ?? null,
      folder_names: folderNames,
    };
  };

  const visibleLiveItems = (filter?: ItemFilter): StoredItemRow[] =>
    Array.from(items.values()).filter(
      (row) => row.status === 'live' && row.tier < LEVEL_SECRET && matchesFilter(row, filter),
    );

  const store: Store = {
    async close() {
      await persist();
    },

    async settleJournal() {
      return { clear_owed_since: null };
    },

    async upsertItem(input: UpsertItemInput): Promise<UpsertItemResult> {
      const part = input.part ?? 'default';
      const itemId = sha256(
        `${input.account_id}:${input.source}:${part}:${input.external_id}`,
      ).slice(0, 24);
      const existing = items.get(itemId);
      const now = Date.now();
      const bodyText = input.body_text ?? null;
      const bodyHash = input.body_hash ?? (bodyText !== null ? sha256(bodyText) : null);
      const bodyChanged = existing ? existing.body_hash !== bodyHash : true;
      const metadata = input.metadata_json
        ? (JSON.parse(input.metadata_json) as Record<string, unknown>)
        : null;
      const screen = deps.secretScreen.screen({
        title: input.title ?? null,
        body_text: bodyText,
        metadata,
      });

      const status = input.status ?? 'live';
      const isSecret = screen.secret_detected || existing?.tier === LEVEL_SECRET;
      const row: StoredItemRow = {
        id: itemId,
        account_id: input.account_id,
        source: input.source,
        part,
        external_id: input.external_id,
        parent_item_id: input.parent_item_id ?? null,
        conversation_id: input.conversation_id ?? null,
        media_kind: input.media_kind,
        message_kind: input.message_kind === 'edit' ? 'message' : (input.message_kind ?? 'message'),
        title: screen.masked_title,
        sender_identity_id: input.sender_identity_id ?? null,
        is_from_me: input.is_from_me ?? false,
        forwarded_from: input.forwarded_from ?? null,
        quoted_author: input.quoted_author ?? null,
        canonical_url: input.canonical_url ?? null,
        body_text: isSecret || status !== 'live' ? null : bodyText,
        body_hash: bodyHash,
        authored_at: input.authored_at ?? null,
        saved_at: existing ? existing.saved_at : (input.saved_at ?? now),
        saved_at_estimated: input.saved_at_estimated ?? false,
        updated_at: now,
        status,
        superseded_by: input.superseded_by ?? null,
        deleted_at: input.deleted_at ?? null,
        tier: isSecret ? LEVEL_SECRET : LEVEL_SECURE,
        tier_source: isSecret ? 'secret_screen' : 'pending',
        tier_model: null,
        judge_version: null,
        judged_hash: bodyChanged ? null : (existing?.judged_hash ?? null),
        judged_at: bodyChanged ? null : (existing?.judged_at ?? null),
        screened_hash: bodyHash,
        extract_status: input.extract_status ?? 'pending',
        extract_partial: input.extract_partial ?? false,
        extract_model: input.extract_model ?? null,
        extract_error: input.extract_error ?? null,
        metadata_json: screen.masked_metadata ? JSON.stringify(screen.masked_metadata) : '{}',
        folder_ids: [...(input.folder_ids ?? [])],
        judged_tier: bodyChanged ? null : (existing?.judged_tier ?? null),
      };

      const resolved = resolveItemTier(row);
      const finalRow: StoredItemRow = {
        ...row,
        tier: resolved.tier,
        tier_source: resolved.tier_source,
      };
      items.set(itemId, finalRow);

      let purged = false;
      let chunksReplaced = false;
      if (isSecret || status !== 'live') {
        chunksByItem.delete(itemId);
        purged = true;
      } else if (input.chunks) {
        chunksByItem.set(
          itemId,
          input.chunks.map((c) => ({
            id: c.id ?? `chk_${randomUUID()}`,
            item_id: itemId,
            last_item_id: c.last_item_id ?? null,
            chunk_index: c.chunk_index,
            start_char: c.start_char,
            end_char: c.end_char,
            heading: c.heading ?? null,
            text: c.text,
            text_hash: c.text_hash,
            media_path: c.media_path ?? null,
            media_sha256: c.media_sha256 ?? null,
            embedding: c.embedding ?? null,
            embedding_model: c.embedding_model ?? null,
            embedding_dim: c.embedding_dim ?? null,
            index_version: c.index_version,
            created_at: now,
          })),
        );
        chunksReplaced = true;
      }

      await persist();
      return {
        item_id: itemId,
        tier: finalRow.tier,
        tier_source: finalRow.tier_source,
        saved_at: finalRow.saved_at,
        body_hash: finalRow.body_hash,
        screened_hash: finalRow.screened_hash,
        secret_detected: screen.secret_detected,
        created: !existing,
        body_changed: bodyChanged,
        chunks_replaced: chunksReplaced,
        purged_derived: purged,
        released_media_sha256s: [],
      };
    },

    async recordJudgeVerdict(input) {
      const row = items.get(input.item_id);
      if (
        !row ||
        row.body_hash !== input.judged_hash ||
        (row.tier_source !== 'pending' && row.tier_source !== 'judge')
      ) {
        return {
          applied: false,
          item_id: input.item_id,
          tier: row?.tier ?? LEVEL_SECURE,
          tier_source: row?.tier_source ?? 'pending',
        };
      }
      const next: StoredItemRow = {
        ...row,
        tier: input.level,
        tier_source: 'judge',
        tier_model: input.model,
        judge_version: input.judge_version,
        judged_hash: input.judged_hash,
        judged_at: input.judged_at ?? Date.now(),
        judged_tier: input.level,
      };
      items.set(input.item_id, next);
      await persist();
      return {
        applied: true,
        item_id: input.item_id,
        tier: next.tier,
        tier_source: next.tier_source,
      };
    },

    async recordExtractResult(input) {
      const existing = items.get(input.item_id);
      if (!existing) throw new Error(`Item not found: ${input.item_id}`);
      return store.upsertItem({
        account_id: existing.account_id,
        source: existing.source,
        part: existing.part,
        external_id: existing.external_id,
        media_kind: existing.media_kind,
        title: existing.title,
        body_text: input.body_text ?? existing.body_text,
        body_hash: input.body_hash ?? existing.body_hash,
        extract_status: input.extract_status,
        extract_partial: input.extract_partial,
        extract_model: input.extract_model,
        extract_error: input.extract_error,
        chunks: input.chunks,
      });
    },

    async importSettledItem(input) {
      return store.upsertItem(input);
    },

    async replaceChunks(input) {
      const row = items.get(input.item_id);
      if (!row || row.body_hash !== input.expected_body_hash) {
        return { applied: false, reason: 'stale_body', released_media_sha256s: [] };
      }
      if (row.status !== 'live' || row.tier === LEVEL_SECRET) {
        return { applied: false, reason: 'member_not_eligible', released_media_sha256s: [] };
      }
      const now = Date.now();
      chunksByItem.set(
        input.item_id,
        input.chunks.map((c) => ({
          id: c.id ?? `chk_${randomUUID()}`,
          item_id: input.item_id,
          last_item_id: c.last_item_id ?? null,
          chunk_index: c.chunk_index,
          start_char: c.start_char,
          end_char: c.end_char,
          heading: c.heading ?? null,
          text: c.text,
          text_hash: c.text_hash,
          media_path: c.media_path ?? null,
          media_sha256: c.media_sha256 ?? null,
          embedding: c.embedding ?? null,
          embedding_model: c.embedding_model ?? null,
          embedding_dim: c.embedding_dim ?? null,
          index_version: c.index_version,
          created_at: now,
        })),
      );
      return { applied: true, released_media_sha256s: [] };
    },

    async rescreenItem(itemId) {
      const row = items.get(itemId);
      if (!row || row.status !== 'live' || row.tier === LEVEL_SECRET) {
        return {
          applied: false,
          item_id: itemId,
          tier: row?.tier ?? LEVEL_SECURE,
          tier_source: row?.tier_source ?? 'pending',
          screened_hash: row?.screened_hash ?? null,
          secret_detected: false,
          purged_derived: false,
          released_media_sha256s: [],
        };
      }
      const screen = deps.secretScreen.screen({
        title: row.title,
        body_text: row.body_text,
        metadata: null,
      });
      if (screen.secret_detected) {
        items.set(itemId, {
          ...row,
          tier: LEVEL_SECRET,
          tier_source: 'secret_screen',
          body_text: null,
        });
        chunksByItem.delete(itemId);
      }
      return {
        applied: true,
        item_id: itemId,
        tier: screen.secret_detected ? LEVEL_SECRET : row.tier,
        tier_source: screen.secret_detected ? 'secret_screen' : row.tier_source,
        screened_hash: row.body_hash,
        secret_detected: screen.secret_detected,
        purged_derived: screen.secret_detected,
        released_media_sha256s: [],
      };
    },

    async getItem(scope, itemId) {
      assertMintedReadScope(scope);
      const row = items.get(itemId);
      if (!row || row.status !== 'live' || row.tier >= LEVEL_SECRET) return null;
      return toScopedItem(scope, row);
    },

    async getItems(scope, itemIds) {
      assertMintedReadScope(scope);
      const out: ScopedItem[] = [];
      for (const id of itemIds) {
        const row = items.get(id);
        if (row && row.status === 'live' && row.tier < LEVEL_SECRET) {
          out.push(toScopedItem(scope, row));
        }
      }
      return out;
    },

    async listItems(scope, query) {
      assertMintedReadScope(scope);
      const matched = visibleLiveItems(query.filter);
      const slice = matched.slice(0, query.limit).map((r) => toScopedItem(scope, r));
      const omitted = slice.filter((r) => r.content_withheld).length;
      return {
        items: slice,
        total_matching: matched.length,
        next_cursor: null,
        omitted_secure_count: omitted,
      };
    },

    async listMatchingItemIds(scope, filter) {
      assertMintedReadScope(scope);
      return new Set(visibleLiveItems(filter).map((r) => r.id));
    },

    async listConversations(scope, query) {
      assertMintedReadScope(scope);
      return Array.from(conversations.values())
        .slice(0, query.limit)
        .map((c) => ({
          conversation_id: c.id,
          account_id: c.account_id,
          source: accounts.get(c.account_id)?.source ?? '',
          kind: c.kind,
          title: c.title,
          parent_conversation_id: c.parent_conversation_id,
          last_item_at: c.last_item_at,
          item_count: visibleLiveItems({ conversation_id: c.id }).length,
        }));
    },

    async listFolders(scope, query) {
      assertMintedReadScope(scope);
      return Array.from(folders.values())
        .slice(0, query.limit)
        .map((f) => ({
          folder_id: f.id,
          account_id: f.account_id,
          source: accounts.get(f.account_id)?.source ?? '',
          grouping_kind: f.grouping_kind,
          name: f.name,
          path: f.path,
          parent_folder_id: f.parent_folder_id,
          sync_mode: f.sync_mode,
          item_count: visibleLiveItems({ folder: f.id }).length,
        }));
    },

    async countItems(scope, filter) {
      assertMintedReadScope(scope);
      const count = visibleLiveItems(filter).length;
      return { exact_count: count, buckets: [] };
    },

    async getConversationWindow(scope, conversationId, limit) {
      assertMintedReadScope(scope);
      return visibleLiveItems({ conversation_id: conversationId })
        .slice(0, limit)
        .map((r) => toScopedItem(scope, r));
    },

    async getChunksForItem(scope, itemId) {
      assertMintedReadScope(scope);
      const row = items.get(itemId);
      if (!row || row.status !== 'live' || row.tier >= LEVEL_SECRET || row.tier > scope.maxLevel)
        return [];
      return chunksByItem.get(itemId) ?? [];
    },

    async searchFts(scope, query) {
      assertMintedReadScope(scope);
      const needle = norm(query.query);
      const hits: StoreFtsHit[] = [];
      for (const row of visibleLiveItems(query.filter)) {
        const chunks = chunksByItem.get(row.id) ?? [];
        for (const chunk of chunks) {
          if (
            norm(chunk.text).includes(needle) ||
            (row.title && norm(row.title).includes(needle))
          ) {
            const withheld = row.tier > scope.maxLevel;
            hits.push({
              item_id: row.id,
              chunk_id: chunk.id,
              rank: 1,
              start_char: chunk.start_char,
              end_char: chunk.end_char,
              heading: withheld ? null : chunk.heading,
              tier: row.tier,
              content_withheld: withheld,
              snippet: withheld ? null : chunk.text,
            });
          }
        }
      }
      return { hits: hits.slice(0, query.limit) };
    },

    async searchVectors(scope, query) {
      assertMintedReadScope(scope);
      const hits = [];
      for (const row of visibleLiveItems(query.filter)) {
        for (const chunk of chunksByItem.get(row.id) ?? []) {
          if (chunk.embedding) {
            hits.push({
              item_id: row.id,
              chunk_id: chunk.id,
              score: 1,
              tier: row.tier,
              content_withheld: row.tier > scope.maxLevel,
            });
          }
        }
      }
      return { hits: hits.slice(0, query.limit) };
    },

    async searchNames(scope, query, limit = 20, kinds) {
      assertMintedReadScope(scope);
      const needle = norm(query);
      const allowed = kinds ? new Set(kinds) : null;
      const out: DisambiguationCandidate[] = [];
      if (!allowed || allowed.has('folder')) {
        for (const f of folders.values()) {
          if (norm(f.name).includes(needle)) out.push({ kind: 'folder', id: f.id, title: f.name });
        }
      }
      if (!allowed || allowed.has('conversation')) {
        for (const c of conversations.values()) {
          if (norm(c.title).includes(needle))
            out.push({ kind: 'conversation', id: c.id, title: c.title });
        }
      }
      if (!allowed || allowed.has('person')) {
        for (const p of people.values()) {
          if (norm(p.display_name).includes(needle)) {
            out.push({ kind: 'person', id: p.id, title: p.display_name });
          }
        }
      }
      if (!allowed || allowed.has('item')) {
        for (const r of visibleLiveItems()) {
          if (r.title && norm(r.title).includes(needle)) {
            out.push({ kind: 'item', id: r.id, title: r.title, source: r.source });
          }
        }
      }
      return out.slice(0, limit);
    },

    async getReplyEdges(scope) {
      assertMintedReadScope(scope);
      return [];
    },

    async getItemAttachments(scope, itemIds) {
      assertMintedReadScope(scope);
      const map = new Map();
      for (const id of itemIds) {
        const row = items.get(id);
        if (!row || row.status !== 'live' || row.tier >= LEVEL_SECRET) continue;
        map.set(id, {
          item_id: id,
          parent_item_id: row.parent_item_id,
          parent_title: row.parent_item_id ? (items.get(row.parent_item_id)?.title ?? null) : null,
          attachment_count: 0,
          attachments: [],
        });
      }
      return map;
    },

    async getCoverageStats(scope, filter) {
      assertMintedReadScope(scope);
      const rows = visibleLiveItems(filter);
      return {
        searched_sources: Array.from(new Set(rows.map((r) => r.source))),
        pending_extract_count: rows.filter((r) => r.extract_status === 'pending').length,
        pending_judge_count: rows.filter((r) => r.tier_source === 'pending').length,
        parked_failure_count: 0,
        unreadable_count: 0,
        partial_extract_count: 0,
        stale_accounts: [],
      };
    },

    async upsertAccount(input) {
      const id = input.id ?? `acct_${randomUUID()}`;
      const now = Date.now();
      const acct: Account = {
        id,
        source: input.source,
        part: input.part ?? 'default',
        external_account_id: input.external_account_id,
        display_name: input.display_name,
        status: input.status ?? 'active',
        cursor_json: input.cursor_json ?? '{}',
        config_json: input.config_json ?? '{}',
        last_success_at: null,
        last_attempt_at: null,
        next_attempt_at: null,
        consecutive_failures: 0,
        last_error: null,
        created_at: now,
        updated_at: now,
      };
      accounts.set(id, acct);
      return acct;
    },
    async getAccount(id) {
      return accounts.get(id) ?? null;
    },
    async listAccounts() {
      return Array.from(accounts.values());
    },
    async updateAccountHealth(id, patch) {
      const prev = accounts.get(id);
      if (!prev) throw new Error(`Account not found: ${id}`);
      const next: Account = { ...prev, ...patch, updated_at: Date.now() };
      accounts.set(id, next);
      return next;
    },
    async upsertConversation(input) {
      const id = input.id ?? `conv_${randomUUID()}`;
      const conv: Conversation = {
        id,
        account_id: input.account_id,
        external_id: input.external_id,
        parent_conversation_id: input.parent_conversation_id ?? null,
        kind: input.kind,
        title: input.title,
        last_item_at: input.last_item_at ?? null,
        metadata_json: input.metadata_json ?? '{}',
      };
      conversations.set(id, conv);
      return conv;
    },
    async upsertFolder(input) {
      const id = input.id ?? `fld_${randomUUID()}`;
      const folder: Folder = {
        id,
        account_id: input.account_id,
        external_id: input.external_id,
        grouping_kind: input.grouping_kind ?? 'folder',
        name: input.name,
        parent_folder_id: input.parent_folder_id ?? null,
        path: input.path ?? null,
        sync_mode: input.sync_mode ?? null,
        metadata_json: input.metadata_json ?? '{}',
      };
      folders.set(id, folder);
      return folder;
    },
    async upsertPerson(input) {
      const id = input.id ?? `person_${randomUUID()}`;
      const now = Date.now();
      const person: Person = {
        id,
        display_name: input.display_name,
        is_owner: input.is_owner ?? false,
        is_exchanged: input.is_exchanged ?? true,
        created_at: now,
        updated_at: now,
      };
      people.set(id, person);
      return person;
    },
    async upsertIdentity(input) {
      const id = input.id ?? `ident_${randomUUID()}`;
      const now = Date.now();
      const ident: Identity = {
        id,
        person_id: input.person_id,
        kind: input.kind,
        value_norm: input.value_norm,
        display_name: input.display_name ?? null,
        name_source: input.name_source ?? 'raw',
        is_shared: input.is_shared ?? false,
        link_reason: input.link_reason,
        source: input.source,
        created_at: now,
        updated_at: now,
      };
      identities.set(id, ident);
      return ident;
    },
    async getPersonWithIdentities(personId) {
      const person = people.get(personId);
      if (!person) return null;
      return {
        person,
        identities: Array.from(identities.values()).filter((i) => i.person_id === personId),
      };
    },
    async findPeopleByQuery(query) {
      const q = norm(query);
      return Array.from(people.values()).filter((p) => norm(p.display_name).includes(q));
    },
    async addPeopleExclusion(a, b) {
      const rec: PeopleExclusion = { person_a_id: a, person_b_id: b, created_at: Date.now() };
      exclusions.push(rec);
      return rec;
    },
    async listPeopleExclusions(personId) {
      return exclusions.filter((e) => e.person_a_id === personId || e.person_b_id === personId);
    },

    async upsertOwnerRule(input) {
      const now = Date.now();
      const existing = Array.from(rules.values()).find(
        (r) =>
          (input.id && r.id === input.id) ||
          (r.target_kind === input.target_kind &&
            r.target_id === input.target_id &&
            r.rule_kind === input.rule_kind),
      );
      const id = existing?.id ?? input.id ?? `rule_${randomUUID()}`;
      const rule: OwnerRule = {
        id,
        target_kind: input.target_kind,
        target_id: input.target_id,
        rule_kind: input.rule_kind,
        tier: input.tier ?? null,
        value_json: input.value_json ?? '{}',
        source_origin: input.source_origin,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      rules.set(id, rule);
      const affected = reevaluateAllItems();
      let changeId: string | undefined;
      if (input.change) {
        changeId = `chg_${randomUUID()}`;
        changes.set(changeId, {
          id: changeId,
          actor: input.change.actor,
          op: input.change.op,
          target_kind: rule.target_kind,
          target_id: rule.target_id,
          before_json: JSON.stringify(existing ?? null),
          after_json: JSON.stringify(rule),
          undone_at: null,
          created_at: now,
        });
      }
      await persist();
      return { rule, affected_item_count: affected, change_id: changeId };
    },

    async deleteOwnerRule(ruleId, change) {
      const existing = rules.get(ruleId);
      if (!existing) return { deleted: false, affected_item_count: 0 };
      rules.delete(ruleId);
      const affected = reevaluateAllItems();
      let changeId: string | undefined;
      if (change) {
        changeId = `chg_${randomUUID()}`;
        changes.set(changeId, {
          id: changeId,
          actor: change.actor,
          op: change.op,
          target_kind: existing.target_kind,
          target_id: existing.target_id,
          before_json: JSON.stringify(existing),
          after_json: JSON.stringify(null),
          undone_at: null,
          created_at: Date.now(),
        });
      }
      await persist();
      return { deleted: true, affected_item_count: affected, change_id: changeId };
    },

    async undoOwnerRuleChange(changeId, nowMs) {
      const ch = changes.get(changeId);
      if (!ch || ch.undone_at !== null) return { undone: false, affected_item_count: 0 };
      const before = JSON.parse(ch.before_json) as OwnerRule | null;
      const after = JSON.parse(ch.after_json) as OwnerRule | null;
      if (before) {
        rules.set(before.id, before);
      } else if (after) {
        rules.delete(after.id);
      }
      changes.set(changeId, { ...ch, undone_at: nowMs });
      const affected = reevaluateAllItems();
      await persist();
      return { undone: true, affected_item_count: affected };
    },

    async listOwnerRules(filter) {
      return Array.from(rules.values()).filter(
        (r) =>
          (!filter?.target_kind || r.target_kind === filter.target_kind) &&
          (!filter?.target_id || r.target_id === filter.target_id) &&
          (!filter?.rule_kind || r.rule_kind === filter.rule_kind),
      );
    },

    async nextPendingWork() {
      return [];
    },
    async recordWorkFailure(input) {
      const wf: WorkFailure = {
        item_id: input.item_id,
        stage: input.stage,
        attempts: 1,
        next_attempt_at: input.now_ms,
        last_error: input.error,
        parked: false,
      };
      workFailures.set(`${input.item_id}:${input.stage}`, wf);
      return wf;
    },
    async clearWorkFailure(itemId, stage) {
      workFailures.delete(`${itemId}:${stage}`);
    },
    async listWorkFailures() {
      return Array.from(workFailures.values());
    },

    async recordChange(input) {
      const id = input.id ?? `chg_${randomUUID()}`;
      const ch: Change = {
        id,
        actor: input.actor,
        op: input.op,
        target_kind: input.target_kind,
        target_id: input.target_id,
        before_json: input.before_json,
        after_json: input.after_json,
        undone_at: null,
        created_at: Date.now(),
      };
      changes.set(id, ch);
      return ch;
    },
    async getChange(id) {
      return changes.get(id) ?? null;
    },
    async getLatestUndoableChange() {
      const list = Array.from(changes.values()).filter((c) => c.undone_at === null);
      return list[list.length - 1] ?? null;
    },
    async markChangeUndone(id, undoneAt) {
      const ch = changes.get(id);
      if (!ch) throw new Error(`Change not found: ${id}`);
      const next: Change = { ...ch, undone_at: undoneAt };
      changes.set(id, next);
      return next;
    },
    async listChanges(limit = 50) {
      return Array.from(changes.values()).slice(-limit);
    },

    async recordSpending(input) {
      const sp: Spending = {
        id: input.id ?? `sp_${randomUUID()}`,
        bucket: input.bucket,
        job: input.job ?? null,
        model_short_name: input.model_short_name ?? null,
        day_utc: input.day_utc,
        cost_microusd: input.cost_microusd,
        units: input.units ?? 0,
        created_at: Date.now(),
      };
      spendings.push(sp);
      return sp;
    },
    async getDailySpending(bucket, dayUtc) {
      const matched = spendings.filter((s) => s.bucket === bucket && s.day_utc === dayUtc);
      return {
        bucket,
        day_utc: dayUtc,
        total_microusd: matched.reduce((s, r) => s + r.cost_microusd, 0),
        total_units: matched.reduce((s, r) => s + r.units, 0),
      };
    },
    async listSpending() {
      return [...spendings];
    },
  };

  void edges;
  return store;
};

export function createLocalFallbackVerbs(deps: VerbsDeps): Verbs {
  const { store, models, limits } = deps;

  return {
    async list(scope, input) {
      assertMintedReadScope(scope);
      const kind = input.kind ?? 'items';
      if (kind === 'count') {
        const res = await store.countItems(scope, input, input.group_by);
        return {
          status: 'done',
          kind: 'count',
          counts: res.buckets,
          total_matching: res.exact_count,
          exact_count: res.exact_count,
          next_cursor: null,
        };
      }
      if (kind === 'conversations') {
        const conversations = await store.listConversations(scope, {
          filter: input,
          limit: input.limit ?? limits.LIST_DEFAULT_LIMIT,
        });
        return {
          status: 'done',
          kind,
          conversations,
          total_matching: conversations.length,
          next_cursor: null,
        };
      }
      if (kind === 'folders') {
        const folders = await store.listFolders(scope, {
          filter: input,
          limit: input.limit ?? limits.LIST_DEFAULT_LIMIT,
        });
        return { status: 'done', kind, folders, total_matching: folders.length, next_cursor: null };
      }
      const listed = await store.listItems(scope, {
        filter: input,
        sort: input.sort,
        limit: input.limit ?? limits.LIST_DEFAULT_LIMIT,
        cursor: input.cursor,
      });
      return {
        status: 'done',
        kind: 'items',
        items: listed.items.map((item) => ({
          item_id: item.id,
          source: item.source,
          part: item.part,
          account_id: item.account_id,
          media_kind: item.media_kind,
          message_kind: item.message_kind,
          title: item.title,
          parent_item_id: item.parent_item_id,
          parent_title: null,
          attachment_count: 0,
          sender: item.resolved_sender,
          conversation_id: item.conversation_id,
          conversation_title: item.conversation_title,
          folder_names: item.folder_names,
          canonical_url: item.canonical_url,
          authored_at: item.authored_at,
          saved_at: item.saved_at,
          saved_at_estimated: item.saved_at_estimated,
          secure: item.tier >= LEVEL_SECURE,
          tier_source: item.tier_source,
          extract_status: item.extract_status,
          preview: item.content_withheld ? null : item.body_text,
        })),
        total_matching: listed.total_matching,
        next_cursor: listed.next_cursor,
        omitted_secure_count: listed.omitted_secure_count,
      };
    },

    async read(scope, input) {
      assertMintedReadScope(scope);
      let rows: readonly ScopedItem[] = [];
      if (input.item_ids && input.item_ids.length > 0) {
        rows = await store.getItems(scope, input.item_ids);
      } else if (input.conversation_id) {
        rows = await store.getConversationWindow(
          scope,
          input.conversation_id,
          input.last_n ?? limits.READ_DEFAULT_WINDOW_MESSAGES,
        );
      } else if (input.span) {
        const single = await store.getItem(scope, input.span.item_id);
        rows = single ? [single] : [];
      } else if (input.filter) {
        const listed = await store.listItems(scope, {
          filter: input.filter,
          limit: limits.READ_DEFAULT_WINDOW_MESSAGES,
        });
        rows = listed.items;
      }

      let omittedSecure = 0;
      const items: ReadItemPayload[] = rows.map((row) => {
        const secure = row.tier >= LEVEL_SECURE;
        if (row.content_withheld && secure) omittedSecure += 1;
        const text = row.content_withheld ? null : row.body_text;
        return {
          item_id: row.id,
          source: row.source,
          part: row.part,
          media_kind: row.media_kind,
          title: row.title,
          parent_item_id: row.parent_item_id,
          parent_title: null,
          attachments: [],
          sender: row.resolved_sender,
          authored_at: row.authored_at,
          saved_at: row.saved_at,
          canonical_url: row.canonical_url,
          secure,
          verbatim: false,
          text,
          start_char: 0,
          end_char: text?.length ?? 0,
          total_chars: text?.length ?? 0,
          heading: null,
          omitted_reason: row.content_withheld ? 'secure_withheld' : undefined,
        };
      });

      return { status: 'done', items, omitted_secure_count: omittedSecure };
    },

    async search(scope, input) {
      assertMintedReadScope(scope);
      const fts = await store.searchFts(scope, {
        query: input.query,
        filter: input.filter,
        sort: input.sort,
        limit: input.limit ?? limits.SEARCH_DEFAULT_LIMIT,
      });
      const rows = await store.getItems(scope, Array.from(new Set(fts.hits.map((h) => h.item_id))));
      const byId = new Map(rows.map((r) => [r.id, r]));
      const hits = fts.hits
        .map((h) => {
          const item = byId.get(h.item_id);
          if (!item) return null;
          return {
            item_id: h.item_id,
            chunk_id: h.chunk_id,
            score: h.rank,
            source: item.source,
            part: item.part,
            media_kind: item.media_kind,
            title: item.title,
            parent_item_id: item.parent_item_id,
            parent_title: null,
            attachment_count: 0,
            sender: item.resolved_sender,
            conversation_id: item.conversation_id,
            conversation_title: item.conversation_title,
            authored_at: item.authored_at,
            saved_at: item.saved_at,
            canonical_url: item.canonical_url,
            secure: h.tier >= LEVEL_SECURE,
            snippet: h.content_withheld ? null : h.snippet,
            span: {
              item_id: h.item_id,
              start_char: h.start_char,
              end_char: h.end_char,
              canonical_url: item.canonical_url,
            },
            heading: h.content_withheld ? null : h.heading,
            replies_to: [],
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return {
        status: 'done',
        hits,
        total_matching: hits.length,
        facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
        pool_capped: false,
      };
    },

    async answer(scope, input) {
      assertMintedReadScope(scope);
      const rows = input.item_ids
        ? await store.getItems(scope, input.item_ids)
        : (await store.listItems(scope, { filter: input.filter, limit: limits.LIST_DEFAULT_LIMIT }))
            .items;
      const readable = rows.filter((r) => !r.content_withheld && r.body_text !== null);
      const omittedSecure = rows.filter((r) => r.content_withheld && r.tier >= LEVEL_SECURE).length;
      const evidence = readable.map((r) => ({
        item_id: r.id,
        title: r.title,
        source: r.source,
        sender_line: r.resolved_sender?.display_name ?? null,
        canonical_url: r.canonical_url,
        start_char: 0,
        end_char: r.body_text!.length,
        text: r.body_text!,
      }));
      const modelRes = await models.run('answer', {
        question: input.question,
        system_prompt: deps.answerSystemPrompt ?? 'Answer strictly from the provided evidence.',
        evidence,
      });
      const byId = new Map(readable.map((r) => [r.id, r]));
      const citations = modelRes.output.citations.map((c) => {
        const item = byId.get(c.item_id);
        return {
          item_id: c.item_id,
          start_char: c.start_char,
          end_char: c.end_char,
          canonical_url: item?.canonical_url ?? null,
          title: item?.title ?? null,
          secure: (item?.tier ?? LEVEL_PRIVATE) >= LEVEL_SECURE,
        };
      });
      const stats = await store.getCoverageStats(scope, input.filter);
      return {
        status: 'done',
        answer: modelRes.output.text,
        citations,
        coverage: {
          ...stats,
          items_considered: readable.length,
          names_only_count: 0,
          omitted_secure_count: omittedSecure,
        },
        model_used: modelRes.model_short_name,
        secure: readable.some((r) => r.tier >= LEVEL_SECURE),
      };
    },

    async resolveNames(scope, query, kinds) {
      assertMintedReadScope(scope);
      return store.searchNames(scope, query, limits.LIST_DEFAULT_LIMIT, kinds);
    },
  };
}
