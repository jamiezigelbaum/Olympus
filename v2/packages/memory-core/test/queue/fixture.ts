import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { withTempDir } from '../../../../testkit.ts';
import { createConnectorRegistry } from '../../src/connectors/registry.ts';
import type {
  Connector,
  ConnectorContext,
  NormalizedItem,
  SourceDescriptor,
} from '../../src/contracts/connector.ts';
import type { CredentialRecord, CredentialStore } from '../../src/contracts/credential-store.ts';
import type {
  ModelJob,
  ModelJobInputMap,
  ModelRouter,
  ModelRunResult,
} from '../../src/contracts/model-provider.ts';
import type { QueueDeps } from '../../src/contracts/queue.ts';
import type { Store } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import { createElevatedReadScope, LEVEL_SECURE } from '../../src/types.ts';

export const source = 'fixture-source';
export const part = 'records';
export const epoch = 1_800_000_000_000;
export const limits = Object.freeze({
  ...DEFAULT_LIMITS,
  WORK_RETRY_BASE_MS: 5,
  WORK_RETRY_MAX_MS: 20,
  ON_ASK_FRESHNESS_WAIT_MS: 1_000,
});

export const elevatedScope = createElevatedReadScope({
  maxLevel: LEVEL_SECURE,
  callerId: 'fixture-queue',
  reason: 'exercise derived work on a synthetic store',
});

export const descriptor: SourceDescriptor = {
  sourceId: source,
  displayName: 'Fixture source',
  logoSvg: '<svg/>',
  auth: { kind: 'none' },
  capabilities: {
    folders: true,
    conversations: true,
    labels: false,
    senders: true,
    media: true,
    children: true,
  },
  ruleGroupings: ['source'],
  parts: [
    {
      partId: part,
      displayName: 'Fixture records',
      recordKind: 'text',
      freshness: { mode: 'on_ask' },
      costModel: { kind: 'free' },
    },
  ],
};

export function item(externalId: string): NormalizedItem {
  return {
    part,
    external_id: externalId,
    media_kind: 'text',
    body_text: 'A made-up field note.',
    saved_at: epoch,
  };
}

export function scriptedConnector(
  sync: (ctx: ConnectorContext) => ReturnType<Connector['sync']>,
  options: SourceDescriptor = descriptor,
): Connector {
  return { descriptor: options, sync };
}

export function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function makeCredentials(): CredentialStore {
  const values = new Map<string, CredentialRecord>();
  const locks = new Map<string, Promise<void>>();
  return {
    async get(key) {
      return values.get(key) ?? null;
    },
    async set(key, secret, metadata) {
      values.set(key, { key, secret, metadata, updated_at: epoch });
    },
    async delete(key) {
      return values.delete(key);
    },
    async listKeys(prefix = '') {
      return [...values.keys()].filter((key) => key.startsWith(prefix));
    },
    async withRefreshLock(accountId, fn) {
      const previous = locks.get(accountId);
      const next = signal();
      locks.set(accountId, next.promise);
      try {
        await previous;
        return await fn();
      } finally {
        next.resolve();
        if (locks.get(accountId) === next.promise) {
          locks.delete(accountId);
        }
      }
    },
  };
}

const models: ModelRouter = {
  async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
    if (job !== 'embed') {
      throw new Error(`Unexpected fixture model job: ${job}`);
    }
    const { items } = input as ModelJobInputMap['embed'];
    const output = {
      vectors: items.map(({ id }) => ({ id, vector: new Float32Array([1, 0]), dim: 2 })),
    } satisfies ModelRunResult<'embed'>['output'];
    return {
      job,
      output: output as unknown as ModelRunResult<J>['output'],
      model_short_name: 'fixture-model',
      provider: 'fixture-provider',
      latency_ms: 0,
      spend: { bucket: 'fixture', cost_microusd: 0 },
    };
  },
  getActiveModel: () => null,
  listJobAssignments: () => [],
};

export function queueRoots(dataDir: string): Pick<QueueDeps, 'dataDir' | 'installBinDir'> {
  return { dataDir, installBinDir: join(dataDir, 'bin') };
}

export function queueDeps(
  store: Store,
  connectors: readonly Connector[] = [],
): Omit<QueueDeps, 'dataDir' | 'installBinDir'> {
  return {
    store,
    models,
    extractors: [],
    sortStage: {
      async sort(items) {
        return {
          verdicts: items.map(({ item_id, body_hash }) => ({
            item_id,
            judged_hash: body_hash,
            level: LEVEL_SECURE,
            judge_version: 'fixture',
            model: 'fixture-model',
            reason: 'synthetic verdict',
          })),
          undecided: [],
        };
      },
    },
    connectorRegistry: createConnectorRegistry(connectors.map((connector) => connector.descriptor)),
    credentialStore: makeCredentials(),
    limits,
    elevatedScope,
    connectors,
  };
}

export function openFixtureStore(
  dir: string,
  isSecret: (body: string | null) => boolean = () => false,
): Promise<Store> {
  return openStore(dir, {
    limits,
    secretScreen: {
      rulesVersion: 'fixture-clean',
      screen(input) {
        return {
          secret_detected: isSecret(input.body_text),
          masked_title: input.title,
          masked_metadata: input.metadata,
          rules_version: 'fixture-clean',
        };
      },
    },
  });
}

export async function withStore<T>(
  test: (store: Store, dir: string) => Promise<T>,
  isSecret?: (body: string | null) => boolean,
): Promise<T> {
  return withTempDir('olympus-l11-', async (dir) => {
    const store = await openFixtureStore(dir, isSecret);
    try {
      return await test(store, dir);
    } finally {
      await store.close();
    }
  });
}

export function addAccount(store: Store, cursor = {}) {
  return store.upsertAccount({
    source,
    part,
    external_account_id: 'fixture-account',
    display_name: 'Fixture account',
    cursor_json: JSON.stringify(cursor),
  });
}

export async function storedItems(store: Store) {
  return (
    await store.listItems(elevatedScope, { filter: { source }, limit: limits.LIST_MAX_LIMIT })
  ).items;
}

export async function until(predicate: () => boolean | Promise<boolean>, reason: string) {
  const deadline = performance.now() + 2_500;
  while (!(await predicate())) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for ${reason}`);
    }
    await setImmediate();
  }
}
