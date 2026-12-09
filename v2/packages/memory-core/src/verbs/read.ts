// Verb 2: `read` — item_ids, exact character-offset spans, conversation windows, filtered reads,
// and Amendment 24 B probe resolution (Plan 5.1, 11.9, R2, R18, R19, R42, freeze review L, A4, A14, A24).

import type { ItemAttachmentInfo, ScopedItem } from '../contracts/store.ts';
import type { VerbsDeps } from '../contracts/verbs.ts';
import {
  LEVEL_PRIVATE,
  secureUnitKey,
  type FormattedMessage,
  type ListSort,
  type ReadInput,
  type ReadItemPayload,
  type ReadResult,
  type ReadScope,
  type SecureUnitRef,
} from '../types.ts';
import { toFormattedMessage } from './format.ts';
import {
  attachFreshness,
  baseItemMeta,
  clampLimit,
  isNamesOnlyItem,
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

function buildProbeResult(rows: readonly ScopedItem[]): ReadResult {
  const seen = new Set<string>();
  const secureUnits: SecureUnitRef[] = [];
  let omittedSecure = 0;
  for (const row of rows) {
    if (!row.content_withheld && row.tier <= LEVEL_PRIVATE) continue;
    omittedSecure += 1;
    const unit = secureUnitKey({ id: row.id, conversation_id: row.conversation_id });
    if (seen.has(unit)) continue;
    seen.add(unit);
    const isChat = row.conversation_id !== null && row.conversation_id.length > 0;
    secureUnits.push({ unit, title: isChat ? row.conversation_title : row.title });
  }
  return { items: [], omitted_secure_count: omittedSecure, secure_units: secureUnits };
}

interface PayloadSpan {
  readonly start: number;
  readonly end: number;
  readonly total: number;
  readonly heading: string | null;
  readonly spanUrl?: boolean;
}

function buildPayload(
  item: ScopedItem,
  att: ItemAttachmentInfo | undefined,
  text: string | null,
  maxChars: number,
  span?: PayloadSpan,
  isNamesOnly = false,
): ReadItemPayload {
  const len = text?.length ?? 0;
  const start = span?.start ?? 0;
  const end = span?.end ?? len;
  const total = span?.total ?? len;
  const heading = span?.heading ?? null;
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
      ? { exact_text_url: span?.spanUrl ? exactUrl(item.id, start, end) : exactUrl(item.id) }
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
      state.truncated.push(buildPayload(item, att, item.body_text, maxChars));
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
  probe: boolean,
): Promise<ReadResult> {
  const item = await deps.store.getItem(scope, span.item_id);
  if (probe) return buildProbeResult(item ? [item] : []);
  if (!item) return { items: [], omitted_secure_count: 0 };
  const att = (await deps.store.getItemAttachments(scope, [span.item_id])).get(item.id);
  const isNames = isNamesOnlyItem(item);
  const maxChars = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  if (item.content_withheld || isNames || item.body_text === null) {
    return {
      items: [buildPayload(item, att, null, maxChars, undefined, isNames)],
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
  const payload = buildPayload(item, att, body.slice(start, end), maxChars, {
    start,
    end,
    total: body.length,
    heading,
    spanUrl: true,
  });
  return { items: [payload], omitted_secure_count: 0 };
}

const msgResult = (state: MsgState, nextCursor?: string | null): ReadResult => ({
  items: state.truncated,
  messages: state.messages,
  ...(nextCursor ? { next_cursor: nextCursor } : {}),
  omitted_secure_count: state.omittedSecure,
});

export async function executeRead(
  scope: ReadScope,
  input: ReadInput,
  deps: VerbsDeps,
  signal?: AbortSignal,
  probe = false,
): Promise<ReadResult> {
  if (input.span) return executeSpanRead(scope, input.span, deps, probe);
  const windowLimit = () =>
    clampLimit(
      input.last_n,
      deps.limits.READ_DEFAULT_WINDOW_MESSAGES,
      deps.limits.READ_MAX_WINDOW_MESSAGES,
    );

  if (input.filter) {
    const prep = await prepareFilter(scope, input.filter, deps, { skipFreshness: probe, signal });
    if (prep.unresolved) {
      if (prep.unresolved.length > 1) throw new Error('Ambiguous name filter in read');
      return probe
        ? buildProbeResult([])
        : attachFreshness({ items: [], messages: [], omitted_secure_count: 0 }, prep.freshness);
    }
    const target = windowLimit();
    const sort: ListSort = input.order === 'oldest_first' ? 'oldest_authored' : 'newest_authored';
    const probeRows: ScopedItem[] = [];
    const state: MsgState = { messages: [], truncated: [], usedChars: 0, omittedSecure: 0 };
    let cursor = input.cursor;
    let nextCursor: string | null = null;
    while ((probe ? probeRows.length : state.messages.length + state.truncated.length) < target) {
      const count = probe ? probeRows.length : state.messages.length + state.truncated.length;
      const fetchPage = (limit: number) =>
        deps.store.listItems(scope, { filter: prep.filter, sort, limit, cursor });
      const page = await fetchPage(Math.min(target - count, deps.limits.LIST_MAX_LIMIT));
      if (page.items.length === 0) {
        nextCursor = null;
        break;
      }
      if (probe) {
        probeRows.push(...page.items);
      } else {
        const { kept, stopped } = await appendMessages(scope, page.items, state, deps);
        if (stopped) {
          nextCursor =
            kept > 0 && kept < page.items.length
              ? (await fetchPage(kept)).next_cursor
              : page.next_cursor;
          break;
        }
      }
      nextCursor = page.next_cursor;
      cursor = page.next_cursor ?? undefined;
      if (!page.next_cursor) break;
    }
    if (probe) return buildProbeResult(probeRows);
    return attachFreshness(msgResult(state, nextCursor), prep.freshness);
  }

  if (input.conversation_id) {
    const prep = probe
      ? undefined
      : await prepareFilter(scope, { conversation_id: input.conversation_id }, deps, { signal });
    const rows = await deps.store.getConversationWindow(
      scope,
      input.conversation_id,
      windowLimit(),
    );
    if (probe) return buildProbeResult(rows);
    const state: MsgState = { messages: [], truncated: [], usedChars: 0, omittedSecure: 0 };
    await appendMessages(scope, rows, state, deps);
    return attachFreshness(msgResult(state), prep?.freshness);
  }

  const ids = input.item_ids ?? [];
  if (ids.length === 0) {
    return probe ? buildProbeResult([]) : { items: [], omitted_secure_count: 0 };
  }
  if (ids.length > deps.limits.READ_MAX_ITEMS) {
    throw new RangeError(`Too many item_ids (${ids.length}); max is ${deps.limits.READ_MAX_ITEMS}`);
  }
  const items = await deps.store.getItems(scope, ids);
  if (probe) return buildProbeResult(items);
  const attMap = await deps.store.getItemAttachments(scope, ids);
  let remaining = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  let omittedSecure = 0;
  const payloads: ReadItemPayload[] = [];
  for (const item of items) {
    if (item.content_withheld) omittedSecure += 1;
    const isNames = isNamesOnlyItem(item);
    const body = item.content_withheld || isNames ? null : item.body_text;
    const p = buildPayload(item, attMap.get(item.id), body, remaining, undefined, isNames);
    if (p.verbatim && p.text) remaining -= p.text.length;
    payloads.push(p);
  }
  return { items: payloads, omitted_secure_count: omittedSecure };
}
