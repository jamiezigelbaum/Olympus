// Byte-exact direct-send handoff and verbatim fallback formatting (Plan 6, P8, R18, M0 test 13, A40).

import { randomUUID } from 'node:crypto';
import type {
  DirectSendHandoff,
  DirectSendPart,
  DirectSendReceipt,
  FormattedMessage,
  Limits,
  ReadItemPayload,
  ReadResult,
} from '@olympus/memory-core';
import type { EngineReadResult } from '../engine/api-types.ts';
import {
  buildExactTextUrl,
  MISSING_OWNER_TARGET_REASON,
  SECURE_SENT_MARKER,
  VERBATIM_INSTRUCTION,
} from './index.ts';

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
  const push = (title: string, sender: string, ts: number | null, text: string | null) => {
    if (text !== null) units.push({ title, sender, dateIso: formatIso(ts), text });
  };
  for (const i of result.items) {
    push(
      i.title ?? i.item_id,
      i.sender?.display_name ?? 'Unknown sender',
      i.authored_at ?? i.saved_at,
      i.text,
    );
  }
  for (const m of result.messages ?? []) {
    push(m.item_id, m.sender.display_name, m.timestamp_ms, m.text);
  }
  return units;
}

export interface BuiltDirectSendHandoff {
  readonly handoff: DirectSendHandoff;
  readonly receipt: DirectSendReceipt;
}

export function buildDirectSendHandoff(params: {
  readonly result: ReadResult;
  readonly ownerTarget: string;
  readonly limits: Limits;
  readonly deliveryId?: string;
}): BuiltDirectSendHandoff | null {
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
  const base = {
    delivery_id: params.deliveryId ?? `dlv_${randomUUID()}`,
    owner_target: params.ownerTarget,
  };
  if (mustAttach || slices.length > params.limits.DIRECT_SEND_MAX_INLINE_PARTS) {
    return {
      handoff: {
        ...base,
        mode: 'text_attachment',
        parts: [],
        attachment: {
          filename: sanitizeAttachmentFilename(units[0]?.title ?? 'olympus-text'),
          mime_type: 'text/plain',
          content: units.map((u) => u.text).join('\n\n'),
        },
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
    handoff: { ...base, mode: 'inline_parts', parts },
    receipt: { sent: true, chars: totalChars, parts: parts.length },
  };
}

const confirmEntry = <T extends { readonly omitted_reason?: string }>(entry: T): T =>
  entry.omitted_reason === 'send_not_confirmed'
    ? { ...entry, omitted_reason: 'sent_to_owner' }
    : entry;

export const confirmDirectSendResult = (
  reply: ReadResult,
  receipt: DirectSendReceipt,
  includeSecureMarker = false,
): ReadResult => ({
  ...reply,
  items: reply.items.map(confirmEntry),
  ...(reply.messages !== undefined ? { messages: reply.messages.map(confirmEntry) } : {}),
  direct_send: receipt,
  ...(includeSecureMarker ? { secure_marker: SECURE_SENT_MARKER } : {}),
});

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
  readonly directSendReceipt?: DirectSendReceipt;
  readonly verbatimInstruction?: string;
}

export function applyReadDelivery(options: ReadDeliveryOptions): ReadDeliveryOutcome {
  const { result, sendToOwner, supportsDirectSend, limits, dashboardBaseUrl } = options;
  const direct = sendToOwner && supportsDirectSend;
  const target = options.ownerDirectSendTarget?.trim() ?? '';
  if (direct && (!options.isOwnerTurn || !target)) {
    const reason = options.isOwnerTurn
      ? MISSING_OWNER_TARGET_REASON
      : 'Direct send requires an owner turn.';
    return {
      result: { ...result, items: [], messages: undefined, denied_reason: reason },
      directSendChars: 0,
    };
  }

  const built = direct ? buildDirectSendHandoff({ result, ownerTarget: target, limits }) : null;
  const maxVerbatim = limits.TOOL_RESULT_VERBATIM_MAX_CHARS;

  const deliverItem = (e: ReadItemPayload): ReadItemPayload => {
    if (direct) {
      return e.text === null
        ? e
        : { ...e, text: null, heading: null, omitted_reason: 'send_not_confirmed' };
    }
    const truncated = e.text !== null && e.text.length > maxVerbatim;
    return {
      ...e,
      verbatim: true,
      text: truncated ? null : e.text,
      total_chars: e.text === null ? e.total_chars : e.text.length,
      ...(truncated ? { omitted_reason: 'truncated_to_link' as const } : {}),
      exact_text_url:
        e.omitted_reason === 'names_only'
          ? null
          : (e.exact_text_url ?? buildExactTextUrl(dashboardBaseUrl, e)),
    };
  };

  const deliverMessage = (e: FormattedMessage): FormattedMessage => {
    if (direct) {
      return e.text === null
        ? e
        : { ...e, text: null, formatted_line: null, omitted_reason: 'send_not_confirmed' };
    }
    const len = e.text?.length ?? 0;
    const truncated = e.text !== null && len > maxVerbatim;
    return {
      ...e,
      text: truncated ? null : e.text,
      ...(truncated ? { formatted_line: null } : {}),
      verbatim: true,
      total_chars: len,
      exact_text_url: buildExactTextUrl(dashboardBaseUrl, {
        item_id: e.item_id,
        start_char: 0,
        end_char: len,
      }),
    } as FormattedMessage;
  };

  const verbatimInstruction = !direct && sendToOwner ? VERBATIM_INSTRUCTION : undefined;
  return {
    result: {
      ...result,
      items: result.items.map(deliverItem),
      ...(result.messages !== undefined ? { messages: result.messages.map(deliverMessage) } : {}),
      ...(built ? { direct_send_handoff: built.handoff } : {}),
      ...(verbatimInstruction ? { verbatim_instruction: verbatimInstruction } : {}),
    } as EngineReadResult,
    directSendChars: built?.receipt.chars ?? 0,
    directSendReceipt: built?.receipt,
    verbatimInstruction,
  };
}
