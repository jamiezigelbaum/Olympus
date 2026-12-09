// L0 unit tests for limits, levels, runtime-minted ReadScope, ModelCallError, connector registry,
// and testkit dual-runtime support. Runs green under both `bun test` and `node --test`.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  runtime,
  test,
  withTempDir,
} from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  FORWARDED_ORIGIN_UNKNOWN,
  LEVELS,
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  LIMITS_MAX_COUNT,
  ModelCallError,
  OWNER_TAP_TO_RAISE_LIMITS,
  assertLimitsCountWithinCap,
  assertMintedReadScope,
  createConnectorRegistry,
  createElevatedReadScope,
  createPrivateReadScope,
  isLevel,
  isMintedReadScope,
  isModelCallError,
  levelLabel,
  loadLimitsFromDataDir,
  mergeLimitsOverrides,
  parseLimitsYaml,
  requiresOwnerTapToRaise,
  type AnswerCoverage,
  type AttachmentSummary,
  type ChunkMemberInput,
  type ChunkWriteRefusal,
  type Connector,
  type ConnectorContext,
  type CreateQueue,
  type CreateSortStage,
  type CreateVerbs,
  type CustomSessionContext,
  type DisambiguationCandidate,
  type FreshnessReport,
  type FreshnessRequestOptions,
  type Item,
  type ItemAttachmentInfo,
  type ItemCard,
  type ItemFilter,
  type Limits,
  type NormalizedSenderFact,
  type OpenStore,
  type Queue,
  type QueueDeps,
  type QueueStageCounts,
  type QueueState,
  type QueueStatus,
  type ReadItemPayload,
  type ReadScope,
  type ReplaceChunksResult,
  type RescreenItemResult,
  type ResolvedSender,
  type SearchFacets,
  type SearchHit,
  type SortStage,
  type SortStageDeps,
  type SortStageItem,
  type SortStageOptions,
  type SortStageResult,
  type SortStageUndecided,
  type SortStageUndecidedKind,
  type SortStageVerdict,
  type SourceDescriptor,
  type SourceFreshnessEntry,
  type SourceFreshnessErrorCode,
  type SourceFreshnessOutcome,
  type Store,
  type StoreDeps,
  type StoreFtsHit,
  type StoreJournalState,
  type StoreVectorHit,
  type StoreVectorQuery,
  type StoreVectorResult,
  type UpsertChunkInput,
  type UpsertItemInput,
  type UpsertOwnerRuleInput,
  type VerbCallOptions,
  type Verbs,
  type VerbsDeps,
} from '../src/index.ts';
import {
  assertStoreModuleExports,
  collectStoreModuleExportIssues,
  createScriptedConnectorContext,
  runConnectorConformance,
  runQueueConformance,
  runSortStageConformance,
  runStoreExportsConformance,
  runVerbsConformance,
  verifyConnectorFollowsChangedLimit,
  type ConnectorTestHarness,
  type ExtractorFactoryOptions,
  type ModelProviderFactoryOptions,
  type StoreFactory,
  type StoreFactoryOptions,
  type SurfaceClientFactoryOptions,
} from '../conformance/index.ts';
import {
  QUEUE_CONTRACT_METHODS,
  STORE_CONTRACT_METHODS,
  VERBS_CONTRACT_METHODS,
  collectSideDoorIssues,
} from '../conformance/no-side-doors.ts';

describe('L0 memory-core contracts, types, and limits', () => {
  let hookCount = 0;

  beforeEach(() => {
    hookCount += 1;
  });

  afterEach(() => {
    expect(hookCount).toBeGreaterThan(0);
  });

  test('runs under a recognized runtime (bun or node)', () => {
    expect(['bun', 'node']).toContain(runtime);
  });

  test('defines numeric privacy levels 0, 10, 20 (reserved), 30', () => {
    expect(LEVELS.Private).toBe(0);
    expect(LEVELS.Secure).toBe(10);
    expect(LEVELS.ReservedLocal).toBe(20);
    expect(LEVELS.Secret).toBe(30);
    expect(isLevel(LEVEL_PRIVATE)).toBe(true);
    expect(isLevel(LEVEL_SECURE)).toBe(true);
    expect(isLevel(LEVEL_RESERVED_LOCAL)).toBe(true);
    expect(isLevel(LEVEL_SECRET)).toBe(true);
    expect(isLevel(5)).toBe(false);
    expect(levelLabel(LEVEL_PRIVATE)).toBe('Private');
    expect(levelLabel(LEVEL_SECURE)).toBe('Secure');
    expect(levelLabel(LEVEL_SECRET)).toBe('Secret');
  });

  test('D: ReadScope runtime minting accepts minted scopes and rejects forged/spread/Secret scopes', () => {
    const priv = createPrivateReadScope('test-surface');
    expect(priv.maxLevel).toBe(0);
    expect(priv.callerId).toBe('test-surface');
    expect(Object.isFrozen(priv)).toBe(true);
    expect(isMintedReadScope(priv)).toBe(true);
    expect(() => assertMintedReadScope(priv)).not.toThrow();
    expect(() => createPrivateReadScope('   ')).toThrow('callerId');

    const sec = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'test-gate',
      reason: 'unit test',
    });
    expect(sec.maxLevel).toBe(10);
    expect(Object.isFrozen(sec)).toBe(true);
    expect(isMintedReadScope(sec)).toBe(true);
    expect(() => assertMintedReadScope(sec)).not.toThrow();

    // Forged plain object and spread copy of a real scope are both rejected.
    const forgedPlain = { maxLevel: LEVEL_SECURE, callerId: 'forger' } as unknown as ReadScope;
    const forgedSpread = { ...priv, maxLevel: LEVEL_SECURE } as ReadScope;
    expect(isMintedReadScope(forgedPlain)).toBe(false);
    expect(isMintedReadScope(forgedSpread)).toBe(false);
    expect(() => assertMintedReadScope(forgedPlain)).toThrow('Unminted');
    expect(() => assertMintedReadScope(forgedSpread)).toThrow('Unminted');

    // Secret (30) can never be minted.
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_SECRET as never,
        callerId: 'test-gate',
        reason: 'secret attempt',
      }),
    ).toThrow('Invalid readable maxLevel');
  });

  test('limits table has 71 entries within the 75 cap and flags rows 12, 14, 15', () => {
    const count = assertLimitsCountWithinCap(DEFAULT_LIMITS);
    expect(count).toBe(71);
    expect(count).toBeLessThanOrEqual(LIMITS_MAX_COUNT);
    expect(DEFAULT_LIMITS.SYNC_INTERVAL_FREQUENT_MS).toBe(900_000);
    expect(DEFAULT_LIMITS.SYNC_INTERVAL_DAILY_MS).toBe(86_400_000);
    expect(DEFAULT_LIMITS.AUDIO_CHUNK_MAX_SECONDS).toBe(600);
    expect(DEFAULT_LIMITS.MODEL_FIRST_BYTE_STALL_MS).toBe(600_000);
    expect(DEFAULT_LIMITS.MODEL_TRUST_RECHECK_MS).toBe(600_000);
    expect(DEFAULT_LIMITS.LOCAL_MODEL_START_POLL_MS).toBe(1_000);
    expect(DEFAULT_LIMITS.API_REQUEST_MAX_BYTES).toBe(1_048_576);
    expect(DEFAULT_LIMITS.KEYRING_COMMAND_STALL_MS).toBe(15_000);

    expect(requiresOwnerTapToRaise('PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN')).toBe(true);
    expect(requiresOwnerTapToRaise('PRIVATE_MODEL_ANSWER_FLOW_CHARS')).toBe(true);
    expect(requiresOwnerTapToRaise('PRIVATE_MODEL_ANSWER_TURN_MAX_CHARS')).toBe(true);
    expect(OWNER_TAP_TO_RAISE_LIMITS.size).toBe(3);
    expect(requiresOwnerTapToRaise('LIST_DEFAULT_LIMIT')).toBe(false);
    expect(requiresOwnerTapToRaise('API_REQUEST_MAX_BYTES')).toBe(false);

    const tooMany: Record<string, number> = {};
    for (let i = 0; i < LIMITS_MAX_COUNT + 1; i += 1) {
      tooMany[`LIMIT_${i}`] = i;
    }
    expect(() => assertLimitsCountWithinCap(tooMany)).toThrow('exceeds cap');
  });

  test('F: file edits alone cannot raise tap-to-raise privacy limits; lowering and approved raises work', async () => {
    // Without approvedRaises, raising row 14 falls back to default and reports unapprovedRaises.
    const unapproved = parseLimitsYaml(
      [
        '# Owner overrides',
        'LIST_DEFAULT_LIMIT: 40',
        'PRIVATE_MODEL_ANSWER_FLOW_CHARS: 2000',
        'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 2',
      ].join('\n'),
    );
    expect(unapproved.values.LIST_DEFAULT_LIMIT).toBe(40);
    expect(unapproved.values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(
      DEFAULT_LIMITS.PRIVATE_MODEL_ANSWER_FLOW_CHARS,
    );
    expect(unapproved.values.PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN).toBe(2);
    expect(unapproved.unapprovedRaises).toEqual(['PRIVATE_MODEL_ANSWER_FLOW_CHARS']);
    expect(unapproved.overriddenNames).toEqual([
      'LIST_DEFAULT_LIMIT',
      'PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN',
    ]);

    // With partial approvedRaises, the limit counts only up to the approved cap and reports the excess.
    const capped = mergeLimitsOverrides(
      { PRIVATE_MODEL_ANSWER_FLOW_CHARS: 3000 },
      { PRIVATE_MODEL_ANSWER_FLOW_CHARS: 2000 },
    );
    expect(capped.values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(2000);
    expect(capped.unapprovedRaises).toEqual(['PRIVATE_MODEL_ANSWER_FLOW_CHARS']);

    // With sufficient approvedRaises, the raise applies cleanly with zero unapprovedRaises.
    const approved = mergeLimitsOverrides(
      { PRIVATE_MODEL_ANSWER_FLOW_CHARS: 2000 },
      { PRIVATE_MODEL_ANSWER_FLOW_CHARS: 2500 },
    );
    expect(approved.values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(2000);
    expect(approved.unapprovedRaises).toHaveLength(0);
    expect(approved.overriddenNames).toEqual(['PRIVATE_MODEL_ANSWER_FLOW_CHARS']);

    await withTempDir('olympus-limits-', async (dir) => {
      const fromEmpty = await loadLimitsFromDataDir(dir);
      expect(fromEmpty.overriddenNames).toHaveLength(0);
      expect(fromEmpty.unapprovedRaises).toHaveLength(0);

      await writeFile(join(dir, 'limits.yaml'), 'SEARCH_DEFAULT_LIMIT: 30\n', 'utf8');
      const fromFile = await loadLimitsFromDataDir(dir);
      expect(fromFile.values.SEARCH_DEFAULT_LIMIT).toBe(30);
      expect(fromFile.overriddenNames).toEqual(['SEARCH_DEFAULT_LIMIT']);
    });
  });

  test('limits merge rejects unknown names, invalid types, and explicit YAML null', () => {
    expect(() => mergeLimitsOverrides({ NOT_A_REAL_LIMIT: 5 })).toThrow('Unknown limit name');
    expect(() => mergeLimitsOverrides({ LIST_DEFAULT_LIMIT: 'twenty' })).toThrow('Invalid value');
    expect(() => mergeLimitsOverrides({ LIST_DEFAULT_LIMIT: -1 })).toThrow('Invalid value');
    expect(() => mergeLimitsOverrides({ LIST_DEFAULT_LIMIT: 2.5 })).toThrow('Invalid value');
    expect(() => mergeLimitsOverrides(['bad'])).toThrow('mapping');
    expect(() => mergeLimitsOverrides(null)).toThrow('mapping');
    expect(() => parseLimitsYaml('null\n')).toThrow('mapping');
    expect(() => parseLimitsYaml('# comment only\n\n')).not.toThrow();
  });

  test('G: ModelCallError preserves kind, provider, model_short_name, retryable, and optional spend', () => {
    const err = new ModelCallError('stream stalled', {
      kind: 'stalled',
      provider: 'local',
      model_short_name: 'demo-sort',
      retryable: true,
      spend: { bucket: 'local', cost_microusd: 0, input_tokens: 120 },
    });
    expect(err instanceof Error).toBe(true);
    expect(isModelCallError(err)).toBe(true);
    expect(err.kind).toBe('stalled');
    expect(err.provider).toBe('local');
    expect(err.model_short_name).toBe('demo-sort');
    expect(err.retryable).toBe(true);
    expect(err.spend?.input_tokens).toBe(120);
    expect(isModelCallError(new Error('plain'))).toBe(false);
  });

  test('connector registry supports composition-time descriptors and enforces unique sourceIds', () => {
    const sampleA: SourceDescriptor = {
      sourceId: 'synthetic-a',
      displayName: 'Synthetic A',
      logoSvg: '<svg/>',
      auth: { kind: 'none' },
      capabilities: {
        folders: false,
        conversations: false,
        labels: false,
        senders: false,
        media: false,
        children: false,
      },
      ruleGroupings: ['source'],
      parts: [
        {
          partId: 'default',
          displayName: 'Default',
          recordKind: 'text',
          freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
          costModel: { kind: 'free' },
        },
      ],
    };
    const registry = createConnectorRegistry([sampleA]);
    expect(registry.find('synthetic-a')?.displayName).toBe('Synthetic A');
    expect(registry.find('missing')).toBeUndefined();
    expect(registry.listSourceIds()).toEqual(['synthetic-a']);
    expect(() => createConnectorRegistry([sampleA, sampleA])).toThrow('Duplicate sourceId');
    expect(() => createConnectorRegistry([{ ...sampleA, sourceId: '  ' }])).toThrow('non-empty');
  });

  test('Amendment 2: exports Verbs, Queue, SortStage contracts from src/index and conformance suites from conformance/index', () => {
    expect(typeof runVerbsConformance).toBe('function');
    expect(typeof runQueueConformance).toBe('function');
    expect(typeof runSortStageConformance).toBe('function');

    // Type-level check that all Amendment 2 contracts and dependency shapes are reachable from @olympus/memory-core.
    const typeChecks: {
      verbs?: Verbs;
      verbsDeps?: VerbsDeps;
      createVerbs?: CreateVerbs;
      verbCallOptions?: VerbCallOptions;
      queue?: Queue;
      queueDeps?: QueueDeps;
      createQueue?: CreateQueue;
      queueStatus?: QueueStatus;
      queueStageCounts?: QueueStageCounts;
      queueState?: QueueState;
      freshnessReport?: FreshnessReport;
      freshnessOptions?: FreshnessRequestOptions;
      freshnessEntry?: SourceFreshnessEntry;
      freshnessErrorCode?: SourceFreshnessErrorCode;
      freshnessOutcome?: SourceFreshnessOutcome;
      sortStage?: SortStage;
      sortStageDeps?: SortStageDeps;
      createSortStage?: CreateSortStage;
      sortStageItem?: SortStageItem;
      sortStageOptions?: SortStageOptions;
      sortStageVerdict?: SortStageVerdict;
      sortStageUndecided?: SortStageUndecided;
      sortStageUndecidedKind?: SortStageUndecidedKind;
      sortStageResult?: SortStageResult;
      rescreenItemResult?: RescreenItemResult;
    } = {};
    expect(Object.keys(typeChecks)).toHaveLength(0);

    // Compile-time invariants from Amendment 2 corrections:
    // 1. SortStage.sort returns Promise<SortStageResult> ({ verdicts, undecided }).
    type SortReturnCheck =
      ReturnType<SortStage['sort']> extends Promise<SortStageResult> ? true : never;
    const sortReturnOk: SortReturnCheck = true;
    // 2. QueueDeps never carries secretScreen; Store exposes rescreenItem.
    type NoQueueSecretScreen = 'secretScreen' extends keyof QueueDeps ? never : true;
    const noQueueSecretScreenOk: NoQueueSecretScreen = true;
    const rescreenMethod: Store['rescreenItem'] | undefined = undefined;
    // 3. FreshnessRequestOptions has no waitBudgetMs; SourceFreshnessEntry.error is closed SourceFreshnessErrorCode.
    type NoWaitBudget = 'waitBudgetMs' extends keyof FreshnessRequestOptions ? never : true;
    const noWaitBudgetOk: NoWaitBudget = true;
    type FreshnessErrorCheck =
      Exclude<SourceFreshnessEntry['error'], undefined> extends SourceFreshnessErrorCode
        ? true
        : never;
    const freshnessErrorOk: FreshnessErrorCheck = true;

    expect(sortReturnOk).toBe(true);
    expect(noQueueSecretScreenOk).toBe(true);
    expect(rescreenMethod).toBeUndefined();
    expect(noWaitBudgetOk).toBe(true);
    expect(freshnessErrorOk).toBe(true);
  });

  test('Amendment 4: exposes parent/attachment fields on cards, read, filter, and batched Store.getItemAttachments', () => {
    const filter: ItemFilter = {
      parent_item_id: 'email-1',
      has_attachment: true,
    };
    const attachment: AttachmentSummary = {
      item_id: 'att-1',
      title: 'invoice.pdf',
      media_kind: 'document',
      extract_status: 'ready',
      secure: true,
    };
    const info: ItemAttachmentInfo = {
      item_id: 'email-1',
      parent_item_id: null,
      parent_title: null,
      attachment_count: 1,
      attachments: [attachment],
    };
    const cardShape: Pick<ItemCard, 'parent_item_id' | 'parent_title' | 'attachment_count'> = {
      parent_item_id: null,
      parent_title: null,
      attachment_count: 1,
    };
    const hitShape: Pick<SearchHit, 'parent_item_id' | 'parent_title' | 'attachment_count'> = {
      parent_item_id: 'email-1',
      parent_title: 'Q4 Invoice',
      attachment_count: 0,
    };
    const readShape: Pick<ReadItemPayload, 'parent_item_id' | 'parent_title' | 'attachments'> = {
      parent_item_id: null,
      parent_title: null,
      attachments: [attachment],
    };
    const batchMethod: Store['getItemAttachments'] | undefined = undefined;

    expect(filter.parent_item_id).toBe('email-1');
    expect(filter.has_attachment).toBe(true);
    expect(info.attachment_count).toBe(1);
    expect(cardShape.attachment_count).toBe(1);
    expect(hitShape.parent_title).toBe('Q4 Invoice');
    expect(readShape.attachments).toHaveLength(1);
    expect(batchMethod).toBeUndefined();
  });

  test('Amendment 6: no-side-doors check passes exact frozen interfaces and rejects extra methods, db handles, and vector indexes', () => {
    expect(STORE_CONTRACT_METHODS).toHaveLength(51);
    expect(VERBS_CONTRACT_METHODS).toEqual(['list', 'read', 'search', 'answer', 'resolveNames']);
    expect(QUEUE_CONTRACT_METHODS).toEqual(['start', 'stop', 'requestFreshness', 'status']);

    // Clean plain object and clean class with JS #private state pass.
    const cleanPlainVerbs = {
      list: async () => ({ status: 'done' }),
      read: async () => ({ status: 'done' }),
      search: async () => ({ status: 'done' }),
      answer: async () => ({ status: 'done' }),
      resolveNames: async () => [],
    };
    expect(collectSideDoorIssues(cleanPlainVerbs, VERBS_CONTRACT_METHODS, 'Verbs')).toEqual([]);

    class CleanQueue {
      #secret = { prepare: () => null };
      async start() {
        void this.#secret;
      }
      async stop() {}
      async requestFreshness() {}
      async status() {}
    }
    expect(collectSideDoorIssues(new CleanQueue(), QUEUE_CONTRACT_METHODS, 'Queue')).toEqual([]);

    // Extra own method, extra prototype method, missing method, DB handle, vector index, and nested handle all fail.
    const withExtraOwn = { ...cleanPlainVerbs, importSettledBatch: async () => [] };
    expect(
      collectSideDoorIssues(withExtraOwn, VERBS_CONTRACT_METHODS, 'Verbs').some((m) =>
        m.includes('importSettledBatch'),
      ),
    ).toBe(true);

    class LeakyProtoQueue extends CleanQueue {
      explainPendingWork() {
        return [];
      }
    }
    expect(
      collectSideDoorIssues(new LeakyProtoQueue(), QUEUE_CONTRACT_METHODS, 'Queue').some((m) =>
        m.includes('explainPendingWork'),
      ),
    ).toBe(true);

    const missingMethod = { list: async () => {}, read: async () => {}, search: async () => {} };
    expect(
      collectSideDoorIssues(missingMethod, VERBS_CONTRACT_METHODS, 'Verbs').some(
        (m) => m.includes('missing') && m.includes('answer'),
      ),
    ).toBe(true);

    const withDbHandle = { ...cleanPlainVerbs, db: { prepare: () => null, exec: () => null } };
    expect(
      collectSideDoorIssues(withDbHandle, VERBS_CONTRACT_METHODS, 'Verbs').some((m) =>
        m.includes('database handle'),
      ),
    ).toBe(true);

    const withVectorIndex = {
      ...cleanPlainVerbs,
      vectorIndex: { name: 'exact', search: async () => [], upsert: async () => {} },
    };
    expect(
      collectSideDoorIssues(withVectorIndex, VERBS_CONTRACT_METHODS, 'Verbs').some((m) =>
        m.includes('vector index'),
      ),
    ).toBe(true);

    const withNestedDb = { ...cleanPlainVerbs, internals: { db: { prepare: () => null } } };
    expect(
      collectSideDoorIssues(withNestedDb, VERBS_CONTRACT_METHODS, 'Verbs').some((m) =>
        m.includes('database handle'),
      ),
    ).toBe(true);
  });

  test('Amendment 7: exports FORWARDED_ORIGIN_UNKNOWN for forwarded_from across contract types', () => {
    expect(typeof FORWARDED_ORIGIN_UNKNOWN).toBe('string');
    expect(FORWARDED_ORIGIN_UNKNOWN.length).toBeGreaterThan(0);

    const senderFact: NormalizedSenderFact = {
      identities: [],
      is_from_me: false,
      forwarded_from: FORWARDED_ORIGIN_UNKNOWN,
    };
    const upsertFwd: UpsertItemInput['forwarded_from'] = FORWARDED_ORIGIN_UNKNOWN;
    const itemFwd: Item['forwarded_from'] = FORWARDED_ORIGIN_UNKNOWN;
    const resolvedFwd: ResolvedSender['forwarded_from'] = FORWARDED_ORIGIN_UNKNOWN;

    expect(senderFact.forwarded_from).toBe(FORWARDED_ORIGIN_UNKNOWN);
    expect(upsertFwd).toBe(FORWARDED_ORIGIN_UNKNOWN);
    expect(itemFwd).toBe(FORWARDED_ORIGIN_UNKNOWN);
    expect(resolvedFwd).toBe(FORWARDED_ORIGIN_UNKNOWN);
  });

  test('Amendment 8: ConnectorContext and factory options require Limits and conformance catches default-limits contexts', async () => {
    type RequiredLimits<T extends { readonly limits: Limits }> = undefined extends T['limits']
      ? never
      : true;
    const checks: readonly [
      RequiredLimits<ConnectorContext>,
      RequiredLimits<CustomSessionContext>,
      RequiredLimits<QueueDeps>,
      RequiredLimits<SortStageDeps>,
      RequiredLimits<VerbsDeps>,
      RequiredLimits<StoreFactoryOptions>,
      RequiredLimits<ModelProviderFactoryOptions>,
      RequiredLimits<ExtractorFactoryOptions>,
      RequiredLimits<SurfaceClientFactoryOptions>,
    ] = [true, true, true, true, true, true, true, true, true];
    expect(checks.every(Boolean)).toBe(true);

    const makeSyntheticHarness = (ignoreCtxLimits = false): ConnectorTestHarness => {
      const descriptor: SourceDescriptor = {
        sourceId: 'synthetic-paging',
        displayName: 'Synthetic Paging',
        logoSvg: '<svg/>',
        auth: { kind: 'none' },
        capabilities: {
          folders: false,
          conversations: false,
          labels: false,
          senders: false,
          media: false,
          children: false,
        },
        ruleGroupings: ['source'],
        parts: [
          {
            partId: 'default',
            displayName: 'Default',
            recordKind: 'bookmark',
            freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
            costModel: { kind: 'free' },
          },
        ],
      };

      const connector: Connector = {
        descriptor,
        async sync(ctx) {
          const overlapStop = ignoreCtxLimits
            ? DEFAULT_LIMITS.CONNECTOR_OVERLAP_STOP_ITEMS
            : ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS;
          let contiguousKnown = 0;
          let totalEmitted = 0;
          let nextUrl: string | null = 'https://synthetic.test/page/1';
          while (nextUrl) {
            const res = await ctx.http({ method: 'GET', url: nextUrl });
            if (res.outcome !== 'ok') {
              return { outcome: res.outcome, items_emitted: totalEmitted };
            }
            const page = JSON.parse(res.bodyText) as {
              readonly items: readonly { readonly id: string; readonly title: string }[];
              readonly next?: string | null;
            };
            const batchItems = [];
            let stopped = false;
            for (const row of page.items) {
              if (await ctx.isKnownExternalId(row.id)) {
                contiguousKnown += 1;
                if (contiguousKnown >= overlapStop) {
                  stopped = true;
                  break;
                }
              } else {
                contiguousKnown = 0;
              }
              batchItems.push({
                part: 'default',
                external_id: row.id,
                media_kind: 'bookmark' as const,
                title: row.title,
                body_text: row.title,
                saved_at: ctx.nowMs(),
              });
            }
            if (batchItems.length > 0) {
              const emitted = await ctx.emit({
                items: batchItems,
                cursor: { page: nextUrl },
                done: stopped || !page.next,
              });
              totalEmitted += emitted.accepted;
            }
            nextUrl = stopped ? null : (page.next ?? null);
          }
          return { outcome: 'ok', items_emitted: totalEmitted };
        },
      };

      const twoPageHttp = (_req: unknown, callIndex: number) => {
        if (callIndex === 0) {
          return {
            outcome: 'ok' as const,
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              items: [
                { id: 'item-new-1', title: 'New 1' },
                { id: 'item-known-1', title: 'Known 1' },
              ],
              next: 'https://synthetic.test/page/2',
            }),
          };
        }
        return {
          outcome: 'ok' as const,
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            items: [{ id: 'item-older-2', title: 'Older 2' }],
            next: null,
          }),
        };
      };

      return {
        connector,
        script: { httpHandler: twoPageHttp },
        limitsScript: {
          limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
          overrideValue: 1,
          makeScript: () => ({
            knownExternalIds: new Set(['item-known-1']),
            httpHandler: twoPageHttp,
          }),
          assertBehaviour: (overridden, baseline) => {
            expect(overridden.handle.httpCalls).toHaveLength(1);
            expect(overridden.result.items_emitted).toBe(1);
            expect(baseline.handle.httpCalls).toHaveLength(2);
            expect(baseline.result.items_emitted).toBe(3);
          },
        },
      };
    };

    // 1. Compliant connector passes with scripted context delivering changed limits.
    await verifyConnectorFollowsChangedLimit(makeSyntheticHarness(false));

    // 2. Fails against a context that ignores options.limits and hands over DEFAULT_LIMITS.
    await expect(
      verifyConnectorFollowsChangedLimit(makeSyntheticHarness(false), (sourceId, opts) =>
        createScriptedConnectorContext(sourceId, {
          ...opts,
          limits: Object.freeze({ ...DEFAULT_LIMITS }),
        }),
      ),
    ).rejects.toThrow();

    // 3. Fails against a connector that ignores ctx.limits and reads DEFAULT_LIMITS instead.
    await expect(verifyConnectorFollowsChangedLimit(makeSyntheticHarness(true))).rejects.toThrow();
  });

  test(
    'Amendment 9: three walls types, no vectorIndex in deps, item disambiguation,' +
      ' and store export guard',
    () => {
      type NoVerbsVectorIndex = 'vectorIndex' extends keyof VerbsDeps ? never : true;
      type NoQueueVectorIndex = 'vectorIndex' extends keyof QueueDeps ? never : true;
      type OpenStoreAssignable = OpenStore extends StoreFactory ? true : never;
      type RequiredStoreDepsLimits = undefined extends StoreDeps['limits'] ? never : true;
      const typeChecks: readonly [
        NoVerbsVectorIndex,
        NoQueueVectorIndex,
        OpenStoreAssignable,
        RequiredStoreDepsLimits,
      ] = [true, true, true, true];
      expect(typeChecks.every(Boolean)).toBe(true);

      const member: ChunkMemberInput = { item_id: 'i1', body_hash: 'h1' };
      const chunk: UpsertChunkInput = {
        chunk_index: 0,
        start_char: 0,
        end_char: 5,
        text: 'hello',
        text_hash: 'th1',
        index_version: 'v1',
        members: [member],
      };
      const refusals: readonly ChunkWriteRefusal[] = [
        'stale_body',
        'stale_member',
        'member_not_eligible',
        'member_outside_conversation',
      ];
      const replaceRes: ReplaceChunksResult = {
        applied: false,
        reason: refusals[1],
        released_media_sha256s: [],
      };
      const ftsHit: StoreFtsHit = {
        item_id: 'i1',
        chunk_id: 'c1',
        rank: -1,
        start_char: 0,
        end_char: 5,
        heading: null,
        tier: LEVEL_SECURE,
        content_withheld: true,
        snippet: null,
      };
      const vecQuery: StoreVectorQuery = {
        vector: new Float32Array([1, 0, 0, 0]),
        limit: 5,
        index_version: 'v1',
      };
      const vecHit: StoreVectorHit = {
        item_id: 'i1',
        chunk_id: 'c1',
        score: 0.99,
        tier: LEVEL_SECURE,
        content_withheld: true,
      };
      const vecRes: StoreVectorResult = { hits: [vecHit] };
      const ruleInput: UpsertOwnerRuleInput = {
        target_kind: 'folder',
        target_id: 'f1',
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'dashboard',
        change: { actor: 'owner_dashboard', op: 'set_folder_tier' },
      };
      const itemCandidate: DisambiguationCandidate = {
        kind: 'item',
        id: 'i1',
        title: 'Passport Scan',
      };
      const searchVectorsRef: Store['searchVectors'] | undefined = undefined;
      const undoRuleRef: Store['undoOwnerRuleChange'] | undefined = undefined;

      expect(chunk.members).toHaveLength(1);
      expect(replaceRes.reason).toBe('stale_member');
      expect(ftsHit.content_withheld).toBe(true);
      expect(vecQuery.limit).toBe(5);
      expect(vecRes.hits[0]?.content_withheld).toBe(true);
      expect(ruleInput.change?.actor).toBe('owner_dashboard');
      expect(itemCandidate.kind).toBe('item');
      expect(searchVectorsRef).toBeUndefined();
      expect(undoRuleRef).toBeUndefined();
      expect(typeof runStoreExportsConformance).toBe('function');

      // Store module namespace export guard (item 12)
      const validModule = { openStore: async () => ({}) };
      expect(() => assertStoreModuleExports(validModule, 'ValidStore')).not.toThrow();

      expect(collectStoreModuleExportIssues({}, 'EmptyStore')).toHaveLength(1);
      expect(() => assertStoreModuleExports({}, 'EmptyStore')).toThrow();

      const leakyModule = {
        openStore: async () => ({}),
        openDatabase: () => null,
        ExactVectorIndex: class {},
      };
      expect(collectStoreModuleExportIssues(leakyModule, 'LeakyStore')).toHaveLength(2);
      expect(() => assertStoreModuleExports(leakyModule, 'LeakyStore')).toThrow();

      const nonFnModule = { openStore: 'not-a-function' };
      expect(() => assertStoreModuleExports(nonFnModule, 'NonFnStore')).toThrow();

      const withDefault = { openStore: async () => ({}), default: () => null };
      expect(() => assertStoreModuleExports(withDefault, 'DefaultStore')).toThrow();
    },
  );

  test('Amendment 14: names_only_count on AnswerCoverage, by_folder on SearchFacets, and names_only omitted_reason', () => {
    const coverage: AnswerCoverage = {
      searched_sources: ['dropbox'],
      items_considered: 2,
      pending_extract_count: 0,
      pending_judge_count: 0,
      parked_failure_count: 0,
      unreadable_count: 0,
      partial_extract_count: 0,
      names_only_count: 1,
      stale_accounts: [],
    };
    const facets: SearchFacets = {
      by_source: [],
      by_year: [],
      by_person: [],
      by_folder: [{ key: 'fld-1', label: 'Cold Archive', count: 1 }],
    };
    const reason: ReadItemPayload['omitted_reason'] = 'names_only';

    expect(coverage.names_only_count).toBe(1);
    expect(facets.by_folder[0]?.label).toBe('Cold Archive');
    expect(reason).toBe('names_only');
  });

  test('Amendment 15: Store.searchNames accepts kinds and Verbs exposes resolveNames', () => {
    type SearchNamesParams = Parameters<Store['searchNames']>;
    type KindsParam = SearchNamesParams[3];
    const kinds: KindsParam = ['folder', 'person'];
    const resolveNamesRef: Verbs['resolveNames'] | undefined = undefined;

    expect(kinds).toEqual(['folder', 'person']);
    expect(resolveNamesRef).toBeUndefined();
  });

  test('Amendment 16: StoreJournalState, Store.settleJournal, and QueueStatus.journal_clear_owed_since', () => {
    const clean: StoreJournalState = { clear_owed_since: null };
    const owed: StoreJournalState = { clear_owed_since: Date.UTC(2026, 11, 9, 0, 21) };
    type SettleReturn =
      ReturnType<Store['settleJournal']> extends Promise<StoreJournalState> ? true : never;
    const settleReturnOk: SettleReturn = true;
    const owedField: QueueStatus['journal_clear_owed_since'] = owed.clear_owed_since;
    const nullField: QueueStatus['journal_clear_owed_since'] = clean.clear_owed_since;

    expect(settleReturnOk).toBe(true);
    expect(owedField).toBe(Date.UTC(2026, 11, 9, 0, 21));
    expect(nullField).toBeNull();
    expect(STORE_CONTRACT_METHODS).toContain('settleJournal');
  });
});

runConnectorConformance(() => {
  const descriptor: SourceDescriptor = {
    sourceId: 'synthetic-conformance',
    displayName: 'Synthetic Conformance',
    logoSvg: '<svg/>',
    auth: { kind: 'none' },
    capabilities: {
      folders: false,
      conversations: false,
      labels: false,
      senders: false,
      media: false,
      children: false,
    },
    ruleGroupings: ['source'],
    parts: [
      {
        partId: 'default',
        displayName: 'Default',
        recordKind: 'bookmark',
        freshness: { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
        costModel: { kind: 'free' },
      },
    ],
  };

  const twoPageHttp = (_req: unknown, callIndex: number) => ({
    outcome: 'ok' as const,
    status: 200,
    headers: {},
    bodyText: JSON.stringify(
      callIndex === 0
        ? {
            items: [
              { id: 'c-new-1', title: 'First' },
              { id: 'c-known-1', title: 'Already Known' },
            ],
            next: 'https://synthetic.test/p2',
          }
        : {
            items: [{ id: 'c-older-2', title: 'Second' }],
            next: null,
          },
    ),
  });

  const connector: Connector = {
    descriptor,
    async sync(ctx) {
      let contiguousKnown = 0;
      let totalEmitted = 0;
      let nextUrl: string | null = 'https://synthetic.test/p1';
      while (nextUrl) {
        const res = await ctx.http({ method: 'GET', url: nextUrl });
        if (res.outcome !== 'ok') {
          return { outcome: res.outcome, items_emitted: totalEmitted };
        }
        const page = JSON.parse(res.bodyText) as {
          readonly items: readonly { readonly id: string; readonly title: string }[];
          readonly next?: string | null;
        };
        const batchItems = [];
        let stopped = false;
        for (const row of page.items) {
          if (await ctx.isKnownExternalId(row.id)) {
            contiguousKnown += 1;
            if (contiguousKnown >= ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS) {
              stopped = true;
              break;
            }
          } else {
            contiguousKnown = 0;
          }
          batchItems.push({
            part: 'default',
            external_id: row.id,
            media_kind: 'bookmark' as const,
            title: row.title,
            body_text: row.title,
            saved_at: ctx.nowMs(),
          });
        }
        if (batchItems.length > 0) {
          const emitted = await ctx.emit({
            items: batchItems,
            cursor: { page: nextUrl },
            done: stopped || !page.next,
          });
          totalEmitted += emitted.accepted;
        }
        nextUrl = stopped ? null : (page.next ?? null);
      }
      return { outcome: 'ok', items_emitted: totalEmitted };
    },
  };

  return {
    connector,
    script: { httpHandler: twoPageHttp },
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => ({
        knownExternalIds: new Set(['c-known-1']),
        httpHandler: twoPageHttp,
      }),
    },
  };
}, 'SyntheticConnector (L0 A8)');
