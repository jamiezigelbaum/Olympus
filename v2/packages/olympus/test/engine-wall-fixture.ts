import { DEFAULT_LIMITS, type Limits, type Store, type TurnFacts } from '@olympus/memory-core';
import {
  EngineApiError,
  type Gate,
  type GateEngineDeps,
  type GateModule,
  type StatusParts,
} from '../src/contracts.ts';
import { startEngineDaemon, type EngineDaemonConfig } from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
} from './engine-test-helpers.ts';

export const turn: TurnFacts = {
  session_id: 'fixture-session',
  turn_id: 'fixture-turn',
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: true,
  approval_channel: 'openclaw_card',
};

export const emptyStatus: StatusParts = {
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

function refuse(): never {
  throw new EngineApiError('forbidden', 'Fixture gate refused');
}

export const refusingGate = {
  list: refuse,
  read: refuse,
  search: refuse,
  answer: refuse,
  manage: refuse,
  listApprovals: refuse,
  getApproval: refuse,
  decideApproval: refuse,
  acknowledgeDelivery: refuse,
  checkApproval: refuse,
  needsYou: refuse,
} satisfies Gate & { checkApproval: () => never };

type Dependencies = EngineDaemonConfig['deps'];

type WallOptions = {
  createGate?: (deps: GateEngineDeps) => Gate;
  dependencies?: (deps: Dependencies) => Dependencies;
  statusParts?: StatusParts;
  onLimits?: (part: string, limits: Limits) => void;
  restart?: () => void;
  onClose?: () => void;
  onQueueStart?: () => Promise<void>;
};

export async function startFixture(dataDir: string, options: WallOptions = {}) {
  const { deps } = createFakeEngineHarness({ dataDir });
  // These HTTP tests exercise no store operations. Unexpected calls to the fake fail.
  const store = {
    async close() {
      options.onClose?.();
    },
  } as Store;
  const gateModule: GateModule = {
    mintEngineBackgroundReadScope: deps.gate.mintEngineBackgroundReadScope,
    createGate(engine) {
      return (
        options.createGate?.(engine) ?? {
          ...refusingGate,
          async manage(caller, operation, callId) {
            const context = {
              ...turn,
              ...caller.turn,
              surface: caller.token.surface,
              surface_token_id: caller.token.id,
              is_secure_model_agent: caller.token.is_secure_model_agent,
            };
            const executor = engine.executors.find((part) => part.handles(operation));
            if (!executor) {
              throw new EngineApiError('not_found', 'No fixture executor for this operation');
            }
            const result = await executor.execute(operation, context, 'none', callId);
            if (result.status === 'settled') return result.outcome;
            throw new EngineApiError('approval_required', 'Fixture settings require a tap');
          },
        }
      );
    },
  };
  const shared = {
    ...deps,
    async openStore(limits: Limits) {
      options.onLimits?.('store', limits);
      return store;
    },
    createModels(limits: Limits) {
      options.onLimits?.('router', limits);
      return deps.models;
    },
    createVerbs(input: Parameters<Dependencies['createVerbs']>[0]) {
      options.onLimits?.('verbs', input.limits);
      return deps.createVerbs(input);
    },
    queue: {
      ...deps.queue!,
      createQueue(input: Parameters<NonNullable<Dependencies['queue']>['createQueue']>[0]) {
        options.onLimits?.('queue', input.limits);
        const queue = deps.queue!.createQueue(input);
        return {
          ...queue,
          async start() {
            await options.onQueueStart?.();
            await queue.start();
          },
        };
      },
    },
  };
  const configured = options.dependencies?.(shared) ?? shared;
  const install = await allocateTestInstall(dataDir);
  const config = {
    ...install,
    holdDataFolder: createMemoryFolderHolder(),
    installSignalHandlers: options.onClose !== undefined,
    restart: options.restart,
    deps: {
      ...configured,
      // Amendment 11 extends the startup boundary. The old gate lets today's routes run.
      gate: { ...configured.gate, ...gateModule },
      statusParts: () => options.statusParts ?? emptyStatus,
    },
  };
  return startEngineDaemon(config);
}

export async function inFixture<T>(
  dir: string,
  fn: (engine: Awaited<ReturnType<typeof startFixture>>) => Promise<T>,
  options?: WallOptions,
): Promise<T> {
  const engine = await startFixture(dir, options);
  try {
    return await fn(engine);
  } finally {
    await engine.stop();
  }
}

export function endpoint(
  url: string,
  path: string,
  token?: string,
  body?: unknown,
  cookie?: string,
) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (cookie) headers.set('Cookie', cookie);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS),
  });
}

export async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}
