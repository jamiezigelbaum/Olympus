// In-lane fakes wired to L0's frozen contracts (GateModule, IngestHandler, StatusParts,
// CreateVerbs, CreateQueue) and P-256 software authenticator for Lane L4 engine tests.

import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import {
  assertMintedReadScope,
  type CallerContext,
  type CreateQueue,
  type CreateVerbs,
  type CredentialMetadata,
  type CredentialRecord,
  type CredentialStore,
  createConnectorRegistry,
  createElevatedReadScope,
  createPrivateReadScope,
  LEVEL_SECURE,
  type Limits,
  ModelCallError,
  type ModelJob,
  type ModelJobInputMap,
  type ModelRouter,
  type ModelRunResult,
  type Queue,
  type QueueDeps,
  type QueueStageCounts,
  type QueueState,
  type ReadScope,
  type SortStage,
  type Store,
  type TurnFacts,
  type VerbsDeps,
} from '@olympus/memory-core';
import type { StoreFactory } from '@olympus/memory-core/conformance/store';
import {
  EngineApiError,
  type Gate,
  type GateCaller,
  type GateModule,
  type IngestHandler,
  type SignInDoor,
  type StatusParts,
} from '../src/contracts.ts';
import type {
  ApprovalRecord,
  ManageOperation,
  ManageResponse,
  NeedsYouItem,
} from '../src/engine/api-types.ts';
import type {
  EngineDataFolderHold,
  EngineDependencies,
  EngineQueueExtraDeps,
  HoldDataFolder,
  PasskeyVerifier,
} from '../src/engine/index.ts';
import { ENGINE_DEFAULT_HOST, resolveInstall } from '../src/install-defaults.ts';

export async function allocateTestInstall(
  dataDir: string,
): Promise<ReturnType<typeof resolveInstall> & { dashboardBaseUrl: string }> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, ENGINE_DEFAULT_HOST, () => {
      const address = probe.address();
      probe.close((error) => {
        if (error || !address || typeof address === 'string') {
          reject(error ?? new Error('Expected a TCP port'));
          return;
        }
        resolve(address.port);
      });
    });
  });
  const install = resolveInstall({ dataDir, port }, { platform: 'darwin', home: dataDir, env: {} });
  return { ...install, dashboardBaseUrl: `http://localhost:${port}` };
}

export function createMemoryFolderHolder(): HoldDataFolder {
  const holds = new Map<string, EngineDataFolderHold>();
  return (dataDir: string): EngineDataFolderHold => {
    const existing = holds.get(dataDir);
    if (existing) return existing;
    const hold: EngineDataFolderHold = {
      dataDir,
      canonicalDir: dataDir,
      lockPath: `memory://${dataDir}`,
    };
    holds.set(dataDir, hold);
    return hold;
  };
}

export function createMemoryCredentialStore(): CredentialStore {
  const map = new Map<string, CredentialRecord>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, secret, metadata?: CredentialMetadata) {
      map.set(key, { key, secret, updated_at: Date.now(), ...(metadata ? { metadata } : {}) });
    },
    async delete(key) {
      return map.delete(key);
    },
    async listKeys(prefix?: string) {
      return [...map.keys()].filter((k) => (!prefix ? true : k.startsWith(prefix)));
    },
    async withRefreshLock(_accountId, fn) {
      return fn();
    },
  };
}

function createInMemoryFixtureStore(limits: Limits): Store {
  const accounts = new Map<string, { id: string }>();
  const items: Array<{ id: string; title: string | null }> = [];
  return {
    async upsertAccount(input: Parameters<Store['upsertAccount']>[0]) {
      const id = `acct_${accounts.size + 1}`;
      accounts.set(id, { id });
      return {
        id,
        source: input.source,
        part: input.part,
        external_account_id: input.external_account_id,
        display_name: input.display_name,
        status: 'active',
        cursor_json: '{}',
        config_json: '{}',
        last_success_at: null,
        last_attempt_at: null,
        next_attempt_at: null,
        consecutive_failures: 0,
        last_error: null,
        created_at: Date.now(),
        updated_at: Date.now(),
      };
    },
    async upsertItem(input: Parameters<Store['upsertItem']>[0]) {
      const id = `item_${items.length + 1}`;
      items.push({ id, title: input.title ?? null });
      return { id, created: true, secret_detected: false };
    },
    async listItems(scope: ReadScope, opts?: Parameters<Store['listItems']>[1]) {
      assertMintedReadScope(scope);
      const count = items.length;
      const limit = opts?.limit ?? limits.LIST_DEFAULT_LIMIT;
      return {
        items: items.slice(0, limit).map((it) => ({
          id: it.id,
          title: it.title,
        })) as never,
        total_matching: count > limits.TOTAL_MATCHING_CAP ? `${limits.TOTAL_MATCHING_CAP}+` : count,
        next_cursor: null,
      };
    },
    async countItems(scope: ReadScope) {
      assertMintedReadScope(scope);
      const count = items.length;
      return {
        total_matching: count > limits.TOTAL_MATCHING_CAP ? `${limits.TOTAL_MATCHING_CAP}+` : count,
        exact_count: count,
      };
    },
    async close() {},
  } as unknown as Store;
}

async function openFixtureStore(dir: string, limits: Limits): Promise<Store> {
  try {
    const { openStore }: { openStore: StoreFactory } = await import('@olympus/memory-core/store');
    const { createScriptedSecretScreen } = await import('@olympus/memory-core/conformance/store');
    return openStore(dir, { secretScreen: createScriptedSecretScreen(), limits });
  } catch {
    return createInMemoryFixtureStore(limits);
  }
}

function createFakeModelRouter(): ModelRouter {
  return {
    async run<J extends ModelJob>(job: J, _input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      throw new ModelCallError(`No model configured for ${job}`, {
        kind: 'unavailable',
        provider: 'synthetic',
        model_short_name: 'synthetic',
        retryable: true,
      });
    },
    getActiveModel() {
      return null;
    },
    listJobAssignments() {
      return [];
    },
  };
}

const emptyStage = (): QueueStageCounts => ({ pending: 0, in_flight: 0, retrying: 0, parked: 0 });

export type HarnessDependencies = EngineDependencies & { readonly models: ModelRouter };

export interface FakeEngineHarness {
  readonly deps: HarnessDependencies;
  readonly credentials: CredentialStore;
  readonly observedCallers: CallerContext[];
  readonly observedVerbScopes: ReadScope[];
  readonly observedApprovals: Array<{
    id: string;
    decision: string;
    channel: string;
    tokenId: string;
  }>;
  readonly observedAcks: Array<{ deliveryId: string; status: string; tokenId: string }>;
  readonly approvals: Map<string, ApprovalRecord>;
  readonly backgroundScopes: ReadScope[];
  readonly queueEvents: string[];
  readonly lifecycleEvents: string[];
  readonly needsYouItems: NeedsYouItem[];
  capturedVerbsDeps: VerbsDeps | null;
  capturedQueueDeps: QueueDeps | null;
  queueStages: Record<'extract' | 'screen' | 'judge' | 'embed', QueueStageCounts>;
  journalClearOwedSince: number | null;
  slowAnswerDelayMs: number;
  answerCompletedCount: number;
}

const FALLBACK_TURN: TurnFacts = {
  session_id: 'no-turn',
  session_kind: 'cli',
  sender_is_owner: false,
  supports_direct_send: false,
  approval_channel: 'approval_page',
};

export function createFakeEngineHarness(opts: {
  readonly dataDir: string;
  readonly credentials?: CredentialStore;
  readonly signInDoor?: SignInDoor;
  readonly queueStartDelayMs?: number;
  readonly unsandboxedDetected?: boolean;
}): FakeEngineHarness {
  const credentials = opts.credentials ?? createMemoryCredentialStore();
  const observedCallers: CallerContext[] = [];
  const observedVerbScopes: ReadScope[] = [];
  const observedApprovals: Array<{
    id: string;
    decision: string;
    channel: string;
    tokenId: string;
  }> = [];
  const observedAcks: Array<{ deliveryId: string; status: string; tokenId: string }> = [];
  const approvals = new Map<string, ApprovalRecord>();
  const backgroundScopes: ReadScope[] = [];
  const queueEvents: string[] = [];
  const lifecycleEvents: string[] = [];
  const needsYouItems: NeedsYouItem[] = [];
  const models = createFakeModelRouter();

  const harness: FakeEngineHarness = {
    credentials,
    observedCallers,
    observedVerbScopes,
    observedApprovals,
    observedAcks,
    approvals,
    backgroundScopes,
    queueEvents,
    lifecycleEvents,
    needsYouItems,
    capturedVerbsDeps: null,
    capturedQueueDeps: null,
    queueStages: {
      extract: emptyStage(),
      screen: emptyStage(),
      judge: emptyStage(),
      embed: emptyStage(),
    },
    journalClearOwedSince: null,
    slowAnswerDelayMs: 0,
    answerCompletedCount: 0,
    deps: null as unknown as HarnessDependencies,
  };

  const toCallerContext = (caller: GateCaller): CallerContext => {
    const turn = caller.turn ?? FALLBACK_TURN;
    const isOwner =
      caller.token.surface === 'dashboard'
        ? caller.unlock.unlocked
        : caller.token.may_vouch_owner_turn
          ? turn.sender_is_owner
          : false;
    const ctx: CallerContext = {
      ...turn,
      sender_is_owner: isOwner,
      surface: caller.token.surface,
      surface_token_id: caller.token.id,
      is_secure_model_agent: caller.token.is_secure_model_agent,
    };
    observedCallers.push(ctx);
    return ctx;
  };

  const mintScopeForCaller = (caller: CallerContext): ReadScope =>
    caller.is_secure_model_agent
      ? createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: caller.surface_token_id,
          reason: 'secure-model agent',
        })
      : createPrivateReadScope(caller.surface_token_id);

  const isDeniedCaller = (caller: CallerContext): boolean =>
    !caller.sender_is_owner &&
    (caller.session_kind === 'group' || caller.session_kind === 'channel');

  const gateModule: GateModule = {
    mintEngineBackgroundReadScope(): ReadScope {
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'engine-background',
        reason: 'queue stages and judge',
      });
      backgroundScopes.push(scope);
      return scope;
    },
    createGate(engine): Gate {
      return {
        async list(caller, input) {
          const ctx = toCallerContext(caller);
          if (isDeniedCaller(ctx)) {
            return {
              status: 'done',
              kind: input.kind ?? 'items',
              items: [],
              total_matching: 0,
              next_cursor: null,
            };
          }
          return engine.verbs.list(mintScopeForCaller(ctx), input);
        },
        async read(caller, input) {
          const ctx = toCallerContext(caller);
          if (isDeniedCaller(ctx)) {
            return { status: 'done', items: [], omitted_secure_count: 0 };
          }
          return engine.verbs.read(mintScopeForCaller(ctx), input);
        },
        async search(caller, input) {
          const ctx = toCallerContext(caller);
          if (isDeniedCaller(ctx)) {
            return {
              status: 'done',
              hits: [],
              total_matching: 0,
              facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
              pool_capped: false,
            };
          }
          return engine.verbs.search(mintScopeForCaller(ctx), input);
        },
        async answer(caller, input) {
          const ctx = toCallerContext(caller);
          if (isDeniedCaller(ctx)) {
            return {
              status: 'done',
              answer: '',
              citations: [],
              model_used: 'synthetic-model',
              secure: false,
              coverage: {
                searched_sources: [],
                items_considered: 0,
                pending_extract_count: 0,
                pending_judge_count: 0,
                parked_failure_count: 0,
                unreadable_count: 0,
                partial_extract_count: 0,
                names_only_count: 0,
                stale_accounts: [],
              },
            };
          }
          return engine.verbs.answer(mintScopeForCaller(ctx), input);
        },
        async manage(caller, operation: ManageOperation, callId?: string): Promise<ManageResponse> {
          const ctx = toCallerContext(caller);
          const executor = engine.executors.find((part) => part.handles(operation));
          if (executor) {
            const tap = caller.unlock.fresh_touch ? 'given' : 'none';
            const res = await executor.execute(operation, ctx, tap, callId);
            if (res.status === 'settled') return res.outcome;
            if (res.status === 'needs_tap') {
              if (caller.token.surface === 'dashboard') {
                throw new EngineApiError(
                  caller.unlock.unlocked ? 'fresh_touch_required' : 'unlock_required',
                  res.summary,
                );
              }
              throw new EngineApiError('approval_required', res.summary);
            }
          }
          return {
            status: 'done',
            action: operation.action as 'undo',
            summary: `handled ${operation.action}`,
          };
        },
        async checkApproval(caller, request) {
          const ctx = toCallerContext(caller);
          if (request.verb === 'manage') {
            const executor = engine.executors.find((part) => part.handles(request.operation));
            if (executor) {
              const res = await executor.execute(request.operation, ctx, 'check');
              if (res.status === 'needs_tap') {
                return {
                  approval_id: 'fake-check',
                  approval_url: '/approvals/fake-check',
                  expires_at: engine.nowMs() + engine.limits.APPROVAL_EXPIRY_MS,
                  summary: res.summary,
                };
              }
            }
          }
          return null;
        },
        async needsYou(caller) {
          const turn = caller.turn ?? FALLBACK_TURN;
          const isOwner =
            caller.token.surface === 'dashboard'
              ? caller.unlock.unlocked
              : caller.token.may_vouch_owner_turn
                ? turn.sender_is_owner
                : false;
          return isOwner ? [...needsYouItems] : [];
        },
        async listApprovals() {
          return [...approvals.values()];
        },
        async getApproval(_caller, id) {
          return approvals.get(id) ?? null;
        },
        async decideApproval(caller, id, decision, channel) {
          if (!caller.token.approval_channels.includes(channel)) {
            throw new EngineApiError('forbidden', `Token does not hold channel "${channel}"`);
          }
          if (channel === 'dashboard_touch') {
            if (!caller.unlock.unlocked) {
              throw new EngineApiError('unlock_required', 'Dashboard unlock required');
            }
            if (decision === 'approve' && !caller.unlock.fresh_touch) {
              throw new EngineApiError('fresh_touch_required', 'Fresh touch required');
            }
          }
          const rec = approvals.get(id);
          if (!rec) throw new EngineApiError('not_found', `Missing approval ${id}`);
          const updated: ApprovalRecord = {
            ...rec,
            status: decision === 'approve' ? 'approved' : 'denied',
            decided_at: engine.nowMs(),
            decided_by: channel,
          };
          approvals.set(id, updated);
          observedApprovals.push({ id, decision, channel, tokenId: caller.token.id });
          return updated;
        },
        async acknowledgeDelivery(caller, deliveryId, ack) {
          observedAcks.push({ deliveryId, status: ack.status, tokenId: caller.token.id });
          return { acknowledged: true, result: { items: [], omitted_secure_count: 0 } };
        },
      };
    },
  };

  const createVerbs: CreateVerbs = (verbsDeps) => {
    harness.capturedVerbsDeps = verbsDeps;
    return {
      async list(scope, input) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        return {
          status: 'done',
          kind: input.kind ?? 'items',
          items: [],
          total_matching: 0,
          next_cursor: null,
        };
      },
      async read(scope) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        return { status: 'done', items: [], omitted_secure_count: 0 };
      },
      async search(scope) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        return {
          status: 'done',
          hits: [],
          total_matching: 0,
          facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
          pool_capped: false,
        };
      },
      async answer(scope) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        if (harness.slowAnswerDelayMs > 0) {
          await new Promise((r) => setTimeout(r, harness.slowAnswerDelayMs));
        }
        harness.answerCompletedCount += 1;
        return {
          status: 'done',
          answer: `synthetic answer #${harness.answerCompletedCount}`,
          citations: [],
          coverage: {
            searched_sources: [],
            items_considered: 0,
            pending_extract_count: 0,
            pending_judge_count: 0,
            parked_failure_count: 0,
            unreadable_count: 0,
            partial_extract_count: 0,
            names_only_count: 0,
            stale_accounts: [],
          },
          model_used: 'synthetic-model',
          secure: scope.maxLevel >= LEVEL_SECURE,
        };
      },
      async resolveNames(scope) {
        assertMintedReadScope(scope);
        return [];
      },
    };
  };

  const createQueue: CreateQueue = (queueDeps): Queue => {
    assertMintedReadScope(queueDeps.elevatedScope);
    harness.capturedQueueDeps = queueDeps;
    let state: QueueState = 'idle';
    return {
      async start() {
        state = 'running';
        queueEvents.push(`start:begin:${queueDeps.elevatedScope.maxLevel}`);
        if (opts.queueStartDelayMs) {
          await new Promise((r) => setTimeout(r, opts.queueStartDelayMs));
        }
        queueEvents.push('start:end');
      },
      async stop() {
        state = 'stopped';
        queueEvents.push('stop');
        lifecycleEvents.push('queue:stop');
      },
      async requestFreshness() {
        return { sources: [], all_fresh: true };
      },
      async status() {
        const stages = harness.queueStages;
        const totalPending =
          stages.extract.pending +
          stages.screen.pending +
          stages.judge.pending +
          stages.embed.pending;
        const totalParked =
          stages.extract.parked + stages.screen.parked + stages.judge.parked + stages.embed.parked;
        return {
          state,
          stages,
          in_flight_writes: 0,
          active_syncs: 0,
          total_pending: totalPending,
          total_parked: totalParked,
          preempted_count: 0,
          journal_clear_owed_since: harness.journalClearOwedSince,
        };
      },
      async withConnector() {
        throw new Error('withConnector not wired in fake engine queue');
      },
    };
  };

  const sortStage: SortStage = {
    async sort() {
      return { verdicts: [], undecided: [] };
    },
  };
  const queueExtra: EngineQueueExtraDeps & { sortStage: SortStage } = {
    dataDir: opts.dataDir,
    installBinDir: join(opts.dataDir, 'bin'),
    extractors: () => [],
    sortStage,
  };

  const ingest: IngestHandler = {
    async ingest(_envelope, batch) {
      const items =
        batch && typeof batch === 'object' && Array.isArray((batch as { items?: unknown }).items)
          ? (batch as { items: unknown[] }).items
          : [];
      return { accepted: items.length, created: items.length, updated: 0, rejected: 0 };
    },
  };

  const statusParts: StatusParts = {
    async sources() {
      return [];
    },
    async spending() {
      return [];
    },
    async downloadingModels() {
      return 0;
    },
    async estimatedRemainingMs() {
      return null;
    },
  };

  const defaultSignInDoor: SignInDoor = opts.signInDoor ?? {
    async openSignIn() {
      return { kind: 'refused' };
    },
    async completeCallback() {
      return 'refused';
    },
    async storeSecret(request) {
      await credentials.set(`sign_in_secret:${request.source}`, JSON.stringify(request));
    },
  };

  const assembled = {
    credentials: () => credentials,
    async openStore(limits) {
      const store = await openFixtureStore(opts.dataDir, limits);
      return {
        ...store,
        async close() {
          await store.close();
          lifecycleEvents.push('store:close');
        },
      };
    },
    models,
    createModels: () => models,
    connectorRegistry: createConnectorRegistry([]),
    gate: gateModule,
    createVerbs,
    createExecutors: () => ({ executors: [], signInDoor: defaultSignInDoor }),
    createSortStage: () => sortStage,
    queue: { createQueue, deps: queueExtra },
    ingest: () => ingest,
    statusParts: () => statusParts,
    inspectUnsandboxedShell: async () => ({
      detected: opts.unsandboxedDetected ?? false,
      detail: opts.unsandboxedDetected
        ? 'Agent harness shares OS account with engine (cannot inspect external sandbox flags).'
        : 'No agent harness seen on OS account (cannot inspect external processes).',
    }),
  } satisfies HarnessDependencies & { createSortStage: () => SortStage };
  (harness as { deps: HarnessDependencies }).deps = assembled;

  return harness;
}

// --- Real ECDSA P-256 Software Authenticator & Cryptographic Verifier (test-only) ---

const b64u = (buf: Buffer): string => buf.toString('base64url');

export interface SoftAuthenticator {
  readonly credentialId: string;
  register(
    challenge: string,
    opts?: { readonly uv?: boolean; readonly origin?: string; readonly rpId?: string },
  ): string;
  authenticate(
    challenge: string,
    opts?: {
      readonly uv?: boolean;
      readonly origin?: string;
      readonly rpId?: string;
      readonly counterOverride?: number;
    },
  ): string;
}

export function createSoftAuthenticator(
  defaultRpId: string,
  defaultOrigin: string,
): SoftAuthenticator {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const credId = Buffer.from(createHash('sha256').update(spki).digest().subarray(0, 16));
  let counter = 0;

  return {
    credentialId: b64u(credId),
    register(challenge, opts) {
      const rpId = opts?.rpId ?? defaultRpId;
      const origin = opts?.origin ?? defaultOrigin;
      const uv = opts?.uv ?? true;
      const rpHash = createHash('sha256').update(rpId).digest();
      const flags = 0x01 | (uv ? 0x04 : 0) | 0x40;
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(counter, 0);
      const authData = Buffer.concat([rpHash, Buffer.from([flags]), counterBuf]);
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }),
      );
      return JSON.stringify({
        id: b64u(credId),
        rawId: b64u(credId),
        type: 'public-key',
        response: {
          clientDataJSON: b64u(clientDataJSON),
          authenticatorData: b64u(authData),
          publicKey: b64u(spki),
          publicKeyAlgorithm: -7,
        },
      });
    },
    authenticate(challenge, opts) {
      counter = opts?.counterOverride ?? counter + 1;
      const rpId = opts?.rpId ?? defaultRpId;
      const origin = opts?.origin ?? defaultOrigin;
      const uv = opts?.uv ?? true;
      const rpHash = createHash('sha256').update(rpId).digest();
      const flags = 0x01 | (uv ? 0x04 : 0);
      const counterBuf = Buffer.alloc(4);
      counterBuf.writeUInt32BE(counter, 0);
      const authData = Buffer.concat([rpHash, Buffer.from([flags]), counterBuf]);
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
      );
      const clientHash = createHash('sha256').update(clientDataJSON).digest();
      const signature = sign('sha256', Buffer.concat([authData, clientHash]), privateKey);
      return JSON.stringify({
        id: b64u(credId),
        rawId: b64u(credId),
        type: 'public-key',
        response: {
          clientDataJSON: b64u(clientDataJSON),
          authenticatorData: b64u(authData),
          signature: b64u(signature),
        },
      });
    },
  };
}

/** Real cryptographic ES256 verifier for tests. */
export function createTestWebAuthnVerifier(): PasskeyVerifier {
  const checkCommon = (
    clientDataB64u: string,
    authDataB64u: string,
    expectedType: string,
    expectedChallenge: string,
    expectedOrigin: string,
    expectedRpId: string,
  ): { authData: Buffer; clientData: Buffer; counter: number } => {
    const clientData = Buffer.from(clientDataB64u, 'base64url');
    const client = JSON.parse(clientData.toString('utf8')) as {
      type: string;
      challenge: string;
      origin: string;
    };
    if (client.type !== expectedType) throw new Error('Unexpected clientData.type');
    if (client.challenge !== expectedChallenge) throw new Error('Challenge mismatch');
    if (client.origin !== expectedOrigin) throw new Error('Origin mismatch');
    const authData = Buffer.from(authDataB64u, 'base64url');
    const expectedRpHash = createHash('sha256').update(expectedRpId).digest();
    if (!authData.subarray(0, 32).equals(expectedRpHash)) throw new Error('RP ID hash mismatch');
    const flags = authData[32]!;
    if ((flags & 0x01) === 0) throw new Error('User presence required');
    if ((flags & 0x04) === 0) throw new Error('User verification required');
    const counter = authData.readUInt32BE(33);
    return { authData, clientData, counter };
  };

  return {
    async verifyRegistration({ responseJson, expectedChallenge, expectedOrigin, expectedRpId }) {
      const payload = JSON.parse(responseJson) as {
        id: string;
        response: { clientDataJSON: string; authenticatorData: string; publicKey: string };
      };
      const { counter } = checkCommon(
        payload.response.clientDataJSON,
        payload.response.authenticatorData,
        'webauthn.create',
        expectedChallenge,
        expectedOrigin,
        expectedRpId,
      );
      return { credential_id: payload.id, public_key: payload.response.publicKey, counter };
    },
    async verifyAuthentication({
      responseJson,
      credential,
      expectedChallenge,
      expectedOrigin,
      expectedRpId,
    }) {
      const payload = JSON.parse(responseJson) as {
        id: string;
        response: { clientDataJSON: string; authenticatorData: string; signature: string };
      };
      const { authData, clientData, counter } = checkCommon(
        payload.response.clientDataJSON,
        payload.response.authenticatorData,
        'webauthn.get',
        expectedChallenge,
        expectedOrigin,
        expectedRpId,
      );
      if (credential.counter > 0 && counter <= credential.counter) {
        throw new Error('Stale sign counter');
      }
      const key = createPublicKey({
        key: Buffer.from(credential.public_key, 'base64url'),
        format: 'der',
        type: 'spki',
      });
      const signedData = Buffer.concat([
        authData,
        createHash('sha256').update(clientData).digest(),
      ]);
      const ok = verify(
        'sha256',
        signedData,
        key,
        Buffer.from(payload.response.signature, 'base64url'),
      );
      if (!ok) throw new Error('Invalid WebAuthn signature');
      return { new_counter: counter };
    },
  };
}

export function extractSessionCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) throw new Error('Missing Set-Cookie header');
  const match = /olympus_session=([^;]+)/.exec(setCookieHeader);
  if (!match) throw new Error(`Missing olympus_session in Set-Cookie: ${setCookieHeader}`);
  return `olympus_session=${match[1]!}`;
}
