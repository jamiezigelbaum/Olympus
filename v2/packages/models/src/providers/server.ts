// Owner's own OpenAI-compatible model server adapter (Plan 7, R46).
// Pure data + pure functions; transport.ts sends all requests.

import type * as MC from '@olympus/memory-core';
import { createTransportProvider } from './transport.ts';
import { admitBaseJob, admitBaseModel, type ProviderDescriptor } from './types.ts';

export interface ServerProviderOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly MC.ModelJob[];
  readonly limits: MC.Limits;
}

const DEFAULT_SERVER_JOBS: readonly MC.ModelJob[] = [
  'answer',
  'sort',
  'rerank',
  'see',
  'transcribe',
];

export const serverDescriptor: ProviderDescriptor = {
  providerId: 'server',
  trustKind: 'owner_server',
  trustLabel: 'your server',
  billed: false,
  supportedJobs: DEFAULT_SERVER_JOBS,
  admitModel: (spec) => admitBaseModel(serverDescriptor, spec),
  admit: (spec, job, context) =>
    serverDescriptor.admitModel(spec) ?? admitBaseJob(serverDescriptor, spec, job, context),
};

function resolveServerBackendModel(bodyText: string, providerModelId: string): string | undefined {
  if (!bodyText.trim()) return undefined;
  try {
    const parsed = JSON.parse(bodyText) as {
      data?: Array<{ id?: unknown; metadata?: { backendModel?: unknown } }>;
    } | null;
    if (!Array.isArray(parsed?.data)) return undefined;
    const match = parsed.data.find((entry) => entry?.id === providerModelId);
    const backend = match?.metadata?.backendModel;
    return typeof backend === 'string' && backend.trim().length > 0 ? backend.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function createServerProvider(options: ServerProviderOptions): MC.ModelProvider {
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
      verify: (_status, bodyText, spec) => {
        const resolvedModelId = resolveServerBackendModel(bodyText, spec.provider_model_id);
        return {
          ok: true,
          verifiedTrustKind: spec.trust_kind,
          ...(resolvedModelId ? { resolvedModelId } : {}),
        };
      },
    },
  });
}
