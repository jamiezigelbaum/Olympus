// Local provider adapter: pure descriptor + supervisor configuration.
// Zero network calls, zero timers, zero try/catch.

import type * as MC from '@olympus/memory-core';
import { runnerKindFor, type LocalRunnerSupervisor } from '../local-runner/supervisor.ts';
import { createTransportProvider } from './transport.ts';
import { admitBaseJob, admitBaseModel, type ProviderDescriptor } from './types.ts';

export interface LocalProviderOptions {
  readonly supervisor: LocalRunnerSupervisor;
  readonly limits: MC.Limits;
  readonly fetchImpl?: typeof fetch;
  readonly supportedJobs?: readonly MC.ModelJob[];
}

const DEFAULT_LOCAL_JOBS: readonly MC.ModelJob[] = ['embed', 'sort', 'answer', 'rerank'];
const LLAMA_SERVER_JOBS: ReadonlySet<MC.ModelJob> = new Set(['answer', 'sort', 'rerank']);

export const localDescriptor: ProviderDescriptor = {
  providerId: 'local',
  trustKind: 'local',
  trustLabel: 'on this computer',
  billed: false,
  supportedJobs: DEFAULT_LOCAL_JOBS,
  admitModel(spec) {
    const baseErr = admitBaseModel(localDescriptor, spec);
    if (baseErr) return baseErr;
    const runner = runnerKindFor(spec);
    return runner !== 'embed-stdio' && runner !== 'llama-server'
      ? `Model "${spec.short_name}": local runner "${runner}" is not implemented`
      : null;
  },
  admit(spec, job, context) {
    const err = localDescriptor.admitModel(spec);
    if (err) return err;
    const runner = runnerKindFor(spec);
    if (runner === 'embed-stdio' && job !== 'embed') {
      return `Job "${job}" entry "${spec.short_name}": runner "embed-stdio" only supports "embed"`;
    }
    if (runner === 'llama-server') {
      if (!LLAMA_SERVER_JOBS.has(job)) {
        return `Job "${job}" entry "${spec.short_name}": runner "llama-server" does not support "${job}"`;
      }
      const isRerankModel = spec.quirks?.rerank === true;
      if (job === 'rerank' && !isRerankModel) {
        return `Job "rerank" entry "${spec.short_name}": llama-server rerank models must set quirks.rerank: true`;
      }
      if (job !== 'rerank' && isRerankModel) {
        return `Job "${job}" entry "${spec.short_name}": rerank-only model cannot serve "${job}"`;
      }
    }
    return admitBaseJob(localDescriptor, spec, job, context);
  },
};

export function createLocalProvider(options: LocalProviderOptions): MC.ModelProvider {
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
