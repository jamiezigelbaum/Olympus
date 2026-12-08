// Provider trust, mode, and billing policies (kept inside src/providers/ per CI rule 5).
// Trust labels are earned by transport and attestation guarantees, never declared freely.

import type { ModelSpec, ModelTrustKind } from '@olympus/memory-core';

export interface ProviderPolicy {
  readonly providerId: string; readonly allowedTrustKinds: ReadonlySet<ModelTrustKind>;
  readonly billed: boolean; readonly validateSpec?: (spec: ModelSpec) => string | null;
}

export function validateVeniceSpec(spec: ModelSpec): string | null {
  const mode = spec.quirks?.venice_mode;
  if (mode === 'tee' || mode === 'e2ee') {
    return `Model "${spec.short_name}": Venice "${mode}" mode is refused in Milestone 1 until attestation verification and client-side encryption are implemented; use venice_mode: "private"`;
  }
  if (mode !== 'private') return `Model "${spec.short_name}": Venice requires quirks.venice_mode: "private" (got "${String(mode)}"; anonymized and unknown modes are refused)`;
  if (spec.trust_kind !== 'provider_promise') return `Model "${spec.short_name}": Venice private mode must use trust_kind "provider_promise"`;
  return null;
}

export const PROVIDER_POLICIES: ReadonlyMap<string, ProviderPolicy> = new Map<string, ProviderPolicy>([
  ['local', { providerId: 'local', allowedTrustKinds: new Set<ModelTrustKind>(['local']), billed: false }],
  ['server', { providerId: 'server', allowedTrustKinds: new Set<ModelTrustKind>(['provider_promise']), billed: false }],
  ['tinfoil', { providerId: 'tinfoil', allowedTrustKinds: new Set<ModelTrustKind>(['sealed_hardware']), billed: true }],
  ['venice', { providerId: 'venice', allowedTrustKinds: new Set<ModelTrustKind>(['provider_promise']), billed: true, validateSpec: validateVeniceSpec }],
]);

export const KNOWN_PROVIDERS: ReadonlySet<string> = new Set(PROVIDER_POLICIES.keys());
export const getProviderPolicy = (providerId: string): ProviderPolicy | undefined => PROVIDER_POLICIES.get(providerId);
export const isBilledProvider = (providerId: string): boolean => PROVIDER_POLICIES.get(providerId)?.billed === true;
