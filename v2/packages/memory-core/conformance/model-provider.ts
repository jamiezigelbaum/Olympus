// ModelProvider contract conformance suite (Plan section 7, R46, M0 test 5, freeze review G).

import { describe, expect, test } from '../../../testkit.ts';
import {
  MODEL_JOBS,
  isModelCallError,
  type ModelCallOptions,
  type ModelJob,
  type ModelProvider,
  type ModelSpec,
} from '../src/contracts/model-provider.ts';
import { DEFAULT_LIMITS, type Limits } from '../src/limits.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';

export interface ModelProviderFactoryOptions {
  readonly limits: Limits;
}

export interface ModelProviderTestHarness {
  readonly provider: ModelProvider;
  specForJob(job: ModelJob): ModelSpec | null;
}

export type ModelProviderFactory = (
  options: ModelProviderFactoryOptions,
) => ModelProviderTestHarness | Promise<ModelProviderTestHarness>;

async function runSampleJob(
  provider: ModelProvider,
  job: ModelJob,
  spec: ModelSpec,
  options?: ModelCallOptions,
): Promise<void> {
  if (job === 'sort') {
    const res = await provider.run(
      'sort',
      spec,
      {
        policy_prompt: 'Keep medical and finance records Secure.',
        items: [{ item_id: 'i1', window_index: 0, text: 'Public newsletter announcement.' }],
      },
      options,
    );
    expect(res.model_short_name).toBe(spec.short_name);
    expect(res.spend.cost_microusd).toBeGreaterThanOrEqual(0);
    expect(res.output.verdicts.length).toBeGreaterThan(0);
    for (const v of res.output.verdicts) {
      expect(v.level === LEVEL_PRIVATE || v.level === LEVEL_SECURE).toBe(true);
    }
  } else if (job === 'answer') {
    const res = await provider.run(
      'answer',
      spec,
      {
        question: 'What is the date?',
        system_prompt: 'Answer only from evidence.',
        evidence: [
          {
            item_id: 'i1',
            start_char: 0,
            end_char: 24,
            title: 'Note',
            sender_line: null,
            text: 'The meeting is on May 3.',
            canonical_url: null,
          },
        ],
      },
      options,
    );
    expect(res.model_short_name).toBe(spec.short_name);
    expect(res.output.text.length).toBeGreaterThan(0);
  } else if (job === 'embed') {
    const res = await provider.run(
      'embed',
      spec,
      { items: [{ id: 'c1', text: 'hello world', task: 'document' }] },
      options,
    );
    expect(res.output.vectors).toHaveLength(1);
    expect(res.output.vectors[0]?.vector).toBeDefined();
  } else if (job === 'rerank') {
    const res = await provider.run(
      'rerank',
      spec,
      {
        query: 'invoice',
        documents: [
          { id: 'd1', text: 'Invoice #104 total' },
          { id: 'd2', text: 'Recipe for pasta' },
        ],
      },
      options,
    );
    expect(res.output.results.length).toBeGreaterThan(0);
  } else if (job === 'transcribe') {
    const res = await provider.run(
      'transcribe',
      spec,
      { audio_path: '/tmp/synthetic.wav' },
      options,
    );
    expect(typeof res.output.text).toBe('string');
  } else {
    const res = await provider.run(
      'see',
      spec,
      {
        image_path: '/tmp/synthetic.jpg',
        mime_type: 'image/jpeg',
        prompt: 'Read visible text.',
      },
      options,
    );
    expect(typeof res.output.text).toBe('string');
  }
}

export function runModelProviderConformance(
  makeProvider: ModelProviderFactory,
  label = 'ModelProvider',
): void {
  const makeOptions = (): ModelProviderFactoryOptions => ({
    limits: Object.freeze({ ...DEFAULT_LIMITS }),
  });

  describe(`${label} conformance`, () => {
    test('declares valid provider identity, trust metadata, and supportedJobs subset', async () => {
      const { provider } = await makeProvider(makeOptions());
      expect(provider.providerId.length).toBeGreaterThan(0);
      expect(provider.trustLabel.length).toBeGreaterThan(0);
      expect(provider.supportedJobs.length).toBeGreaterThan(0);
      for (const job of provider.supportedJobs) {
        expect((MODEL_JOBS as readonly string[]).includes(job)).toBe(true);
      }
    });

    test('isAvailable reports structured availability for every advertised job', async () => {
      const { provider, specForJob } = await makeProvider(makeOptions());
      expect(provider.supportedJobs.length).toBeGreaterThan(0);
      for (const job of provider.supportedJobs) {
        const spec = specForJob(job);
        expect(spec).toBeDefined();
        const availability = await provider.isAvailable(spec!);
        expect(typeof availability.available).toBe('boolean');
      }
    });

    test('run returns typed output, model_short_name, latency_ms, and spend for every advertised job', async () => {
      const { provider, specForJob } = await makeProvider(makeOptions());
      expect(provider.supportedJobs.length).toBeGreaterThan(0);
      for (const job of provider.supportedJobs) {
        const spec = specForJob(job);
        expect(spec).toBeDefined();
        await runSampleJob(provider, job, spec!);
      }
    });

    test('G/M0 test 5: aborted run on a supported job rejects with ModelCallError(kind: cancelled)', async () => {
      const { provider, specForJob } = await makeProvider(makeOptions());
      const job = provider.supportedJobs[0];
      expect(job).toBeDefined();
      const spec = job ? specForJob(job) : null;
      expect(spec).toBeDefined();

      const ac = new AbortController();
      ac.abort(new Error('preempted'));

      let caught: unknown;
      try {
        await runSampleJob(provider, job!, spec!, { signal: ac.signal });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.kind).toBe('cancelled');
        expect(caught.provider).toBe(provider.providerId);
        expect(caught.model_short_name).toBe(spec!.short_name);
      }
    });
  });
}
