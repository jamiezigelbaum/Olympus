// Host-side durable direct send for OpenClaw (Plan 6, R18, P8, P11).
// Posts strictly to handoff.owner_target through channel-outbound, stores attachments in
// OpenClaw's media store so the delivery queue owns file lifetime, and maps every outcome to a
// closed list of surface-owned failure kinds so no host or SDK string ever reaches the model.

import type {
  DirectSendHandoff,
  DirectSendReceipt,
  SurfaceDeliveryAckInput,
} from '@olympus/memory-core';
import type { DurableMessageBatchSendResult } from 'openclaw/plugin-sdk/channel-outbound';
import type { ReplyPayload } from 'openclaw/plugin-sdk/reply-payload';
import type { OpenClawDurableSend, OpenClawSaveMediaBuffer } from './types.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/gu;
const HAS_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SAFE_FILENAME_RE = /[^A-Za-z0-9._-]/g;
const MULTI_DOT_RE = /\.{2,}/g;
const EDGE_PUNCT_RE = /^[._-]+|[._-]+$/g;
const TXT_SUFFIX_RE = /\.txt$/i;
const MAX_ATTACHMENT_STEM_CHARS = 120; // number-ok: safe basename cap under POSIX NAME_MAX (255)

export type DirectSendFailureKind =
  | 'invalid_owner_target'
  | 'missing_attachment'
  | 'media_without_path'
  | 'media_store_failed'
  | 'send_unconfirmed'
  | 'send_suppressed'
  | 'send_partial_failed'
  | 'send_failed'
  | 'send_thrown'
  | 'send_unexpected_status';

const FAILURE_MESSAGES: Readonly<Record<DirectSendFailureKind, string>> = {
  invalid_owner_target:
    'Direct send to the owner chat could not start because the owner target is invalid. ' +
    'Do not retry or send this content another way.',
  missing_attachment:
    'Direct send to the owner chat could not start because the text attachment is missing. ' +
    'Do not retry or send this content another way.',
  media_without_path:
    'Direct send to the owner chat could not store the attachment file. ' +
    'Do not retry or send this content another way.',
  media_store_failed:
    'Direct send to the owner chat failed while storing the attachment file. ' +
    'Do not retry or send this content another way.',
  send_unconfirmed:
    'Direct send to the owner chat was not confirmed for every part. ' +
    'Do not retry or send this content another way.',
  send_suppressed:
    'Direct send to the owner chat was suppressed by the host. ' +
    'Do not retry or send this content another way.',
  send_partial_failed:
    'Direct send to the owner chat only partially completed. ' +
    'Do not retry or send this content another way.',
  send_failed:
    'Direct send to the owner chat failed. Do not retry or send this content another way.',
  send_thrown:
    'Direct send to the owner chat failed unexpectedly in the host. ' +
    'Do not retry or send this content another way.',
  send_unexpected_status:
    'Direct send to the owner chat returned an unrecognized host status. ' +
    'Do not retry or send this content another way.',
};

class DirectSendKindError extends Error {
  readonly kind: DirectSendFailureKind;
  constructor(kind: DirectSendFailureKind) {
    super(kind);
    this.kind = kind;
  }
}

export interface ParsedOwnerTarget {
  readonly channel: string;
  readonly to: string;
}

export type MappedDeliveryOutcome =
  | { readonly status: 'sent'; readonly partsSent: number }
  | { readonly status: 'failed'; readonly partsSent: number; readonly kind: DirectSendFailureKind };

export type DirectSendExecutionResult =
  | { readonly ok: true; readonly receipt: DirectSendReceipt }
  | { readonly ok: false; readonly error: string };

export interface DirectSendDeps {
  readonly openClawConfig: unknown;
  readonly sendDurableMessageBatch?: OpenClawDurableSend;
  readonly saveMediaBuffer?: OpenClawSaveMediaBuffer;
  readonly acknowledgeDirectSend: (
    input: SurfaceDeliveryAckInput,
  ) => Promise<{ readonly acknowledged: true }>;
}

export function parseOwnerTarget(ownerTarget: string): ParsedOwnerTarget {
  if (typeof ownerTarget !== 'string' || HAS_CONTROL_CHAR_RE.test(ownerTarget)) {
    throw new DirectSendKindError('invalid_owner_target');
  }
  const sep = ownerTarget.indexOf(':');
  if (sep <= 0 || sep === ownerTarget.length - 1) {
    throw new DirectSendKindError('invalid_owner_target');
  }
  const channel = ownerTarget.slice(0, sep).trim().toLowerCase();
  const to = ownerTarget.slice(sep + 1).trim();
  if (!CHANNEL_NAME_RE.test(channel) || to.length === 0) {
    throw new DirectSendKindError('invalid_owner_target');
  }
  return { channel, to };
}

/** Sanitizes an attachment filename against separators, dots, control chars, and long titles. */
export function sanitizeAttachmentName(filename: string): string {
  const cleaned = filename.replace(CONTROL_CHARS_RE, '');
  const segments = cleaned.split(/[/\\]+/).filter((part) => part.length > 0);
  const leaf = segments.at(-1) ?? '';
  const withoutExt = leaf.replace(TXT_SUFFIX_RE, '');
  const stem = withoutExt
    .replace(SAFE_FILENAME_RE, '_')
    .replace(MULTI_DOT_RE, '_')
    .replace(EDGE_PUNCT_RE, '')
    .slice(0, MAX_ATTACHMENT_STEM_CHARS)
    .replace(EDGE_PUNCT_RE, '');
  return stem.length > 0 ? `${stem}.txt` : 'olympus.txt';
}

function countSentPayloads(outcome: DurableMessageBatchSendResult, expectedCount: number): number {
  const sent = new Set<number>();
  for (const item of outcome.payloadOutcomes ?? []) {
    if (
      item?.status === 'sent' &&
      Number.isInteger(item.index) &&
      item.index >= 0 &&
      item.index < expectedCount
    ) {
      sent.add(item.index);
    }
  }
  return sent.size;
}

/** Exhaustive mapping from OpenClaw DurableMessageBatchSendResult to a closed failure kind. */
export function mapDurableSendOutcome(
  expectedCount: number,
  outcome: DurableMessageBatchSendResult,
): MappedDeliveryOutcome {
  const partsSent = countSentPayloads(outcome, expectedCount);
  switch (outcome.status) {
    case 'sent':
      if (expectedCount > 0 && partsSent === expectedCount) {
        return { status: 'sent', partsSent };
      }
      return { status: 'failed', partsSent, kind: 'send_unconfirmed' };
    case 'suppressed':
      return { status: 'failed', partsSent, kind: 'send_suppressed' };
    case 'partial_failed':
      return { status: 'failed', partsSent, kind: 'send_partial_failed' };
    case 'failed':
      return { status: 'failed', partsSent, kind: 'send_failed' };
    default: {
      const unreachable: never = outcome;
      void unreachable;
      return { status: 'failed', partsSent, kind: 'send_unexpected_status' };
    }
  }
}

async function buildPayloads(
  handoff: DirectSendHandoff,
  saveMediaBuffer?: OpenClawSaveMediaBuffer,
): Promise<ReplyPayload[]> {
  if (handoff.mode !== 'text_attachment') {
    return [...handoff.parts]
      .sort((a, b) => a.index - b.index)
      .map((part) => ({ text: part.text }));
  }
  const att = handoff.attachment;
  if (!att?.filename.trim() || !att.content) {
    throw new DirectSendKindError('missing_attachment');
  }
  let saved: unknown;
  try {
    const save =
      saveMediaBuffer ?? (await import('openclaw/plugin-sdk/media-store')).saveMediaBuffer;
    saved = await save(
      Buffer.from(att.content, 'utf8'),
      att.mime_type || 'text/plain',
      'outbound',
      undefined,
      sanitizeAttachmentName(att.filename),
    );
  } catch {
    throw new DirectSendKindError('media_store_failed');
  }
  const path =
    saved && typeof saved === 'object' && 'path' in saved
      ? (saved as { readonly path?: unknown }).path
      : undefined;
  if (typeof path !== 'string' || path.length === 0) {
    throw new DirectSendKindError('media_without_path');
  }
  const header = handoff.parts[0]?.text;
  return [{ ...(header ? { text: header } : {}), mediaUrl: path }];
}

async function ackDelivery(deps: DirectSendDeps, input: SurfaceDeliveryAckInput): Promise<boolean> {
  try {
    return (await deps.acknowledgeDirectSend(input))?.acknowledged === true;
  } catch {
    return false;
  }
}

export async function executeDirectSend(
  handoff: DirectSendHandoff,
  deps: DirectSendDeps,
): Promise<DirectSendExecutionResult> {
  let mapped: MappedDeliveryOutcome;
  try {
    const target = parseOwnerTarget(handoff.owner_target);
    const payloads = await buildPayloads(handoff, deps.saveMediaBuffer);
    const send =
      deps.sendDurableMessageBatch ??
      (await import('openclaw/plugin-sdk/channel-outbound')).sendDurableMessageBatch;
    const outcome = await send({
      cfg: deps.openClawConfig as Parameters<OpenClawDurableSend>[0]['cfg'],
      channel: target.channel,
      to: target.to,
      payloads,
      durability: 'required',
      bestEffort: false,
    });
    mapped = mapDurableSendOutcome(payloads.length, outcome);
  } catch (err) {
    mapped = {
      status: 'failed',
      partsSent: 0,
      kind: err instanceof DirectSendKindError ? err.kind : 'send_thrown',
    };
  }

  if (mapped.status !== 'sent') {
    const ackOk = await ackDelivery(deps, {
      delivery_id: handoff.delivery_id,
      status: 'failed',
      error: mapped.kind,
      parts_sent: mapped.partsSent,
    });
    const base = FAILURE_MESSAGES[mapped.kind];
    return {
      ok: false,
      error: ackOk ? base : `${base} Engine delivery acknowledgement also failed.`,
    };
  }

  const ackOk = await ackDelivery(deps, {
    delivery_id: handoff.delivery_id,
    status: 'sent',
    parts_sent: mapped.partsSent,
  });
  if (!ackOk) {
    return {
      ok: false,
      error: 'Direct send delivered to owner chat, but engine delivery acknowledgement failed.',
    };
  }

  return {
    ok: true,
    receipt: { sent: true, chars: handoff.receipt.chars, parts: handoff.receipt.parts },
  };
}
