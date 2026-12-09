import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS, type DirectSendHandoff, type TurnFacts } from '@olympus/memory-core';
// Use the installed declaration directly because the current plugin's ambient module shadows it.
import type { DurableMessageBatchSendResult } from '../../node_modules/openclaw/dist/plugin-sdk/channel-outbound.js';
import { expect, makeTempDir, test } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import {
  createOpenClawClient,
  createOpenClawPlugin,
  type OpenClawDurableSend,
} from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine } from './fake-engine.ts';
import { createCodexRuntimeHost, OWNER_DM_CTX } from './openclaw-test-host.ts';

const target = 'owner-policy-target';
const partText = 'Synthetic delivery text.';
const fileText = 'Synthetic attachment body.';
const input = { item_ids: ['secure-item'], send_to_owner: true };
const inline: DirectSendHandoff = {
  delivery_id: 'delivery-inline',
  owner_target: `chatapp:${target}`,
  mode: 'inline_parts',
  parts: [{ index: 1, total: 1, text: partText }],
  receipt: { sent: true, chars: partText.length, parts: 1 },
};
const attachment: DirectSendHandoff = {
  ...inline,
  delivery_id: 'delivery-attachment',
  mode: 'text_attachment',
  attachment: { filename: 'transcript.txt', mime_type: 'text/plain', content: fileText },
  receipt: {
    sent: true,
    chars: fileText.length,
    parts: DEFAULT_LIMITS.DIRECT_SEND_MAX_INLINE_PARTS + 1,
  },
};
const receipt = { platformMessageIds: [], parts: [], sentAt: Date.now() };
const sentPart = { index: 0, status: 'sent', results: [] } as const;

const sent: DurableMessageBatchSendResult = {
  status: 'sent',
  receipt,
  results: [],
  payloadOutcomes: [{ ...sentPart, results: [] }],
};
const queueError = 'Queue kept the delivery for retry';
const failed: DurableMessageBatchSendResult = {
  status: 'failed',
  error: queueError,
  stage: 'queue',
};

async function send(
  handoff: DirectSendHandoff,
  outcome: DurableMessageBatchSendResult,
  saveMediaBuffer?: (buffer: Buffer, contentType?: string) => Promise<unknown>,
  failDeliveryAck = false,
) {
  const engine = await startFakeEngine({ directSendHandoff: handoff, failDeliveryAck });
  const calls: Parameters<OpenClawDurableSend>[0][] = [];
  let textWhileSending: string | undefined;
  try {
    const host = createCodexRuntimeHost();
    const api = { ...host.api, runtime: { media: { saveMediaBuffer } } };
    createOpenClawPlugin({
      baseUrl: engine.baseUrl,
      sendDurableMessageBatch: async (params) => {
        calls.push(params);
        const path = params.payloads[0]?.mediaUrl;
        if (path) textWhileSending = await readFile(path, 'utf8');
        // The current plugin declaration narrows SDK errors to strings.
        return outcome as Awaited<ReturnType<OpenClawDurableSend>>;
      },
    }).register(api);
    await host.startServices();
    const result = await host.executeTool('olympus_read', input, OWNER_DM_CTX);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.durability).toBe('required');
    expect(calls[0]?.channel).toBe('chatapp');
    expect(calls[0]?.to).toBe(target);
    expect(
      engine.requests.filter((request) => request.path === ENGINE_V1_ROUTES.verbRead),
    ).toHaveLength(1);
    expect(engine.deliveryAcks).toHaveLength(1);
    expect(engine.deliveryAcks[0]?.delivery_id).toBe(handoff.delivery_id);
    return {
      result,
      ack: engine.deliveryAcks[0]!.ack,
      payloads: calls[0]!.payloads,
      textWhileSending,
    };
  } finally {
    await engine.close();
  }
}

async function attachmentSend(outcome: DurableMessageBatchSendResult) {
  const hostMedia = await makeTempDir('openclaw-queue-media-');
  const hostPath = join(hostMedia.dir, 'transcript.txt');
  try {
    const delivery = await send(attachment, outcome, async (buffer, contentType) => {
      await writeFile(hostPath, buffer);
      return { id: 'media-id', path: hostPath, contentType, size: buffer.length };
    });
    const path = delivery.payloads[0]?.mediaUrl;
    if (!path) throw new Error('Expected an SDK mediaUrl for the text attachment');
    expect(delivery.payloads).toEqual([{ text: partText, mediaUrl: path }]);
    expect(delivery.textWhileSending).toBe(fileText);
    const existsAfterSend = existsSync(path);
    const textAfterSend = existsAfterSend ? await readFile(path, 'utf8') : undefined;
    return { ...delivery, existsAfterSend, textAfterSend, hostOwned: path === hostPath };
  } finally {
    await hostMedia.cleanup();
  }
}

test('must-hold: failed durable send leaves the queued attachment readable', async () => {
  const delivery = await attachmentSend(failed);
  expect(delivery.textAfterSend).toBe(fileText);
  expect(delivery.ack.status).toBe('failed');
});

test('must-hold: sent attachment is retired or owned by OpenClaw media storage', async () => {
  const delivery = await attachmentSend(sent);
  expect(delivery.ack.status).toBe('sent');
  expect(delivery.existsAfterSend && !delivery.hostOwned).toBe(false);
  if (delivery.existsAfterSend) expect(delivery.textAfterSend).toBe(fileText);
});

test('must-hold: every SDK outcome maps to one engine acknowledgement', async () => {
  const table = {
    sent: { outcome: sent, status: 'sent', partsSent: 1 },
    suppressed: {
      outcome: {
        status: 'suppressed',
        receipt,
        results: [],
        reason: 'no_visible_result',
        payloadOutcomes: [{ index: 0, status: 'suppressed', reason: 'no_visible_result' }],
      },
      status: 'failed',
      partsSent: 0,
      reason: 'no_visible_result',
    },
    partial_failed: {
      outcome: {
        status: 'partial_failed',
        receipt,
        results: [],
        sentBeforeError: true,
        error: 'Second payload failed',
        payloadOutcomes: [
          {
            index: 0,
            status: 'sent',
            results: [],
          },
          {
            index: 1,
            status: 'failed',
            error: 'Second payload failed',
            stage: 'platform_send',
            sentBeforeError: false,
          },
        ],
      },
      status: 'failed',
      partsSent: 1,
      reason: 'Second payload failed',
    },
    failed: { outcome: failed, status: 'failed', partsSent: 0, reason: queueError },
  } satisfies {
    [Status in DurableMessageBatchSendResult['status']]: {
      outcome: Extract<DurableMessageBatchSendResult, { status: Status }>;
      status: 'sent' | 'failed';
      partsSent: number;
      reason?: string;
    };
  };
  const twoParts: DirectSendHandoff = {
    ...inline,
    parts: [
      { index: 1, total: 2, text: partText },
      { index: 2, total: 2, text: 'Second synthetic part.' },
    ],
  };
  const observed = [];
  const expected = [];
  for (const [status, row] of Object.entries(table)) {
    const handoff = status === 'partial_failed' ? twoParts : inline;
    const delivery = await send(handoff, row.outcome);
    const reason = 'reason' in row ? row.reason : undefined;
    observed.push({
      outcome: status,
      ack: delivery.ack.status,
      parts: delivery.ack.parts_sent,
      hostReason: reason ? delivery.ack.error?.includes(reason) : undefined,
      agentFailed: delivery.result.isError === true,
      noAlternateSend: reason
        ? /(?:do not|must not|don't).*(?:send|retry)/i.test(delivery.result.content[0]?.text ?? '')
        : undefined,
    });
    expected.push({
      outcome: status,
      ack: row.status,
      parts: row.partsSent,
      hostReason: reason ? true : undefined,
      agentFailed: row.status === 'failed',
      noAlternateSend: reason ? true : undefined,
    });
  }
  expect(observed).toEqual(expected);
});

test('must-hold: sent batch needs confirmation for every payload', async () => {
  const delivery = await send(inline, { ...sent, payloadOutcomes: [] });
  expect(delivery.ack.status).toBe('failed');
  expect(delivery.ack.parts_sent).toBe(0);
  expect(delivery.result.isError).toBe(true);
});

test('must-hold: direct-send handoff stays off the model result', async () => {
  const delivery = await send(inline, sent);
  expect(delivery.payloads).toEqual([{ text: partText }]);
  expect(delivery.result.isError).toBeUndefined();
  expect(JSON.parse(delivery.result.content[0]!.text)).toEqual(inline.receipt);
  expect(JSON.stringify(delivery.result)).not.toContain(target);
  expect(JSON.stringify(delivery.result)).not.toContain(partText);
});

test('must-hold: direct-send read carries the handoff through SurfaceClient', async () => {
  const engine = await startFakeEngine({ directSendHandoff: inline });
  try {
    const client = createOpenClawClient({ baseUrl: engine.baseUrl, limits: DEFAULT_LIMITS });
    const turn: TurnFacts = {
      session_id: 'owner-session',
      session_kind: 'owner_dm',
      sender_is_owner: true,
      supports_direct_send: true,
      approval_channel: 'openclaw_card',
    };
    const result = await client.read(input, turn);
    expect(result.status).toBe('done');
    if (result.status !== 'done') throw new Error('Expected completed read');
    expect((result as { direct_send_handoff?: unknown }).direct_send_handoff).toEqual(inline);
  } finally {
    await engine.close();
  }
});

test('direct send reports an engine acknowledgement failure', async () => {
  const delivery = await send(inline, sent, undefined, true);
  expect(delivery.result.isError).toBe(true);
  expect(delivery.result.content[0]?.text.toLowerCase()).toContain('acknowledgement');
  expect(JSON.stringify(delivery.result)).not.toContain(partText);
});
