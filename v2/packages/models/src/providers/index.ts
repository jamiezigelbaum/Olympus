// Provider registry and exports (kept inside src/providers/ per CI rule 5).

import type { ModelProvider } from '@olympus/memory-core';
import { createLocalProvider, type LocalProviderOptions } from './local.ts';
import { createServerProvider, type ServerProviderOptions } from './server.ts';
import { createTinfoilProvider, type TinfoilProviderOptions } from './tinfoil.ts';
import { createVeniceProvider, type VeniceProviderOptions } from './venice.ts';

export { KNOWN_PROVIDERS, PROVIDER_POLICIES, getProviderPolicy, isBilledProvider, validateVeniceSpec, type ProviderPolicy } from './base.ts';
export { createLocalProvider, type LocalProviderOptions } from './local.ts';
export { createServerProvider, type ServerProviderOptions } from './server.ts';
export { createTinfoilProvider, type TinfoilAttestedClient, type TinfoilProviderOptions } from './tinfoil.ts';
export { createVeniceProvider, DEFAULT_VENICE_BASE_URL, type VeniceMode, type VeniceProviderOptions } from './venice.ts';

export interface DefaultProvidersConfig {
  readonly local: LocalProviderOptions; readonly server?: ServerProviderOptions;
  readonly tinfoil?: TinfoilProviderOptions; readonly venice?: VeniceProviderOptions;
}

export function createDefaultProviders(config: DefaultProvidersConfig): readonly ModelProvider[] {
  const out: ModelProvider[] = [createLocalProvider(config.local)];
  if (config.server) out.push(createServerProvider(config.server));
  if (config.tinfoil) out.push(createTinfoilProvider(config.tinfoil));
  if (config.venice) out.push(createVeniceProvider(config.venice));
  return out;
}
