// L0 connector conformance runs on synthetic connectors (A8, A17, A21) (split from
// contracts-and-limits.test.ts, no behaviour change). Runs under both `bun test` and `node --test`.

import { describe, expect, test } from '../../../testkit.ts';
import { type Connector, type SourceAuthSpec, type SourceDescriptor } from '../src/index.ts';
import { verifyConnectorSync } from '../conformance/connector.ts';
import {
  createScriptedConnectorContext,
  runConnectorConformance,
  type ConnectorTestHarness,
} from '../conformance/index.ts';

function makeSyntheticConformanceHarness(opts?: {
  readonly omitHttp?: boolean;
  readonly auth?: SourceAuthSpec;
}): ConnectorTestHarness {
  const descriptor: SourceDescriptor = {
    sourceId: 'synthetic-conformance',
    displayName: 'Synthetic Conformance',
    logoSvg: '<svg/>',
    auth: opts?.auth ?? { kind: 'none' },
    ...(opts?.omitHttp ? {} : { http: { signed: [], open: ['https://synthetic.test'] } }),
    capabilities: {
      folders: false,
      conversations: false,
      labels: false,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: ['source'],
    parts: [
      {
        partId: 'default',
        displayName: 'Default',
        recordKind: 'bookmark',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  };

  const twoPageHttp = (_req: unknown, callIndex: number) => ({
    outcome: 'ok' as const,
    status: 200,
    headers: {},
    bodyText: JSON.stringify(
      callIndex === 0
        ? {
            items: [
              { id: 'c-new-1', title: 'First' },
              { id: 'c-known-1', title: 'Already Known' },
            ],
            next: 'https://synthetic.test/p2',
          }
        : {
            items: [{ id: 'c-older-2', title: 'Second' }],
            next: null,
          },
    ),
  });

  const connector: Connector = {
    descriptor,
    async sync(ctx) {
      let contiguousKnown = 0;
      let totalEmitted = 0;
      let nextUrl: string | null = 'https://synthetic.test/p1';
      while (nextUrl) {
        const res = await ctx.http({ method: 'GET', url: nextUrl });
        if (res.outcome !== 'ok') {
          return { outcome: res.outcome, items_emitted: totalEmitted };
        }
        const page = JSON.parse(res.bodyText) as {
          readonly items: readonly { readonly id: string; readonly title: string }[];
          readonly next?: string | null;
        };
        const batchItems = [];
        let stopped = false;
        for (const row of page.items) {
          if (await ctx.isKnownExternalId(row.id)) {
            contiguousKnown += 1;
            if (contiguousKnown >= ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS) {
              stopped = true;
              break;
            }
          } else {
            contiguousKnown = 0;
          }
          batchItems.push({
            part: 'default',
            external_id: row.id,
            media_kind: 'bookmark' as const,
            title: row.title,
            body_text: row.title,
            saved_at: ctx.nowMs(),
          });
        }
        if (batchItems.length > 0) {
          const emitted = await ctx.emit({
            items: batchItems,
            cursor: { page: nextUrl },
            done: stopped || !page.next,
          });
          totalEmitted += emitted.accepted;
        }
        nextUrl = stopped ? null : (page.next ?? null);
      }
      return { outcome: 'ok', items_emitted: totalEmitted };
    },
  };

  return {
    connector,
    script: { httpHandler: twoPageHttp },
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => ({
        knownExternalIds: new Set(['c-known-1']),
        httpHandler: twoPageHttp,
      }),
    },
  };
}

runConnectorConformance(() => makeSyntheticConformanceHarness(), 'SyntheticConnector (L0 A8)');

describe('Amendment 21: conformance sync catches connector whose http is omitted', () => {
  test('suite synthetic connector with http taken away fails the sync conformance case', async () => {
    await verifyConnectorSync(makeSyntheticConformanceHarness());
    await expect(
      verifyConnectorSync(makeSyntheticConformanceHarness({ omitHttp: true })),
    ).rejects.toThrow();

    // A signed source that forgets `http` also compiles cleanly and fails its conformance sync.
    const signedNoHttp = makeSyntheticConformanceHarness({
      omitHttp: true,
      auth: {
        kind: 'oauth2',
        authUrl: 'https://auth.synthetic.test/authorize',
        tokenUrl: 'https://auth.synthetic.test/token',
        scopes: ['read'],
        pkce: true,
        clientAuth: 'none',
      },
    });
    expect(signedNoHttp.connector.descriptor.http).toBeUndefined();
    await expect(verifyConnectorSync(signedNoHttp)).rejects.toThrow();

    let handlerCalls = 0;
    const handle = createScriptedConnectorContext(signedNoHttp.connector.descriptor.sourceId, {
      auth: signedNoHttp.connector.descriptor.auth,
      httpHandler: () => {
        handlerCalls += 1;
        return { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
      },
    });
    const result = await signedNoHttp.connector.sync(handle.ctx);
    expect(result.outcome).toBe('item_bad');
    expect(result.items_emitted).toBe(0);
    expect(handlerCalls).toBe(0);
    expect(handle.httpCalls).toHaveLength(0);
  });
});

runConnectorConformance(() => {
  const descriptor: SourceDescriptor = {
    sourceId: 'synthetic-local-conformance',
    displayName: 'Synthetic Local Conformance',
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: {
      folders: false,
      conversations: true,
      labels: false,
      senders: true,
      media: true,
      children: false,
    },
    ruleGroupings: ['source', 'conversation'],
    parts: [
      {
        partId: 'messages',
        displayName: 'Messages',
        recordKind: 'text',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_FREQUENT_MS' },
        costModel: { kind: 'free' },
      },
    ],
    local: { helper: 'synthetic-helper', handover: 'spool' },
  };

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const makeLocalScript = () => {
    const files = new Map<string, Uint8Array>([
      [
        'spool/0001.jsonl',
        encoder.encode(
          JSON.stringify({
            id: 'msg-1',
            body: 'Hello from handover 1',
            media: 'spool/media/m1.jpg',
          }),
        ),
      ],
      [
        'spool/0002.jsonl',
        encoder.encode(
          JSON.stringify({
            id: 'msg-2',
            body: 'Hello from handover 2',
          }),
        ),
      ],
    ]);
    return {
      partId: 'messages',
      localHandler: {
        list: (rel: string) => {
          if (rel !== 'spool') return { outcome: 'item_bad' as const, message: 'unexpected dir' };
          return {
            outcome: 'ok' as const,
            entries: [
              { name: '0001.jsonl', kind: 'file' as const, size_bytes: 10, modified_ms: 1000 },
              { name: '0002.jsonl', kind: 'file' as const, size_bytes: 10, modified_ms: 2000 },
            ],
          };
        },
        read: (rel: string) => {
          const bytes = files.get(rel);
          if (!bytes) return { outcome: 'item_bad' as const, message: 'not found' };
          return { outcome: 'ok' as const, bytes, modified_ms: 1000 };
        },
        remove: (rel: string) => {
          const existed = files.delete(rel);
          return { outcome: 'ok' as const, removed: existed };
        },
        run: () => ({ outcome: 'ok' as const, exit_code: 0, output: 'ok' }),
      },
    };
  };

  const connector: Connector = {
    descriptor,
    async sync(ctx) {
      if (!ctx.local) return { outcome: 'item_bad', items_emitted: 0 };
      const listed = await ctx.local.list('spool');
      if (listed.outcome !== 'ok') return { outcome: listed.outcome, items_emitted: 0 };
      let emittedTotal = 0;
      let contiguousKnown = 0;
      for (const entry of listed.entries) {
        if (entry.kind !== 'file') continue;
        const rel = `spool/${entry.name}`;
        const readRes = await ctx.local.read(rel);
        if (readRes.outcome !== 'ok') {
          return { outcome: readRes.outcome, items_emitted: emittedTotal };
        }
        const rec = JSON.parse(decoder.decode(readRes.bytes)) as {
          readonly id: string;
          readonly body: string;
          readonly media?: string;
        };
        if (await ctx.isKnownExternalId(rec.id)) {
          contiguousKnown += 1;
          if (contiguousKnown >= ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS) {
            await ctx.local.remove(rel);
            break;
          }
        } else {
          contiguousKnown = 0;
        }
        const emitted = await ctx.emit({
          conversations: [{ external_id: 'chat-1', kind: 'dm', title: 'Chat 1' }],
          items: [
            {
              part: 'messages',
              external_id: rec.id,
              conversation_external_id: 'chat-1',
              media_kind: 'text',
              sender: {
                identities: [{ kind: 'phone', value_norm: '+15550001', name_source: 'raw' }],
                is_from_me: false,
              },
              body_text: rec.body,
              saved_at: ctx.nowMs(),
              ...(rec.media
                ? { attachment_ref: { local_path: rec.media, mime_type: 'image/jpeg' } }
                : {}),
            },
          ],
          cursor: { last: entry.name },
          done: false,
        });
        emittedTotal += emitted.accepted;
        if (rec.media) {
          await ctx.local.remove(rec.media);
        }
        await ctx.local.remove(rel);
      }
      return { outcome: 'ok', items_emitted: emittedTotal, items_skipped: 0 };
    },
  };

  return {
    connector,
    script: makeLocalScript(),
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => ({
        ...makeLocalScript(),
        knownExternalIds: new Set(['msg-1']),
      }),
      assertBehaviour: (overridden, baseline) => {
        expect(overridden.result.items_emitted).toBe(0);
        expect(baseline.result.items_emitted).toBe(2);
      },
    },
  };
}, 'SyntheticLocalConnector (L0 A17)');
