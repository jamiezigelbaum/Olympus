// Connector contract conformance suite (Plan section 9, R23, R31, R34, R42, freeze review section B).
// Drives a connector exclusively through a scripted context (zero network calls).

import { describe, expect, test } from '../../../testkit.ts';
import { checkLocalRelPath, localRelInside } from '../src/connectors/local-path.ts';
import { DEFAULT_LIMITS, type LimitName, type Limits } from '../src/limits.ts';
import { prepareScriptedHttpRequest, registerConnectorHttpConformance } from './connector-http.ts';
import { registerConnectorLocalAndAliasConformance } from './connector-local.ts';
import {
  checkConnectorUrl,
  type AuthCompleteInput,
  type Connector,
  type ConnectorContext,
  type ConnectorHelperRunResult,
  type ConnectorBilled,
  type ConnectorHttpRequest,
  type ConnectorRequestSpend,
  type ConnectorHttpResponse,
  type ConnectorLocal,
  type ConnectorLocalListResult,
  type ConnectorLocalReadResult,
  type ConnectorLocalRemoveResult,
  type ConnectorSyncResult,
  isCustomSessionContext,
  type CustomSessionStore,
  type NormalizedBatch,
  type SourceAuthSpec,
  type SourceHttpSpec,
  type SourceLocalSpec,
} from '../src/contracts/connector.ts';

export interface ScriptedConnectorLocalHandler {
  readonly list?: (rel: string) => ConnectorLocalListResult | Promise<ConnectorLocalListResult>;
  readonly read?: (rel: string) => ConnectorLocalReadResult | Promise<ConnectorLocalReadResult>;
  readonly remove?: (
    rel: string,
  ) => ConnectorLocalRemoveResult | Promise<ConnectorLocalRemoveResult>;
  readonly run?: (action: string) => ConnectorHelperRunResult | Promise<ConnectorHelperRunResult>;
}

export type ScriptedConnectorLocalCall =
  | { readonly kind: 'list'; readonly arg: string }
  | { readonly kind: 'read'; readonly arg: string }
  | { readonly kind: 'remove'; readonly arg: string }
  | { readonly kind: 'run'; readonly arg: string };

const LOCAL_CALL_EMIT_COUNTS = new WeakMap<ScriptedConnectorContextHandle, number[]>();

/**
 * Validates a NormalizedBatch before acceptance (L0 Amendment 18).
 * Returns `null` when valid, or the refusal reason when invalid.
 */
export function validateNormalizedBatch(
  batch: NormalizedBatch,
  limits: Limits = DEFAULT_LIMITS,
): string | null {
  const membersError = validateFolderMembers(batch, limits);
  if (membersError !== null) return membersError;
  if (batch.conversations !== undefined) {
    for (const conv of batch.conversations) {
      if (conv.alias_external_ids === undefined) continue;
      if (!Array.isArray(conv.alias_external_ids)) {
        return `conversation "${conv.external_id}" alias_external_ids must be a list of strings`;
      }
      const seen = new Set<string>();
      for (const alias of conv.alias_external_ids) {
        if (typeof alias !== 'string' || alias.trim().length === 0) {
          return `conversation "${conv.external_id}" alias_external_ids must not contain empty or non-string entries`;
        }
        if (alias === conv.external_id) {
          return `conversation "${conv.external_id}" alias_external_ids must not contain the conversation's own external_id`;
        }
        if (seen.has(alias)) {
          return `conversation "${conv.external_id}" alias_external_ids must not contain duplicates ("${alias}")`;
        }
        seen.add(alias);
      }
    }
  }
  return null;
}

/** Amendment 38: each membership page names its folder, part and listing, within the batch bound. */
function validateFolderMembers(batch: NormalizedBatch, limits: Limits): string | null {
  if (batch.folder_members === undefined) return null;
  if (!Array.isArray(batch.folder_members)) return 'folder_members must be a list';
  for (const m of batch.folder_members) {
    const label = `folder_members for "${String(m?.folder_external_id)}"`;
    if (typeof m?.folder_external_id !== 'string' || m.folder_external_id.length === 0) {
      return 'folder_members entry needs a folder_external_id';
    }
    if (typeof m.part !== 'string' || m.part.length === 0) return `${label} needs a part`;
    if (typeof m.listing !== 'string' || m.listing.length === 0) return `${label} needs a listing`;
    if (typeof m.last !== 'boolean') return `${label} needs last as true or false`;
    if (!Array.isArray(m.item_external_ids)) return `${label} item_external_ids must be a list`;
    if (m.item_external_ids.length > limits.PUSH_BATCH_MAX_ITEMS) {
      return `${label} names more than PUSH_BATCH_MAX_ITEMS items`;
    }
    for (const id of m.item_external_ids) {
      if (typeof id !== 'string' || id.length === 0) return `${label} has an empty item id`;
    }
  }
  return null;
}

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
  /** Declared origins for `ctx.http` (L0 Amendment 21); when omitted, every `ctx.http` call is `item_bad`. */
  readonly http?: SourceHttpSpec;
  /** Source auth spec used by `ctx.http` to attach sign-in on `signed` origins and refuse collisions. */
  readonly auth?: SourceAuthSpec;
  /** Optional synthetic credential value attached on `signed` origins when `auth` is `oauth2` or `api_key`. */
  readonly scriptedCredential?: string;
  /** When set (descriptor declares `local`), `ctx.local` is provided; otherwise undefined. */
  readonly local?: SourceLocalSpec;
  readonly localHandler?: ScriptedConnectorLocalHandler;
}

export interface ScriptedConnectorContextHandle {
  readonly ctx: ConnectorContext;
  readonly emittedBatches: NormalizedBatch[];
  readonly committedCursors: Readonly<Record<string, unknown>>[];
  /** What the scripted `http` booked by Amendment 34's rule (ok answers with `spend`). */
  readonly spendRecords: ConnectorBilled[];
  readonly httpCalls: ConnectorHttpRequest[];
  readonly localCalls: ScriptedConnectorLocalCall[];
  readonly sessionData?: Map<string, string>;
}

/** Amendment 34's booking for an `ok` answer: what `billed` says, or the maximum when it fails. */
function scriptedBilled(
  spend: ConnectorRequestSpend,
  res: Extract<ConnectorHttpResponse, { readonly outcome: 'ok' }>,
): ConnectorBilled {
  const max: ConnectorBilled = { units: 0, cost_microusd: spend.max_cost_microusd };
  if (!spend.billed) return max;
  try {
    const b = spend.billed(res);
    const whole = (n: unknown): boolean => Number.isInteger(n) && (n as number) >= 0;
    return whole(b.units) && whole(b.cost_microusd) ? b : max;
  } catch {
    return max;
  }
}

export function createScriptedConnectorContext(
  sourceId: string,
  options: ScriptedConnectorOptions = {},
): ScriptedConnectorContextHandle {
  const emittedBatches: NormalizedBatch[] = [];
  const committedCursors: Readonly<Record<string, unknown>>[] = [];
  const spendRecords: ConnectorBilled[] = [];
  const httpCalls: ConnectorHttpRequest[] = [];
  const localCalls: ScriptedConnectorLocalCall[] = [];
  const localCallEmitCounts: number[] = [];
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

  let local: ConnectorLocal | undefined;
  if (options.local) {
    const handover = options.local.handover;
    const handler = options.localHandler;
    const recordLocal = (call: ScriptedConnectorLocalCall): void => {
      localCalls.push(call);
      localCallEmitCounts.push(emittedBatches.length);
    };
    local = {
      async list(rel: string): Promise<ConnectorLocalListResult> {
        recordLocal({ kind: 'list', arg: rel });
        const reason = checkLocalRelPath(rel, false);
        if (reason !== null) {
          return { outcome: 'item_bad', message: reason };
        }
        if (rel !== handover) {
          return {
            outcome: 'item_bad',
            message: `local list answers for handover "${handover}" only (Amendment 35)`,
          };
        }
        if (!handler?.list) {
          return { outcome: 'item_bad', message: 'no local list handler configured' };
        }
        return await handler.list(rel);
      },
      async read(rel: string): Promise<ConnectorLocalReadResult> {
        recordLocal({ kind: 'read', arg: rel });
        const reason = checkLocalRelPath(rel, false);
        if (reason !== null) {
          return { outcome: 'item_bad', message: reason };
        }
        if (!handler?.read) {
          return { outcome: 'item_bad', message: 'no local read handler configured' };
        }
        return await handler.read(rel);
      },
      async remove(rel: string): Promise<ConnectorLocalRemoveResult> {
        recordLocal({ kind: 'remove', arg: rel });
        const reason = checkLocalRelPath(rel, false);
        if (reason !== null) {
          return { outcome: 'item_bad', message: reason };
        }
        if (!localRelInside(rel, handover)) {
          return {
            outcome: 'item_bad',
            message: `local path "${rel}" is outside handover "${handover}"`,
          };
        }
        if (!handler?.remove) {
          return { outcome: 'item_bad', message: 'no local remove handler configured' };
        }
        return await handler.remove(rel);
      },
      async run(action: string): Promise<ConnectorHelperRunResult> {
        recordLocal({ kind: 'run', arg: action });
        if (!handler?.run) {
          return { outcome: 'item_bad', message: 'no local run handler configured' };
        }
        return await handler.run(action);
      },
    };
  }

  const limits: Limits = options.limits
    ? Object.isFrozen(options.limits)
      ? options.limits
      : Object.freeze({ ...options.limits })
    : Object.freeze({ ...DEFAULT_LIMITS });

  const httpSpec: SourceHttpSpec | undefined = options.http;

  const ctxBase: ConnectorContext = {
    accountId: options.accountId ?? 'acct-scripted',
    sourceId,
    partId: options.partId ?? 'default',
    signal: ac.signal,
    limits,
    nowMs: () => Date.UTC(2026, 0, 10),
    async http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse> {
      const prepared = prepareScriptedHttpRequest(
        req,
        httpSpec,
        options.auth,
        options.scriptedCredential,
      );
      if (!prepared.ok) {
        return prepared.response;
      }
      const index = httpCalls.length;
      httpCalls.push(prepared.request);
      const res: ConnectorHttpResponse = options.httpHandler
        ? await options.httpHandler(prepared.request, index)
        : { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
      const spend = prepared.request.spend;
      if (spend && res.outcome === 'ok') {
        spendRecords.push(scriptedBilled(spend, res));
      }
      return res;
    },
    async getCursor(): Promise<Readonly<Record<string, unknown>>> {
      return currentCursor;
    },
    async isKnownExternalId(externalId: string): Promise<boolean> {
      return knownIds.has(externalId);
    },
    async emit(batch: NormalizedBatch): Promise<{ readonly accepted: number }> {
      const validationError = validateNormalizedBatch(batch, limits);
      if (validationError !== null) {
        throw new Error(validationError);
      }
      emittedBatches.push(batch);
      if (batch.cursor !== undefined) {
        currentCursor = batch.cursor;
        committedCursors.push(batch.cursor);
      }
      return { accepted: batch.items.length };
    },
    ...(sessionStore ? { sessionStore } : {}),
    ...(local ? { local } : {}),
  };

  const handle: ScriptedConnectorContextHandle = {
    ctx: ctxBase,
    emittedBatches,
    committedCursors,
    spendRecords,
    httpCalls,
    localCalls,
    ...(sessionData ? { sessionData } : {}),
  };
  LOCAL_CALL_EMIT_COUNTS.set(handle, localCallEmitCounts);
  return handle;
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
  const overrideValue = limitsScript?.overrideValue ?? (defaultValue > 1 ? 1 : defaultValue + 1);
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
    auth: connector.descriptor.auth,
    ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
    ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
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
    auth: connector.descriptor.auth,
    ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
    ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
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
      changedHandle.localCalls.length !== defaultHandle.localCalls.length ||
      changedHandle.emittedBatches.length !== defaultHandle.emittedBatches.length ||
      changedHandle.spendRecords.length !== defaultHandle.spendRecords.length ||
      JSON.stringify(changedHandle.committedCursors) !==
        JSON.stringify(defaultHandle.committedCursors);
    expect(behaviourChanged).toBe(true);
  }
}

function assertHandoverReadsRemovedAfterEmit(
  handle: ScriptedConnectorContextHandle,
  handover: string,
): void {
  const emitCounts = LOCAL_CALL_EMIT_COUNTS.get(handle) ?? [];
  const handoverReads: {
    readonly arg: string;
    readonly idx: number;
    readonly emitCount: number;
  }[] = [];
  for (let i = 0; i < handle.localCalls.length; i += 1) {
    const call = handle.localCalls[i]!;
    if (call.kind === 'read' && localRelInside(call.arg, handover)) {
      handoverReads.push({ arg: call.arg, idx: i, emitCount: emitCounts[i] ?? 0 });
    }
  }
  if (handoverReads.length === 0 || handle.emittedBatches.length === 0) {
    return;
  }
  for (const read of handoverReads) {
    const removedAfterEmit = handle.localCalls.some((call, idx) => {
      if (call.kind !== 'remove' || call.arg !== read.arg || idx <= read.idx) {
        return false;
      }
      const removeEmitCount = emitCounts[idx] ?? 0;
      return removeEmitCount > read.emitCount;
    });
    expect(removedAfterEmit).toBe(true);
  }
}

export async function verifyConnectorSync(
  harness: ConnectorTestHarness,
  buildContext: ScriptedConnectorContextBuilder = createScriptedConnectorContext,
): Promise<void> {
  const { connector, script } = harness;
  const isCustom = connector.descriptor.auth.kind === 'custom_session';
  const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';
  const handle = buildContext(connector.descriptor.sourceId, {
    ...script,
    partId,
    includeSessionStore: isCustom,
    auth: connector.descriptor.auth,
    ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
    ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
  });

  const result = await connector.sync(handle.ctx);
  expect(result.outcome).toBe('ok');
  const totalEmitted = handle.emittedBatches.reduce((sum, b) => sum + b.items.length, 0);
  expect(result.items_emitted).toBe(totalEmitted);
  expect(totalEmitted).toBeGreaterThanOrEqual(script?.expectedMinItems ?? 1);
  if (result.items_skipped !== undefined) {
    expect(typeof result.items_skipped).toBe('number');
    expect(Number.isInteger(result.items_skipped)).toBe(true);
    expect(result.items_skipped).toBeGreaterThanOrEqual(0);
  }
  expect(
    handle.httpCalls.every((c) => checkConnectorUrl(connector.descriptor.http, c.url).ok),
  ).toBe(true);
  if (connector.descriptor.local) {
    expect(handle.localCalls.length).toBeGreaterThan(0);
    assertHandoverReadsRemovedAfterEmit(handle, connector.descriptor.local.handover);
  }

  // If the connector emitted a cursor, verify getCursor() reflects the last emitted batch cursor.
  if (handle.committedCursors.length > 0) {
    const resumedCursor = await handle.ctx.getCursor();
    expect(resumedCursor).toEqual(handle.committedCursors[handle.committedCursors.length - 1]);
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

      if (d.local) {
        expect(d.local.helper.trim().length).toBeGreaterThan(0);
        expect(checkLocalRelPath(d.local.handover, false)).toBeNull();
      }

      if (d.auth.kind === 'custom_session') {
        expect(connector.session).toBeDefined();
      } else {
        expect(connector.session).toBeUndefined();
      }
      if (d.auth.kind === 'api_key') {
        expect(['header', 'query']).toContain(d.auth.placement.in);
        expect(d.auth.placement.name.length).toBeGreaterThan(0);
      }
      if (d.http) {
        expect(Array.isArray(d.http.signed)).toBe(true);
        if (d.http.open !== undefined) {
          expect(Array.isArray(d.http.open)).toBe(true);
        }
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
        auth: connector.descriptor.auth,
        ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
        ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
      });

      expect('getCredential' in handle.ctx).toBe(false);
      expect('saveCredential' in handle.ctx).toBe(false);
      expect('saveCursor' in handle.ctx).toBe(false);
      if (!isCustom) {
        expect('sessionStore' in handle.ctx).toBe(false);
      }
      if (connector.descriptor.local) {
        expect(handle.ctx.local).toBeDefined();
      } else {
        expect('local' in handle.ctx).toBe(false);
        expect(handle.ctx.local).toBeUndefined();
      }

      if (isCustom) {
        expect(connector.session).toBeDefined();
        if (!isCustomSessionContext(handle.ctx)) {
          throw new Error('a custom-session connector was handed a context with no session store');
        }
        const sessionCtx = handle.ctx;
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
      await verifyConnectorSync(await makeConnector());
    });

    test('R42: emitted messaging/email items include sender identities and is_from_me', async () => {
      const { connector, script } = await makeConnector();
      const isCustom = connector.descriptor.auth.kind === 'custom_session';
      const partId = script?.partId ?? connector.descriptor.parts[0]?.partId ?? 'default';
      const handle = createScriptedConnectorContext(connector.descriptor.sourceId, {
        ...script,
        partId,
        includeSessionStore: isCustom,
        auth: connector.descriptor.auth,
        ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
        ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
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
        auth: connector.descriptor.auth,
        ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
        ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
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
        auth: connector.descriptor.auth,
        ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
        ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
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
          auth: connector.descriptor.auth,
          ...(connector.descriptor.http ? { http: connector.descriptor.http } : {}),
          ...(connector.descriptor.local ? { local: connector.descriptor.local } : {}),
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

    registerConnectorLocalAndAliasConformance(makeConnector);
    registerConnectorHttpConformance(makeConnector);
  });
}
