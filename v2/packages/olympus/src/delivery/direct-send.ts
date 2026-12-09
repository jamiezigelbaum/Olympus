// Byte-exact direct-send handoff and verbatim fallback formatting (Plan 6, P8, R18, M0 test 13).

import { randomUUID } from 'node:crypto';
import type {
  DirectSendHandoff,
  DirectSendPart,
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

function findBoundarySplit(text: string, maxChars: number): number {
  if (text.length <= maxChars) return text.length;
  const win = text.slice(0, maxChars);
  for (const sep of ['\r\n\r\n', '\n\n', '\n', ' ']) {
    const pos = win.lastIndexOf(sep);
    if (pos > 0) return pos + sep.length;
  }
  return maxChars;
}

function splitExactText(unit: DeliverableUnit, maxPartChars: number): readonly string[] {
  const overhead = formatPartHeader(unit, maxPartChars, maxPartChars).length + '\n\n'.length;
  const maxBody = Math.max(1, maxPartChars - overhead);
  if (unit.text.length <= maxBody) return [unit.text];
  const slices: string[] = [];
  for (let offset = 0; offset < unit.text.length; ) {
    const remaining = unit.text.slice(offset);
    const step = findBoundarySplit(remaining, maxBody);
    slices.push(remaining.slice(0, step));
    offset += step;
  }
  return slices;
}

function sanitizeFilename(title: string): string {
  const cleaned = title.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return `${cleaned.length > 0 ? cleaned : 'olympus-text'}.txt`;
}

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
    const lines = result.messages
      .filter((m) => m.text !== null)
      .map(
        (m) =>
          m.formatted_line ??
          `${formatDateIso(m.timestamp_ms)} ${m.sender.display_name}: ${m.text}`,
      );
    if (lines.length > 0) {
      units.push({
        title: 'Conversation excerpt',
        sender: 'Multiple senders',
        dateIso: formatDateIso(result.messages[0]?.timestamp_ms ?? null),
        text: lines.join('\n'),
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
  for (const unit of units) {
    totalChars += unit.text.length;
    for (const slice of splitExactText(unit, params.limits.DIRECT_SEND_PART_MAX_CHARS)) {
      slices.push({ unit, slice });
    }
  }

  const deliveryId = params.deliveryId ?? `dlv_${randomUUID()}`;
  const totalParts = slices.length;
  if (totalParts > params.limits.DIRECT_SEND_MAX_INLINE_PARTS) {
    return {
      delivery_id: deliveryId,
      owner_target: params.ownerTarget,
      mode: 'text_attachment',
      parts: [],
      attachment: {
        filename: sanitizeFilename(units[0]?.title ?? 'olympus-text'),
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

function applyVerbatimItem(
  item: ReadItemPayload,
  limits: Limits,
  baseUrl: string,
): ReadItemPayload {
  const exactUrl =
    item.omitted_reason === 'names_only'
      ? null
      : (item.exact_text_url ?? buildExactTextUrl(baseUrl, item));
  if (item.text === null) {
    return { ...item, verbatim: true, exact_text_url: exactUrl };
  }
  const totalChars = item.text.length;
  if (totalChars > limits.TOOL_RESULT_VERBATIM_MAX_CHARS) {
    return {
      ...item,
      verbatim: true,
      text: null,
      total_chars: totalChars,
      omitted_reason: 'truncated_to_link',
      exact_text_url: exactUrl,
    };
  }
  return { ...item, verbatim: true, total_chars: totalChars, exact_text_url: exactUrl };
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
  return {
    result: { ...result, items },
    directSendChars: 0,
    verbatimInstruction: sendToOwner ? VERBATIM_INSTRUCTION : undefined,
  };
}
