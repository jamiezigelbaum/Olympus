import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { DEFAULT_LIMITS, type DirectSendHandoff } from '@olympus/memory-core';
// Use the installed declaration directly because the current plugin's ambient module shadows it.
import type { DurableMessageBatchSendResult } from '../../node_modules/openclaw/dist/plugin-sdk/channel-outbound.js';
import { expect, makeTempDir, test } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import openClawPlugin, {
  createOpenClawPlugin,
  sanitizeAttachmentName,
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
    },
    failed: { outcome: failed, status: 'failed', partsSent: 0 },
  } satisfies {
    [Status in DurableMessageBatchSendResult['status']]: {
      outcome: Extract<DurableMessageBatchSendResult, { status: Status }>;
      status: 'sent' | 'failed';
      partsSent: number;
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
    observed.push({
      outcome: status,
      ack: delivery.ack.status,
      parts: delivery.ack.parts_sent,
      agentFailed: delivery.result.isError === true,
      noAlternateSend:
        row.status === 'failed'
          ? /(?:do not|must not|don't).*(?:send|retry)/i.test(
              delivery.result.content[0]?.text ?? '',
            )
          : undefined,
    });
    expected.push({
      outcome: status,
      ack: row.status,
      parts: row.partsSent,
      agentFailed: row.status === 'failed',
      noAlternateSend: row.status === 'failed' ? true : undefined,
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
  const reply = JSON.parse(delivery.result.content[0]!.text);
  expect(reply.direct_send ?? reply).toEqual(inline.receipt);
  expect(reply.direct_send_handoff).toBeUndefined();
  expect(JSON.stringify(delivery.result)).not.toContain(target);
  expect(JSON.stringify(delivery.result)).not.toContain(partText);
});

test('must-hold: registered read carries the attachment handoff to host media', async () => {
  const engine = await startFakeEngine({ directSendHandoff: attachment });
  try {
    const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
    const media: unknown[] = [];
    const api = {
      ...host.api,
      runtime: {
        media: {
          async saveMediaBuffer(buffer: Buffer, contentType?: string) {
            media.push({ text: buffer.toString('utf8'), contentType });
            return {};
          },
        },
      },
    };
    openClawPlugin.register(api);
    await host.startServices();
    const result = await host.executeTool('olympus_read', input, OWNER_DM_CTX);
    expect(media).toEqual([{ text: fileText, contentType: 'text/plain' }]);
    const reads = engine.requests.filter((row) => row.path === ENGINE_V1_ROUTES.verbRead);
    expect(reads).toHaveLength(1);
    const body = reads[0]?.body as { input: unknown };
    expect(body.input).toEqual(input);
    expect(engine.deliveryAcks).toHaveLength(1);
    expect(engine.deliveryAcks[0]?.delivery_id).toBe(attachment.delivery_id);
    expect(engine.deliveryAcks[0]?.ack.status).toBe('failed');
    expect(result.isError).toBe(true);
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

test('must-hold: send diagnostics never expose host text or targets', async () => {
  const canaryText = 'SEND_CANARY_TEXT';
  const canaryTarget = 'SEND_CANARY_TARGET';
  const diagnostic = `Cannot send ${canaryText} to ${canaryTarget}`;
  const handoff = {
    ...inline,
    owner_target: `chatapp:${canaryTarget}`,
    parts: [{ index: 1, total: 1, text: canaryText }],
  };
  const hostReceipt = { ...receipt, platformMessageIds: [diagnostic] };
  const outcomes = {
    sent: { ...sent, receipt: hostReceipt },
    suppressed: {
      status: 'suppressed',
      receipt: hostReceipt,
      results: [],
      // Exercise a reason received at runtime outside the SDK's declared vocabulary.
      reason: diagnostic as Extract<
        DurableMessageBatchSendResult,
        { status: 'suppressed' }
      >['reason'],
    },
    partial_failed: {
      status: 'partial_failed',
      receipt: hostReceipt,
      results: [],
      error: diagnostic,
      sentBeforeError: true,
      payloadOutcomes: [
        { ...sentPart, results: [] },
        {
          index: 1,
          status: 'failed',
          error: diagnostic,
          stage: 'platform_send',
          sentBeforeError: false,
        },
      ],
    },
    failed: { ...failed, error: diagnostic },
  } satisfies {
    [Status in DurableMessageBatchSendResult['status']]: Extract<
      DurableMessageBatchSendResult,
      { status: Status }
    >;
  };
  const cases: Record<string, DurableMessageBatchSendResult | Error> = {
    ...outcomes,
    thrown: new Error(diagnostic),
    unconfirmed: { ...outcomes.sent, payloadOutcomes: [] },
    media_without_path: outcomes.sent,
    acknowledgement_failure: outcomes.sent,
  };
  const leaks: Record<string, string[]> = {};
  const failureCodes: (string | undefined)[] = [];
  for (const [kind, outcome] of Object.entries(cases)) {
    const missingPath = kind === 'media_without_path';
    const ackRejected = kind === 'acknowledgement_failure';
    const directSendHandoff = missingPath
      ? {
          ...attachment,
          ...handoff,
          mode: attachment.mode,
          attachment: { ...attachment.attachment!, content: canaryText },
        }
      : kind === 'partial_failed'
        ? {
            ...handoff,
            parts: [
              { index: 1, total: 2, text: canaryText },
              { index: 2, total: 2, text: 'Second fixture part' },
            ],
          }
        : handoff;
    const engine = await startFakeEngine({
      directSendHandoff,
      failDeliveryAck: ackRejected,
      deliveryAckErrorMessage: diagnostic,
    });
    const logs: unknown[][] = [];
    const capture = (...args: unknown[]) => {
      logs.push(args);
    };
    const logLevels = ['trace', 'debug', 'log', 'info', 'warn', 'error'] as const;
    const savedConsole = logLevels.map((level) => [level, console[level]] as const);
    let sendCount = 0;
    let mediaCount = 0;
    try {
      const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
      const api = {
        ...host.api,
        logger: Object.fromEntries(logLevels.map((level) => [level, capture])),
        runtime: {
          media: {
            async saveMediaBuffer() {
              mediaCount += 1;
              return { id: diagnostic };
            },
          },
        },
      };
      for (const level of logLevels) {
        console[level] = capture;
      }
      createOpenClawPlugin({
        async sendDurableMessageBatch() {
          sendCount += 1;
          if (outcome instanceof Error) {
            throw outcome;
          }
          return outcome as Awaited<ReturnType<OpenClawDurableSend>>;
        },
      }).register(api);
      await host.startServices();
      const result = await host.executeTool('olympus_read', input, OWNER_DM_CTX);
      const ack = engine.deliveryAcks[0]?.ack;
      const sentToHost = kind === 'sent' || ackRejected;
      expect(sendCount).toBe(missingPath ? 0 : 1);
      expect(mediaCount).toBe(missingPath ? 1 : 0);
      expect(engine.deliveryAcks).toHaveLength(1);
      expect(ack?.status).toBe(sentToHost ? 'sent' : 'failed');
      expect(result.isError === true).toBe(kind !== 'sent');
      if (!sentToHost) {
        failureCodes.push(ack?.error);
      }
      const outputs = { result, acknowledgement: ack, logs };
      for (const [where, output] of Object.entries(outputs)) {
        const rendered = inspect(output, {
          depth: null,
          maxStringLength: null,
          maxArrayLength: null,
        });
        if (rendered.includes(canaryText) || rendered.includes(canaryTarget)) {
          (leaks[kind] ??= []).push(where);
        }
      }
    } finally {
      for (const [level, method] of savedConsole) {
        console[level] = method;
      }
      await engine.close();
    }
  }
  expect(leaks).toEqual({});
  for (const code of failureCodes) {
    expect(code ?? '').toMatch(/^[a-z][a-z0-9_-]*$/i);
  }
});

test('sanitizeAttachmentName handles path separators, dots, control chars, and 1000-char titles', () => {
  const cases = [
    ['../../etc/passwd', 'passwd.txt'],
    ['a\\b\\..\\secret\\report.txt', 'report.txt'],
    ['foo/bar/', 'bar.txt'],
    ['///', 'olympus.txt'],
    ['.', 'olympus.txt'],
    ['..', 'olympus.txt'],
    ['...', 'olympus.txt'],
    ['....txt', 'olympus.txt'],
    ['.hidden.txt', 'hidden.txt'],
    ['a..b.txt', 'a_b.txt'],
    ['bad\u0000name\nwith\r\t\u001b\u007fctrl.txt', 'badnamewithctrl.txt'],
    ['\u0000\n\r\t\u001b', 'olympus.txt'],
  ] as const;
  for (const [raw, expected] of cases) {
    const out = sanitizeAttachmentName(raw);
    expect(out).toBe(expected);
    expect(out).not.toMatch(/[/\\]|\.\.|[\u0000-\u001f\u007f-\u009f]/);
  }
  const longTitle = `${'TitleSegment'.repeat(90)}.txt`;
  expect(longTitle.length).toBeGreaterThan(1000);
  const capped = sanitizeAttachmentName(longTitle);
  expect(capped.endsWith('.txt')).toBe(true);
  expect(capped.length).toBeLessThanOrEqual(128);
  expect(capped).toMatch(/^[A-Za-z0-9._-]+\.txt$/);
});

test('attachment filename and media-store throw diagnostics never reach the model or ack', async () => {
  const canaryName = `../dir\\${'TITLE_CANARY_'.repeat(80)}\u0000\n..secret.txt`;
  const hostileAttachment: DirectSendHandoff = {
    ...attachment,
    attachment: { filename: canaryName, mime_type: 'text/plain', content: fileText },
  };
  let receivedFilename: string | undefined;
  const engine = await startFakeEngine({ directSendHandoff: hostileAttachment });
  try {
    const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
    const api = {
      ...host.api,
      runtime: {
        media: {
          async saveMediaBuffer(
            _buf: Buffer,
            _ct?: string,
            _sub?: string,
            _max?: number,
            originalFilename?: string,
          ) {
            receivedFilename = originalFilename;
            throw new Error(`disk error for ${originalFilename} and ${canaryName}`);
          },
        },
      },
    };
    openClawPlugin.register(api);
    await host.startServices();
    const result = await host.executeTool('olympus_read', input, OWNER_DM_CTX);
    expect(receivedFilename).toBeDefined();
    expect(receivedFilename!).toMatch(/^[A-Za-z0-9._-]+\.txt$/);
    expect(receivedFilename!.length).toBeLessThanOrEqual(128);
    expect(result.isError).toBe(true);
    expect(engine.deliveryAcks[0]?.ack.status).toBe('failed');
    expect(engine.deliveryAcks[0]?.ack.error).toBe('media_store_failed');
    const serialized = JSON.stringify({ result, ack: engine.deliveryAcks[0]?.ack });
    expect(serialized).not.toContain('TITLE_CANARY_');
    expect(serialized).not.toContain(receivedFilename!);
  } finally {
    await engine.close();
  }
});
