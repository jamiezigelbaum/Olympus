// Local provider adapter: pure descriptor + supervisor configuration.
// Zero network calls, zero timers, zero try/catch.

import type { Limits, ModelJob, ModelProvider, ModelSpec } from '@olympus/memory-core';
import type { LocalRunnerSupervisor } from '../local-runner/supervisor.ts';
import { createTransportProvider } from './transport.ts';
import {
  admitBaseJob,
  admitBaseModel,
  type AdmitContext,
  type ProviderDescriptor,
} from './types.ts';

export interface LocalProviderOptions {
  readonly supervisor: LocalRunnerSupervisor;
  readonly limits: Limits;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly ModelJob[];
}

const DEFAULT_LOCAL_JOBS: readonly ModelJob[] = ['embed', 'sort', 'answer'];
const LLAMA_SERVER_JOBS: ReadonlySet<ModelJob> = new Set(['answer', 'sort']);

function runnerKindOf(spec: ModelSpec): string {
  const r = spec.quirks?.runner;
  return typeof r === 'string' && r.trim() ? r.trim() : 'llama-server';
}

export const localDescriptor: ProviderDescriptor = {
  providerId: 'local',
  trustKind: 'local',
  trustLabel: 'on this computer',
  billed: false,
  supportedJobs: DEFAULT_LOCAL_JOBS,

  admitModel(spec: ModelSpec): string | null {
    const baseErr = admitBaseModel(localDescriptor, spec);
    if (baseErr) return baseErr;
    const runner = runnerKindOf(spec);
    if (runner !== 'embed-stdio' && runner !== 'llama-server') {
      return `Model "${spec.short_name}": local runner "${runner}" is not implemented`;
    }
    return null;
  },

  admit(spec: ModelSpec, job: ModelJob, context: AdmitContext): string | null {
    const err = localDescriptor.admitModel(spec);
    if (err) return err;
    const runner = runnerKindOf(spec);
    if (runner === 'embed-stdio' && job !== 'embed') {
      return `Job "${job}" entry "${spec.short_name}": runner "embed-stdio" only supports "embed"`;
    }
    if (runner === 'llama-server' && !LLAMA_SERVER_JOBS.has(job)) {
      return (
        `Job "${job}" entry "${spec.short_name}": ` +
        `runner "llama-server" does not support "${job}"`
      );
    }
    return admitBaseJob(localDescriptor, spec, job, context);
  },
};

export function createLocalProvider(options: LocalProviderOptions): ModelProvider {
  const descriptor = options.supportedJobs
    ? { ...localDescriptor, supportedJobs: options.supportedJobs }
    : localDescriptor;
  return createTransportProvider({
    descriptor,
    configured: true,
    limits: options.limits,
    fetchImpl: options.fetchImpl,
    supervisor: options.supervisor,
    preflight: {
      kind: 'local',
      proofLifetime: 'connection',
      check: (spec) => options.supervisor.checkAvailability(spec),
    },
  });
}
