// Verb 2: `read` — item_ids, exact character-offset spans, conversation windows, filtered reads,
// and Amendment 24 B probe resolution sharing one page-selection path
// (Plan 5.1, 11.9, R2, R18, R19, R42, freeze review L, Amendments 4, 14, 24 & 26).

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
  prepareFilter,
  resolveOmittedReason,
  summarizeWithheldBySource,
  type ReadTarget,
} from './shared.ts';

interface SelectedPage {
  readonly rows: ScopedItem[];
  usedChars: number;
  firstTruncated: boolean;
}

const exactUrl = (id: string, s?: number, e?: number): string =>
  `/items/${encodeURIComponent(id)}${s !== undefined && e !== undefined ? `?start=${s}&end=${e}` : ''}`;

function buildProbeResult(rows: readonly ScopedItem[]): ReadResult {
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
): ReadItemPayload {
  const len = text?.length ?? 0;
  const start = span?.start ?? 0;
  const end = span?.end ?? len;
  const total = span?.total ?? len;
  const heading = span?.heading ?? null;
  const trunc =
    !item.content_withheld && !item.names_only && text !== null && text.length > maxChars;
  const omitted = resolveOmittedReason(item, { text, truncated: trunc });
  const blank = omitted === 'secure_withheld' || omitted === 'names_only';
  const verbatim = !omitted && text !== null;
  return {
    ...baseItemMeta(item, att),
    attachments: att?.attachments ?? [],
    secure: item.tier > LEVEL_PRIVATE,
    tier_source: item.tier_source,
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

// Account for JSON envelope metadata per formatted message so serialized responses
// stay safely below typical 64 KiB agent tool-output caps instead of truncating mid-JSON.
const MESSAGE_ENVELOPE_OVERHEAD_CHARS = 900; // number-ok: approximate FormattedMessage JSON wrapper
const SAFE_WINDOW_RESPONSE_CHARS = 44_000; // number-ok: headroom under 64 KiB tool result cap

/** One page-selection function shared by both `read` and `probe` over message windows. */
function selectBudgetedRows(
  rows: readonly ScopedItem[],
  maxChars: number,
  page: SelectedPage,
): { readonly kept: number; readonly stopped: boolean } {
  const windowBudget = Math.min(maxChars, SAFE_WINDOW_RESPONSE_CHARS);
  let kept = 0;
  for (const item of rows) {
    const len = item.body_chars;
    if (len > maxChars && page.rows.length === 0) {
      page.rows.push(item);
      page.firstTruncated = true;
      return { kept: kept + 1, stopped: true };
    }
    const cost = len + MESSAGE_ENVELOPE_OVERHEAD_CHARS;
    if (page.rows.length > 0 && page.usedChars + cost > windowBudget) {
      return { kept, stopped: true };
    }
    page.usedChars += cost;
    page.rows.push(item);
    kept += 1;
  }
  return { kept, stopped: false };
}

async function formatSelectedPage(
  scope: ReadScope,
  page: SelectedPage,
  deps: VerbsDeps,
  nextCursor?: string | null,
  budgetCapped = false,
): Promise<ReadResult> {
  const maxChars = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  if (page.firstTruncated && page.rows.length > 0) {
    const first = page.rows[0]!;
    const att = (await deps.store.getItemAttachments(scope, [first.id])).get(first.id);
    const payload = buildPayload(first, att, first.body_text, maxChars);
    const withheldBySource = summarizeWithheldBySource([payload]);
    return {
      items: [payload],
      messages: [],
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      ...(budgetCapped && nextCursor
        ? { page_capped_reason: 'response_size_budget' as const }
        : {}),
      omitted_secure_count: first.content_withheld && first.tier > LEVEL_PRIVATE ? 1 : 0,
      ...(withheldBySource ? { withheld_by_source: withheldBySource } : {}),
    };
  }
  const messages: FormattedMessage[] = [];
  let omittedSecure = 0;
  for (const item of page.rows) {
    const msg = toFormattedMessage(item);
    if (item.content_withheld && item.tier > LEVEL_PRIVATE) omittedSecure += 1;
    messages.push(msg);
  }
  const withheldBySource = summarizeWithheldBySource(messages);
  return {
    items: [],
    messages,
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
    ...(budgetCapped && nextCursor ? { page_capped_reason: 'response_size_budget' as const } : {}),
    omitted_secure_count: omittedSecure,
    ...(withheldBySource ? { withheld_by_source: withheldBySource } : {}),
  };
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
  const maxChars = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  if (item.content_withheld || item.names_only || item.body_text === null) {
    const payload = buildPayload(item, att, null, maxChars);
    const withheldBySource = summarizeWithheldBySource([payload]);
    return {
      items: [payload],
      omitted_secure_count: item.content_withheld && item.tier > LEVEL_PRIVATE ? 1 : 0,
      ...(withheldBySource ? { withheld_by_source: withheldBySource } : {}),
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
  if (span.widen === 'section' && body.length > 0) {
    const pad = deps.limits.CHUNK_OVERLAP_CHARS;
    const winFrom = Math.max(0, start_char - pad);
    const winTo = Math.min(body.length, Math.max(end_char + pad, winFrom + 1));
    let chunks = await deps.store.getChunksForItem(scope, item.id, {
      from_char: winFrom,
      to_char: winTo,
      limit: deps.limits.LIST_MAX_LIMIT,
    });
    let hit = chunks.find((c) => c.start_char <= end_char && c.end_char >= start_char);
    if (!hit && (winFrom < start_char || winTo > end_char)) {
      const exactFrom = start_char === body.length && start_char > 0 ? start_char - 1 : start_char;
      const exactTo = Math.min(body.length, Math.max(end_char, exactFrom + 1));
      chunks = await deps.store.getChunksForItem(scope, item.id, {
        from_char: exactFrom,
        to_char: exactTo,
        limit: deps.limits.LIST_MAX_LIMIT,
      });
      hit = chunks.find((c) => c.start_char <= end_char && c.end_char >= start_char);
    }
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

export async function executeRead(
  scope: ReadScope,
  input: ReadInput,
  target: ReadTarget,
  deps: VerbsDeps,
  signal?: AbortSignal,
  probe = false,
): Promise<ReadResult> {
  const maxChars = deps.limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
  const windowLimit = () =>
    clampLimit(
      input.last_n,
      deps.limits.READ_DEFAULT_WINDOW_MESSAGES,
      deps.limits.READ_MAX_WINDOW_MESSAGES,
    );

  switch (target.kind) {
    case 'span':
      return executeSpanRead(scope, target.span, deps, probe);
    case 'filter': {
      const prep = await prepareFilter(scope, target.filter, deps, {
        skipFreshness: probe,
        signal,
      });
      if (prep.unresolved) {
        if (prep.unresolved.length > 1) throw new Error('Ambiguous name filter in read');
        return probe
          ? buildProbeResult([])
          : attachFreshness({ items: [], messages: [], omitted_secure_count: 0 }, prep.freshness);
      }
      const limitTarget = windowLimit();
      const sort: ListSort = input.order === 'oldest_first' ? 'oldest_authored' : 'newest_authored';
      const selected: SelectedPage = { rows: [], usedChars: 0, firstTruncated: false };
      let cursor = input.cursor;
      let nextCursor: string | null = null;
      let budgetCapped = false;
      while (selected.rows.length < limitTarget) {
        const fetchPage = (limit: number) =>
          deps.store.listItems(scope, { filter: prep.filter, sort, limit, cursor });
        const page = await fetchPage(
          Math.min(limitTarget - selected.rows.length, deps.limits.LIST_MAX_LIMIT),
        );
        if (page.items.length === 0) {
          nextCursor = null;
          break;
        }
        const { kept, stopped } = selectBudgetedRows(page.items, maxChars, selected);
        if (stopped) {
          budgetCapped = true;
          if (!probe) {
            nextCursor =
              kept === 0
                ? (cursor ?? null)
                : kept < page.items.length
                  ? (await fetchPage(kept)).next_cursor
                  : page.next_cursor;
          }
          break;
        }
        nextCursor = page.next_cursor;
        cursor = page.next_cursor ?? undefined;
        if (!page.next_cursor) break;
      }
      if (probe) return buildProbeResult(selected.rows);
      return attachFreshness(
        await formatSelectedPage(scope, selected, deps, nextCursor, budgetCapped),
        prep.freshness,
      );
    }
    case 'conversation_id': {
      const prep = probe
        ? undefined
        : await prepareFilter(scope, { conversation_id: target.conversation_id }, deps, {
            signal,
          });
      if (input.order !== undefined || input.cursor !== undefined) {
        const limitTarget = windowLimit();
        const sort: ListSort =
          input.order === 'oldest_first' ? 'oldest_authored' : 'newest_authored';
        const selected: SelectedPage = { rows: [], usedChars: 0, firstTruncated: false };
        const convFilter = { conversation_id: target.conversation_id };
        let cursor = input.cursor;
        let nextCursor: string | null = null;
        let budgetCapped = false;
        while (selected.rows.length < limitTarget) {
          const fetchPage = (limit: number) =>
            deps.store.listItems(scope, { filter: convFilter, sort, limit, cursor });
          const page = await fetchPage(
            Math.min(limitTarget - selected.rows.length, deps.limits.LIST_MAX_LIMIT),
          );
          if (page.items.length === 0) {
            nextCursor = null;
            break;
          }
          const { kept, stopped } = selectBudgetedRows(page.items, maxChars, selected);
          if (stopped) {
            budgetCapped = true;
            if (!probe) {
              nextCursor =
                kept === 0
                  ? (cursor ?? null)
                  : kept < page.items.length
                    ? (await fetchPage(kept)).next_cursor
                    : page.next_cursor;
            }
            break;
          }
          nextCursor = page.next_cursor;
          cursor = page.next_cursor ?? undefined;
          if (!page.next_cursor) break;
        }
        if (probe) return buildProbeResult(selected.rows);
        return attachFreshness(
          await formatSelectedPage(scope, selected, deps, nextCursor, budgetCapped),
          prep?.freshness,
        );
      }
      const rows = await deps.store.getConversationWindow(
        scope,
        target.conversation_id,
        windowLimit(),
      );
      const selected: SelectedPage = { rows: [], usedChars: 0, firstTruncated: false };
      selectBudgetedRows(rows, maxChars, selected);
      if (probe) return buildProbeResult(selected.rows);
      return attachFreshness(await formatSelectedPage(scope, selected, deps), prep?.freshness);
    }
    case 'item_ids': {
      const ids = target.item_ids;
      if (ids.length === 0) {
        return probe ? buildProbeResult([]) : { items: [], omitted_secure_count: 0 };
      }
      const items = await deps.store.getItems(scope, ids);
      if (probe) return buildProbeResult(items);
      const attMap = await deps.store.getItemAttachments(scope, ids);
      let remaining = maxChars;
      let omittedSecure = 0;
      const payloads: ReadItemPayload[] = [];
      for (const item of items) {
        if (item.content_withheld && item.tier > LEVEL_PRIVATE) omittedSecure += 1;
        const body = item.content_withheld || item.names_only ? null : item.body_text;
        const p = buildPayload(item, attMap.get(item.id), body, remaining);
        if (p.verbatim && p.text) remaining -= p.text.length;
        payloads.push(p);
      }
      const withheldBySource = summarizeWithheldBySource(payloads);
      return {
        items: payloads,
        omitted_secure_count: omittedSecure,
        ...(withheldBySource ? { withheld_by_source: withheldBySource } : {}),
      };
    }
  }
}
