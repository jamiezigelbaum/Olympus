// Provider descriptor table and factories (kept inside src/providers/ per CI rule 5).

import type { ModelProvider } from '@olympus/memory-core';
import { createLocalProvider, localDescriptor, type LocalProviderOptions } from './local.ts';
import { createServerProvider, serverDescriptor, type ServerProviderOptions } from './server.ts';
import { createSpendGate, type SpendGate } from './spend-gate.ts';
import {
  createTinfoilProvider,
  tinfoilDescriptor,
  type TinfoilAttestedClient,
  type TinfoilProviderOptions,
} from './tinfoil.ts';
import {
  bindProviderRuntime,
  getProviderUnconfiguredReason,
  providerHasLedger,
} from './transport.ts';
import {
  PRICING_QUIRK_KEYS,
  type AdmitContext,
  type PricingQuirkKey,
  type ProviderDescriptor,
} from './types.ts';
import {
  createVeniceProvider,
  DEFAULT_VENICE_BASE_URL,
  veniceDescriptor,
  type VeniceProviderOptions,
} from './venice.ts';

export {
  bindProviderRuntime,
  createSpendGate,
  getProviderUnconfiguredReason,
  providerHasLedger,
  PRICING_QUIRK_KEYS,
  type AdmitContext,
  type PricingQuirkKey,
  type ProviderDescriptor,
  type SpendGate,
};
export { createLocalProvider, localDescriptor, type LocalProviderOptions };
export { createServerProvider, serverDescriptor, type ServerProviderOptions };
export {
  createTinfoilProvider,
  tinfoilDescriptor,
  type TinfoilAttestedClient,
  type TinfoilProviderOptions,
};
export {
  createVeniceProvider,
  DEFAULT_VENICE_BASE_URL,
  veniceDescriptor,
  type VeniceProviderOptions,
};

export const PROVIDER_DESCRIPTORS: ReadonlyMap<string, ProviderDescriptor> = new Map<
  string,
  ProviderDescriptor
>([
  [localDescriptor.providerId, localDescriptor],
  [serverDescriptor.providerId, serverDescriptor],
  [tinfoilDescriptor.providerId, tinfoilDescriptor],
  [veniceDescriptor.providerId, veniceDescriptor],
]);

export const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(PROVIDER_DESCRIPTORS.keys());

export function getProviderDescriptor(providerId: string): ProviderDescriptor | undefined {
  return PROVIDER_DESCRIPTORS.get(providerId);
}

export function isBilledProvider(providerId: string): boolean {
  return PROVIDER_DESCRIPTORS.get(providerId)?.billed === true;
}

export interface DefaultProvidersConfig {
  readonly local: LocalProviderOptions;
  readonly server?: ServerProviderOptions;
  readonly tinfoil?: TinfoilProviderOptions;
  readonly venice?: VeniceProviderOptions;
}

export function createDefaultProviders(config: DefaultProvidersConfig): readonly ModelProvider[] {
  const out: ModelProvider[] = [createLocalProvider(config.local)];
  if (config.server) {
    out.push(createServerProvider(config.server));
  }
  if (config.tinfoil) {
    out.push(createTinfoilProvider(config.tinfoil));
  }
  if (config.venice) {
    out.push(createVeniceProvider(config.venice));
  }
  return out;
}
