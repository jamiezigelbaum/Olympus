// Provider registry and exports (kept inside src/providers/ per CI rule 5).

import type { ModelProvider } from '@olympus/memory-core';
import { createLocalProvider, type LocalProviderOptions } from './local.ts';
import { createServerProvider, type ServerProviderOptions } from './server.ts';
import { createTinfoilProvider, type TinfoilProviderOptions } from './tinfoil.ts';
import { createVeniceProvider, type VeniceProviderOptions } from './venice.ts';

export const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(['local', 'server', 'tinfoil', 'venice']);
export { createLocalProvider, type LocalProviderOptions } from './local.ts';
export { createServerProvider, type ServerProviderOptions } from './server.ts';
export { createTinfoilProvider, type TinfoilAttestedClient, type TinfoilProviderOptions } from './tinfoil.ts';
export { createVeniceProvider, DEFAULT_VENICE_BASE_URL, type VeniceMode, type VeniceProviderOptions } from './venice.ts';

export interface DefaultProvidersConfig {
  readonly local: LocalProviderOptions; readonly server?: ServerProviderOptions;
  readonly tinfoil?: TinfoilProviderOptions; readonly venice?: VeniceProviderOptions;
}

export function createDefaultProviders(config: DefaultProvidersConfig): readonly ModelProvider[] {
  return [createLocalProvider(config.local), createServerProvider(config.server), createTinfoilProvider(config.tinfoil), createVeniceProvider(config.venice)];
}
