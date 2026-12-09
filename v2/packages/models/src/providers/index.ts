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
export { createLocalProvider, localDescriptor, type LocalProviderOptions } from './local.ts';
export { createServerProvider, serverDescriptor, type ServerProviderOptions } from './server.ts';
export { createSpendGate, type SpendGate } from './spend-gate.ts';
export {
  createTinfoilProvider,
  tinfoilDescriptor,
  type TinfoilAttestedClient,
  type TinfoilProviderOptions,
} from './tinfoil.ts';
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
export {
  createVeniceProvider,
  DEFAULT_VENICE_BASE_URL,
  veniceDescriptor,
  type VeniceProviderOptions,
} from './venice.ts';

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

export function createDefaultProviders(config: DefaultProvidersConfig): readonly ModelProvider[] {
  const out: ModelProvider[] = [createLocalProvider(config.local)];
  if (config.server) out.push(createServerProvider(config.server));
  if (config.tinfoil) out.push(createTinfoilProvider(config.tinfoil));
  if (config.venice) out.push(createVeniceProvider(config.venice));
  return out;
}
