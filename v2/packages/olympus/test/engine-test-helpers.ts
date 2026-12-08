// In-lane fakes (wired to L0's frozen CreateVerbs / CreateQueue) and P-256 software authenticator for Lane L4 engine tests.
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import {
  assertMintedReadScope,
  createConnectorRegistry,
  createElevatedReadScope,
  createPrivateReadScope,
  LEVEL_SECURE,
  ModelCallError,
  type CallerContext,
  type CreateQueue,
  type CreateVerbs,
  type CredentialMetadata,
  type CredentialRecord,
  type CredentialStore,
  type Limits,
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
  type SurfaceTokenRecord,
  type TurnFacts,
  type VectorIndex,
  type VerbsDeps,
} from '@olympus/memory-core';
import {
  createScriptedSecretScreen,
  type StoreFactory,
} from '@olympus/memory-core/conformance/store';
import type {
  ApprovalRecord,
  EngineDependencies,
  EngineGate,
  EngineQueueExtraDeps,
  ManageOperation,
  ManageResponse,
  PasskeyVerifier,
} from '../src/engine/index.ts';

export function createMemoryCredentialStore(): CredentialStore {
  const map = new Map<string, CredentialRecord>();
  return {
    async get(key) { return map.get(key) ?? null; },
    async set(key, secret, metadata?: CredentialMetadata) {
      map.set(key, { key, secret, updated_at: Date.now(), ...(metadata ? { metadata } : {}) });
    },
    async delete(key) { return map.delete(key); },
    async listKeys(prefix?: string) {
      return [...map.keys()].filter((k) => (!prefix ? true : k.startsWith(prefix)));
    },
    async withRefreshLock(_accountId, fn) { return fn(); },
  };
}

async function openFixtureStore(dir: string, limits: Limits): Promise<Store> {
  // Stage L1's store beside the same core contracts when testing before the lanes merge.
  const { openStore }: { openStore: StoreFactory } = await import('@olympus/memory-core/store');
  const options = { secretScreen: createScriptedSecretScreen(), limits };
  return openStore(dir, options);
}

function createFakeVectorIndex(): VectorIndex {
  return {
    name: 'fake-exact',
    async upsert() {},
    async deleteByItemIds() { return 0; },
    async deleteByChunkIds() { return 0; },
    async search() { return []; },
    async stats() { return { count: 0, dim: null, index_version: null, estimated_bytes: 0 }; },
    async clear() {},
  };
}

function createFakeModelRouter(): ModelRouter {
  return {
    async run<J extends ModelJob>(job: J, _input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      throw new ModelCallError(`No model configured for ${job}`, {
        kind: 'unavailable', provider: 'synthetic', model_short_name: 'synthetic', retryable: true,
      });
    },
    getActiveModel() { return null; },
    listJobAssignments() { return []; },
  };
}

const emptyStage = (): QueueStageCounts => ({ pending: 0, in_flight: 0, retrying: 0, parked: 0 });

export interface FakeEngineHarness {
  readonly deps: EngineDependencies;
  readonly observedCallers: CallerContext[];
  readonly observedVerbScopes: ReadScope[];
  readonly observedApprovals: Array<{ id: string; decision: string; channel: string; tokenId: string }>;
  readonly observedAcks: Array<{ deliveryId: string; status: string; tokenId: string }>;
  readonly approvals: Map<string, ApprovalRecord>;
  readonly backgroundScopes: ReadScope[];
  readonly queueEvents: string[];
  readonly lifecycleEvents: string[];
  capturedVerbsDeps: VerbsDeps | null;
  capturedQueueDeps: QueueDeps | null;
  queueStages: Record<'extract' | 'screen' | 'judge' | 'embed', QueueStageCounts>;
  slowAnswerDelayMs: number;
  answerCompletedCount: number;
}

export function createFakeEngineHarness(opts: {
  readonly dataDir: string;
  readonly credentials?: CredentialStore;
  readonly queueStartDelayMs?: number;
  readonly unsandboxedDetected?: boolean;
}): FakeEngineHarness {
  const credentials = opts?.credentials ?? createMemoryCredentialStore();
  const observedCallers: CallerContext[] = [];
  const observedVerbScopes: ReadScope[] = [];
  const observedApprovals: Array<{ id: string; decision: string; channel: string; tokenId: string }> = [];
  const observedAcks: Array<{ deliveryId: string; status: string; tokenId: string }> = [];
  const approvals = new Map<string, ApprovalRecord>();
  const backgroundScopes: ReadScope[] = [];
  const queueEvents: string[] = [];
  const lifecycleEvents: string[] = [];

  const harness: FakeEngineHarness = {
    observedCallers,
    observedVerbScopes,
    observedApprovals,
    observedAcks,
    approvals,
    backgroundScopes,
    queueEvents,
    lifecycleEvents,
    capturedVerbsDeps: null,
    capturedQueueDeps: null,
    queueStages: { extract: emptyStage(), screen: emptyStage(), judge: emptyStage(), embed: emptyStage() },
    slowAnswerDelayMs: 0,
    answerCompletedCount: 0,
    deps: null as unknown as EngineDependencies,
  };

  const mintScopeForCaller = (caller: CallerContext): ReadScope =>
    caller.is_secure_model_agent
      ? createElevatedReadScope({ maxLevel: LEVEL_SECURE, callerId: caller.surface_token_id, reason: 'secure-model agent' })
      : createPrivateReadScope(caller.surface_token_id);

  const isDeniedCaller = (caller: CallerContext): boolean =>
    !caller.sender_is_owner && (caller.session_kind === 'group' || caller.session_kind === 'channel');

  const manage = async (
    _caller: CallerContext,
    _operation: ManageOperation,
    execute: () => Promise<ManageResponse>,
  ): Promise<ManageResponse> => execute();
  const gate: EngineGate = {
    ...{ manage },
    buildCallerContext(token: SurfaceTokenRecord, turn: TurnFacts): CallerContext {
      const ctx: CallerContext = {
        ...turn,
        surface: token.surface,
        surface_token_id: token.id,
        is_secure_model_agent: token.is_secure_model_agent,
      };
      observedCallers.push(ctx);
      return ctx;
    },
    mintEngineBackgroundReadScope(): ReadScope {
      const scope = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'engine-background',
        reason: 'queue stages and judge',
      });
      backgroundScopes.push(scope);
      return scope;
    },
    async list(verbs, caller, input) {
      if (isDeniedCaller(caller)) {
        return { status: 'done', kind: input.kind ?? 'items', items: [], total_matching: 0, next_cursor: null };
      }
      return verbs.list(mintScopeForCaller(caller), input);
    },
    async read(verbs, caller, input) {
      if (isDeniedCaller(caller)) {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }
      return verbs.read(mintScopeForCaller(caller), input);
    },
    async search(verbs, caller, input) {
      if (isDeniedCaller(caller)) {
        return { status: 'done', hits: [], total_matching: 0, facets: { by_source: [], by_year: [], by_person: [] }, pool_capped: false };
      }
      return verbs.search(mintScopeForCaller(caller), input);
    },
    async answer(verbs, caller, input) {
      if (isDeniedCaller(caller)) {
        return {
          status: 'done', answer: '', citations: [], model_used: 'synthetic-model', secure: false,
          coverage: { searched_sources: [], items_considered: 0, pending_extract_count: 0, pending_judge_count: 0, parked_failure_count: 0, unreadable_count: 0, partial_extract_count: 0, stale_accounts: [] },
        };
      }
      return verbs.answer(mintScopeForCaller(caller), input);
    },
    async listApprovals() { return [...approvals.values()]; },
    async getApproval(id) { return approvals.get(id) ?? null; },
    async decideApproval(id, decision, channel, callerToken) {
      const rec = approvals.get(id);
      if (!rec) throw new Error(`Missing approval ${id}`);
      const updated: ApprovalRecord = {
        ...rec,
        status: decision === 'approve' ? 'approved' : 'denied',
        decided_at: Date.now(),
        decided_by: channel,
      };
      approvals.set(id, updated);
      observedApprovals.push({ id, decision, channel, tokenId: callerToken.id });
      return updated;
    },
    async acknowledgeDelivery(deliveryId, ack, callerToken) {
      observedAcks.push({ deliveryId, status: ack.status, tokenId: callerToken.id });
      return { acknowledged: true };
    },
  };

  const createVerbs: CreateVerbs = (verbsDeps) => {
    harness.capturedVerbsDeps = verbsDeps;
    return {
      async list(scope, input) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        return { status: 'done', kind: input.kind ?? 'items', items: [], total_matching: 0, next_cursor: null };
      },
      async read(scope) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        return { status: 'done', items: [], omitted_secure_count: 0 };
      },
      async search(scope) {
        assertMintedReadScope(scope);
        observedVerbScopes.push(scope);
        return { status: 'done', hits: [], total_matching: 0, facets: { by_source: [], by_year: [], by_person: [] }, pool_capped: false };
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
            stale_accounts: [],
          },
          model_used: 'synthetic-model',
          secure: scope.maxLevel >= LEVEL_SECURE,
        };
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
        if (opts?.queueStartDelayMs) await new Promise((r) => setTimeout(r, opts.queueStartDelayMs));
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
        const totalPending = stages.extract.pending + stages.screen.pending + stages.judge.pending + stages.embed.pending;
        const totalParked = stages.extract.parked + stages.screen.parked + stages.judge.parked + stages.embed.parked;
        return { state, stages, in_flight_writes: 0, active_syncs: 0, total_pending: totalPending, total_parked: totalParked, preempted_count: 0 };
      },
    };
  };

  const sortStage: SortStage = {
    async sort() {
      return { verdicts: [], undecided: [] };
    },
  };
  // Typed via EngineQueueExtraDeps so removing secretScreen from QueueDeps on v2-m1 costs zero edits.
  const queueExtra = {
    extractors: [],
    sortStage,
    secretScreen: {
      rulesVersion: 'noop-1',
      screen: (input: { title: string | null; metadata: Readonly<Record<string, unknown>> | null }) => ({
        secret_detected: false, masked_title: input.title, masked_metadata: input.metadata, rules_version: 'noop-1',
      }),
    },
  } as EngineQueueExtraDeps;

  (harness as { deps: EngineDependencies }).deps = {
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
    vectorIndex: createFakeVectorIndex(),
    models: createFakeModelRouter(),
    credentials,
    connectorRegistry: createConnectorRegistry([]),
    gate,
    createVerbs,
    queue: { createQueue, deps: queueExtra },
    manage: {
      async manage(op) {
        return { status: 'done', action: op.action as 'undo', summary: `handled ${op.action}` };
      },
    },
    ingest: {
      async ingest(req) {
        return { accepted: req.batch.items.length, created: req.batch.items.length, updated: 0, rejected: 0 };
      },
    },
    inspectUnsandboxedShell: async () => ({
      detected: opts?.unsandboxedDetected ?? false,
      detail: opts?.unsandboxedDetected
        ? 'Agent harness shares OS account with engine (cannot inspect external sandbox flags).'
        : 'No agent harness seen on OS account (cannot inspect external processes).',
    }),
  };

  return harness;
}

// --- Real ECDSA P-256 Software Authenticator & Cryptographic Verifier (test-only) ---

const b64u = (buf: Buffer): string => buf.toString('base64url');

export interface SoftAuthenticator {
  readonly credentialId: string;
  register(challenge: string, opts?: { readonly uv?: boolean; readonly origin?: string; readonly rpId?: string }): string;
  authenticate(challenge: string, opts?: { readonly uv?: boolean; readonly origin?: string; readonly rpId?: string; readonly counterOverride?: number }): string;
}

export function createSoftAuthenticator(defaultRpId: string, defaultOrigin: string): SoftAuthenticator {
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
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false }));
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
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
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

/** Real cryptographic ES256 verifier for tests (mirrors @passwordless-id/webauthn checks). */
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
    const client = JSON.parse(clientData.toString('utf8')) as { type: string; challenge: string; origin: string };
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
      const payload = JSON.parse(responseJson) as { id: string; response: { clientDataJSON: string; authenticatorData: string; publicKey: string } };
      const { counter } = checkCommon(payload.response.clientDataJSON, payload.response.authenticatorData, 'webauthn.create', expectedChallenge, expectedOrigin, expectedRpId);
      return { credential_id: payload.id, public_key: payload.response.publicKey, algorithm: 'ES256', counter };
    },
    async verifyAuthentication({ responseJson, credential, expectedChallenge, expectedOrigin, expectedRpId }) {
      const payload = JSON.parse(responseJson) as { id: string; response: { clientDataJSON: string; authenticatorData: string; signature: string } };
      const { authData, clientData, counter } = checkCommon(payload.response.clientDataJSON, payload.response.authenticatorData, 'webauthn.get', expectedChallenge, expectedOrigin, expectedRpId);
      if (credential.counter > 0 && counter <= credential.counter) throw new Error('Stale sign counter');
      const key = createPublicKey({ key: Buffer.from(credential.public_key, 'base64url'), format: 'der', type: 'spki' });
      const signedData = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
      const ok = verify('sha256', signedData, key, Buffer.from(payload.response.signature, 'base64url'));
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
