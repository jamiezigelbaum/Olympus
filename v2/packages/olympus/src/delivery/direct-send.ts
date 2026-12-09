// Byte-exact direct-send handoff and verbatim fallback formatting (Plan 6, P8, R18, M0 test 13).

import { randomUUID } from 'node:crypto';
import type {
  DirectSendHandoff,
  DirectSendPart,
  FormattedMessage,
  Limits,
  ReadItemPayload,
  ReadResult,
} from '@olympus/memory-core';
import type { EngineReadResult } from '../engine/api-types.ts';
import { buildExactTextUrl, MISSING_OWNER_TARGET_REASON, VERBATIM_INSTRUCTION } from './format.ts';

interface DeliverableUnit {
  readonly title: string;
  readonly sender: string;
  readonly dateIso: string;
  readonly text: string;
}

function formatDateIso(ts: number | null): string {
  return ts !== null && Number.isFinite(ts) ? new Date(ts).toISOString() : 'unknown date';
}

function formatPartHeader(unit: DeliverableUnit, index: number, total: number): string {
  return `${unit.title} | ${unit.sender} | ${unit.dateIso} | part ${index} of ${total}`;
}

function findParagraphOrMessageBoundary(text: string, maxChars: number): number | null {
  if (text.length <= maxChars) return text.length;
  const win = text.slice(0, maxChars);
  for (const sep of ['\r\n\r\n', '\n\n', '\n']) {
    const pos = win.lastIndexOf(sep);
    if (pos > 0) return pos + sep.length;
  }
  return null;
}

function splitExactText(unit: DeliverableUnit, maxPartChars: number): readonly string[] | null {
  const overhead = formatPartHeader(unit, maxPartChars, maxPartChars).length + '\n\n'.length;
  const maxBody = Math.max(1, maxPartChars - overhead);
  if (unit.text.length <= maxBody) return [unit.text];
  const slices: string[] = [];
  for (let offset = 0; offset < unit.text.length; ) {
    const remaining = unit.text.slice(offset);
    const step = findParagraphOrMessageBoundary(remaining, maxBody);
    if (step === null) return null;
    slices.push(remaining.slice(0, step));
    offset += step;
  }
  return slices;
}

const ATTACHMENT_FILENAME_STEM_MAX = 80; // number-ok: safe cross-platform attachment filename stem length

/**
 * Produces a safe `.txt` attachment filename from an untrusted item title (Amendment 22).
 * Removes path separators, dots, control characters, and bounds length; never reaches a model.
 */
export function sanitizeAttachmentFilename(title: string): string {
  const stem = title
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, ATTACHMENT_FILENAME_STEM_MAX)
    .replace(/[-_]+$/g, '');
  return `${stem.length > 0 ? stem : 'olympus-text'}.txt`;
}

/** Collects raw text units identically from either `items` or `messages` (never `formatted_line`). */
function collectDeliverableUnits(result: ReadResult): readonly DeliverableUnit[] {
  const units: DeliverableUnit[] = [];
  for (const item of result.items) {
    if (item.text === null) continue;
    units.push({
      title: item.title ?? item.item_id,
      sender: item.sender?.display_name ?? 'Unknown sender',
      dateIso: formatDateIso(item.authored_at ?? item.saved_at),
      text: item.text,
    });
  }
  if (units.length === 0 && result.messages && result.messages.length > 0) {
    for (const msg of result.messages) {
      if (msg.text === null) continue;
      units.push({
        title: msg.item_id,
        sender: msg.sender.display_name,
        dateIso: formatDateIso(msg.timestamp_ms),
        text: msg.text,
      });
    }
  }
  return units;
}

export function buildDirectSendHandoff(params: {
  readonly result: ReadResult;
  readonly ownerTarget: string;
  readonly limits: Limits;
  readonly deliveryId?: string;
}): DirectSendHandoff | null {
  const units = collectDeliverableUnits(params.result);
  if (units.length === 0) return null;

  const slices: { readonly unit: DeliverableUnit; readonly slice: string }[] = [];
  let totalChars = 0;
  let mustAttach = false;
  for (const unit of units) {
    totalChars += unit.text.length;
    if (mustAttach) continue;
    const unitSlices = splitExactText(unit, params.limits.DIRECT_SEND_PART_MAX_CHARS);
    if (unitSlices === null) {
      mustAttach = true;
      continue;
    }
    for (const slice of unitSlices) {
      slices.push({ unit, slice });
    }
  }

  const deliveryId = params.deliveryId ?? `dlv_${randomUUID()}`;
  const totalParts = slices.length;
  if (mustAttach || totalParts > params.limits.DIRECT_SEND_MAX_INLINE_PARTS) {
    return {
      delivery_id: deliveryId,
      owner_target: params.ownerTarget,
      mode: 'text_attachment',
      parts: [],
      attachment: {
        filename: sanitizeAttachmentFilename(units[0]?.title ?? 'olympus-text'),
        mime_type: 'text/plain',
        content: units.map((u) => u.text).join('\n\n'),
      },
      receipt: { sent: true, chars: totalChars, parts: 1 },
    };
  }

  const parts: DirectSendPart[] = slices.map(({ unit, slice }, idx) => ({
    index: idx + 1,
    total: totalParts,
    text: `${formatPartHeader(unit, idx + 1, totalParts)}\n\n${slice}`,
  }));
  return {
    delivery_id: deliveryId,
    owner_target: params.ownerTarget,
    mode: 'inline_parts',
    parts,
    receipt: { sent: true, chars: totalChars, parts: parts.length },
  };
}

interface DeliveredMessage extends FormattedMessage {
  readonly verbatim?: boolean;
  readonly total_chars?: number;
  readonly exact_text_url?: string | null;
}

interface DeliveredReadResult extends EngineReadResult {
  readonly verbatim_instruction?: string;
}

function formatVerbatimRaw(
  entry: {
    readonly item_id: string;
    readonly text: string | null;
    readonly start_char: number;
    readonly end_char: number;
    readonly omitted_reason?: string;
    readonly exact_text_url?: string | null;
  },
  limits: Limits,
  baseUrl: string,
): {
  readonly text: string | null;
  readonly totalChars: number;
  readonly truncated: boolean;
  readonly exactUrl: string | null;
} {
  const exactUrl =
    entry.omitted_reason === 'names_only'
      ? null
      : (entry.exact_text_url ??
        buildExactTextUrl(baseUrl, {
          item_id: entry.item_id,
          start_char: entry.start_char,
          end_char: entry.end_char,
        }));
  if (entry.text === null) {
    return { text: null, totalChars: 0, truncated: false, exactUrl };
  }
  const totalChars = entry.text.length;
  if (totalChars > limits.TOOL_RESULT_VERBATIM_MAX_CHARS) {
    return { text: null, totalChars, truncated: true, exactUrl };
  }
  return { text: entry.text, totalChars, truncated: false, exactUrl };
}

function applyVerbatimItem(
  item: ReadItemPayload,
  limits: Limits,
  baseUrl: string,
): ReadItemPayload {
  const formatted = formatVerbatimRaw(item, limits, baseUrl);
  if (formatted.truncated) {
    return {
      ...item,
      verbatim: true,
      text: null,
      total_chars: formatted.totalChars,
      omitted_reason: 'truncated_to_link',
      exact_text_url: formatted.exactUrl,
    };
  }
  return {
    ...item,
    verbatim: true,
    text: formatted.text,
    total_chars: item.text === null ? item.total_chars : formatted.totalChars,
    exact_text_url: formatted.exactUrl,
  };
}

function applyVerbatimMessage(
  msg: FormattedMessage,
  limits: Limits,
  baseUrl: string,
): DeliveredMessage {
  const formatted = formatVerbatimRaw(
    {
      item_id: msg.item_id,
      text: msg.text,
      start_char: 0,
      end_char: msg.text?.length ?? 0,
      omitted_reason: msg.omitted_reason,
    },
    limits,
    baseUrl,
  );
  if (formatted.truncated) {
    return {
      ...msg,
      text: null,
      formatted_line: null,
      verbatim: true,
      total_chars: formatted.totalChars,
      exact_text_url: formatted.exactUrl,
    };
  }
  return {
    ...msg,
    text: formatted.text,
    verbatim: true,
    total_chars: formatted.totalChars,
    exact_text_url: formatted.exactUrl,
  };
}

export interface ReadDeliveryOptions {
  readonly result: ReadResult;
  readonly sendToOwner: boolean;
  readonly supportsDirectSend: boolean;
  readonly ownerDirectSendTarget: string | null;
  readonly limits: Limits;
  readonly dashboardBaseUrl: string;
  readonly isOwnerTurn: boolean;
}

export interface ReadDeliveryOutcome {
  readonly result: EngineReadResult;
  readonly directSendChars: number;
  readonly verbatimInstruction?: string;
}

export function applyReadDelivery(options: ReadDeliveryOptions): ReadDeliveryOutcome {
  const { result, sendToOwner, supportsDirectSend, ownerDirectSendTarget, limits } = options;
  if (sendToOwner && supportsDirectSend) {
    if (!options.isOwnerTurn) {
      return {
        result: {
          ...result,
          items: [],
          messages: undefined,
          denied_reason: 'Direct send requires an owner turn.',
        },
        directSendChars: 0,
      };
    }
    const target = ownerDirectSendTarget?.trim() ?? '';
    if (!target) {
      return {
        result: {
          ...result,
          items: [],
          messages: undefined,
          denied_reason: MISSING_OWNER_TARGET_REASON,
        },
        directSendChars: 0,
      };
    }
    const handoff = buildDirectSendHandoff({ result, ownerTarget: target, limits });
    if (!handoff) {
      return {
        result: {
          items: [],
          omitted_secure_count: result.omitted_secure_count,
          secure_marker: result.secure_marker,
          approval_required: result.approval_required,
          denied_reason: result.denied_reason,
        },
        directSendChars: 0,
      };
    }
    return {
      result: {
        items: [],
        direct_send: handoff.receipt,
        direct_send_handoff: handoff,
        omitted_secure_count: result.omitted_secure_count,
        secure_marker: result.secure_marker,
        denied_reason: result.denied_reason,
      },
      directSendChars: handoff.receipt.chars,
    };
  }

  const items = result.items.map((item) =>
    applyVerbatimItem(item, limits, options.dashboardBaseUrl),
  );
  const messages = result.messages?.map((msg) =>
    applyVerbatimMessage(msg, limits, options.dashboardBaseUrl),
  );
  const verbatimInstruction = sendToOwner ? VERBATIM_INSTRUCTION : undefined;
  const deliveredResult: DeliveredReadResult = {
    ...result,
    items,
    ...(messages !== undefined ? { messages } : {}),
    ...(verbatimInstruction !== undefined ? { verbatim_instruction: verbatimInstruction } : {}),
  };
  return {
    result: deliveredResult,
    directSendChars: 0,
    verbatimInstruction,
  };
}
