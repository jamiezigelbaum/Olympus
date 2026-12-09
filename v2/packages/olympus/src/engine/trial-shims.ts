// Marked adapters for lane-to-contract mismatches discovered in the Milestone 1 trial run.
// Every item here is a finding; lane L15 starts from `main.ts` with this file removed.

import { join } from 'node:path';
import {
  loadLimitsFromDataDir,
  ModelCallError,
  type Connector,
  type ConnectorRegistryView,
  type CreateQueue,
  type CredentialStore,
  type Limits,
  type ModelSpendLedger,
  type OwnerRule,
  type OwnerRuleKind,
  type OwnerRuleTargetKind,
  type ReadScope,
  type SortStage,
  type Store,
  type StoreDeps,
} from '@olympus/memory-core';
import { openStore } from '@olympus/memory-core/store';
// TRIAL-SHIM L4/L6: @olympus/olympus/package.json omits @olympus/connector-x dependency
import { createXConnector } from '../../../../connectors/x/src/index.ts';
// TRIAL-SHIM L4/L7: @olympus/olympus/package.json omits @olympus/connector-whatsapp dependency
export { createWhatsAppConnector } from '../../../../connectors/whatsapp/src/index.ts';
// TRIAL-SHIM L4/L9: @olympus/olympus/package.json omits @olympus/extract dependency
import { createExtractRunner } from '../../../extract/src/index.ts';
// TRIAL-SHIM L4/L2: @olympus/olympus/package.json omits @olympus/lifecycle dependency
import {
  createCredentialStore,
  holdDataFolder,
  type FileCredentialStoreOptions,
} from '../../../lifecycle/src/index.ts';
// TRIAL-SHIM L0/L11: @olympus/memory-core/package.json exports omits ./connectors/ingest, ./connectors/oauth, ./connectors/spend, and ./queue
import { createIngestHandler } from '../../../memory-core/src/connectors/ingest.ts';
import { oauthAccessKey } from '../../../memory-core/src/connectors/oauth.ts';
import { utcDayString } from '../../../memory-core/src/connectors/spend.ts';
import { createQueue } from '../../../memory-core/src/queue/index.ts';
// TRIAL-SHIM L0/L2: @olympus/memory-core/package.json exports omits ./secrets
export { defaultSecretScreen } from '../../../memory-core/src/secrets/index.ts';
// TRIAL-SHIM L4/L3: @olympus/olympus/package.json omits @olympus/models dependency
export {
  createDefaultProviders,
  createModelRouter,
  embedSpaceId,
  extractPinnedArtifact,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  type ModelsRegistry,
} from '../../../models/src/index.ts';
import type { Gate, GateEngineDeps, GateModule, IngestHandler, StatusParts } from '../contracts.ts';
import { createGateBundle, createGateModule, type GateBundle } from '../gate/index.ts';
import type { NeedsYouItem, StatusSourceEntry, StatusSpendingEntry } from './api-types.ts';

export { createCredentialStore, holdDataFolder, type FileCredentialStoreOptions };

export interface TrialAccountSeed {
  readonly id: string;
  readonly source: string;
  readonly part: string;
  readonly externalAccountId: string;
}

type LegacyRuleListStore = {
  listOwnerRules(
    filter?: {
      readonly target_kind?: OwnerRuleTargetKind;
      readonly target_id?: string;
      readonly rule_kind?: OwnerRuleKind;
    } | null,
    page?: { readonly limit: number; readonly cursor?: string },
  ): Promise<
    | readonly OwnerRule[]
    | { readonly rules: readonly OwnerRule[]; readonly next_cursor: string | null }
  >;
  placeOriginal?: Store['placeOriginal'];
  applyFolderMembers?: Store['applyFolderMembers'];
};

function encodeRuleCursor(rule: OwnerRule): string {
  return Buffer.from(JSON.stringify({ created_at: rule.created_at, id: rule.id }), 'utf8').toString(
    'base64url',
  );
}

function decodeRuleCursor(cursor: string): { readonly created_at: number; readonly id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid listOwnerRules cursor');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as { created_at?: unknown }).created_at !== 'number' ||
    typeof (parsed as { id?: unknown }).id !== 'string'
  ) {
    throw new Error('Invalid listOwnerRules cursor');
  }
  return parsed as { readonly created_at: number; readonly id: string };
}

// TRIAL-SHIM L1: lane/l1 openStore omits Store.placeOriginal (A37) and Store.applyFolderMembers (A38)
// and still returns OwnerRule[] from listOwnerRules instead of Amendment 41 { rules, next_cursor }.
export async function openTrialStore(dataDir: string, deps: StoreDeps): Promise<Store> {
  const raw = await openStore(dataDir, deps);
  const legacy = raw as unknown as LegacyRuleListStore;
  const patched: Store = {
    ...raw,
    async listOwnerRules(filter, page) {
      if (
        !Number.isInteger(page.limit) ||
        page.limit < 1 ||
        page.limit > deps.limits.STORE_PAGE_ROWS
      ) {
        throw new RangeError(
          `listOwnerRules limit ${page.limit} out of bounds (STORE_PAGE_ROWS=${deps.limits.STORE_PAGE_ROWS})`,
        );
      }
      const res = await legacy.listOwnerRules(filter ?? undefined, page);
      if (!Array.isArray(res)) {
        return res as { readonly rules: readonly OwnerRule[]; readonly next_cursor: string | null };
      }
      const after = page.cursor ? decodeRuleCursor(page.cursor) : null;
      const filtered = after
        ? res.filter(
            (r) =>
              r.created_at > after.created_at ||
              (r.created_at === after.created_at && r.id > after.id),
          )
        : res;
      const slice = filtered.slice(0, page.limit);
      const last = slice.at(-1);
      const next_cursor = filtered.length > page.limit && last ? encodeRuleCursor(last) : null;
      return { rules: slice, next_cursor };
    },
    placeOriginal:
      typeof legacy.placeOriginal === 'function'
        ? legacy.placeOriginal.bind(raw)
        : async () => {
            throw new Error('TRIAL-SHIM L1: Store.placeOriginal is not implemented on lane/l1');
          },
    applyFolderMembers:
      typeof legacy.applyFolderMembers === 'function'
        ? legacy.applyFolderMembers.bind(raw)
        : async () => {
            throw new Error(
              'TRIAL-SHIM L1: Store.applyFolderMembers is not implemented on lane/l1',
            );
          },
  };
  return Object.freeze(patched);
}

// TRIAL-SHIM L6: createXConnector({ apiBaseUrl }) leaves static X_SOURCE_DESCRIPTOR.http at
// https://api.x.com, so L11 checkConnectorUrl refuses loopback xApiBaseUrl requests.
export function createTrialXConnector(apiBaseUrl?: string): Connector {
  const connector = createXConnector(apiBaseUrl ? { apiBaseUrl } : {});
  if (!apiBaseUrl) return connector;
  const origin = new URL(apiBaseUrl).origin;
  const signed = connector.descriptor.http?.signed ?? [];
  if (signed.includes(origin)) return connector;
  return {
    ...connector,
    descriptor: Object.freeze({
      ...connector.descriptor,
      http: Object.freeze({
        ...connector.descriptor.http,
        signed: Object.freeze([...signed, origin]),
      }),
    }),
  };
}

// TRIAL-SHIM L4/L2: EngineDependencies.credentials is required before startEngineDaemon loads
// limits, whereas L2 createCredentialStore requires limits at construction time.
export async function createTrialCredentialStore(
  dataDir: string,
  keyBackend?: FileCredentialStoreOptions['keyBackend'],
): Promise<CredentialStore> {
  const loaded = await loadLimitsFromDataDir(dataDir);
  return createCredentialStore({
    dataDir,
    limits: loaded.values,
    ...(keyBackend !== undefined ? { keyBackend } : {}),
  });
}

// TRIAL-SHIM L4/L12: GateEngineDeps omits store, dataDir, and dashboardBaseUrl, and GateModule.createGate
// drops GateBundle.listNeedsYou; late-bind store opened inside startEngineDaemon into createGateBundle.
export function createTrialGateModule(opts: {
  readonly getStore: () => Store;
  readonly dataDir: string;
  readonly dashboardBaseUrl: string;
  readonly onBundle: (bundle: GateBundle) => void;
}): GateModule {
  const scopeSource = createGateModule();
  return {
    mintEngineBackgroundReadScope: () => scopeSource.mintEngineBackgroundReadScope(),
    createGate(engine: GateEngineDeps): Gate {
      const bundle = createGateBundle({
        ...engine,
        store: opts.getStore(),
        dataDir: opts.dataDir,
        dashboardBaseUrl: opts.dashboardBaseUrl,
      });
      opts.onBundle(bundle);
      return bundle.gate;
    },
  };
}

// TRIAL-SHIM L0/L4/L11/L9: QueueDeps omits dataDir and installBinDir required by L11
// QueueRuntimeDeps for local connectors and helper validation, and EngineQueueExtraDeps.extractors
// is built before startEngineDaemon loads limits and creates models for L9 createExtractRunner.
export function createTrialQueueFactory(opts: {
  readonly dataDir: string;
  readonly searchPath: readonly string[];
}): CreateQueue {
  return (deps) => {
    const extractRunner = createExtractRunner({
      limits: deps.limits,
      scratchRoot: opts.dataDir,
      searchPath: opts.searchPath,
      models: deps.models,
    });
    return createQueue({
      ...deps,
      dataDir: opts.dataDir,
      installBinDir: join(opts.dataDir, 'bin'),
      extractors: [...deps.extractors, extractRunner],
    });
  };
}

// TRIAL-SHIM L13: sort stage is not yet implemented; QueueDeps.sortStage is required, so throw a
// retryable unavailable ModelCallError to leave judging owed without busy-looping.
export function createMissingSortStage(): SortStage {
  return {
    async sort() {
      throw new ModelCallError('sort stage is not implemented (lane L13)', {
        kind: 'unavailable',
        provider: 'none',
        model_short_name: 'none',
        retryable: true,
      });
    },
  };
}

// TRIAL-SHIM L4/L11: EngineDependencies.ingest is required before startEngineDaemon opens store
// and loads limits, whereas L11 createIngestHandler requires { store, limits }.
export function createLateIngestHandler(
  getDeps: () => { readonly store: Store; readonly limits: Limits },
): IngestHandler {
  return {
    async ingest(envelope, batch, token) {
      const handler = createIngestHandler(getDeps());
      return handler.ingest(envelope, batch, token);
    },
  };
}

// TRIAL-SHIM L4: EngineDependencies.statusParts has no lane factory and is required before
// startEngineDaemon opens store, loads limits, mints elevatedScope, and creates gate.
export function createTrialStatusParts(opts: {
  readonly getStore: () => Store;
  readonly getScope: () => ReadScope;
  readonly getLimits: () => Limits;
  readonly getNeedsYou: () => readonly NeedsYouItem[];
}): StatusParts {
  return {
    async sources(): Promise<readonly StatusSourceEntry[]> {
      const store = opts.getStore();
      const scope = opts.getScope();
      const accounts = await store.listAccounts();
      return Promise.all(
        accounts.map(async (account): Promise<StatusSourceEntry> => {
          const [counts, cov] = await Promise.all([
            store.countItems(scope, { account_id: account.id }),
            store.getCoverageStats(scope, { account_id: account.id }),
          ]);
          return {
            account_id: account.id,
            source: account.source,
            part: account.part,
            display_name: account.display_name,
            status: account.status,
            last_success_at: account.last_success_at,
            item_count: counts.exact_count,
            pending_extract: cov.pending_extract_count,
            pending_judge: cov.pending_judge_count,
            parked_failures: cov.parked_failure_count,
          };
        }),
      );
    },
    async needsYou(): Promise<readonly NeedsYouItem[]> {
      return opts.getNeedsYou();
    },
    async spending(): Promise<readonly StatusSpendingEntry[]> {
      const store = opts.getStore();
      const limits = opts.getLimits();
      const dayUtc = utcDayString(Date.now());
      const rows = await store.listSpending({ day_utc: dayUtc, limit: limits.LIST_MAX_LIMIT });
      const byBucket = new Map<string, number>();
      for (const row of rows) {
        byBucket.set(row.bucket, (byBucket.get(row.bucket) ?? 0) + row.cost_microusd);
      }
      return [...byBucket.entries()].map(([bucket, spent_microusd]) => ({
        bucket,
        day_utc: dayUtc,
        spent_microusd,
        cap_microusd: null,
        cap_reached: false,
      }));
    },
    async downloadingModels(): Promise<number> {
      return 0;
    },
    async estimatedRemainingMs(): Promise<number | null> {
      return null;
    },
  };
}

export function createStoreSpendLedger(getStore: () => Store, limits: Limits): ModelSpendLedger {
  return {
    async checkDailyCap(bucket, dayUtc) {
      const spent = await getStore().getDailySpending(bucket, dayUtc);
      const cap = limits.PROVIDER_DAILY_CAP_MICROUSD;
      return {
        allowed: spent.total_microusd < cap,
        bucket,
        spent_microusd: spent.total_microusd,
        cap_microusd: cap,
      };
    },
    async recordSpend(entry) {
      await getStore().recordSpending({
        bucket: entry.bucket,
        job: entry.job,
        model_short_name: entry.model_short_name,
        day_utc: entry.day_utc,
        cost_microusd: entry.cost_microusd,
        units: entry.units,
      });
    },
  };
}

// TRIAL-SHIM L4/trial: no setup connect_source executor exists yet; seed fixture accounts passed
// via StartEngineOptions.accounts and a synthetic OAuth access token for oauth2 fixture accounts.
export async function seedTrialAccounts(opts: {
  readonly store: Store;
  readonly credentials: CredentialStore;
  readonly registry: ConnectorRegistryView;
  readonly accounts: readonly TrialAccountSeed[];
}): Promise<void> {
  for (const account of opts.accounts) {
    const existing = await opts.store.getAccount(account.id);
    if (!existing) {
      await opts.store.upsertAccount({
        id: account.id,
        source: account.source,
        part: account.part,
        external_account_id: account.externalAccountId,
        display_name: account.id,
        status: 'active',
      });
    }
    const descriptor = opts.registry.find(account.source);
    if (descriptor?.auth.kind === 'oauth2') {
      const key = oauthAccessKey(account.id);
      if (!(await opts.credentials.get(key))) {
        await opts.credentials.set(key, 'trial-synthetic-access-token', { account_id: account.id });
      }
    }
  }
}
