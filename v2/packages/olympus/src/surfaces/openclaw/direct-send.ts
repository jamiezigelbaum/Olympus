// Host-side durable direct send for OpenClaw (Plan 6, R18, P8, P11).
// Posts strictly to handoff.owner_target — never deliveryContext.to or tool args.
// Uses OpenClaw ReplyPayload (mediaUrl references, never inline attachments), validates before
// sending, reconciles per-part payloadOutcomes, and reports engine acknowledgement failures.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  DirectSendAttachment, DirectSendHandoff, DirectSendReceipt, SurfaceDeliveryAckInput,
} from '@olympus/memory-core';
import type {
  DurableSendPayloadOutcome, DurableSendResult, ReplyPayload,
} from 'openclaw/plugin-sdk/channel-outbound';
import type { OpenClawDurableSend } from './types.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SAFE_FILENAME_RE = /[^A-Za-z0-9._-]/g;

const ALLOWED_REPLY_PAYLOAD_KEYS = new Set([
  'text', 'mediaUrl', 'mediaUrls', 'replyToId', 'replyToTag', 'replyToCurrent',
  'audioAsVoice', 'isError', 'isReasoning', 'isCompactionNotice', 'channelData',
]);

export interface ParsedOwnerTarget {
  readonly channel: string;
  readonly to: string;
}

export function parseOwnerTarget(ownerTarget: string): ParsedOwnerTarget {
  if (typeof ownerTarget !== 'string' || CONTROL_CHARS_RE.test(ownerTarget)) {
    throw new Error('Invalid owner target.');
  }
  const sep = ownerTarget.indexOf(':');
  if (sep <= 0 || sep === ownerTarget.length - 1) throw new Error('Invalid owner target format.');
  const channel = ownerTarget.slice(0, sep).trim().toLowerCase();
  const to = ownerTarget.slice(sep + 1).trim();
  if (!CHANNEL_NAME_RE.test(channel) || to.length === 0) {
    throw new Error('Invalid owner target channel or recipient.');
  }
  return { channel, to };
}

async function loadOpenClawDurableSend(): Promise<OpenClawDurableSend> {
  const sdk = await import('openclaw/plugin-sdk/channel-outbound');
  if (typeof sdk.sendDurableMessageBatch !== 'function') {
    throw new Error('OpenClaw durable outbound SDK unavailable.');
  }
  return sdk.sendDurableMessageBatch;
}

function sanitizeAttachmentName(filename: string): string {
  const base = basename(filename).replace(SAFE_FILENAME_RE, '_');
  const safe = base.length > 0 && base !== '.' && base !== '..' ? base : 'olympus.txt';
  return safe.toLowerCase().endsWith('.txt') ? safe : `${safe}.txt`;
}

async function materializeTextAttachment(
  attachment: DirectSendAttachment,
): Promise<{ readonly mediaUrl: string; readonly cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'olympus-direct-send-'));
  const filePath = join(dir, sanitizeAttachmentName(attachment.filename));
  const mode = 0o600; // number-ok: POSIX owner-only file mode
  await writeFile(filePath, attachment.content, { encoding: 'utf8', mode });
  return {
    mediaUrl: filePath,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Validates OpenClaw ReplyPayload shapes strictly before invoking channel-outbound. */
export function validateReplyPayloads(
  payloads: readonly ReplyPayload[],
  mode: DirectSendHandoff['mode'],
): string | null {
  if (!Array.isArray(payloads) || payloads.length === 0) return 'empty_direct_send_payload';
  let hasMediaRef = false;
  for (const payload of payloads) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return 'invalid_reply_payload';
    }
    for (const key of Object.keys(payload as Record<string, unknown>)) {
      if (!ALLOWED_REPLY_PAYLOAD_KEYS.has(key)) return 'invalid_reply_payload_field';
    }
    const hasText = typeof payload.text === 'string' && payload.text.length > 0;
    const validMediaUrl =
      typeof payload.mediaUrl === 'string' &&
      payload.mediaUrl.length > 0 &&
      !CONTROL_CHARS_RE.test(payload.mediaUrl);
    if (payload.mediaUrl !== undefined && !validMediaUrl) return 'invalid_media_url';
    let validMediaUrls = false;
    if (payload.mediaUrls !== undefined) {
      if (!Array.isArray(payload.mediaUrls) || payload.mediaUrls.length === 0) {
        return 'invalid_media_urls';
      }
      for (const entry of payload.mediaUrls) {
        if (typeof entry !== 'string' || entry.length === 0 || CONTROL_CHARS_RE.test(entry)) {
          return 'invalid_media_urls';
        }
      }
      validMediaUrls = true;
    }
    if (validMediaUrl || validMediaUrls) hasMediaRef = true;
    if (!hasText && !validMediaUrl && !validMediaUrls) return 'empty_reply_payload';
  }
  if (mode === 'text_attachment' && !hasMediaRef) return 'missing_attachment_media_ref';
  return null;
}

const isDeliveredStatus = (status: string): boolean => status === 'sent' || status === 'delivered';

/** Reconciles every expected part index against its individual payloadOutcome. */
export function reconcileDurableSend(
  expectedCount: number,
  outcome: DurableSendResult | undefined,
): { readonly ok: boolean; readonly deliveredParts: number; readonly errorCode?: string } {
  if (!outcome || typeof outcome !== 'object') {
    return { ok: false, deliveredParts: 0, errorCode: 'direct_send_failed' };
  }
  const list = outcome.payloadOutcomes;
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, deliveredParts: 0, errorCode: 'missing_part_outcomes' };
  }

  const byIndex = new Map<number, DurableSendPayloadOutcome>();
  for (const item of list) {
    if (!item || typeof item.index !== 'number' || !Number.isInteger(item.index)) {
      return { ok: false, deliveredParts: 0, errorCode: 'invalid_part_outcome' };
    }
    if (item.index >= 0 && item.index < expectedCount) byIndex.set(item.index, item);
  }

  let deliveredParts = 0;
  let failureCode: string | undefined;
  for (let i = 0; i < expectedCount; i += 1) {
    const part = byIndex.get(i);
    if (!part) {
      failureCode ??= 'missing_part_outcome';
    } else if (isDeliveredStatus(part.status)) {
      deliveredParts += 1;
    } else {
      failureCode ??= part.status === 'suppressed' ? 'part_suppressed' : 'part_failed';
    }
  }

  if (!isDeliveredStatus(outcome.status)) {
    return { ok: false, deliveredParts, errorCode: failureCode ?? 'direct_send_failed' };
  }
  if (deliveredParts !== expectedCount) {
    return { ok: false, deliveredParts, errorCode: failureCode ?? 'partial_delivery' };
  }
  return { ok: true, deliveredParts };
}

export type DirectSendExecutionResult =
  | { readonly ok: true; readonly receipt: DirectSendReceipt }
  | { readonly ok: false; readonly error: string };

export interface DirectSendDeps {
  readonly openClawConfig: unknown;
  readonly sendDurableMessageBatch?: OpenClawDurableSend;
  readonly acknowledgeDirectSend: (
    input: SurfaceDeliveryAckInput,
  ) => Promise<{ readonly acknowledged: true }>;
}

async function sendAckStrict(
  deps: DirectSendDeps,
  input: SurfaceDeliveryAckInput,
): Promise<boolean> {
  try {
    return (await deps.acknowledgeDirectSend(input))?.acknowledged === true;
  } catch {
    return false;
  }
}

async function failWithAck(
  deps: DirectSendDeps,
  deliveryId: string,
  errorCode: string,
  partsSent: number,
  message: string,
): Promise<DirectSendExecutionResult> {
  const ackOk = await sendAckStrict(deps, {
    delivery_id: deliveryId,
    status: 'failed',
    error: errorCode,
    parts_sent: partsSent,
  });
  return {
    ok: false,
    error: ackOk ? message : `${message} Engine delivery acknowledgement also failed.`,
  };
}

export async function executeDirectSend(
  handoff: DirectSendHandoff,
  deps: DirectSendDeps,
): Promise<DirectSendExecutionResult> {
  let target: ParsedOwnerTarget;
  try {
    target = parseOwnerTarget(handoff.owner_target);
  } catch {
    return failWithAck(
      deps,
      handoff.delivery_id,
      'invalid_owner_target',
      0,
      'Direct send failed: invalid owner target.',
    );
  }

  let cleanup: (() => Promise<void>) | undefined;
  try {
    let payloads: readonly ReplyPayload[];
    if (handoff.mode === 'text_attachment') {
      const att = handoff.attachment;
      if (!att || typeof att.filename !== 'string' || att.filename.trim().length === 0 ||
          typeof att.content !== 'string' || att.content.length === 0) {
        return failWithAck(
          deps,
          handoff.delivery_id,
          'missing_attachment',
          0,
          'Direct send failed: required text attachment is missing.',
        );
      }
      const materialized = await materializeTextAttachment(att);
      cleanup = materialized.cleanup;
      const header = handoff.parts[0]?.text;
      const payload: ReplyPayload = {
        ...(header && header.length > 0 ? { text: header } : {}),
        mediaUrl: materialized.mediaUrl,
      };
      payloads = [payload];
    } else {
      payloads = [...handoff.parts]
        .sort((a, b) => a.index - b.index)
        .map((part) => ({ text: part.text }));
    }

    const validationError = validateReplyPayloads(payloads, handoff.mode);
    if (validationError) {
      return failWithAck(
        deps,
        handoff.delivery_id,
        validationError,
        0,
        `Direct send failed: invalid outbound payload (${validationError}).`,
      );
    }

    let outcome: DurableSendResult | undefined;
    try {
      const send = deps.sendDurableMessageBatch ?? (await loadOpenClawDurableSend());
      outcome = await send({
        cfg: deps.openClawConfig,
        channel: target.channel,
        to: target.to,
        payloads,
        durability: 'required',
        bestEffort: false,
      });
    } catch {
      outcome = undefined;
    }

    const reconciled = reconcileDurableSend(payloads.length, outcome);
    if (!reconciled.ok) {
      return failWithAck(
        deps,
        handoff.delivery_id,
        reconciled.errorCode ?? 'direct_send_failed',
        reconciled.deliveredParts,
        'Direct send to the owner chat failed before all parts were delivered.',
      );
    }

    const ackOk = await sendAckStrict(deps, {
      delivery_id: handoff.delivery_id,
      status: 'sent',
      parts_sent: reconciled.deliveredParts,
    });
    if (!ackOk) {
      return {
        ok: false,
        error: 'Direct send delivered to owner chat, but engine delivery acknowledgement failed.',
      };
    }

    return {
      ok: true,
      receipt: {
        sent: true,
        chars: handoff.receipt.chars,
        parts: handoff.receipt.parts,
      },
    };
  } finally {
    if (cleanup) {
      try {
        await cleanup();
      } catch {
        // Best-effort cleanup of temp file after durable send finishes.
      }
    }
  }
}
