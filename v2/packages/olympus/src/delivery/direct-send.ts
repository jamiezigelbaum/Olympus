// Byte-exact direct-send handoff and verbatim fallback formatting (Plan 6, P8, R18, M0 test 13, A40).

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
import { buildExactTextUrl, MISSING_OWNER_TARGET_REASON, VERBATIM_INSTRUCTION } from './index.ts';

interface DeliverableUnit {
  readonly title: string;
  readonly sender: string;
  readonly dateIso: string;
  readonly text: string;
}

const ATTACHMENT_STEM_MAX = 80; // number-ok: safe cross-platform attachment filename stem length
const formatIso = (ts: number | null): string =>
  ts !== null && Number.isFinite(ts) ? new Date(ts).toISOString() : 'unknown date';
const partHeader = (u: DeliverableUnit, i: number, n: number): string =>
  `${u.title} | ${u.sender} | ${u.dateIso} | part ${i} of ${n}`;

function splitExactText(unit: DeliverableUnit, maxPartChars: number): readonly string[] | null {
  const maxBody = Math.max(
    1,
    maxPartChars - partHeader(unit, maxPartChars, maxPartChars).length - 2,
  );
  if (unit.text.length <= maxBody) return [unit.text];
  const slices: string[] = [];
  for (let offset = 0; offset < unit.text.length; ) {
    const rem = unit.text.slice(offset);
    const win = rem.slice(0, maxBody);
    const sep =
      rem.length <= maxBody ? null : ['\r\n\r\n', '\n\n', '\n'].find((s) => win.lastIndexOf(s) > 0);
    const step = sep === null ? rem.length : sep ? win.lastIndexOf(sep) + sep.length : null;
    if (step === null) return null;
    slices.push(rem.slice(0, step));
    offset += step;
  }
  return slices;
}

export function sanitizeAttachmentFilename(title: string): string {
  const stem = title
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, ATTACHMENT_STEM_MAX)
    .replace(/[-_]+$/g, '');
  return `${stem || 'olympus-text'}.txt`;
}

function collectUnits(result: ReadResult): readonly DeliverableUnit[] {
  const units: DeliverableUnit[] = [];
  for (const item of result.items) {
    if (item.text === null) continue;
    units.push({
      title: item.title ?? item.item_id,
      sender: item.sender?.display_name ?? 'Unknown sender',
      dateIso: formatIso(item.authored_at ?? item.saved_at),
      text: item.text,
    });
  }
  for (const msg of result.messages ?? []) {
    if (msg.text === null) continue;
    units.push({
      title: msg.item_id,
      sender: msg.sender.display_name,
      dateIso: formatIso(msg.timestamp_ms),
      text: msg.text,
    });
  }
  return units;
}

export function buildDirectSendHandoff(params: {
  readonly result: ReadResult;
  readonly ownerTarget: string;
  readonly limits: Limits;
  readonly deliveryId?: string;
}): DirectSendHandoff | null {
  const units = collectUnits(params.result);
  if (units.length === 0) return null;
  const slices: { readonly unit: DeliverableUnit; readonly slice: string }[] = [];
  let totalChars = 0;
  let mustAttach = false;
  for (const unit of units) {
    totalChars += unit.text.length;
    if (mustAttach) continue;
    const unitSlices = splitExactText(unit, params.limits.DIRECT_SEND_PART_MAX_CHARS);
    if (!unitSlices) mustAttach = true;
    else for (const slice of unitSlices) slices.push({ unit, slice });
  }
  const deliveryId = params.deliveryId ?? `dlv_${randomUUID()}`;
  if (mustAttach || slices.length > params.limits.DIRECT_SEND_MAX_INLINE_PARTS) {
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
    total: slices.length,
    text: `${partHeader(unit, idx + 1, slices.length)}\n\n${slice}`,
  }));
  return {
    delivery_id: deliveryId,
    owner_target: params.ownerTarget,
    mode: 'inline_parts',
    parts,
    receipt: { sent: true, chars: totalChars, parts: parts.length },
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
  const {
    result,
    sendToOwner,
    supportsDirectSend,
    ownerDirectSendTarget,
    limits,
    dashboardBaseUrl,
  } = options;
  const direct = sendToOwner && supportsDirectSend;
  const target = ownerDirectSendTarget?.trim() ?? '';
  if (direct && (!options.isOwnerTurn || !target)) {
    const reason = options.isOwnerTurn
      ? MISSING_OWNER_TARGET_REASON
      : 'Direct send requires an owner turn.';
    return {
      result: { ...result, items: [], messages: undefined, denied_reason: reason },
      directSendChars: 0,
    };
  }

  const handoff = direct ? buildDirectSendHandoff({ result, ownerTarget: target, limits }) : null;
  const maxVerbatim = limits.TOOL_RESULT_VERBATIM_MAX_CHARS;

  const deliverItem = (entry: ReadItemPayload): ReadItemPayload => {
    if (direct) {
      return entry.text === null
        ? entry
        : { ...entry, text: null, heading: null, omitted_reason: 'sent_to_owner' };
    }
    const truncated = entry.text !== null && entry.text.length > maxVerbatim;
    const exactUrl =
      entry.omitted_reason === 'names_only'
        ? null
        : (entry.exact_text_url ?? buildExactTextUrl(dashboardBaseUrl, entry));
    return {
      ...entry,
      verbatim: true,
      text: truncated ? null : entry.text,
      total_chars: entry.text === null ? entry.total_chars : entry.text.length,
      ...(truncated ? { omitted_reason: 'truncated_to_link' as const } : {}),
      exact_text_url: exactUrl,
    };
  };

  const deliverMessage = (entry: FormattedMessage): FormattedMessage => {
    if (direct) {
      return entry.text === null
        ? entry
        : { ...entry, text: null, formatted_line: null, omitted_reason: 'sent_to_owner' };
    }
    const len = entry.text?.length ?? 0;
    const truncated = entry.text !== null && len > maxVerbatim;
    const exactUrl = buildExactTextUrl(dashboardBaseUrl, {
      item_id: entry.item_id,
      start_char: 0,
      end_char: len,
    });
    return {
      ...entry,
      text: truncated ? null : entry.text,
      ...(truncated ? { formatted_line: null } : {}),
      verbatim: true,
      total_chars: len,
      exact_text_url: exactUrl,
    } as FormattedMessage;
  };

  const items = result.items.map(deliverItem);
  const messages = result.messages?.map(deliverMessage);
  const verbatimInstruction = !direct && sendToOwner ? VERBATIM_INSTRUCTION : undefined;
  return {
    result: {
      ...result,
      items,
      ...(messages !== undefined ? { messages } : {}),
      ...(handoff ? { direct_send: handoff.receipt, direct_send_handoff: handoff } : {}),
      ...(verbatimInstruction ? { verbatim_instruction: verbatimInstruction } : {}),
    } as EngineReadResult,
    directSendChars: handoff?.receipt.chars ?? 0,
    verbatimInstruction,
  };
}
