// Store-backed verb adapter used until the verbs lane lands.

import {
  assertMintedReadScope,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  secureUnitKey,
  type ReadItemPayload,
  type ScopedItem,
  type SecureUnitRef,
  type Verbs,
  type VerbsDeps,
} from '../../../../memory-core/src/index.ts';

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
        const res = await store.listConversations(scope, {
          filter: input,
          limit: input.limit ?? limits.LIST_DEFAULT_LIMIT,
        });
        return {
          status: 'done',
          kind,
          conversations: res.conversations,
          total_matching: res.total_matching,
          next_cursor: res.next_cursor,
        };
      }
      if (kind === 'folders') {
        const res = await store.listFolders(scope, {
          filter: input,
          limit: input.limit ?? limits.LIST_DEFAULT_LIMIT,
        });
        return {
          status: 'done',
          kind,
          folders: res.folders,
          total_matching: res.total_matching,
          next_cursor: res.next_cursor,
        };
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

    async read(scope, input, options) {
      assertMintedReadScope(scope);
      if (options?.probe && !scope.metadataOnly) {
        throw new Error('read probe requires a metadata-only ReadScope');
      }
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

      if (options?.probe) {
        const seen = new Set<string>();
        const secureUnits: SecureUnitRef[] = [];
        let omittedSecure = 0;
        for (const row of rows) {
          if (row.tier <= LEVEL_PRIVATE) continue;
          omittedSecure += 1;
          const unit = secureUnitKey({ id: row.id, conversation_id: row.conversation_id });
          if (seen.has(unit)) continue;
          seen.add(unit);
          const isChat = row.conversation_id !== null && row.conversation_id.length > 0;
          secureUnits.push({ unit, title: isChat ? row.conversation_title : row.title });
        }
        return {
          status: 'done',
          items: [],
          omitted_secure_count: omittedSecure,
          secure_units: secureUnits,
        };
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
            content_withheld: h.content_withheld,
            tier: h.tier,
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
