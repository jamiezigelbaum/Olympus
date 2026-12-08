// Runnable engine daemon entry point started by systemd/launchd service files
// (Plan 11.8, P16, R27, Round 2 #7, Amendment 8).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createConnectorRegistry,
  createPrivateReadScope,
  ModelCallError,
  type CallerContext,
  type CredentialMetadata,
  type CredentialRecord,
  type CredentialStore,
  type CreateVerbs,
  type Limits,
  type ModelJob,
  type ModelJobInputMap,
  type ModelRouter,
  type ModelRunResult,
  type SecretScreen,
  type Store,
  type SurfaceTokenRecord,
  type TurnFacts,
  type VectorIndex,
} from '@olympus/memory-core';
import type { EngineDependencies, EngineGate } from './deps.ts';
import {
  resolveEngineDataDir,
  resolveEnginePort,
  startEngineDaemon,
  type EngineDaemon,
  type EngineDaemonConfig,
} from './daemon.ts';

const defaultSecretScreen: SecretScreen = {
  rulesVersion: 'passthrough-0',
  screen(input) {
    return {
      secret_detected: false,
      masked_title: input.title,
      masked_metadata: input.metadata,
      rules_version: 'passthrough-0',
    };
  },
};

function createEphemeralCredentialStore(): CredentialStore {
  const entries = new Map<string, CredentialRecord>();
  return {
    async get(key) {
      return entries.get(key) ?? null;
    },
    async set(key, secret, metadata?: CredentialMetadata) {
      entries.set(key, {
        key,
        secret,
        updated_at: Date.now(),
        ...(metadata ? { metadata } : {}),
      });
    },
    async delete(key) {
      return entries.delete(key);
    },
    async listKeys(prefix?: string) {
      return [...entries.keys()].filter((k) => (!prefix ? true : k.startsWith(prefix)));
    },
    async withRefreshLock(_accountId, fn) {
      return fn();
    },
  };
}

function createNoopVectorIndex(): VectorIndex {
  return {
    name: 'none',
    async upsert() {},
    async deleteByItemIds() {
      return 0;
    },
    async deleteByChunkIds() {
      return 0;
    },
    async search() {
      return [];
    },
    async stats() {
      return { count: 0, dim: null, index_version: null, estimated_bytes: 0 };
    },
    async clear() {},
  };
}

function createUnconfiguredModelRouter(): ModelRouter {
  return {
    async run<J extends ModelJob>(
      job: J,
      _input: ModelJobInputMap[J],
    ): Promise<ModelRunResult<J>> {
      throw new ModelCallError(`No model configured for ${job}`, {
        kind: 'unavailable',
        provider: 'unconfigured',
        model_short_name: 'none',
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

function createDefaultGate(): EngineGate {
  const isDenied = (caller: CallerContext): boolean =>
    !caller.sender_is_owner || caller.session_kind === 'group' || caller.session_kind === 'channel';

  return {
    buildCallerContext(token: SurfaceTokenRecord, turn: TurnFacts): CallerContext {
      return {
        ...turn,
        surface: token.surface,
        surface_token_id: token.id,
        is_secure_model_agent: token.is_secure_model_agent,
      };
    },
    mintEngineBackgroundReadScope() {
      return createPrivateReadScope('engine-background');
    },
    async list(verbs, caller, input) {
      if (isDenied(caller)) {
        return {
          status: 'done',
          kind: input.kind ?? 'items',
          items: [],
          total_matching: 0,
          next_cursor: null,
        };
      }
      return verbs.list(createPrivateReadScope(caller.surface_token_id), input);
    },
    async read(verbs, caller, input) {
      if (isDenied(caller)) {
        return { status: 'done', items: [], omitted_secure_count: 0 };
      }
      return verbs.read(createPrivateReadScope(caller.surface_token_id), input);
    },
    async search(verbs, caller, input) {
      if (isDenied(caller)) {
        return {
          status: 'done',
          hits: [],
          total_matching: 0,
          facets: { by_source: [], by_year: [], by_person: [] },
          pool_capped: false,
        };
      }
      return verbs.search(createPrivateReadScope(caller.surface_token_id), input);
    },
    async answer(verbs, caller, input) {
      if (isDenied(caller)) {
        return {
          status: 'done',
          answer: '',
          citations: [],
          model_used: 'none',
          secure: false,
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
        };
      }
      return verbs.answer(createPrivateReadScope(caller.surface_token_id), input);
    },
    async manage(caller, operation, execute, context) {
      if (isDenied(caller)) {
        return { status: 'running', call_id: 'gate-withheld' };
      }
      if (
        operation.action === 'setup' &&
        operation.op === 'set_policy' &&
        operation.secure_send_mode === 'send_it' &&
        context.currentSecureSendMode === 'ask_me_first' &&
        !(caller.surface === 'dashboard' && context.dashboardFreshTouch)
      ) {
        return {
          status: 'done',
          action: 'setup',
          summary: 'Owner approval required to lower send mode',
        };
      }
      return execute();
    },
    async listApprovals() {
      return [];
    },
    async getApproval() {
      return null;
    },
    async decideApproval(id) {
      throw new Error(`Approval "${id}" not found`);
    },
    async acknowledgeDelivery() {
      return { acknowledged: true };
    },
  };
}

const createStoreBackedVerbs: CreateVerbs = (deps) => ({
  async list(scope, input) {
    if (input.kind === 'count') {
      const counts = await deps.store.countItems(scope, input);
      return {
        status: 'done',
        kind: 'count',
        total_matching: counts.exact_count,
        exact_count: counts.exact_count,
        next_cursor: null,
      };
    }
    const page = await deps.store.listItems(scope, {
      filter: input,
      limit: input.limit ?? deps.limits.LIST_DEFAULT_LIMIT,
    });
    return {
      status: 'done',
      kind: 'items',
      items: [],
      total_matching: page.total_matching,
      next_cursor: page.next_cursor,
    };
  },
  async read() {
    return { status: 'done', items: [], omitted_secure_count: 0 };
  },
  async search() {
    return {
      status: 'done',
      hits: [],
      total_matching: 0,
      facets: { by_source: [], by_year: [], by_person: [] },
      pool_capped: false,
    };
  },
  async answer() {
    return {
      status: 'done',
      answer: '',
      citations: [],
      model_used: 'none',
      secure: false,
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
    };
  },
});

export function createDefaultEngineDependencies(dataDir: string): EngineDependencies {
  return {
    async openStore(limits: Limits): Promise<Store> {
      const mod = await import('@olympus/memory-core/store');
      const storeOptions = { secretScreen: defaultSecretScreen, limits };
      return mod.openStore(dataDir, storeOptions);
    },
    vectorIndex: createNoopVectorIndex(),
    models: createUnconfiguredModelRouter(),
    credentials: createEphemeralCredentialStore(),
    connectorRegistry: createConnectorRegistry([]),
    gate: createDefaultGate(),
    createVerbs: createStoreBackedVerbs,
  };
}

export const ENGINE_ENTRYPOINT_PATH = fileURLToPath(import.meta.url);

export async function runEngineMain(
  overrides?: Partial<EngineDaemonConfig>,
): Promise<EngineDaemon> {
  const dataDir = resolveEngineDataDir(overrides?.dataDir);
  const port = resolveEnginePort(overrides?.port);
  return startEngineDaemon({
    dataDir,
    port,
    deps: overrides?.deps ?? createDefaultEngineDependencies(dataDir),
    installSignalHandlers: overrides?.installSignalHandlers ?? true,
    onSignalStop: overrides?.onSignalStop ?? (() => {
      process.exit(0);
    }),
    ...(overrides?.engineVersion ? { engineVersion: overrides.engineVersion } : {}),
    ...(overrides?.allowedOrigins ? { allowedOrigins: overrides.allowedOrigins } : {}),
    ...(overrides?.passkeyVerifier ? { passkeyVerifier: overrides.passkeyVerifier } : {}),
    ...(overrides?.nowMs ? { nowMs: overrides.nowMs } : {}),
  });
}

const isMain =
  typeof process !== 'undefined' &&
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(ENGINE_ENTRYPOINT_PATH);

if (isMain) {
  runEngineMain().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Olympus engine failed to start: ${message}\n`);
    process.exit(1);
  });
}
