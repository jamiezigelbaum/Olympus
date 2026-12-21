import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { EngineUnavailableError, type EngineSurfaceClient } from '../src/surfaces/mcp/client.ts';
import { createMcpServer } from '../src/surfaces/mcp/server.ts';
import { describe, expect, test } from '../../../testkit.ts';

function stubClient(limitsImpl: EngineSurfaceClient['limits']): EngineSurfaceClient {
  const unimpl = async (): Promise<never> => {
    throw new Error('not implemented in stub');
  };
  return {
    surfaceKind: 'mcp',
    baseUrl: 'http://127.0.0.1:18760',
    health: async () => ({ reachable: false, message: 'down' }),
    limits: limitsImpl,
    list: unimpl,
    read: unimpl,
    search: unimpl,
    answer: unimpl,
    manage: unimpl,
    manageTyped: unimpl,
    decideApproval: unimpl,
  };
}

describe('MCP listTools resilience', () => {
  test('falls back to local limits when /v1/limits stalls past limitsTimeoutMs, then upgrades once live', async () => {
    let liveReady = false;
    let liveCalls = 0;
    const client = stubClient(async () => {
      liveCalls += 1;
      if (!liveReady) {
        return new Promise<never>(() => {});
      }
      return {
        engine_version: '2.0.1',
        limits: Object.entries(DEFAULT_LIMITS).map(([name, value]) => ({
          name: name as keyof typeof DEFAULT_LIMITS,
          value,
          defaultValue: value,
          overridden: false,
          requiresOwnerTapToRaise: false,
        })),
        registered_sources: ['demo-mail', 'demo-chat'],
      };
    });

    const server = createMcpServer({
      client,
      fallbackLimits: async () => DEFAULT_LIMITS,
      limitsTimeoutMs: 50,
    });

    const t0 = Date.now();
    const fallbackTools = await server.listTools();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(fallbackTools.map((t) => t.name)).toEqual([
      'olympus_list',
      'olympus_read',
      'olympus_search',
      'olympus_answer',
      'olympus_manage',
    ]);
    expect(liveCalls).toBe(1);

    // Once the engine responds, listTools upgrades to live limits + registered_sources and caches them.
    liveReady = true;
    const liveTools = await server.listTools();
    expect(liveTools.length).toBe(5);
    expect(liveCalls).toBe(2);
    const listProps = (liveTools.find((t) => t.name === 'olympus_list')?.inputSchema.properties ??
      {}) as Record<string, { description?: string }>;
    expect(listProps.source?.description).toBe('Source ID(s): "demo-mail", "demo-chat".');
    const manageProps = (liveTools.find((t) => t.name === 'olympus_manage')?.inputSchema
      .properties ?? {}) as Record<string, { description?: string }>;
    expect(manageProps.source?.description).toBe('Source ID: "demo-mail", "demo-chat".');

    await server.listTools();
    expect(liveCalls).toBe(2);
  });

  test('preserves EngineUnavailableError when no fallbackLimits loader is configured', async () => {
    const client = stubClient(async () => {
      throw new EngineUnavailableError();
    });
    const server = createMcpServer({ client });
    let caught: unknown = null;
    try {
      await server.listTools();
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof EngineUnavailableError).toBe(true);
  });
});
