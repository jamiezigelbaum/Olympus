// Connector contract conformance suite (Plan section 9, R23, R31, R34, R42, freeze review section B).
// Drives a connector exclusively through a scripted context (zero network calls).

import { describe, expect, test } from '../../../testkit.ts';
import { DEFAULT_LIMITS, type LimitName, type Limits } from '../src/limits.ts';
import type {
  AuthCompleteInput,
  Connector,
  ConnectorContext,
  ConnectorHttpRequest,
  ConnectorHttpResponse,
  ConnectorSpendInput,
  ConnectorSyncResult,
  CustomSessionContext,
  CustomSessionStore,
  NormalizedBatch,
} from '../src/contracts/connector.ts';

export interface ScriptedConnectorOptions {
  readonly accountId?: string;
  readonly partId?: string;
  readonly initialCursor?: Readonly<Record<string, unknown>>;
  readonly knownExternalIds?: ReadonlySet<string>;
  readonly initialSessionData?: Readonly<Record<string, string>>;
  readonly includeSessionStore?: boolean;
  readonly authCompleteInput?: AuthCompleteInput;
  /** Minimum items expected from the happy-path sync fixture (defaults to 1 so no-ops fail). */
  readonly expectedMinItems?: number;
  /** Optional merged Limits override for this scripted run; defaults to frozen DEFAULT_LIMITS. */
  readonly limits?: Limits;
  readonly httpHandler?: (
    req: ConnectorHttpRequest,
    callIndex: number,
  ) => ConnectorHttpResponse | Promise<ConnectorHttpResponse>;
}

export interface ScriptedConnectorContextHandle {
  readonly ctx: ConnectorContext;
  readonly emittedBatches: NormalizedBatch[];
  readonly committedCursors: Readonly<Record<string, unknown>>[];
  readonly spendRecords: ConnectorSpendInput[];
  readonly httpCalls: ConnectorHttpRequest[];
  readonly sessionData?: Map<string, string>;
}

export function createScriptedConnectorContext(
  sourceId: string,
  options: ScriptedConnectorOptions = {},
): ScriptedConnectorContextHandle {
  const emittedBatches: NormalizedBatch[] = [];
  const committedCursors: Readonly<Record<string, unknown>>[] = [];
  const spendRecords: ConnectorSpendInput[] = [];
  const httpCalls: ConnectorHttpRequest[] = [];
  let currentCursor: Readonly<Record<string, unknown>> = options.initialCursor ?? {};
  const knownIds = options.knownExternalIds ?? new Set<string>();
  const ac = new AbortController();

  let sessionData: Map<string, string> | undefined;
  let sessionStore: CustomSessionStore | undefined;
  if (options.includeSessionStore) {
    sessionData = new Map<string, string>(Object.entries(options.initialSessionData ?? {}));
    const storeMap = sessionData;
    sessionStore = {
      async get(key: string): Promise<string | null> {
        return storeMap.get(key) ?? null;
      },
      async set(key: string, value: string): Promise<void> {
        storeMap.set(key, value);
      },
      async delete(key: string): Promise<boolean> {
        return storeMap.delete(key);
      },
      async keys(): Promise<readonly string[]> {
        return [...storeMap.keys()];
      },
    };
  }

  const limits: Limits = options.limits
    ? Object.isFrozen(options.limits)
      ? options.limits
      : Object.freeze({ ...options.limits })
    : Object.freeze({ ...DEFAULT_LIMITS });

  const ctxBase: ConnectorContext = {
    accountId: options.accountId ?? 'acct-scripted',
    sourceId,
    partId: options.partId ?? 'default',
    signal: ac.signal,
    limits,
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
    async isKnownExternalId(externalId: string): Promise<boolean> {
      return knownIds.has(externalId);
    },
    async emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }> {
      emittedBatches.push(batch);
      if (batch.cursor !== undefined) {
        currentCursor = batch.cursor;
        committedCursors.push(batch.cursor);
      }
      return { accepted: batch.items.length };
    },
    async recordSpend(entry: ConnectorSpendInput): Promise<void> {
      spendRecords.push(entry);
    },
    ...(sessionStore ? { sessionStore } : {}),
  };

  return {
    ctx: ctxBase,
    emittedBatches,
    committedCursors,
    spendRecords,
    httpCalls,
    ...(sessionData ? { sessionData } : {}),
  };
}

export type ScriptedConnectorContextBuilder = (
  sourceId: string,
  options?: ScriptedConnectorOptions,
) => ScriptedConnectorContextHandle;

/**
 * Script proving a connector reads `ctx.limits` and changes behaviour when a limit row
 * (for example `CONNECTOR_OVERLAP_STOP_ITEMS`) is changed from `DEFAULT_LIMITS` (L0 Amendment 8).
 */
export interface ConnectorLimitsScript {
  readonly limitName: LimitName;
  readonly overrideValue: number;
  readonly makeScript: () => Omit<ScriptedConnectorOptions, 'limits'>;
  readonly assertBehaviour?: (
    overridden: {
      readonly handle: ScriptedConnectorContextHandle;
      readonly result: ConnectorSyncResult;
    },
    baseline: {
      readonly handle: ScriptedConnectorContextHandle;
      readonly result: ConnectorSyncResult;
    },
  ) => void;
}

export interface ConnectorTestHarness {
  readonly connector: Connector;
  readonly script?: ScriptedConnectorOptions;
  /** Optional second script exercising a deleted/tombstone item (`status: 'deleted'`). */
  readonly tombstoneScript?: ScriptedConnectorOptions;
  /** Script proving connector behaviour follows a changed row in `ctx.limits` (L0 Amendment 8). */
  readonly limitsScript?: ConnectorLimitsScript;
}

export type ConnectorFactory = () => ConnectorTestHarness | Promise<ConnectorTestHarness>;

export async function verifyConnectorFollowsChangedLimit(
  harness: ConnectorTestHarness,
  buildContext: ScriptedConnectorContextBuilder = createScriptedConnectorContext,
): Promise<void> {
  const { connector, script, limitsScript } = harness;
  const isCustom = connector.descriptor.auth.kind === 'custom_session';
  const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';

  const limitName: LimitName = limitsScript?.limitName ?? 'CONNECTOR_OVERLAP_STOP_ITEMS';
  const defaultValue = DEFAULT_LIMITS[limitName];
  const overrideValue =
    limitsScript?.overrideValue ?? (defaultValue > 1 ? 1 : defaultValue + 1);
  expect(overrideValue).not.toBe(defaultValue);

  const changedLimits: Limits = Object.freeze({
    ...DEFAULT_LIMITS,
    [limitName]: overrideValue,
  });

  const baseChangedOpts = limitsScript ? limitsScript.makeScript() : (script ?? {});
  const changedHandle = buildContext(connector.descriptor.sourceId, {
    ...baseChangedOpts,
    partId: baseChangedOpts.partId ?? partId,
    includeSessionStore: isCustom,
    limits: changedLimits,
  });

  // Context must expose the frozen changed limits object (fails against a context handing over defaults).
  expect(Object.isFrozen(changedHandle.ctx.limits)).toBe(true);
  expect(changedHandle.ctx.limits[limitName]).toBe(overrideValue);
  expect(changedHandle.ctx.limits[limitName]).not.toBe(defaultValue);

  const readLimitKeys = new Set<string>();
  const observedLimits = new Proxy(changedHandle.ctx.limits, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        readLimitKeys.add(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const observedCtx: ConnectorContext = {
    ...changedHandle.ctx,
    limits: observedLimits,
  };

  const changedRes = await connector.sync(observedCtx);
  expect(['ok', 'auth_expired', 'rate_limited', 'transient', 'item_bad']).toContain(
    changedRes.outcome,
  );

  if (!limitsScript) {
    throw new Error(
      'ConnectorTestHarness.limitsScript is required to prove connector behaviour follows changed ctx.limits (L0 Amendment 8)',
    );
  }

  expect(readLimitKeys.has(limitName)).toBe(true);

  const baseDefaultOpts = limitsScript.makeScript();
  const defaultHandle = buildContext(connector.descriptor.sourceId, {
    ...baseDefaultOpts,
    partId: baseDefaultOpts.partId ?? partId,
    includeSessionStore: isCustom,
    limits: Object.freeze({ ...DEFAULT_LIMITS }),
  });
  expect(defaultHandle.ctx.limits[limitName]).toBe(defaultValue);

  const defaultRes = await connector.sync(defaultHandle.ctx);

  if (limitsScript.assertBehaviour) {
    limitsScript.assertBehaviour(
      { handle: changedHandle, result: changedRes },
      { handle: defaultHandle, result: defaultRes },
    );
  } else {
    const behaviourChanged =
      changedRes.items_emitted !== defaultRes.items_emitted ||
      changedRes.outcome !== defaultRes.outcome ||
      changedHandle.httpCalls.length !== defaultHandle.httpCalls.length ||
      changedHandle.emittedBatches.length !== defaultHandle.emittedBatches.length ||
      changedHandle.spendRecords.length !== defaultHandle.spendRecords.length ||
      JSON.stringify(changedHandle.committedCursors) !==
        JSON.stringify(defaultHandle.committedCursors);
    expect(behaviourChanged).toBe(true);
  }
}

export function runConnectorConformance(
  makeConnector: ConnectorFactory,
  label = 'Connector',
): void {
  describe(`${label} conformance`, () => {
    test('B.1/B.6: exports valid declarative SourceDescriptor with named limits and no session on declarative auth', async () => {
      const { connector } = await makeConnector();
      const d = connector.descriptor;
      expect(d.sourceId.length).toBeGreaterThan(0);
      expect(d.displayName.length).toBeGreaterThan(0);
      expect(d.logoSvg.length).toBeGreaterThan(0);
      expect(d.parts.length).toBeGreaterThan(0);

      if (d.auth.kind === 'custom_session') {
        expect(connector.session).toBeDefined();
      } else {
        expect(connector.session).toBeUndefined();
      }
      if (d.auth.kind === 'api_key') {
        expect(['header', 'query']).toContain(d.auth.placement.in);
        expect(d.auth.placement.name.length).toBeGreaterThan(0);
      }

      const knownLimits = new Set<string>(Object.keys(DEFAULT_LIMITS));
      for (const part of d.parts) {
        expect(part.partId.length).toBeGreaterThan(0);
        if (part.freshness.mode === 'interval') {
          expect(knownLimits.has(part.freshness.intervalLimit)).toBe(true);
        } else if (part.freshness.mode === 'on_ask' && part.freshness.scheduledIntervalLimit) {
          expect(knownLimits.has(part.freshness.scheduledIntervalLimit)).toBe(true);
        }
      }
    });

    test('B.3/B.4/B.5: scripted context exposes no credential or saveCursor; custom_session or identify runs cleanly', async () => {
      const { connector, script } = await makeConnector();
      const isCustom = connector.descriptor.auth.kind === 'custom_session';
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        includeSessionStore: isCustom,
      });

      expect('getCredential' in handle.ctx).toBe(false);
      expect('saveCredential' in handle.ctx).toBe(false);
      expect('saveCursor' in handle.ctx).toBe(false);
      if (!isCustom) {
        expect('sessionStore' in handle.ctx).toBe(false);
      }

      if (isCustom) {
        expect(connector.session).toBeDefined();
        const sessionCtx = handle.ctx as CustomSessionContext;
        const begin = await connector.session!.begin(sessionCtx);
        expect(['qr', 'code', 'instructions']).toContain(begin.kind);
        const completed = await connector.session!.complete(
          sessionCtx,
          script?.authCompleteInput ?? {},
        );
        expect(['ok', 'auth_expired', 'needs_owner']).toContain(completed.status);
        const validated = await connector.session!.validate(sessionCtx);
        expect(['ok', 'auth_expired', 'needs_owner']).toContain(validated.status);
        await connector.session!.revoke(sessionCtx);
      } else if (connector.identify) {
        const identity = await connector.identify(handle.ctx);
        expect(identity.external_account_id.length).toBeGreaterThan(0);
        expect(identity.display_name.length).toBeGreaterThan(0);
      }
    });

    test('sync emits fixture items, advances cursor only through emit(), and reports exact emitted count', async () => {
      const { connector, script } = await makeConnector();
      const isCustom = connector.descriptor.auth.kind === 'custom_session';
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        includeSessionStore: isCustom,
      });

      const result = await connector.sync(handle.ctx);
      expect(result.outcome).toBe('ok');
      const totalEmitted = handle.emittedBatches.reduce((sum, b) => sum + b.items.length, 0);
      expect(result.items_emitted).toBe(totalEmitted);
      expect(totalEmitted).toBeGreaterThanOrEqual(script?.expectedMinItems ?? 1);

      // If the connector emitted a cursor, verify getCursor() reflects the last emitted batch cursor.
      if (handle.committedCursors.length > 0) {
        const resumedCursor = await handle.ctx.getCursor();
        expect(resumedCursor).toEqual(handle.committedCursors[handle.committedCursors.length - 1]);
      }
    });

    test('R42: emitted messaging/email items include sender identities and is_from_me', async () => {
      const { connector, script } = await makeConnector();
      const isCustom = connector.descriptor.auth.kind === 'custom_session';
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        includeSessionStore: isCustom,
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

    test('propagates auth_expired and rate_limited outcomes (does not silently report ok)', async () => {
      const { connector, script, tombstoneScript } = await makeConnector();
      const isCustom = connector.descriptor.auth.kind === 'custom_session';
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';

      const expiredHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        includeSessionStore: isCustom,
        httpHandler: () => ({ outcome: 'auth_expired', status: 401, message: 'token expired' }),
      });
      const expiredRes = await connector.sync(expiredHandle.ctx);
      if (expiredHandle.httpCalls.length > 0) {
        expect(expiredRes.outcome).toBe('auth_expired');
      } else {
        expect(['ok', 'auth_expired', 'rate_limited', 'transient', 'item_bad']).toContain(
          expiredRes.outcome,
        );
      }

      const rateHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        includeSessionStore: isCustom,
        httpHandler: () => ({
          outcome: 'rate_limited',
          status: 429,
          retryAfterMs: DEFAULT_LIMITS.WORK_RETRY_BASE_MS,
          message: 'slow down',
        }),
      });
      const rateRes = await connector.sync(rateHandle.ctx);
      if (rateHandle.httpCalls.length > 0) {
        expect(rateRes.outcome).toBe('rate_limited');
      } else {
        expect(['ok', 'auth_expired', 'rate_limited', 'transient', 'item_bad']).toContain(
          rateRes.outcome,
        );
      }

      if (tombstoneScript) {
        const tombHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
          ...tombstoneScript,
          partId: tombstoneScript.partId ?? partId,
          includeSessionStore: isCustom,
        });
        const tombRes = await connector.sync(tombHandle.ctx);
        expect(tombRes.outcome).toBe('ok');
        const hasDeleted = tombHandle.emittedBatches.some((b) =>
          b.items.some((i) => i.status === 'deleted'),
        );
        expect(hasDeleted).toBe(true);
      }
    });

    test('A8: context built with a changed limit row shows it to the connector and behaviour follows it', async () => {
      const harness = await makeConnector();
      await verifyConnectorFollowsChangedLimit(harness);
    });
  });
}
