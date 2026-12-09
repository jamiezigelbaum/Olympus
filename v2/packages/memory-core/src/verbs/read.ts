// Verb 2: `read` — item_ids, exact character-offset spans, conversation windows, and filtered reads
// (Plan 5.1, 11.9, R2, R18, R19, R42, freeze review L, Amendments 4 & 14).

import type { ItemAttachmentInfo, ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  type FormattedMessage,
  type ListSort,
  type ReadInput,
  type ReadItemPayload,
  type ReadResult,
  type ReadScope,
} from '../types.ts';
import { toFormattedMessage } from './format.ts';
import {
  attachFreshness,
  baseItemMeta,
  clampLimit,
  isNamesOnlyItem,
  loadNamesOnlyFolders,
  prepareFilter,
} from './shared.ts';

interface MsgState {
  readonly messages: FormattedMessage[];
  readonly truncated: ReadItemPayload[];
  usedChars: number;
  omittedSecure: number;
}

const exactUrl = (id: string, s?: number, e?: number): string =>
  `/items/${encodeURIComponent(id)}${s !== undefined && e !== undefined ? `?start=${s}&end=${e}` : ''}`;

function buildPayload(
  item: ScopedItem,
  att: ItemAttachmentInfo | undefined,
  text: string | null,
  start: number,
  end: number,
  total: number,
  heading: string | null,
  maxChars: number,
  isNamesOnly = false,
  spanUrl = false,
): ReadItemPayload {
  const trunc = !item.content_withheld && !isNamesOnly && text !== null && text.length > maxChars;
  const omitted: ReadItemPayload['omitted_reason'] = item.content_withheld
    ? 'secure_withheld'
    : isNamesOnly
      ? 'names_only'
      : trunc
        ? 'truncated_to_link'
        : text === null && item.extract_status === 'pending'
          ? 'pending_extract'
          : undefined;
  const blank = omitted === 'secure_withheld' || omitted === 'names_only';
  const verbatim = !omitted && text !== null;
  return {
    ...baseItemMeta(item, att),
    attachments: att?.attachments ?? [],
    secure: item.content_withheld || item.tier > LEVEL_PRIVATE,
    verbatim,
    text: verbatim ? text : null,
    start_char: blank ? 0 : start,
    end_char: blank ? 0 : end,
    total_chars: blank ? 0 : total,
    heading: blank ? null : heading,
    ...(omitted ? { omitted_reason: omitted } : {}),
    ...(trunc
      ? { exact_text_url: spanUrl ? exactUrl(item.id, start, end) : exactUrl(item.id) }
      : {}),
  };
}

async function appendMessages(
  scope: ReadScope,
  rows: readonly ScopedItem[],
  state: MsgState,
  deps: VerbsDeps,
): Promise<{ readonly kept: number; readonly stopped: boolean }> {
  const maxChars = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  let kept = 0;
  for (const item of rows) {
    const len = !item.content_withheld && item.body_text ? item.body_text.length : 0;
    if (len > maxChars && state.messages.length + state.truncated.length === 0) {
      const att = (await deps.store.getItemAttachments(scope, [item.id])).get(item.id);
      state.truncated.push(buildPayload(item, att, item.body_text, 0, len, len, null, maxChars));
      return { kept: kept + 1, stopped: true };
    }
    if (len > 0 && state.usedChars + len > maxChars) return { kept, stopped: true };
    state.usedChars += len;
    const msg = toFormattedMessage(item);
    if (msg.omitted_reason === 'secure_withheld') state.omittedSecure += 1;
    state.messages.push(msg);
    kept += 1;
  }
  return { kept, stopped: false };
}

async function executeSpanRead(
  scope: ReadScope,
  span: NonNullable<ReadInput['span']>,
  deps: VerbsDeps,
): Promise<ReadResult> {
  const [item, attMap, namesOnly] = await Promise.all([
    deps.store.getItem(scope, span.item_id),
    deps.store.getItemAttachments(scope, [span.item_id]),
    loadNamesOnlyFolders(scope, deps),
  ]);
  if (!item) return { items: [], omitted_secure_count: 0 };
  const isNames = isNamesOnlyItem(item, namesOnly);
  const maxChars = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  if (item.content_withheld || isNames || item.body_text === null) {
    return {
      items: [buildPayload(item, attMap.get(item.id), null, 0, 0, 0, null, maxChars, isNames)],
      omitted_secure_count: item.content_withheld ? 1 : 0,
    };
  }
  const body = item.body_text;
  const { start_char, end_char } = span;
  if (
    !Number.isInteger(start_char) ||
    !Number.isInteger(end_char) ||
    start_char < 0 ||
    end_char < start_char ||
    end_char > body.length
  ) {
    throw new RangeError(`Span [${start_char}, ${end_char}) outside text length ${body.length}`);
  }
  let [start, end] = [start_char, end_char];
  let heading: string | null = null;
  if (span.widen === 'section') {
    const chunks = await deps.store.getChunksForItem(scope, item.id);
    const hit = chunks.find((c) => c.start_char <= end_char && c.end_char >= start_char);
    if (hit?.heading) {
      heading = hit.heading;
      const grp = chunks.filter((c) => c.heading === heading);
      start = Math.max(0, Math.min(start, ...grp.map((c) => c.start_char)));
      end = Math.min(body.length, Math.max(end, ...grp.map((c) => c.end_char)));
    } else {
      const prev = body.lastIndexOf('\n\n', start);
      const next = body.indexOf('\n\n', end);
      start = prev >= 0 ? prev + 2 : 0;
      end = next >= 0 ? next : body.length;
    }
  }
  const p = buildPayload(
    item,
    attMap.get(item.id),
    body.slice(start, end),
    start,
    end,
    body.length,
    heading,
    maxChars,
    false,
    true,
  );
  return { items: [p], omitted_secure_count: 0 };
}

export async function executeRead(
  scope: ReadScope,
  input: ReadInput,
  deps: VerbsDeps,
  signal?: AbortSignal,
): Promise<ReadResult> {
  if (input.span) return executeSpanRead(scope, input.span, deps);

  if (input.filter) {
    const prep = await prepareFilter(scope, input.filter, deps, {
      resolveConversation: true,
      signal,
    });
    if (prep.unresolved) {
      if (prep.unresolved.length > 1) throw new Error('Ambiguous conversation_query in read');
      return attachFreshness({ items: [], messages: [], omitted_secure_count: 0 }, prep.freshness);
    }
    const target = clampLimit(
      input.last_n,
      deps.limits.READ_DEFAULT_WINDOW_MESSAGES,
      deps.limits.READ_MAX_WINDOW_MESSAGES,
    );
    const sort: ListSort = input.order === 'oldest_first' ? 'oldest_authored' : 'newest_authored';
    const state: MsgState = { messages: [], truncated: [], usedChars: 0, omittedSecure: 0 };
    let cursor = input.cursor;
    let nextCursor: string | null = null;
    while (state.messages.length + state.truncated.length < target) {
      const lim = Math.min(
        target - state.messages.length - state.truncated.length,
        deps.limits.LIST_MAX_LIMIT,
      );
      const page = await deps.store.listItems(scope, {
        filter: prep.filter,
        sort,
        limit: lim,
        cursor,
      });
      if (page.items.length === 0) {
        nextCursor = null;
        break;
      }
      const { kept, stopped } = await appendMessages(scope, page.items, state, deps);
      if (stopped) {
        nextCursor =
          kept > 0 && kept < page.items.length
            ? (
                await deps.store.listItems(scope, {
                  filter: prep.filter,
                  sort,
                  limit: kept,
                  cursor,
                })
              ).next_cursor
            : page.next_cursor;
        break;
      }
      nextCursor = page.next_cursor;
      cursor = page.next_cursor ?? undefined;
      if (!page.next_cursor) break;
    }
    return attachFreshness(
      {
        items: state.truncated,
        messages: state.messages,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
        omitted_secure_count: state.omittedSecure,
      },
      prep.freshness,
    );
  }

  if (input.conversation_id) {
    const prep = await prepareFilter(scope, { conversation_id: input.conversation_id }, deps, {
      resolveConversation: false,
      signal,
    });
    const lim = clampLimit(
      input.last_n,
      deps.limits.READ_DEFAULT_WINDOW_MESSAGES,
      deps.limits.READ_MAX_WINDOW_MESSAGES,
    );
    const rows = await deps.store.getConversationWindow(scope, input.conversation_id, lim);
    const state: MsgState = { messages: [], truncated: [], usedChars: 0, omittedSecure: 0 };
    await appendMessages(scope, rows, state, deps);
    return attachFreshness(
      {
        items: state.truncated,
        messages: state.messages,
        omitted_secure_count: state.omittedSecure,
      },
      prep.freshness,
    );
  }

  const ids = input.item_ids ?? [];
  if (ids.length === 0) return { items: [], omitted_secure_count: 0 };
  if (ids.length > deps.limits.READ_MAX_ITEMS) {
    throw new RangeError(`Too many item_ids (${ids.length}); max is ${deps.limits.READ_MAX_ITEMS}`);
  }
  const [items, attMap, namesOnly] = await Promise.all([
    deps.store.getItems(scope, ids),
    deps.store.getItemAttachments(scope, ids),
    loadNamesOnlyFolders(scope, deps),
  ]);
  let remaining = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  let omittedSecure = 0;
  const payloads: ReadItemPayload[] = [];
  for (const item of items) {
    if (item.content_withheld) omittedSecure += 1;
    const isNames = isNamesOnlyItem(item, namesOnly);
    const body = item.content_withheld || isNames ? null : item.body_text;
    const len = body?.length ?? 0;
    const p = buildPayload(item, attMap.get(item.id), body, 0, len, len, null, remaining, isNames);
    if (p.verbatim && p.text) remaining -= p.text.length;
    payloads.push(p);
  }
  return { items: payloads, omitted_secure_count: omittedSecure };
}
