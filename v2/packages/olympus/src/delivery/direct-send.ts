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
  return `${stem.length > 0 ? stem : 'olympus-text'}.txt`;
}

function collectUnits(result: ReadResult): readonly DeliverableUnit[] {
  const fromItems = result.items
    .filter((i): i is ReadItemPayload & { readonly text: string } => i.text !== null)
    .map((i) => ({
      title: i.title ?? i.item_id,
      sender: i.sender?.display_name ?? 'Unknown sender',
      dateIso: formatIso(i.authored_at ?? i.saved_at),
      text: i.text,
    }));
  if (fromItems.length > 0 || !result.messages) return fromItems;
  return result.messages
    .filter((m): m is FormattedMessage & { readonly text: string } => m.text !== null)
    .map((m) => ({
      title: m.item_id,
      sender: m.sender.display_name,
      dateIso: formatIso(m.timestamp_ms),
      text: m.text,
    }));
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
  if (sendToOwner && supportsDirectSend) {
    const deny = (reason: string): ReadDeliveryOutcome => ({
      result: { ...result, items: [], messages: undefined, denied_reason: reason },
      directSendChars: 0,
    });
    if (!options.isOwnerTurn) return deny('Direct send requires an owner turn.');
    const target = ownerDirectSendTarget?.trim() ?? '';
    if (!target) return deny(MISSING_OWNER_TARGET_REASON);
    const handoff = buildDirectSendHandoff({ result, ownerTarget: target, limits });
    const base: EngineReadResult = {
      items: [],
      omitted_secure_count: result.omitted_secure_count,
      secure_marker: result.secure_marker,
      denied_reason: result.denied_reason,
      approval_required: result.approval_required,
      freshness: result.freshness,
    };
    return handoff
      ? {
          result: { ...base, direct_send: handoff.receipt, direct_send_handoff: handoff },
          directSendChars: handoff.receipt.chars,
        }
      : { result: base, directSendChars: 0 };
  }

  const verbatimFields = (
    item_id: string,
    text: string | null,
    start_char: number,
    end_char: number,
    omitted_reason?: string,
    existingUrl?: string | null,
  ) => {
    const exact_text_url =
      omitted_reason === 'names_only'
        ? null
        : (existingUrl ?? buildExactTextUrl(dashboardBaseUrl, { item_id, start_char, end_char }));
    const truncated = text !== null && text.length > limits.TOOL_RESULT_VERBATIM_MAX_CHARS;
    return {
      text: truncated ? null : text,
      total_chars: text?.length ?? 0,
      truncated,
      exact_text_url,
    };
  };

  const items: ReadItemPayload[] = result.items.map((item) => {
    const f = verbatimFields(
      item.item_id,
      item.text,
      item.start_char,
      item.end_char,
      item.omitted_reason,
      item.exact_text_url,
    );
    return {
      ...item,
      verbatim: true,
      text: f.text,
      total_chars: item.text === null ? item.total_chars : f.total_chars,
      ...(f.truncated ? { omitted_reason: 'truncated_to_link' as const } : {}),
      exact_text_url: f.exact_text_url,
    };
  });
  const messages = result.messages?.map((msg) => {
    const f = verbatimFields(msg.item_id, msg.text, 0, msg.text?.length ?? 0, msg.omitted_reason);
    return {
      ...msg,
      text: f.text,
      ...(f.truncated ? { formatted_line: null } : {}),
      verbatim: true,
      total_chars: f.total_chars,
      exact_text_url: f.exact_text_url,
    };
  });
  const verbatimInstruction = sendToOwner ? VERBATIM_INSTRUCTION : undefined;
  return {
    result: {
      ...result,
      items,
      ...(messages !== undefined ? { messages } : {}),
      ...(verbatimInstruction !== undefined ? { verbatim_instruction: verbatimInstruction } : {}),
    } as EngineReadResult,
    directSendChars: 0,
    verbatimInstruction,
  };
}
