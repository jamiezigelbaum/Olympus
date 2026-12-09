// Class test door: ModelRouter.run, with loopback HTTP replies and an injected ledger.
import { writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import {
  MODEL_JOBS,
  ModelCallError,
  type ModelJob,
  type ModelJobInputMap,
  type ModelSpendReport,
} from '@olympus/memory-core';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { makeSyntheticPcmWav } from './helpers.ts';
import { bucket, finishStream, fixture, http, json } from './must-hold-endings-fixture.ts';

const itemId = 'fixture-item';
const text = 'Synthetic reply';
const verdicts = [
  { i: 1, category: 'work', ownRecord: false, privateKind: 'none', confidence: 1, tier: 'private' },
];
const choices = (content: string) => ({ choices: [{ message: { content } }] });
const deltas = (content: string) => ({ choices: [{ delta: { content } }] });
const rank = { results: [{ index: 0, relevance_score: 1 }] };
const embedding = { data: [{ index: 0, embedding: [1, 0] }] };
const audioSeconds = 1;
const audioPrice = 2;
const imagePrice = 1;
const inputTokenPrice = 1;
const outputTokenPrice = 2;
const outputTokens = 2;
const inputTokens = 1;
const tokenCost = inputTokens * inputTokenPrice + outputTokens * outputTokenPrice;
const pricing = { inputTokenPrice, audioPrice, imagePrice };
const spellings = {
  chat: { prompt_tokens: inputTokens, completion_tokens: outputTokens },
  responses: { input_tokens: inputTokens, output_tokens: outputTokens },
};

const replies = {
  sort: {
    json: choices(JSON.stringify({ verdicts })),
    stream: deltas(JSON.stringify({ verdicts })),
  },
  answer: { json: choices(text), stream: deltas(text) },
  embed: { json: embedding, stream: embedding },
  rerank: { json: rank, stream: rank },
  transcribe: { json: { text }, stream: { delta: text } },
  see: { json: choices(text), stream: deltas(text) },
} satisfies Record<ModelJob, Record<'json' | 'stream', object>>;

function event(res: ServerResponse, payload: object) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function startStream(res: ServerResponse) {
  res.writeHead(http.ok, { 'content-type': 'text/event-stream' });
}

function meteredSpend(job: ModelJob): ModelSpendReport {
  const media =
    job === 'transcribe'
      ? { audio_seconds: audioSeconds }
      : job === 'see'
        ? { image_count: 1 }
        : {};
  const cost =
    job === 'rerank'
      ? 0
      : tokenCost + (media.audio_seconds ?? 0) * audioPrice + (media.image_count ?? 0) * imagePrice;
  return {
    bucket,
    cost_microusd: cost,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...media,
  };
}

test('must-hold: usage matrix', async () => {
  await withTempDir('models-usage-', async (dir) => {
    const audio_path = join(dir, 'fixture.wav');
    await writeFile(audio_path, makeSyntheticPcmWav(audioSeconds));
    const inputs: ModelJobInputMap = {
      sort: {
        policy_prompt: 'Classify the item',
        items: [{ item_id: itemId, window_index: 0, text }],
      },
      answer: { question: 'What happened?', system_prompt: 'Read evidence', evidence: [] },
      embed: { items: [{ id: itemId, text, task: 'document' }] },
      rerank: { query: text, documents: [{ id: itemId, text }] },
      transcribe: { audio_path, mime_type: 'audio/wav' },
      see: { image_bytes: Uint8Array.of(1), mime_type: 'image/png', prompt: 'Read image' },
    };
    const failures: string[] = [];
    for (const job of MODEL_JOBS) {
      for (const form of ['json', 'stream'] as const) {
        for (const [spelling, usage] of Object.entries(spellings)) {
          try {
            const f = await fixture(pricing);
            const payload = replies[job][form];
            const respond: Parameters<typeof f.onSend>[0] = (_req, res) => {
              if (form === 'json') {
                json(res, { ...payload, usage });
                return;
              }
              startStream(res);
              event(res, { ...payload, usage: { input_tokens: 2, output_tokens: 1 } });
              event(res, { usage });
              finishStream(res);
            };
            f.onSend(respond);
            f.onBackupSend(respond);
            const outcome = await f.runJob(job, inputs[job]);
            if (job === 'embed') {
              if (!(outcome instanceof ModelCallError)) fail('HTTP embedding was accepted');
              expect(outcome.kind).toBe('provider_error');
              expect(outcome.retryable).toBe(false);
              expect(f.traffic).toEqual([]);
              expect(f.rows).toEqual([]);
              continue;
            }
            if (job === 'rerank') {
              // The shipped HTTP reranker is the owner server, which is unbilled.
              expect(f.backup.requests.map(({ method }) => method)).toEqual(['GET', 'POST']);
              expect(f.rows).toEqual([]);
            } else {
              expect(f.traffic).toEqual(['prove', 'send']);
              expect(f.rows.map(({ job: recordedJob }) => recordedJob)).toEqual([job]);
            }
            if (job === 'rerank' && form === 'stream') {
              if (!(outcome instanceof ModelCallError)) fail('Unsupported reply form was accepted');
              expect(outcome.kind).toBe('bad_output');
              expect(outcome.retryable).toBe(false);
              expect(outcome.spend?.cost_microusd).toBe(0);
              continue;
            }
            if (outcome instanceof ModelCallError) throw outcome;
            const expected = meteredSpend(job);
            const units =
              inputTokens +
              outputTokens +
              (expected.audio_seconds ?? 0) +
              (expected.image_count ?? 0);
            expect({
              job: outcome.job,
              spend: outcome.spend,
              rows: f.rows.map(({ cost_microusd, units }) => [cost_microusd, units]),
            }).toEqual({
              job,
              spend: expected,
              rows: job === 'rerank' ? [] : [[expected.cost_microusd, units]],
            });
          } catch (error) {
            const detail = error instanceof Error ? error.stack : String(error);
            failures.push(`${job}/${form}/${spelling}: ${detail}`);
          }
        }
      }
    }
    if (failures.length > 0) fail(failures.join('\n'));
  });
});

test('must-hold: transcription duration comes from the prepared file', async () => {
  await withTempDir('models-audio-duration-', async (dir) => {
    const path = join(dir, 'fixture.wav');
    await writeFile(path, makeSyntheticPcmWav(audioSeconds));
    const f = await fixture(pricing);
    f.onSend((_req, res) => json(res, { text, duration: 2, usage: spellings.chat }));
    const outcome = await f.transcribe(path);
    if (outcome instanceof ModelCallError) throw outcome;
    expect({
      duration: outcome.output.duration_seconds,
      spend: outcome.spend,
      costs: f.rows.map((row) => row.cost_microusd),
    }).toEqual({
      duration: audioSeconds,
      spend: meteredSpend('transcribe'),
      costs: [tokenCost + audioPrice * audioSeconds],
    });
  });
});

test('must-hold: a cut transcription stream settles the usage already received', async () => {
  await withTempDir('models-cut-transcription-', async (dir) => {
    const path = join(dir, 'fixture.wav');
    await writeFile(path, makeSyntheticPcmWav(audioSeconds));
    const f = await fixture(pricing);
    let socket: Socket | undefined;
    f.onSend((_req, res, raw) => {
      socket = raw.socket;
      startStream(res);
      event(res, { delta: text, usage: spellings.responses });
    });
    const outcome = await f.transcribe(path, () => socket?.destroy());
    if (!(outcome instanceof ModelCallError)) fail('Cut stream returned a result');
    expect(outcome.kind).toBe('provider_error');
    expect(outcome.retryable).toBe(true);
    expect({
      spend: outcome.spend,
      costs: f.rows.map((row) => row.cost_microusd),
    }).toEqual({
      spend: meteredSpend('transcribe'),
      costs: [tokenCost + audioPrice * audioSeconds],
    });
  });
});
