// Owner's own OpenAI-compatible model server adapter (Plan 7, R46).
// Pure data + pure functions; transport.ts sends all requests.

import type { Limits, ModelJob, ModelProvider, ModelSpec } from '@olympus/memory-core';
import { createTransportProvider } from './transport.ts';
import {
  admitBaseJob,
  admitBaseModel,
  type AdmitContext,
  type ProviderDescriptor,
} from './types.ts';

export interface ServerProviderOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly ModelJob[];
  readonly limits: Limits;
}

const DEFAULT_SERVER_JOBS: readonly ModelJob[] = ['answer', 'sort', 'rerank', 'see', 'transcribe'];

export const serverDescriptor: ProviderDescriptor = {
  providerId: 'server',
  trustKind: 'provider_promise',
  trustLabel: "the provider's promise",
  billed: false,
  supportedJobs: DEFAULT_SERVER_JOBS,

  admitModel(spec: ModelSpec): string | null {
    return admitBaseModel(serverDescriptor, spec);
  },

  admit(spec: ModelSpec, job: ModelJob, context: AdmitContext): string | null {
    return (
      serverDescriptor.admitModel(spec) ??
      admitBaseJob(serverDescriptor, spec, job, context)
    );
  },
};

export function createServerProvider(options: ServerProviderOptions): ModelProvider {
  const baseUrl = options.baseUrl?.trim() ?? '';
  const descriptor = options.supportedJobs
    ? { ...serverDescriptor, supportedJobs: options.supportedJobs }
    : serverDescriptor;
  return createTransportProvider({
    descriptor,
    configured: baseUrl.length > 0,
    unconfiguredReason: 'No owner model server URL configured',
    baseUrl,
    apiKey: options.apiKey,
    fetchImpl: options.fetchImpl,
    limits: options.limits,
    preflight: {
      kind: 'http',
      path: '/models',
      method: 'GET',
      proofLifetime: 'connection',
      verify: () => ({ ok: true, verifiedTrustKind: 'provider_promise' }),
    },
  });
}
