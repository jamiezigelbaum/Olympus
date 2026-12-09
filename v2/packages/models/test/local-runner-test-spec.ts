import type { ModelSpec } from '@olympus/memory-core';
import { TRUST_LABELS } from '@olympus/models';

export function makeLocalSpec(overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    short_name: 'local-embed-test',
    provider: 'local',
    provider_model_id: 'embeddinggemma-2-litert-24d962e',
    trust_kind: 'local',
    trust_label: TRUST_LABELS.local,
    context_window: 2048,
    capabilities: { image_embed: true },
    min_ram_gb: 2,
    quirks: { runner: 'embed-stdio' },
    ...overrides,
  };
}
