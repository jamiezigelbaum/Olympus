// Connector contract conformance suite (Plan section 9, R23, R31, R34, R42).
// Drives a connector exclusively through a scripted context (zero network calls).

import { describe, expect, test } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import type {
  AuthCompleteInput,
  Connector,
  ConnectorContext,
  ConnectorHttpRequest,
  ConnectorHttpResponse,
  ConnectorSpendInput,
  NormalizedBatch,
} from '../src/contracts/connector.ts';

export interface ScriptedConnectorOptions {
  readonly accountId?: string;
  readonly partId?: string;
  readonly initialCursor?: Readonly<Record<string, unknown>>;
  readonly knownExternalIds?: ReadonlySet<string>;
  readonly initialCredentials?: Readonly<Record<string, string>>;
  readonly authCompleteInput?: AuthCompleteInput;
  readonly httpHandler?: (
    req: ConnectorHttpRequest,
    callIndex: number,
  ) => ConnectorHttpResponse | Promise<ConnectorHttpResponse>;
}

export interface ScriptedConnectorContextHandle {
  readonly ctx: ConnectorContext;
  readonly emittedBatches: NormalizedBatch[];
  readonly savedCursors: Readonly<Record<string, unknown>>[];
  readonly spendRecords: ConnectorSpendInput[];
  readonly httpCalls: ConnectorHttpRequest[];
  readonly credentials: Map<string, string>;
}

export function createScriptedConnectorContext(
  sourceId: string,
  options: ScriptedConnectorOptions = {},
): ScriptedConnectorContextHandle {
  const emittedBatches: NormalizedBatch[] = [];
  const savedCursors: Readonly<Record<string, unknown>>[] = [];
  const spendRecords: ConnectorSpendInput[] = [];
  const httpCalls: ConnectorHttpRequest[] = [];
  const credentials = new Map<string, string>(Object.entries(options.initialCredentials ?? {}));
  let currentCursor: Readonly<Record<string, unknown>> = options.initialCursor ?? {};
  const knownIds = options.knownExternalIds ?? new Set<string>();
  const ac = new AbortController();

  const ctx: ConnectorContext = {
    accountId: options.accountId ?? 'acct-scripted',
    sourceId,
    partId: options.partId ?? 'default',
    signal: ac.signal,
    nowMs: () => Date.UTC(2026, 0, 10),
    async http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse> {
      const index = httpCalls.length;
      httpCalls.push(req);
      if (options.httpHandler) {
        return await options.httpHandler(req, index);
      }
      return {
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: '{}',
      };
    },
    async getCursor(): Promise<Readonly<Record<string, unknown>>> {
      return currentCursor;
    },
    async saveCursor(cursor: Readonly<Record<string, unknown>>): Promise<void> {
      currentCursor = cursor;
      savedCursors.push(cursor);
    },
    async isKnownExternalId(externalId: string): Promise<boolean> {
      return knownIds.has(externalId);
    },
    async emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }> {
      emittedBatches.push(batch);
      return { accepted: batch.items.length };
    },
    async recordSpend(entry: ConnectorSpendInput): Promise<void> {
      spendRecords.push(entry);
    },
    async getCredential(key: string): Promise<string | null> {
      return credentials.get(key) ?? null;
    },
    async saveCredential(key: string, value: string): Promise<void> {
      credentials.set(key, value);
    },
  };

  return {
    ctx,
    emittedBatches,
    savedCursors,
    spendRecords,
    httpCalls,
    credentials,
  };
}

export interface ConnectorTestHarness {
  readonly connector: Connector;
  readonly script?: ScriptedConnectorOptions;
}

export type ConnectorFactory = () => ConnectorTestHarness | Promise<ConnectorTestHarness>;

export function runConnectorConformance(
  makeConnector: ConnectorFactory,
  label = 'Connector',
): void {
  describe(`${label} conformance`, () => {
    test('exports valid declarative SourceDescriptor (R34)', async () => {
      const { connector } = await makeConnector();
      const d = connector.descriptor;
      expect(d.sourceId.length).toBeGreaterThan(0);
      expect(d.displayName.length).toBeGreaterThan(0);
      expect(d.logoSvg.length).toBeGreaterThan(0);
      expect(d.parts.length).toBeGreaterThan(0);
      for (const part of d.parts) {
        expect(part.partId.length).toBeGreaterThan(0);
      }
    });

    test('sign-in lifecycle executes against scripted context (R23)', async () => {
      const { connector, script } = await makeConnector();
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, script);

      const begin = await connector.beginAuth(handle.ctx);
      expect(['redirect', 'qr', 'code', 'instructions', 'none']).toContain(begin.kind);

      const completed = await connector.completeAuth(handle.ctx, script?.authCompleteInput ?? {});
      expect(['ok', 'auth_expired', 'needs_owner']).toContain(completed.status);

      const validated = await connector.validateAuth(handle.ctx);
      expect(['ok', 'auth_expired', 'needs_owner']).toContain(validated.status);

      const refreshed = await connector.refreshAuth(handle.ctx);
      expect(['ok', 'auth_expired', 'needs_owner']).toContain(refreshed.status);

      await connector.revokeAuth(handle.ctx);
    });

    test('sync emits normalized batches through scripted context without network', async () => {
      const { connector, script } = await makeConnector();
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
      });

      const result = await connector.sync(handle.ctx);
      expect(['ok', 'auth_expired', 'rate_limited', 'transient', 'item_bad']).toContain(
        result.outcome,
      );
      expect(result.items_emitted).toBeGreaterThanOrEqual(0);
    });

    test('R42: emitted messaging/email items include sender identities and is_from_me', async () => {
      const { connector, script } = await makeConnector();
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
      });

      await connector.sync(handle.ctx);
      if (connector.descriptor.capabilities.senders) {
        for (const batch of handle.emittedBatches) {
          for (const item of batch.items) {
            if (item.media_kind === 'email' || item.conversation_external_id) {
              expect(item.sender).toBeDefined();
              expect(typeof item.sender?.is_from_me).toBe('boolean');
              expect((item.sender?.identities.length ?? 0) > 0).toBe(true);
            }
          }
        }
      }
    });

    test('handles auth_expired and rate_limited outcomes cleanly', async () => {
      const { connector, script } = await makeConnector();
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';

      const expiredHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'token expired' }),
      });
      const expiredRes = await connector.sync(expiredHandle.ctx);
      expect(['ok', 'auth_expired', 'rate_limited', 'transient', 'item_bad']).toContain(
        expiredRes.outcome,
      );

      const rateHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        httpHandler: () => ({
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: DEFAULT_LIMITS.WORK_RETRY_BASE_MS,
          message: 'slow down',
        }),
      });
      const rateRes = await connector.sync(rateHandle.ctx);
      expect(['ok', 'auth_expired', 'rate_limited', 'transient', 'item_bad']).toContain(
        rateRes.outcome,
      );
    });
  });
}
