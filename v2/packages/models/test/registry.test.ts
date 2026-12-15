// Loader, override merge, adapter-delegated admission, and pricing validation tests for models.yaml.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  getTranscribeAudioLimits,
  isBilledProvider,
  loadModelsRegistry,
  ModelsConfigError,
  parseModelsYaml,
  readModelCapQuirk,
  readModelPriceQuirk,
  TRUST_LABELS,
} from '../src/index.ts';

const MINIMAL_VALID_YAML = `
models:
  tinfoil-main:
    provider: tinfoil
    provider_model_id: kimi-k3-1-pro
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    context_window: 131072
    capabilities:
      vision: true
      structured_output: true
    quirks:
      pricing_microusd_per_1m_in: 4000000
      pricing_microusd_per_1m_out: 20000000
  local-embed:
    provider: local
    provider_model_id: embeddinggemma-2-litert-24d962e
    trust_kind: local
    trust_label: "${TRUST_LABELS.local}"
    context_window: 2048
    capabilities:
      image_embed: true
    min_ram_gb: 2
    calibration_set: test-set-v1
    calibrated_thresholds:
      relevance_bar: 0.73
      photo_margin_high: 0.04
      photo_margin_low: 0.025
    quirks:
      runner: embed-stdio
      dimension: 768
      vision_tokens_per_image: 140
      max_input_length: 2048
      min_input_length: 128
      max_image_bytes: 16777216
      num_threads: 2
      activation_data_type: float32
      overflow_strategy: chunk_and_average
      normalize: true
      min_log_level: 4
      query_prefix: "query: "
      document_prefix: "document: "
      device_order:
        - device: cpu
          vision: true
      download:
        name: fixture-embed.litertlm
        url: "https://example.test/fixture-embed.litertlm"
        bytes: 1
        sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
jobs:
  sort: [tinfoil-main]
  answer: [tinfoil-main]
  embed: [local-embed]
  rerank: []
  transcribe: []
  see: [tinfoil-main]
`;

describe('models.yaml loader and adapter admission', () => {
  test('loads shipped default models.yaml with Tinfoil default on sort/answer/see/transcribe, local embed/rerank, and no venice_mode', async () => {
    const reg = await loadModelsRegistry();
    expect(reg.jobs.answer[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.see[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.sort[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.transcribe[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.embed).toHaveLength(1);
    expect(reg.jobs.embed[0]?.trust_kind).toBe('local');
    expect(reg.jobs.embed[0]?.calibrated_thresholds?.relevance_bar).toBe(0.73);
    expect(readModelCapQuirk(reg.jobs.embed[0]!, 'max_batch_items')).toBe(32);
    expect(reg.jobCalibration.sort.status).toBe('uncalibrated');
    expect(reg.jobCalibration.answer.status).toBe('uncalibrated');
    expect(reg.jobCalibration.embed.status).toBe('calibrated');

    const localFirstReg = await loadModelsRegistry({ localFirst: true });
    expect(localFirstReg.jobs.answer[0]?.trust_kind).toBe('local');
    expect(localFirstReg.jobs.sort[0]?.trust_kind).toBe('local');

    for (const spec of Object.values(reg.models)) {
      if (isBilledProvider(spec.provider)) {
        const inP = readModelPriceQuirk(spec, 'pricing_microusd_per_1m_in') ?? 0;
        const outP = readModelPriceQuirk(spec, 'pricing_microusd_per_1m_out') ?? 0;
        const audioP = readModelPriceQuirk(spec, 'pricing_microusd_per_audio_second') ?? 0;
        const callP = readModelPriceQuirk(spec, 'pricing_microusd_per_call') ?? 0;
        expect(inP + outP + audioP + callP).toBeGreaterThan(0);
      }
      if (spec.provider === 'venice') {
        expect(spec.quirks?.venice_mode).toBeUndefined();
        expect(spec.trust_kind).toBe('provider_promise');
      }
    }

    const assignments = reg.describeAssignments();
    expect(assignments).toHaveLength(6);
    const answerAssign = assignments.find((a) => a.job === 'answer');
    expect(answerAssign?.active?.short_name).toBe(reg.jobs.answer[0]?.short_name);
    expect(answerAssign?.reason).toContain('sealed hardware');
  });

  test('merges owner <data_dir>/models.yaml overrides over defaults and replaces job lists cleanly', async () => {
    await withTempDir('olympus-models-reg-', async (dir) => {
      const overrideYaml = `
models:
  my-server-chat:
    provider: server
    provider_model_id: qwen3.6-35b-a3b
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 32768
    capabilities:
      structured_output: true
jobs:
  answer:
    - my-server-chat
    - tinfoil-kimi-k3-1-pro
`;
      await writeFile(join(dir, 'models.yaml'), overrideYaml, 'utf8');
      const reg = await loadModelsRegistry({ dataDir: dir });
      expect(reg.overriddenModels).toContain('my-server-chat');
      expect(reg.overriddenJobs).toContain('answer');
      expect(reg.jobShortNames.answer).toEqual(['my-server-chat', 'tinfoil-kimi-k3-1-pro']);
      expect(reg.jobShortNames.answer).not.toContain('local-qwen3-5-2b');
      expect(reg.jobs.embed).toHaveLength(1);
    });
  });

  test('earned trust labels: refuses unearned local/sealed_hardware claims across providers', () => {
    const serverAsLocal = `
models:
  srv:
    provider: server
    provider_model_id: qwen
    trust_kind: local
    trust_label: "${TRUST_LABELS.local}"
    context_window: 8192
jobs: { sort: [], answer: [srv], embed: [], rerank: [], transcribe: [], see: [] }
`;
    expect(() => parseModelsYaml(serverAsLocal)).toThrow(/cannot claim trust_kind "local"/);

    const veniceAsSealed = `
models:
  v:
    provider: venice
    provider_model_id: kimi-k3
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    context_window: 8192
    quirks: { pricing_microusd_per_1m_in: 1000, pricing_microusd_per_1m_out: 2000 }
jobs: { sort: [], answer: [v], embed: [], rerank: [], transcribe: [], see: [] }
`;
    expect(() => parseModelsYaml(veniceAsSealed)).toThrow(
      /cannot claim trust_kind "sealed_hardware"/,
    );

    const tinfoilAsPromise = MINIMAL_VALID_YAML.replace(
      'trust_kind: sealed_hardware',
      'trust_kind: provider_promise',
    ).replace(
      `trust_label: "${TRUST_LABELS.sealed_hardware}"`,
      `trust_label: "${TRUST_LABELS.provider_promise}"`,
    );
    expect(() => parseModelsYaml(tinfoilAsPromise)).toThrow(
      /cannot claim trust_kind "provider_promise"/,
    );

    const localAsSealed = MINIMAL_VALID_YAML.replace(
      'trust_kind: local',
      'trust_kind: sealed_hardware',
    ).replace(
      `trust_label: "${TRUST_LABELS.local}"`,
      `trust_label: "${TRUST_LABELS.sealed_hardware}"`,
    );
    expect(() => parseModelsYaml(localAsSealed)).toThrow(
      /cannot claim trust_kind "sealed_hardware"/,
    );
  });

  test('refuses self-declared venice_mode and unverified Venice TEE/E2EE model ids at load', () => {
    const withMode = `
models:
  v-mode:
    provider: venice
    provider_model_id: kimi-k3
    trust_kind: provider_promise
    context_window: 131072
    quirks:
      venice_mode: private
      pricing_microusd_per_1m_in: 500000
      pricing_microusd_per_1m_out: 1000000
jobs: { sort: [], answer: [v-mode], embed: [], rerank: [], transcribe: [], see: [] }
`;
    expect(() => parseModelsYaml(withMode)).toThrow(/venice_mode/);

    for (const modelId of ['tee-qwen3-5-122b-a10b', 'e2ee-deepseek-v4']) {
      const sealed = `
models:
  v-sealed:
    provider: venice
    provider_model_id: ${modelId}
    trust_kind: provider_promise
    context_window: 131072
    quirks:
      pricing_microusd_per_1m_in: 500000
      pricing_microusd_per_1m_out: 1000000
jobs: { sort: [], answer: [v-sealed], embed: [], rerank: [], transcribe: [], see: [] }
`;
      expect(() => parseModelsYaml(sealed)).toThrow(/attestation/i);
    }
  });

  test('pricing required at load for every billed provider entry', () => {
    const noPrice = MINIMAL_VALID_YAML.replace(
      'pricing_microusd_per_1m_in: 4000000',
      '# removed',
    ).replace('pricing_microusd_per_1m_out: 20000000', '# removed');
    expect(() => parseModelsYaml(noPrice)).toThrow(/requires positive pricing/);

    const zeroPrice = `
models:
  v-zero:
    provider: venice
    provider_model_id: kimi-k3
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 131072
    quirks:
      pricing_microusd_per_1m_in: 0
      pricing_microusd_per_1m_out: 0
jobs: { sort: [], answer: [v-zero], embed: [], rerank: [], transcribe: [], see: [] }
`;
    expect(() => parseModelsYaml(zeroPrice)).toThrow(/requires positive pricing/);

    const unitPrice = `
models:
  tf-whisper:
    provider: tinfoil
    provider_model_id: whisper-v3
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    quirks:
      pricing_microusd_per_audio_second: 100
jobs: { sort: [], answer: [], embed: [], rerank: [], transcribe: [tf-whisper], see: [] }
`;
    expect(parseModelsYaml(unitPrice).jobs.transcribe).toHaveLength(1);
  });

  test('refuses a seventh job name, unknown short name, or unsupported provider', () => {
    expect(() => parseModelsYaml(`${MINIMAL_VALID_YAML}  summarize: [tinfoil-main]\n`)).toThrow(
      /Unknown job "summarize"/,
    );
    expect(() =>
      parseModelsYaml(
        MINIMAL_VALID_YAML.replace('answer: [tinfoil-main]', 'answer: [missing-model]'),
      ),
    ).toThrow(/missing-model/);
    expect(() =>
      parseModelsYaml(MINIMAL_VALID_YAML.replace('provider: tinfoil', 'provider: openai-frontier')),
    ).toThrow(/unsupported provider "openai-frontier"/);
  });

  test('refuses entries lacking required job capabilities, thresholds, runner support, or embed locality', () => {
    expect(() =>
      parseModelsYaml(MINIMAL_VALID_YAML.replace('vision: true', 'vision: false')),
    ).toThrow(/Job "see" entry "tinfoil-main".*vision/);
    expect(() =>
      parseModelsYaml(MINIMAL_VALID_YAML.replace('context_window: 131072', '# removed')),
    ).toThrow(/Job "answer" entry "tinfoil-main".*context_window/);
    expect(() =>
      parseModelsYaml(
        MINIMAL_VALID_YAML.replace('structured_output: true', 'structured_output: false'),
      ),
    ).toThrow(/Job "sort" entry "tinfoil-main".*structured_output/);

    const noImgEmbed = MINIMAL_VALID_YAML.replace('image_embed: true', 'image_embed: false');
    expect(() => parseModelsYaml(noImgEmbed)).toThrow(
      /Job "embed" entry "local-embed".*image_embed/,
    );
    expect(
      parseModelsYaml(noImgEmbed, undefined, { photoSearchEnabled: false }).jobs.embed,
    ).toHaveLength(1);

    expect(() =>
      parseModelsYaml(MINIMAL_VALID_YAML.replace('relevance_bar: 0.73', '# removed')),
    ).toThrow(/relevance_bar/);
    expect(() =>
      parseModelsYaml(MINIMAL_VALID_YAML.replace('calibration_set: test-set-v1', '# removed')),
    ).toThrow(/calibration_set/);
    expect(() =>
      parseModelsYaml(
        MINIMAL_VALID_YAML.replace('embed: [local-embed]', 'embed: [local-embed, local-embed]'),
      ),
    ).toThrow(/at most one model/);

    const remoteEmbed = MINIMAL_VALID_YAML.replace('provider: local', 'provider: server')
      .replace('trust_kind: local', 'trust_kind: provider_promise')
      .replace(
        `trust_label: "${TRUST_LABELS.local}"`,
        `trust_label: "${TRUST_LABELS.provider_promise}"`,
      );
    expect(() => parseModelsYaml(remoteEmbed)).toThrow(/embed models must run locally/);

    const decisionAsAnswer = `
models:
  tf-dec:
    provider: tinfoil
    provider_model_id: decision-medium
    trust_kind: sealed_hardware
    context_window: 32768
    capabilities: { structured_output: true }
    quirks: { tinfoil_endpoint: decisions, pricing_microusd_per_1m_in: 60000, pricing_microusd_per_1m_out: 0 }
jobs: { answer: [tf-dec] }
`;
    expect(() => parseModelsYaml(decisionAsAnswer)).toThrow(/only supports "sort"/);
  });

  test('refuses mismatched trust_label and validates cap quirks + transcribe audio limits', () => {
    const badLabel = MINIMAL_VALID_YAML.replace(
      `trust_label: "${TRUST_LABELS.sealed_hardware}"`,
      `trust_label: "${TRUST_LABELS.provider_promise}"`,
    );
    let caught: unknown;
    try {
      parseModelsYaml(badLabel);
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof ModelsConfigError).toBe(true);

    const withCaps = MINIMAL_VALID_YAML.replace(
      'pricing_microusd_per_1m_out: 20000000',
      'pricing_microusd_per_1m_out: 20000000\n      max_audio_bytes: 25000000\n      max_audio_seconds: 300\n      max_image_bytes: 10000000\n      max_batch_items: 16',
    );
    const reg = parseModelsYaml(withCaps);
    const spec = reg.models['tinfoil-main']!;
    expect(readModelCapQuirk(spec, 'max_audio_bytes')).toBe(25_000_000);
    expect(readModelCapQuirk(spec, 'max_image_bytes')).toBe(10_000_000);
    expect(readModelCapQuirk(spec, 'max_batch_items')).toBe(16);
    expect(getTranscribeAudioLimits(spec, DEFAULT_LIMITS)).toEqual({
      maxSeconds: 300,
      maxBytes: 25_000_000,
    });
    expect(getTranscribeAudioLimits(reg.models['local-embed']!, DEFAULT_LIMITS)).toEqual({
      maxSeconds: DEFAULT_LIMITS.AUDIO_CHUNK_MAX_SECONDS,
      maxBytes: null,
    });

    const badCap = MINIMAL_VALID_YAML.replace(
      'pricing_microusd_per_1m_out: 20000000',
      'pricing_microusd_per_1m_out: 20000000\n      max_audio_bytes: 0',
    );
    expect(() => parseModelsYaml(badCap)).toThrow(/max_audio_bytes.*positive integer/);
    expect(() => parseModelsYaml('models: [unclosed')).toThrow(
      /Failed to parse default models\.yaml/,
    );
  });

  test('refuses embed entries missing any effective space setting by name', () => {
    for (const [field, snippet] of [
      [
        'download.sha256',
        'sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
      ],
      ['query_prefix', 'query_prefix: "query: "'],
      ['document_prefix', 'document_prefix: "document: "'],
      ['overflow_strategy', 'overflow_strategy: chunk_and_average'],
      ['vision_tokens_per_image', 'vision_tokens_per_image: 140'],
    ] as const) {
      expect(() => parseModelsYaml(MINIMAL_VALID_YAML.replace(snippet, '# removed'))).toThrow(
        new RegExp(`local-embed.*${field.replace('.', '\\.')}`),
      );
    }
  });
});
