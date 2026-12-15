// Provider descriptor table and factories (kept inside src/providers/ per CI rule 5).

import type { ModelProvider } from '@olympus/memory-core';
import { createLocalProvider, localDescriptor, type LocalProviderOptions } from './local.ts';
import { createServerProvider, serverDescriptor, type ServerProviderOptions } from './server.ts';
import {
  createTinfoilProvider,
  tinfoilDescriptor,
  type TinfoilProviderOptions,
} from './tinfoil.ts';
import type { ProviderDescriptor } from './types.ts';
import { createVeniceProvider, veniceDescriptor, type VeniceProviderOptions } from './venice.ts';

export { CALL_ENDINGS, finishCall, finishLocalRunnerCause } from './endings.ts';
export type { AnyEndingKey, CallEndingRow, EndingKey, FixedEndingKey } from './endings.ts';
export * from './local.ts';
export * from './server.ts';
export { createSpendGate, type SpendGate } from './spend-gate.ts';
export * from './tinfoil.ts';
export {
  bindProviderRuntime,
  getProviderUnconfiguredReason,
  providerHasLedger,
} from './transport.ts';
export {
  PRICING_QUIRK_KEYS,
  type AdmitContext,
  type PricingQuirkKey,
  type ProviderDescriptor,
} from './types.ts';
export * from './venice.ts';

export const PROVIDER_DESCRIPTORS: ReadonlyMap<string, ProviderDescriptor> = new Map([
  [localDescriptor.providerId, localDescriptor],
  [serverDescriptor.providerId, serverDescriptor],
  [tinfoilDescriptor.providerId, tinfoilDescriptor],
  [veniceDescriptor.providerId, veniceDescriptor],
]);

export const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(PROVIDER_DESCRIPTORS.keys());
export const getProviderDescriptor = (id: string): ProviderDescriptor | undefined =>
  PROVIDER_DESCRIPTORS.get(id);
export const isBilledProvider = (id: string): boolean =>
  PROVIDER_DESCRIPTORS.get(id)?.billed === true;

export interface DefaultProvidersConfig {
  readonly local: LocalProviderOptions;
  readonly server?: ServerProviderOptions;
  readonly tinfoil?: TinfoilProviderOptions;
  readonly venice?: VeniceProviderOptions;
}

export interface KeyedModelProviderInfo {
  readonly id: string;
  readonly display_name: string;
  readonly trust_label: string;
  readonly api_key_env_var: string;
  readonly help_url?: string;
}

export function listKeyedModelProviders(): readonly KeyedModelProviderInfo[] {
  const out: KeyedModelProviderInfo[] = [];
  for (const desc of PROVIDER_DESCRIPTORS.values()) {
    if (!desc.apiKeyEnvVar) continue;
    out.push({
      id: desc.providerId,
      display_name: desc.displayName ?? desc.providerId,
      trust_label: desc.trustLabel,
      api_key_env_var: desc.apiKeyEnvVar,
      ...(desc.billingUrl ? { help_url: desc.billingUrl } : {}),
    });
  }
  return out;
}

export function createDefaultProviders(config: DefaultProvidersConfig): readonly ModelProvider[] {
  const out: ModelProvider[] = [createLocalProvider(config.local)];
  if (config.server) out.push(createServerProvider(config.server));
  if (config.tinfoil) out.push(createTinfoilProvider(config.tinfoil));
  if (config.venice) out.push(createVeniceProvider(config.venice));
  return out;
}

export function createProvidersWithApiKeys(config: {
  readonly local: LocalProviderOptions;
  readonly server?: ServerProviderOptions;
  readonly apiKeys: Readonly<Record<string, string | undefined>>;
  readonly limits: LocalProviderOptions['limits'];
  readonly spending?: TinfoilProviderOptions['spending'];
}): readonly ModelProvider[] {
  const tinfoilKey = config.apiKeys.tinfoil?.trim();
  const veniceKey = config.apiKeys.venice?.trim();
  return createDefaultProviders({
    local: config.local,
    ...(config.server ? { server: config.server } : {}),
    tinfoil: {
      ...(tinfoilKey ? { apiKey: tinfoilKey } : {}),
      limits: config.limits,
      spending: config.spending,
    },
    venice: {
      ...(veniceKey ? { apiKey: veniceKey } : {}),
      limits: config.limits,
      spending: config.spending,
    },
  });
}
