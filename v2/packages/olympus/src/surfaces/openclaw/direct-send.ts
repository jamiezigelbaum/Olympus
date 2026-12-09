// Host-side durable direct send for OpenClaw (Plan 6, R18, P8, P11).
// Posts strictly to handoff.owner_target through channel-outbound, stores attachments in
// OpenClaw's media store so the delivery queue owns file lifetime, and maps every SDK outcome
// through one exhaustive switch.

import { basename } from 'node:path';
import type {
  DirectSendHandoff,
  DirectSendReceipt,
  SurfaceDeliveryAckInput,
} from '@olympus/memory-core';
import type { DurableMessageBatchSendResult } from 'openclaw/plugin-sdk/channel-outbound';
import type { ReplyPayload } from 'openclaw/plugin-sdk/reply-payload';
import type { OpenClawDurableSend, OpenClawSaveMediaBuffer } from './types.ts';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SAFE_FILENAME_RE = /[^A-Za-z0-9._-]/g;

export interface ParsedOwnerTarget {
  readonly channel: string;
  readonly to: string;
}

export type MappedDeliveryOutcome =
  | { readonly status: 'sent'; readonly partsSent: number }
  | { readonly status: 'failed'; readonly partsSent: number; readonly reason: string };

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

function formatHostError(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim().length > 0) return error.trim();
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return fallback;
}

function sanitizeAttachmentName(filename: string): string {
  const base = basename(filename).replace(SAFE_FILENAME_RE, '_');
  const safe = base.length > 0 && base !== '.' && base !== '..' ? base : 'olympus.txt';
  return safe.toLowerCase().endsWith('.txt') ? safe : `${safe}.txt`;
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

/** Exhaustive mapping from OpenClaw DurableMessageBatchSendResult to engine ack state. */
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
      return {
        status: 'failed',
        partsSent,
        reason: 'Host reported sent without confirming every payload.',
      };
    case 'suppressed':
      return { status: 'failed', partsSent, reason: outcome.reason };
    case 'partial_failed':
      return {
        status: 'failed',
        partsSent,
        reason: formatHostError(outcome.error, 'Host reported partial delivery failure.'),
      };
    case 'failed':
      return {
        status: 'failed',
        partsSent,
        reason: formatHostError(outcome.error, 'Host durable send failed.'),
      };
    default: {
      const unreachable: never = outcome;
      return {
        status: 'failed',
        partsSent,
        reason: `Unexpected durable send status: ${String(unreachable)}`,
      };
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
    throw new Error('Required text attachment is missing.');
  }
  const save = saveMediaBuffer ?? (await import('openclaw/plugin-sdk/media-store')).saveMediaBuffer;
  const saved = await save(
    Buffer.from(att.content, 'utf8'),
    att.mime_type || 'text/plain',
    'outbound',
    undefined,
    sanitizeAttachmentName(att.filename),
  );
  const path =
    saved && typeof saved === 'object' && 'path' in saved
      ? (saved as { readonly path?: unknown }).path
      : undefined;
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('OpenClaw media store did not return a file path.');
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
      reason: formatHostError(err, 'Host durable send failed.'),
    };
  }

  if (mapped.status !== 'sent') {
    const ackOk = await ackDelivery(deps, {
      delivery_id: handoff.delivery_id,
      status: 'failed',
      error: mapped.reason,
      parts_sent: mapped.partsSent,
    });
    const base =
      `Direct send to the owner chat was not confirmed (${mapped.reason}). ` +
      'Do not retry or send this content another way.';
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
