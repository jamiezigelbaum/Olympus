// Loader, override merge, and validation tests for models.yaml (Plan 7, R46).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  getTranscribeChunkLimits,
  loadModelsRegistry,
  ModelsConfigError,
  parseModelsYaml,
  readModelCapQuirk,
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
jobs:
  sort: [tinfoil-main]
  answer: [tinfoil-main]
  embed: [local-embed]
  rerank: []
  transcribe: []
  see: [tinfoil-main]
`;

describe('models.yaml loader and validation', () => {
  test('loads the shipped default models.yaml with Tinfoil first among providers and local embed', async () => {
    const reg = await loadModelsRegistry();
    expect(reg.jobs.answer[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.sort[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.see[0]?.provider).toBe('tinfoil');
    expect(reg.jobs.embed).toHaveLength(1);
    expect(reg.jobs.embed[0]?.trust_kind).toBe('local');
    expect(reg.jobs.embed[0]?.calibrated_thresholds?.relevance_bar).toBe(0.73);
    expect(readModelCapQuirk(reg.jobs.embed[0]!, 'max_batch_items')).toBe(32);
    expect(reg.jobCalibration.sort.status).toBe('uncalibrated');
    expect(reg.jobCalibration.answer.status).toBe('uncalibrated');
    expect(reg.jobCalibration.embed.status).toBe('calibrated');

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
    trust_kind: local
    trust_label: "on this computer"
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
      // Small local model is no longer silently present once owner lists their own answer models.
      expect(reg.jobShortNames.answer).not.toContain('local-qwen3-5-2b');
      // Unchanged jobs stay at package defaults.
      expect(reg.jobs.embed).toHaveLength(1);
    });
  });

  test('refuses a seventh job name with a plain message', () => {
    const bad = `${MINIMAL_VALID_YAML}  summarize: [tinfoil-main]\n`;
    expect(() => parseModelsYaml(bad)).toThrow(/Unknown job "summarize"/);
  });

  test('refuses an unknown model short name in a job', () => {
    const bad = MINIMAL_VALID_YAML.replace('answer: [tinfoil-main]', 'answer: [missing-model]');
    expect(() => parseModelsYaml(bad)).toThrow(/missing-model/);
  });

  test('refuses an unsupported / private-model provider', () => {
    const bad = MINIMAL_VALID_YAML.replace('provider: tinfoil', 'provider: openai-frontier');
    expect(() => parseModelsYaml(bad)).toThrow(/unsupported provider "openai-frontier"/);
  });

  test('refuses a see entry lacking vision capability', () => {
    const bad = MINIMAL_VALID_YAML.replace('vision: true', 'vision: false');
    expect(() => parseModelsYaml(bad)).toThrow(/Job "see" entry "tinfoil-main".*vision/);
  });

  test('refuses an answer entry lacking pinned context_window', () => {
    const bad = MINIMAL_VALID_YAML.replace('context_window: 131072', '# no context window');
    expect(() => parseModelsYaml(bad)).toThrow(/Job "answer" entry "tinfoil-main".*context_window/);
  });

  test('refuses a sort entry lacking structured_output capability', () => {
    const bad = MINIMAL_VALID_YAML.replace('structured_output: true', 'structured_output: false');
    expect(() => parseModelsYaml(bad)).toThrow(/Job "sort" entry "tinfoil-main".*structured_output/);
  });

  test('refuses an embed entry lacking image_embed while photo search is on, and allows it when off', () => {
    const bad = MINIMAL_VALID_YAML.replace('image_embed: true', 'image_embed: false');
    expect(() => parseModelsYaml(bad)).toThrow(/Job "embed" entry "local-embed".*image_embed/);
    const okWhenOff = parseModelsYaml(bad, undefined, { photoSearchEnabled: false });
    expect(okWhenOff.jobs.embed).toHaveLength(1);
  });

  test('refuses an embed entry missing calibrated thresholds or calibration_set', () => {
    const missingThresh = MINIMAL_VALID_YAML.replace('relevance_bar: 0.73', '# removed');
    expect(() => parseModelsYaml(missingThresh)).toThrow(/relevance_bar/);

    const missingSet = MINIMAL_VALID_YAML.replace('calibration_set: test-set-v1', '# removed');
    expect(() => parseModelsYaml(missingSet)).toThrow(/calibration_set/);
  });

  test('refuses embed with > 1 entry or non-local trust_kind', () => {
    const twoEmbeds = MINIMAL_VALID_YAML.replace('embed: [local-embed]', 'embed: [local-embed, local-embed]');
    expect(() => parseModelsYaml(twoEmbeds)).toThrow(/at most one model/);

    const remoteEmbed = MINIMAL_VALID_YAML
      .replace('provider: local', 'provider: venice')
      .replace('trust_kind: local', 'trust_kind: provider_promise')
      .replace(`trust_label: "${TRUST_LABELS.local}"`, `trust_label: "${TRUST_LABELS.provider_promise}"`);
    expect(() => parseModelsYaml(remoteEmbed)).toThrow(/embed models must run locally/);
  });

  test('refuses mismatched trust_label', () => {
    const bad = MINIMAL_VALID_YAML.replace(
      `trust_label: "${TRUST_LABELS.sealed_hardware}"`,
      `trust_label: "${TRUST_LABELS.provider_promise}"`,
    );
    let caught: unknown;
    try { parseModelsYaml(bad); } catch (err) { caught = err; }
    expect(caught instanceof ModelsConfigError).toBe(true);
    expect(caught instanceof Error ? caught.message : '').toContain('trust_label');
  });

  test('validates provider cap quirks and computes transcribe chunk limits from AUDIO_CHUNK_MAX_SECONDS', () => {
    const withCaps = MINIMAL_VALID_YAML.replace(
      'structured_output: true',
      'structured_output: true\n    quirks:\n      max_audio_bytes: 25000000\n      max_audio_seconds: 300\n      max_image_bytes: 10000000\n      max_batch_items: 16',
    );
    const reg = parseModelsYaml(withCaps);
    const spec = reg.models['tinfoil-main']!;
    expect(readModelCapQuirk(spec, 'max_audio_bytes')).toBe(25_000_000);
    expect(readModelCapQuirk(spec, 'max_image_bytes')).toBe(10_000_000);
    expect(readModelCapQuirk(spec, 'max_batch_items')).toBe(16);
    expect(getTranscribeChunkLimits(spec, DEFAULT_LIMITS)).toEqual({ maxSeconds: 300, maxBytes: 25_000_000 });
    expect(getTranscribeChunkLimits(reg.models['local-embed']!, DEFAULT_LIMITS)).toEqual({
      maxSeconds: DEFAULT_LIMITS.AUDIO_CHUNK_MAX_SECONDS,
      maxBytes: null,
    });

    const badCap = MINIMAL_VALID_YAML.replace(
      'structured_output: true',
      'structured_output: true\n    quirks:\n      max_audio_bytes: 0',
    );
    expect(() => parseModelsYaml(badCap)).toThrow(/max_audio_bytes.*positive integer/);

    expect(() => parseModelsYaml('models: [unclosed')).toThrow(/Failed to parse default models\.yaml/);
  });
});
