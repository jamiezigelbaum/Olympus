// Unit tests for R21 per-agent secure-slot verification and dual-token routing in OpenClaw.

import { describe, expect, test } from '../../../../testkit.ts';
import {
  extractAgentId,
  isPrivateModelAgent,
  verifyOpenClawAgentSecureSlots,
} from '../../src/surfaces/openclaw/host-facts.ts';
import { createOpenClawPlugin } from '../../src/surfaces/openclaw/plugin.ts';
import type { OpenClawPluginApi, OpenClawToolFactory } from '../../src/surfaces/openclaw/types.ts';
import { DEFAULT_LIMITS, mergeLimitsOverrides } from '@olympus/memory-core';

const SAMPLE_CONFIG = {
  models: {
    providers: {
      'local-infer': { baseUrl: 'http://127.0.0.1:28090/v1', models: [{ id: 'local/model-a' }] },
      'enclave-proxy': { baseUrl: 'http://127.0.0.1:3301/v1', models: [{ id: 'enclave-model-1' }] },
      'remote-api': { baseUrl: 'https://api.remote.invalid/v1', models: [{ id: 'remote-m1' }] },
    },
  },
  agents: {
    entries: {
      'secure-agent': {
        model: { primary: 'local-infer/local/model-a', fallbacks: [] },
        utilityModel: { primary: 'local-infer/local/model-a', fallbacks: [] },
        modelPolicy: {
          allow: ['local-infer/*', 'enclave-proxy/enclave-model-1'],
        },
      },
      'private-agent': {
        model: { primary: 'remote-api/remote-m1', fallbacks: [] },
        modelPolicy: { allow: ['remote-api/*'] },
      },
      unconstrained: {
        model: { primary: 'local-infer/local/model-a', fallbacks: [] },
      },
      mixed: {
        model: { primary: 'local-infer/local/model-a', fallbacks: ['remote-api/remote-m1'] },
        modelPolicy: { allow: ['local-infer/*'] },
      },
    },
  },
};

describe('OpenClaw R21 per-agent secure slot verification', () => {
  test('accepts agents whose slots and allowlist are strictly loopback-backed and rejects others', () => {
    expect(verifyOpenClawAgentSecureSlots(SAMPLE_CONFIG, 'secure-agent')).toBe(true);
    expect(isPrivateModelAgent(SAMPLE_CONFIG, undefined, 'secure-agent')).toBe(false);

    expect(verifyOpenClawAgentSecureSlots(SAMPLE_CONFIG, 'private-agent')).toBe(false);
    expect(isPrivateModelAgent(SAMPLE_CONFIG, undefined, 'private-agent')).toBe(true);

    expect(verifyOpenClawAgentSecureSlots(SAMPLE_CONFIG, 'unconstrained')).toBe(false);
    expect(verifyOpenClawAgentSecureSlots(SAMPLE_CONFIG, 'mixed')).toBe(false);
    expect(verifyOpenClawAgentSecureSlots(SAMPLE_CONFIG, 'unknown')).toBe(false);
    expect(verifyOpenClawAgentSecureSlots(SAMPLE_CONFIG, undefined)).toBe(false);
  });

  test('extractAgentId reads explicit agentId or agent:<id>: sessionKey', () => {
    expect(extractAgentId({ agentId: 'secure-agent', sessionKey: 'agent:private-agent:dm' })).toBe(
      'secure-agent',
    );
    expect(extractAgentId({ sessionKey: 'agent:secure-agent:telegram:dm:123' })).toBe(
      'secure-agent',
    );
    expect(extractAgentId({ sessionKey: 'unknown' })).toBeUndefined();
  });

  test('routes verified secure agents to secureBearerToken and private-model agents to bearerToken', async () => {
    const seenAuth: string[] = [];
    const fetchImpl: typeof fetch = (async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get('authorization') ?? '');
      return new Response(
        JSON.stringify({
          status: 'done',
          hits: [],
          total_matching: 0,
          facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
          pool_capped: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const factories = new Map<string, OpenClawToolFactory>();
    const plugin = createOpenClawPlugin({
      baseUrl: 'http://127.0.0.1:18760',
      bearerToken: 'tok-private',
      secureBearerToken: 'tok-secure',
      fetchImpl,
      initialStatus: {
        engine_version: '2.0.0',
        uptime_ms: 1,
        summary_line: 'ok',
        sources: [],
        needs_you: [],
        in_progress: {
          extracting: 0,
          judging: 0,
          embedding: 0,
          downloading_models: 0,
          estimated_remaining_ms: null,
        },
        spending: [],
        models: [],
        limits: mergeLimitsOverrides(DEFAULT_LIMITS).entries,
      },
    });
    const api: OpenClawPluginApi = {
      config: SAMPLE_CONFIG,
      pluginConfig: {},
      registerTool(toolOrFactory, opts) {
        if (typeof toolOrFactory === 'function' && opts?.name) {
          factories.set(opts.name, toolOrFactory);
        }
      },
    };
    plugin.register(api);

    const searchFactory = factories.get('olympus_search')!;
    const secureTool = searchFactory({
      agentId: 'secure-agent',
      sessionKey: 'agent:secure-agent:dm:1',
      senderIsOwner: true,
    } as never);
    await secureTool.execute('call-1', { query: 'test' });

    const privateTool = searchFactory({
      agentId: 'private-agent',
      sessionKey: 'agent:private-agent:dm:1',
      senderIsOwner: true,
    } as never);
    await privateTool.execute('call-2', { query: 'test' });

    expect(seenAuth).toEqual(['Bearer tok-secure', 'Bearer tok-private']);
  });
});
