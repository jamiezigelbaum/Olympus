// L15 composition root: wires all Olympus 2.0 packages into one running engine process.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { appleMessagesConnector } from '@olympus/connector-apple-messages';
import { archiveImportsConnector } from '@olympus/connector-archive-imports';
import { dropboxConnector } from '@olympus/connector-dropbox';
import { evernoteConnector } from '@olympus/connector-evernote';
import { gdriveConnector } from '@olympus/connector-gdrive';
import { gmailConnector } from '@olympus/connector-gmail';
import { createLocalFilesHelperTable, localFilesConnector } from '@olympus/connector-local-files';
import { readwiseConnector } from '@olympus/connector-readwise';
import { createTelegramHelperTable, telegramConnector } from '@olympus/connector-telegram';
import { createWhatsAppHelperTable, whatsappConnector } from '@olympus/connector-whatsapp';
import { xConnector } from '@olympus/connector-x';
import { createDashboardHandler, type DashboardAuditEntry } from '@olympus/dashboard';
import {
  createBuiltInDocumentReaders,
  createExtractRunner,
  createPdfExtractor,
} from '@olympus/extract';
import {
  buildServerTunnelPlan,
  checkForUpdate,
  createCredentialStore,
  createEncryptedBackup,
  deleteSourceData,
  exportAllData,
  holdDataFolder,
  runUpdateNow,
} from '@olympus/lifecycle';
import {
  createConnectorRegistry,
  makeIndexVersion,
  type Connector,
  type CredentialStore,
  type Limits,
  type ModelProvider,
  type ModelRouter,
  type ModelSpendLedger,
  type ReadScope,
  type Store,
} from '@olympus/memory-core';
import { createIngestHandler } from '@olympus/memory-core/connectors/ingest';
import { createQueue } from '@olympus/memory-core/queue';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { createVerbs } from '@olympus/memory-core/verbs';
import {
  createDefaultProviders,
  createModelRouter,
  embedSpaceId,
  loadModelsRegistry,
  LocalRunnerSupervisor,
  type ModelsRegistry,
} from '@olympus/models';
import {
  EngineApiError,
  type ManageExecutor,
  type PolicyReader,
  type StatusParts,
} from '../contracts.ts';
import { createGateModule } from '../gate/index.ts';
import { ENV_DASHBOARD_BASE_URL, resolveInstall } from '../install-defaults.ts';
import { createPeopleExecutor, createSortStage, inspectItemPrivacy } from '../privacy/index.ts';
import { createSourceOperations } from '../sources/index.ts';
import {
  ENGINE_V1_ROUTES,
  type ManageOperation,
  type StatusSourceEntry,
  type StatusSpendingEntry,
} from './api-types.ts';
import { startEngineDaemon, type EngineDaemon } from './daemon.ts';
import type {
  EngineCredentialsDeps,
  EngineDependencies,
  EngineModelsContext,
  HoldDataFolder,
} from './deps.ts';

export interface ComposeEngineOptions {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly dashboardBaseUrl?: string;
  readonly homeDir?: string;
  readonly installBinDir?: string;
  readonly searchPath?: readonly string[];
  readonly connectors?: readonly Connector[];
  readonly credentials?: (
    deps: EngineCredentialsDeps,
  ) => CredentialStore | Promise<CredentialStore>;
  readonly createModels?: (
    limits: Limits,
    ctx: EngineModelsContext,
  ) => ModelRouter | Promise<ModelRouter>;
  readonly providers?: (ctx: {
    readonly limits: Limits;
    readonly dataDir: string;
    readonly registry: ModelsRegistry;
    readonly supervisor: LocalRunnerSupervisor;
  }) => readonly ModelProvider[];
  readonly holdDataFolder?: HoldDataFolder;
  readonly installSignalHandlers?: boolean;
  readonly onSignalStop?: () => void;
  readonly diagnosticLog?: boolean;
  readonly engineVersion?: string;
  readonly updateReleaseUrl?: string;
  readonly updateCommand?: readonly [string, ...string[]];
  readonly nowMs?: () => number;
}

function utcDay(nowMs: () => number): string {
  return new Date(nowMs()).toISOString().slice(0, 10);
}

function createStoreSpendLedger(
  store: Store,
  getPolicy: () => PolicyReader | null,
): ModelSpendLedger {
  return {
    async checkDailyCap(bucket, dayUtc) {
      const daily = await store.getDailySpending(bucket, dayUtc);
      const cap = getPolicy()?.get().spending_caps_microusd[bucket] ?? null;
      return {
        allowed: cap === null || daily.total_microusd < cap,
        bucket,
        spent_microusd: daily.total_microusd,
        cap_microusd: cap,
      };
    },
    async recordSpend(entry) {
      await store.recordSpending({
        bucket: entry.bucket,
        day_utc: entry.day_utc,
        cost_microusd: entry.cost_microusd,
        units: entry.units,
      });
    },
  };
}

function createInspectItemExecutor(store: Store, scope: ReadScope): ManageExecutor {
  return {
    handles(op: ManageOperation): boolean {
      return op.action === 'privacy' && op.op === 'inspect_item';
    },
    async execute(op, _caller, tap) {
      if (op.action !== 'privacy' || op.op !== 'inspect_item') {
        throw new EngineApiError('bad_request', 'Unsupported operation.');
      }
      if (tap === 'check') return { status: 'no_tap_needed' };
      const itemId = op.item_id?.trim() ?? '';
      if (!itemId) {
        throw new EngineApiError('bad_request', 'inspect_item requires item_id.');
      }
      const res = await inspectItemPrivacy(store, scope, itemId);
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'privacy',
          summary: res.summary,
          detail: res.detail as unknown as Readonly<Record<string, unknown>>,
        },
      };
    },
  };
}

const LIFECYCLE_OPS = new Set([
  'delete_source',
  'check_update',
  'update_now',
  'backup',
  'export_all',
  'tunnel_info',
]);

function createLifecycleExecutor(
  execDeps: {
    readonly dataDir: string;
    readonly port: number;
    readonly limits: Limits;
    readonly store: Store;
    readonly credentials: CredentialStore;
    readonly nowMs: () => number;
  },
  engineVersion: string,
  updateReleaseUrl?: string,
  updateCommand?: readonly [string, ...string[]],
): ManageExecutor {
  return {
    handles(op: ManageOperation): boolean {
      return op.action === 'setup' && LIFECYCLE_OPS.has(op.op);
    },
    async execute(op, _caller, tap) {
      if (op.action !== 'setup' || !LIFECYCLE_OPS.has(op.op)) {
        throw new EngineApiError('bad_request', 'Unsupported lifecycle operation.');
      }
      if (op.op === 'check_update') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const res = await checkForUpdate({
          currentVersion: engineVersion,
          releaseUrl: updateReleaseUrl,
          limits: execDeps.limits,
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary: res.message,
            detail: res as unknown as Readonly<Record<string, unknown>>,
          },
        };
      }
      if (op.op === 'tunnel_info') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const plan = buildServerTunnelPlan({
          sshHost: op.ssh_host ?? '',
          remotePort: execDeps.port,
          localPort: op.local_port,
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary: `Run on your laptop: ${plan.command} (then open ${plan.dashboard_url})`,
            detail: plan as unknown as Readonly<Record<string, unknown>>,
          },
        };
      }
      if (tap === 'check') return { status: 'no_tap_needed' };
      if (op.op === 'update_now') {
        const res = await runUpdateNow({
          currentVersion: engineVersion,
          releaseUrl: updateReleaseUrl,
          updateCommand,
          limits: execDeps.limits,
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary: res.message,
            detail: res as unknown as Readonly<Record<string, unknown>>,
          },
        };
      }
      if (op.op === 'delete_source') {
        let source = op.source?.trim() ?? '';
        const accountId = op.account_id?.trim() || undefined;
        if (!source && accountId) {
          source = (await execDeps.store.getAccount(accountId))?.source ?? '';
        }
        if (!source) {
          throw new EngineApiError(
            'bad_request',
            'delete_source requires source or valid account_id.',
          );
        }
        const res = await deleteSourceData({
          store: execDeps.store,
          source,
          accountId,
          removeAccounts: op.remove_accounts,
          credentialStore: execDeps.credentials,
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary: `Deleted ${res.deleted_items} indexed item(s) for ${res.source}.`,
            detail: res as unknown as Readonly<Record<string, unknown>>,
          },
        };
      }
      if (op.op === 'backup') {
        const res = await createEncryptedBackup({
          dataDir: execDeps.dataDir,
          outputPath: op.output_path ?? '',
          passphrase: op.passphrase ?? '',
          snapshotDb: execDeps.store.snapshotTo
            ? (destPath) => execDeps.store.snapshotTo!(destPath)
            : undefined,
          includeCredentials: op.include_credentials,
          includeMedia: op.include_media,
          nowMs: execDeps.nowMs,
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'setup',
            summary: `Encrypted backup written to ${res.output_path} (${res.bytes} bytes). ${res.secret_purge_notice}`,
            detail: res as unknown as Readonly<Record<string, unknown>>,
          },
        };
      }
      const res = await exportAllData({
        store: execDeps.store,
        outDir: op.out_dir ?? '',
        nowMs: execDeps.nowMs,
      });
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'setup',
          summary: `Exported ${res.items} non-Secret item(s) to ${res.out_dir}.`,
          detail: res as unknown as Readonly<Record<string, unknown>>,
        },
      };
    },
  };
}

export function composeEngineDependencies(options: ComposeEngineOptions): {
  readonly deps: EngineDependencies;
  readonly stopRunners: () => Promise<void>;
} {
  const connectors = options.connectors ?? [
    xConnector,
    whatsappConnector,
    gmailConnector,
    dropboxConnector,
    gdriveConnector,
    telegramConnector,
    localFilesConnector,
    readwiseConnector,
    evernoteConnector,
    appleMessagesConnector,
    archiveImportsConnector,
  ];
  const connectorRegistry = createConnectorRegistry(connectors.map((c) => c.descriptor));
  const searchPath = options.searchPath ?? [];
  const supervisors: LocalRunnerSupervisor[] = [];
  let activePolicy: PolicyReader | null = null;
  let sourcesCache: {
    readonly at: number;
    readonly durationMs: number;
    readonly entries: readonly StatusSourceEntry[];
  } | null = null;
  let sourcesRefreshInFlight: Promise<readonly StatusSourceEntry[]> | null = null;
  let sourcesRefreshDirty = false;
  const SOURCES_CACHE_TTL_MS = 30_000; // number-ok: 30s stale-while-revalidate cache for heavy per-account status scans
  const SOURCES_SLOW_SQL_MS = 50; // number-ok: serve stale-while-revalidate when per-account scans exceed 50ms
  const invalidateSourcesCache = () => {
    if (!sourcesCache || sourcesCache.durationMs < SOURCES_SLOW_SQL_MS) {
      sourcesCache = null;
    } else {
      sourcesRefreshDirty = true;
    }
  };

  const deps: EngineDependencies = {
    credentials:
      options.credentials ??
      (async ({ dataDir, limits }) => createCredentialStore({ dataDir, limits })),

    openStore: async (limits) =>
      openStore(options.dataDir, {
        limits,
        secretScreen: createSecretScreen(),
        onSlowSql: (name, durationMs) => {
          console.error(`[olympus-engine] slow-sql ${name} ${Math.round(durationMs)}ms`);
        },
      }),

    createModels: async (limits, ctx) => {
      let router: ModelRouter;
      if (options.createModels) {
        router = await options.createModels(limits, ctx);
      } else {
        const registry = await loadModelsRegistry({ dataDir: ctx.dataDir });
        const llamaServerBin = process.env.OLYMPUS_LLAMA_SERVER_BIN?.trim() || undefined;
        const supervisor = new LocalRunnerSupervisor({
          limits,
          modelsDir: join(ctx.dataDir, 'models'),
          ...(llamaServerBin ? { llamaServerBin } : {}),
          now: ctx.nowMs,
        });
        supervisors.push(supervisor);
        const serverBaseUrl = process.env.OLYMPUS_MODEL_SERVER_URL?.trim();
        const serverApiKey = process.env.OLYMPUS_MODEL_SERVER_API_KEY?.trim() || undefined;
        const providers = options.providers
          ? options.providers({ limits, dataDir: ctx.dataDir, registry, supervisor })
          : createDefaultProviders({
              local: { supervisor, limits },
              ...(serverBaseUrl
                ? { server: { baseUrl: serverBaseUrl, apiKey: serverApiKey, limits } }
                : {}),
            });
        const spending = createStoreSpendLedger(ctx.store, () => activePolicy);
        router = createModelRouter({
          registry,
          providers,
          limits,
          spending,
          now: ctx.nowMs,
        });
      }
      const embedSpec =
        router.getActiveModel('embed') ??
        router.listJobAssignments().find((a) => a.job === 'embed')?.chain[0] ??
        null;
      if (embedSpec) {
        let spaceId: string;
        try {
          spaceId = embedSpaceId(embedSpec);
        } catch {
          spaceId = `${embedSpec.provider}:${embedSpec.short_name}`;
        }
        const version = makeIndexVersion(spaceId);
        if ((await ctx.store.getActiveIndexVersion()) !== version) {
          await ctx.store.setActiveIndexVersion(version);
        }
      }
      return router;
    },

    connectorRegistry,
    gate: createGateModule(),

    createSortStage: (sortDeps) => {
      activePolicy = sortDeps.policy;
      return createSortStage({
        models: sortDeps.models,
        limits: sortDeps.limits,
        getPolicyPrompt: () => sortDeps.policy.get().policy_prompt,
      });
    },

    queue: {
      createQueue: (queueDeps) => {
        const binDir = queueDeps.installBinDir ?? join(options.dataDir, 'bin');
        const bundledTgPython = join(binDir, 'telegram-python');
        const telegramPython = existsSync(bundledTgPython) ? bundledTgPython : 'python3';
        return createQueue({
          ...queueDeps,
          helpers: {
            ...createWhatsAppHelperTable(binDir),
            ...createTelegramHelperTable(binDir, telegramPython),
            ...createLocalFilesHelperTable(binDir),
          },
        });
      },
      deps: {
        dataDir: options.dataDir,
        installBinDir: options.installBinDir ?? join(options.dataDir, 'bin'),
        connectors,
        extractors: (extractDeps) => [
          createPdfExtractor({
            limits: extractDeps.limits,
            scratchRoot: extractDeps.dataDir,
            searchPath,
          }),
          createExtractRunner({
            limits: extractDeps.limits,
            scratchRoot: extractDeps.dataDir,
            searchPath,
            models: extractDeps.models,
            readers: createBuiltInDocumentReaders(),
          }),
        ],
      },
    },

    createVerbs: (verbDeps) => createVerbs(verbDeps),

    createExecutors: (execDeps) => {
      activePolicy = execDeps.policy;
      const sourceOps = createSourceOperations({
        store: execDeps.store,
        readScope: execDeps.elevatedScope,
        credentialStore: execDeps.credentials,
        queue: execDeps.queue,
        limits: execDeps.limits,
        connectorRegistry: execDeps.connectorRegistry,
        dashboardBaseUrl: execDeps.dashboardBaseUrl,
        host: execDeps.host,
        port: execDeps.port,
        signInCallbackPath: ENGINE_V1_ROUTES.signInCallback,
        signInOpenPath: ENGINE_V1_ROUTES.signInOpen,
        nowMs: execDeps.nowMs,
        connectors,
      });
      const wrapSourceInvalidation = (inner: ManageExecutor): ManageExecutor => ({
        handles: (op) => inner.handles(op),
        async execute(op, caller, tap, callId) {
          const res = await inner.execute(op, caller, tap, callId);
          const isReadOnlySetup = op.action === 'setup' && op.op === 'list_folder_tree';
          if (tap !== 'check' && res.status === 'settled' && !isReadOnlySetup) {
            invalidateSourcesCache();
          }
          return res;
        },
      });
      const releaseUrl = options.updateReleaseUrl ?? process.env.OLYMPUS_UPDATE_RELEASE_URL?.trim();
      return {
        executors: [
          wrapSourceInvalidation(sourceOps.executor),
          createInspectItemExecutor(execDeps.store, execDeps.elevatedScope),
          createPeopleExecutor({
            store: execDeps.store,
            readScope: execDeps.elevatedScope,
            limits: execDeps.limits,
          }),
          wrapSourceInvalidation(
            createLifecycleExecutor(
              execDeps,
              options.engineVersion ?? '2.0.0',
              releaseUrl,
              options.updateCommand,
            ),
          ),
        ],
        signInDoor: {
          openSignIn: (input) => sourceOps.signInDoor.openSignIn(input),
          async completeCallback(input) {
            const res = await sourceOps.signInDoor.completeCallback(input);
            if (res === 'done') invalidateSourcesCache();
            return res;
          },
          async storeSecret(input) {
            await sourceOps.signInDoor.storeSecret(input);
            invalidateSourcesCache();
          },
        },
      };
    },

    ingest: (postDeps) =>
      createIngestHandler({
        store: postDeps.store,
        limits: postDeps.limits,
      }),

    statusParts: (postDeps): StatusParts => {
      const computeSources = (
        yieldBetweenAccounts: boolean,
      ): Promise<readonly StatusSourceEntry[]> => {
        if (sourcesRefreshInFlight) return sourcesRefreshInFlight;
        const started = postDeps.nowMs();
        const run = (async (): Promise<readonly StatusSourceEntry[]> => {
          const accounts = await postDeps.store.listAccounts();
          const entries: StatusSourceEntry[] = [];
          for (const acct of accounts) {
            if (yieldBetweenAccounts) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 0);
                if (typeof t === 'object' && t && 'unref' in t) t.unref();
              });
            }
            const [count, cov, convProbe, folderProbe, oldestProbe, newestProbe] =
              await Promise.all([
                postDeps.store.countItems(postDeps.elevatedScope, {
                  account_id: acct.id,
                }),
                postDeps.store.getCoverageStats(postDeps.elevatedScope, {
                  account_id: acct.id,
                }),
                postDeps.store.listConversations(postDeps.elevatedScope, {
                  filter: { account_id: acct.id },
                  limit: 1,
                }),
                postDeps.store.listFolders(postDeps.elevatedScope, {
                  filter: { account_id: acct.id },
                  limit: 1,
                }),
                postDeps.store.listItems(postDeps.elevatedScope, {
                  filter: { account_id: acct.id },
                  sort: 'oldest_authored',
                  limit: 1,
                }),
                postDeps.store.listItems(postDeps.elevatedScope, {
                  filter: { account_id: acct.id },
                  sort: 'newest_authored',
                  limit: 1,
                }),
              ]);
            entries.push({
              account_id: acct.id,
              source: acct.source,
              part: acct.part,
              display_name: acct.display_name,
              status: acct.status,
              last_success_at: acct.last_success_at,
              item_count: count.exact_count,
              pending_extract: cov.pending_extract_count,
              pending_judge: cov.pending_judge_count,
              parked_failures: cov.parked_failure_count,
              oldest_authored_at: oldestProbe.items[0]?.authored_at ?? null,
              newest_authored_at: newestProbe.items[0]?.authored_at ?? null,
              has_conversations: convProbe.conversations.length > 0,
              has_folders: folderProbe.folders.length > 0,
            });
          }
          const doneAt = postDeps.nowMs();
          sourcesCache = {
            at: doneAt,
            durationMs: Math.max(0, doneAt - started),
            entries,
          };
          sourcesRefreshDirty = false;
          return entries;
        })();
        sourcesRefreshInFlight = run;
        void run.finally(() => {
          if (sourcesRefreshInFlight === run) sourcesRefreshInFlight = null;
        });
        return run;
      };

      const scheduleSourcesRefresh = () => {
        if (sourcesRefreshInFlight) return;
        const t = setTimeout(() => {
          void computeSources(true).catch(() => undefined);
        }, 0);
        if (typeof t === 'object' && t && 'unref' in t) t.unref();
      };

      // Pre-warm once in the background after startup so the first dashboard click is instant.
      scheduleSourcesRefresh();

      return {
        async sources(): Promise<readonly StatusSourceEntry[]> {
          const now = postDeps.nowMs();
          if (sourcesCache) {
            const fresh = !sourcesRefreshDirty && now - sourcesCache.at < SOURCES_CACHE_TTL_MS;
            if (fresh) return sourcesCache.entries;
            if (sourcesCache.durationMs >= SOURCES_SLOW_SQL_MS) {
              // Merge fast live account rows (0ms) with cached per-account counts so newly
              // connected, renamed, or disconnected sources appear immediately without blocking.
              const liveAccounts = await postDeps.store.listAccounts();
              const cachedById = new Map(sourcesCache.entries.map((e) => [e.account_id, e]));
              const merged: StatusSourceEntry[] = liveAccounts.map((acct) => {
                const prev = cachedById.get(acct.id);
                return {
                  account_id: acct.id,
                  source: acct.source,
                  part: acct.part,
                  display_name: acct.display_name,
                  status: acct.status,
                  last_success_at: acct.last_success_at,
                  item_count: prev?.item_count ?? 0,
                  pending_extract: prev?.pending_extract ?? 0,
                  pending_judge: prev?.pending_judge ?? 0,
                  parked_failures: prev?.parked_failures ?? 0,
                  oldest_authored_at: prev?.oldest_authored_at ?? null,
                  newest_authored_at: prev?.newest_authored_at ?? null,
                };
              });
              scheduleSourcesRefresh();
              return merged;
            }
          }
          return computeSources(false);
        },

        async spending(): Promise<readonly StatusSpendingEntry[]> {
          const day = utcDay(postDeps.nowMs);
          const caps = postDeps.policy.get().spending_caps_microusd;
          const rows = await postDeps.store.listSpending({
            day_utc: day,
            limit: postDeps.limits.LIST_MAX_LIMIT,
          });
          const totals = new Map<string, number>();
          for (const r of rows) {
            totals.set(r.bucket, (totals.get(r.bucket) ?? 0) + r.cost_microusd);
          }
          const buckets = new Set<string>([...Object.keys(caps), ...totals.keys()]);
          return [...buckets].sort().map((bucket) => {
            const spent = totals.get(bucket) ?? 0;
            const cap = caps[bucket] ?? null;
            return {
              bucket,
              day_utc: day,
              spent_microusd: spent,
              cap_microusd: cap,
              cap_reached: cap !== null && spent >= cap,
            };
          });
        },

        async downloadingModels(): Promise<number> {
          return 0;
        },

        async estimatedRemainingMs(): Promise<number | null> {
          return null;
        },
      };
    },
  };

  return {
    deps,
    stopRunners: async () => {
      for (const sup of supervisors) {
        await sup.stopAll();
      }
    },
  };
}

async function readRecentAuditEntries(
  dataDir: string,
  limit: number,
): Promise<readonly DashboardAuditEntry[]> {
  try {
    const raw = await readFile(join(dataDir, 'audit.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean);
    const slice = lines.slice(-Math.max(1, limit)).reverse();
    const out: DashboardAuditEntry[] = [];
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line) as Partial<DashboardAuditEntry>;
        if (
          typeof parsed.ts === 'number' &&
          typeof parsed.surface === 'string' &&
          typeof parsed.event === 'string' &&
          typeof parsed.mode === 'string'
        ) {
          out.push({
            ts: parsed.ts,
            mode: parsed.mode,
            surface: parsed.surface,
            event: parsed.event,
            ...(Array.isArray(parsed.item_ids) ? { item_ids: parsed.item_ids } : {}),
            ...(typeof parsed.chars === 'number' ? { chars: parsed.chars } : {}),
          });
        }
      } catch {
        // Ignore malformed tail lines.
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function startComposedEngine(options: ComposeEngineOptions): Promise<EngineDaemon> {
  const { deps, stopRunners } = composeEngineDependencies(options);
  let liveDaemon: EngineDaemon | null = null;
  let dashTokenPromise: Promise<{ readonly token: string; readonly id: string }> | null = null;

  const getDashboardToken = async (): Promise<string> => {
    if (!dashTokenPromise) {
      dashTokenPromise = (async () => {
        const d = liveDaemon;
        if (!d) throw new Error('Engine is not started yet');
        const issued = await d.tokens.issue({
          surface: 'dashboard',
          label: 'Built-in Dashboard',
        });
        return { token: issued.token, id: issued.record.id };
      })();
    }
    return (await dashTokenPromise).token;
  };

  const dashboardHandler = createDashboardHandler({
    getEngineUrl: () => {
      if (!liveDaemon) throw new Error('Engine is not started yet');
      return liveDaemon.url;
    },
    getDashboardToken,
    getPolicySnapshot: () => {
      const p = liveDaemon?.policy.get();
      return {
        secure_send_mode: p?.secure_send_mode ?? 'ask_me_first',
        policy_prompt: p?.policy_prompt ?? '',
      };
    },
    readAuditEntries: (limit) => readRecentAuditEntries(options.dataDir, limit),
    nowMs: options.nowMs,
  });

  const daemon = await startEngineDaemon({
    dataDir: options.dataDir,
    host: options.host,
    port: options.port,
    dashboardBaseUrl: options.dashboardBaseUrl ?? `http://${options.host}:${options.port}`,
    homeDir: options.homeDir,
    holdDataFolder: options.holdDataFolder ?? holdDataFolder,
    installSignalHandlers: options.installSignalHandlers,
    onSignalStop: options.onSignalStop,
    diagnosticLog: options.diagnosticLog,
    dashboardHandler,
    nowMs: options.nowMs,
    deps,
  });
  liveDaemon = daemon;

  return {
    ...daemon,
    async stop() {
      try {
        if (dashTokenPromise) {
          const minted = await dashTokenPromise.catch(() => null);
          if (minted) {
            await daemon.tokens.revoke(minted.id).catch(() => undefined);
          }
        }
        await daemon.stop();
      } finally {
        await stopRunners();
      }
    },
  };
}

if (import.meta.main) {
  const home = homedir();
  const resolved = resolveInstall(
    {},
    {
      platform: process.platform === 'darwin' ? 'darwin' : 'linux',
      home,
      env: process.env,
    },
  );
  const searchPath = (process.env.PATH ?? '').split(delimiter).filter((p) => isAbsolute(p));
  const rawDiag = (process.env.OLYMPUS_DIAGNOSTIC_LOG ?? '').trim().toLowerCase();
  const diagnosticLog = rawDiag === '1' || rawDiag === 'true';
  const rawDashBase = process.env[ENV_DASHBOARD_BASE_URL]?.trim();
  const dashboardBaseUrl = rawDashBase ? rawDashBase.replace(/\/+$/, '') : undefined;
  const engine = await startComposedEngine({
    dataDir: resolved.dataDir,
    host: resolved.host,
    port: resolved.port,
    ...(dashboardBaseUrl ? { dashboardBaseUrl } : {}),
    homeDir: home,
    searchPath,
    diagnosticLog,
    installSignalHandlers: true,
    onSignalStop: () => process.exit(0),
  });
  console.log(
    `[olympus-engine] listening on ${engine.url} (dataDir=${engine.dataDir}${
      dashboardBaseUrl ? ` dashboard=${dashboardBaseUrl}` : ''
    })`,
  );
}
