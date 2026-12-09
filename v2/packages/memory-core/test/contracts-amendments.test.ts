// L0 unit tests for contract amendments 9 to 24 (split from contracts-and-limits.test.ts,
// no behaviour change). Runs green under both `bun test` and `node --test`.

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  accountFolder,
  accountHelperFolder,
  accountOriginalPath,
  assertMintedReadScope,
  checkLocalRelPath,
  createElevatedReadScope,
  createPrivateReadScope,
  isMintedReadScope,
  localRelInside,
  mediaCachePath,
  secureUnitKey,
  type AnswerCoverage,
  type ApplyOwnerRuleChangeResult,
  type ChunkMemberInput,
  type ChunkWriteRefusal,
  type ConnectorHelperRunResult,
  type ConnectorLocal,
  type ConnectorLocalEntry,
  type ConnectorLocalEntryKind,
  type ConnectorLocalFailure,
  type ConnectorLocalListResult,
  type ConnectorLocalReadResult,
  type ConnectorLocalRemoveResult,
  type ConnectorSyncResult,
  type DeleteOwnerRuleChange,
  type DisambiguationCandidate,
  type IngestEnvelope,
  type IngestHandler,
  type IngestItemError,
  type IngestResponse,
  type ItemOriginal,
  type NormalizedConversation,
  type OpenStore,
  type OwnerRuleChange,
  type OwnerRuleChangeCheck,
  type PendingWorkItem,
  type QueueDeps,
  type QueueStatus,
  type ReadItemPayload,
  type ReadResult,
  type ReadScope,
  type ReplaceChunksResult,
  type SearchFacets,
  type SecureUnitRef,
  type SetOwnerRuleChange,
  type SourceLocalSpec,
  type ConnectorContext,
  type ConnectorHttpRequest,
  type ConnectorRequestSpend,
  type Store,
  type StoreDeps,
  type StoreFtsHit,
  type StoreJournalState,
  type StoreVectorHit,
  type StoreVectorQuery,
  type StoreVectorResult,
  type UndoOwnerRuleChange,
  type UpsertChunkInput,
  type UpsertConversationInput,
  type UpsertItemInput,
  type UpsertItemResult,
  type UpsertOwnerRuleInput,
  type VerbCallOptions,
  type Verbs,
  type VerbsDeps,
} from '../src/index.ts';
import {
  assertStoreModuleExports,
  collectStoreModuleExportIssues,
  createScriptedConnectorContext,
  runStoreExportsConformance,
  validateNormalizedBatch,
  type StoreFactory,
} from '../conformance/index.ts';
import { STORE_CONTRACT_METHODS } from '../conformance/no-side-doors.ts';
import { extractScopedStoreMethods } from '../conformance/store-scope-units.ts';

describe('L0 memory-core contracts: amendments 9 to 24', () => {
  let hookCount = 0;

  beforeEach(() => {
    hookCount += 1;
  });

  afterEach(() => {
    expect(hookCount).toBeGreaterThan(0);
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
      };
      const vecHit: StoreVectorHit = {
        item_id: 'i1',
        chunk_id: 'c1',
        score: 0.99,
        start_char: 0,
        end_char: 5,
        heading: null,
        tier: LEVEL_SECURE,
        content_withheld: true,
        snippet: null,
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
    const clean: StoreJournalState = { clear_owed_since: null, originals_owed: 0, media_owed: 0 };
    const owed: StoreJournalState = {
      clear_owed_since: Date.UTC(2026, 11, 9, 0, 21),
      originals_owed: 0,
      media_owed: 0,
    };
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

  test('Amendment 17: checkLocalRelPath table test covers every valid and invalid form', () => {
    const cases: readonly {
      readonly label: string;
      readonly rel: string;
      readonly forList: boolean;
      readonly valid: boolean;
    }[] = [
      { label: 'empty string for list', rel: '', forList: true, valid: true },
      { label: 'empty string for read/remove', rel: '', forList: false, valid: false },
      { label: 'single segment', rel: 'spool', forList: false, valid: true },
      { label: 'nested file', rel: 'spool/0001.jsonl', forList: false, valid: true },
      { label: 'deep nested file', rel: 'spool/media/a-1_b.jpg', forList: false, valid: true },
      {
        label: 'dot-prefixed filename (not . or ..)',
        rel: 'spool/.tmp',
        forList: false,
        valid: true,
      },
      { label: 'triple-dot segment', rel: 'spool/...', forList: false, valid: true },
      { label: 'leading slash', rel: '/spool', forList: true, valid: false },
      { label: 'root slash only', rel: '/', forList: true, valid: false },
      { label: 'trailing slash (empty segment)', rel: 'spool/', forList: true, valid: false },
      { label: 'double slash (empty segment)', rel: 'spool//a', forList: false, valid: false },
      { label: 'single dot segment', rel: '.', forList: true, valid: false },
      { label: 'leading dot segment', rel: './spool', forList: false, valid: false },
      { label: 'trailing dot segment', rel: 'spool/.', forList: false, valid: false },
      { label: 'middle dot segment', rel: 'spool/./a', forList: false, valid: false },
      { label: 'single dot-dot segment', rel: '..', forList: true, valid: false },
      { label: 'leading dot-dot segment', rel: '../other', forList: false, valid: false },
      { label: 'trailing dot-dot segment', rel: 'spool/..', forList: false, valid: false },
      { label: 'middle dot-dot segment', rel: 'spool/../other', forList: false, valid: false },
      { label: 'backslash separator', rel: 'spool\\a', forList: false, valid: false },
      { label: 'leading backslash', rel: '\\spool', forList: true, valid: false },
      { label: 'embedded NUL', rel: 'spool/a\0b', forList: false, valid: false },
      { label: 'only NUL', rel: '\0', forList: true, valid: false },
    ];

    for (const row of cases) {
      const result = checkLocalRelPath(row.rel, row.forList);
      if (row.valid) {
        expect(result).toBeNull();
      } else {
        expect(typeof result).toBe('string');
        expect(result!.length).toBeGreaterThan(0);
      }
    }
  });

  test('Amendment 17: localRelInside table test compares segments and refuses invalid or sibling paths', () => {
    const cases: readonly {
      readonly label: string;
      readonly rel: string;
      readonly dir: string;
      readonly inside: boolean;
    }[] = [
      { label: 'direct child', rel: 'spool/0001.jsonl', dir: 'spool', inside: true },
      { label: 'nested child', rel: 'spool/media/pic.jpg', dir: 'spool', inside: true },
      { label: 'child under multi-segment dir', rel: 'a/b/c.jsonl', dir: 'a/b', inside: true },
      { label: 'deep child under multi-segment dir', rel: 'a/b/c/d', dir: 'a/b', inside: true },
      { label: 'dir itself (not deeper)', rel: 'spool', dir: 'spool', inside: false },
      { label: 'multi-segment dir itself', rel: 'a/b', dir: 'a/b', inside: false },
      { label: 'string-prefix sibling trap', rel: 'spoolx/a', dir: 'spool', inside: false },
      { label: 'multi-segment prefix trap', rel: 'a/bx/c', dir: 'a/b', inside: false },
      { label: 'sibling file at root', rel: 'status.json', dir: 'spool', inside: false },
      { label: 'other folder', rel: 'session/creds.db', dir: 'spool', inside: false },
      { label: 'empty rel', rel: '', dir: 'spool', inside: false },
      { label: 'empty dir', rel: 'spool/a', dir: '', inside: false },
      { label: 'rel with leading slash', rel: '/spool/a', dir: 'spool', inside: false },
      { label: 'rel with dot-dot escape', rel: 'spool/../session/a', dir: 'spool', inside: false },
      { label: 'rel with dot segment', rel: 'spool/./a', dir: 'spool', inside: false },
      { label: 'rel with empty segment', rel: 'spool//a', dir: 'spool', inside: false },
      { label: 'rel with trailing slash', rel: 'spool/a/', dir: 'spool', inside: false },
      { label: 'rel with backslash', rel: 'spool\\a', dir: 'spool', inside: false },
      { label: 'rel with NUL', rel: 'spool/a\0', dir: 'spool', inside: false },
      { label: 'dir with leading slash', rel: 'spool/a', dir: '/spool', inside: false },
      { label: 'dir with dot-dot', rel: 'spool/a', dir: 'spool/..', inside: false },
      { label: 'dir with trailing slash', rel: 'spool/a', dir: 'spool/', inside: false },
    ];

    for (const row of cases) {
      expect(localRelInside(row.rel, row.dir)).toBe(row.inside);
    }
  });

  test('Amendment 17: ConnectorLocal contracts, scripted localCalls order, and file: refusal', async () => {
    const spec: SourceLocalSpec = { helper: 'synthetic-bridge', handover: 'spool' };
    const entryKind: ConnectorLocalEntryKind = 'file';
    const entry: ConnectorLocalEntry = {
      name: '0001.jsonl',
      kind: entryKind,
      size_bytes: 42,
      modified_ms: Date.UTC(2026, 11, 9),
    };
    const failure: ConnectorLocalFailure = { outcome: 'transient', message: 'stalled' };
    const listRes: ConnectorLocalListResult = { outcome: 'ok', entries: [entry] };
    const readRes: ConnectorLocalReadResult = {
      outcome: 'ok',
      bytes: new Uint8Array([1, 2, 3]),
      modified_ms: Date.UTC(2026, 11, 9),
    };
    const removeRes: ConnectorLocalRemoveResult = { outcome: 'ok', removed: false };
    const runRes: ConnectorHelperRunResult = { outcome: 'ok', exit_code: null, output: '' };
    const syncRes: ConnectorSyncResult = { outcome: 'ok', items_emitted: 1, items_skipped: 2 };
    const localRef: ConnectorLocal | undefined = undefined;

    expect(spec.handover).toBe('spool');
    expect(failure.outcome).toBe('transient');
    expect(listRes.outcome).toBe('ok');
    expect(readRes.outcome).toBe('ok');
    expect(removeRes.outcome).toBe('ok');
    expect(runRes.outcome).toBe('ok');
    expect(syncRes.items_skipped).toBe(2);
    expect(localRef).toBeUndefined();

    // Descriptor without local -> ctx.local is undefined.
    const noLocalHandle = createScriptedConnectorContext('synthetic-no-local');
    expect(noLocalHandle.ctx.local).toBeUndefined();
    expect('local' in noLocalHandle.ctx).toBe(false);

    // Scripted context records localCalls in order and calls handler only on valid paths.
    const handle = createScriptedConnectorContext('synthetic-local', {
      local: spec,
      localHandler: {
        list: () => listRes,
        read: () => readRes,
        remove: () => ({ outcome: 'ok', removed: true }),
        run: () => ({ outcome: 'ok', exit_code: 0, output: 'ok' }),
      },
    });
    expect((await handle.ctx.local!.list('')).outcome).toBe('item_bad');
    expect((await handle.ctx.local!.list('spool')).outcome).toBe('ok');
    expect((await handle.ctx.local!.read('spool/0001.jsonl')).outcome).toBe('ok');
    expect((await handle.ctx.local!.remove('spool/0001.jsonl')).outcome).toBe('ok');
    expect((await handle.ctx.local!.run('unlink')).outcome).toBe('ok');
    expect(handle.localCalls).toEqual([
      { kind: 'list', arg: '' },
      { kind: 'list', arg: 'spool' },
      { kind: 'read', arg: 'spool/0001.jsonl' },
      { kind: 'remove', arg: 'spool/0001.jsonl' },
      { kind: 'run', arg: 'unlink' },
    ]);
  });

  test('Amendment 18 (1/2): conversation alias_external_ids contracts and batch validator', () => {
    const normalized: NormalizedConversation = {
      external_id: 'chat-phone@s.whatsapp.net',
      alias_external_ids: ['chat-lid@lid'],
      kind: 'dm',
      title: 'Direct Chat',
    };
    const upsert: UpsertConversationInput = {
      account_id: 'acct-1',
      external_id: normalized.external_id,
      alias_external_ids: normalized.alias_external_ids,
      kind: 'dm',
      title: normalized.title,
    };
    expect(upsert.alias_external_ids).toEqual(['chat-lid@lid']);
    expect(validateNormalizedBatch({ conversations: [normalized], items: [] })).toBeNull();
    expect(
      validateNormalizedBatch({
        conversations: [{ ...normalized, alias_external_ids: [] }],
        items: [],
      }),
    ).toBeNull();
    expect(
      validateNormalizedBatch({
        conversations: [{ ...normalized, alias_external_ids: [''] }],
        items: [],
      }),
    ).not.toBeNull();
    expect(
      validateNormalizedBatch({
        conversations: [{ ...normalized, alias_external_ids: ['a', 'a'] }],
        items: [],
      }),
    ).not.toBeNull();
    expect(
      validateNormalizedBatch({
        conversations: [{ ...normalized, alias_external_ids: [normalized.external_id] }],
        items: [],
      }),
    ).not.toBeNull();
  });

  test('Amendment 18 (2/2): account-files.ts path builders table test and ItemOriginal contracts', () => {
    const dataDir = '/var/olympus-data';
    const validCases: readonly {
      readonly accountId: string;
      readonly itemId: string;
    }[] = [
      { accountId: 'acct-1', itemId: 'item-1' },
      { accountId: 'acct_2', itemId: 'item_2' },
      { accountId: 'A0_b-9', itemId: 'Z9_y-0' },
    ];
    for (const row of validCases) {
      expect(accountFolder(dataDir, row.accountId)).toBe(join(dataDir, 'accounts', row.accountId));
      expect(accountHelperFolder(dataDir, row.accountId)).toBe(
        join(dataDir, 'accounts', row.accountId, 'helper'),
      );
      expect(accountOriginalPath(dataDir, row.accountId, row.itemId)).toBe(
        join(dataDir, 'accounts', row.accountId, 'originals', row.itemId),
      );
    }

    const badIds: readonly { readonly label: string; readonly id: string }[] = [
      { label: 'empty id', id: '' },
      { label: 'dot-dot', id: '..' },
      { label: 'single dot', id: '.' },
      { label: 'forward slash', id: 'a/b' },
      { label: 'backslash', id: 'a\\b' },
      { label: 'embedded NUL', id: 'a\0b' },
      { label: 'only NUL', id: '\0' },
      { label: 'whitespace', id: 'acct 1' },
      { label: 'dot inside id', id: 'acct.1' },
    ];
    const expectRangeError = (fn: () => unknown): void => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught instanceof RangeError).toBe(true);
    };

    for (const row of badIds) {
      expectRangeError(() => accountFolder(dataDir, row.id));
      expectRangeError(() => accountHelperFolder(dataDir, row.id));
      expectRangeError(() => accountOriginalPath(dataDir, row.id, 'item-1'));
      expectRangeError(() => accountOriginalPath(dataDir, 'acct-1', row.id));
    }

    const localOrig: ItemOriginal = {
      kind: 'local',
      mime_type: 'audio/ogg',
      filename: 'voice.ogg',
      size_bytes: 1024,
    };
    const remoteOrig: ItemOriginal = {
      kind: 'remote',
      url: 'https://provider.test/file/1',
      mime_type: 'application/pdf',
    };
    const upsertLocal: UpsertItemInput = {
      account_id: 'acct-1',
      source: 'synthetic-source',
      external_id: 'ext-1',
      media_kind: 'audio',
      original: localOrig,
    };
    const upsertClear: UpsertItemInput = {
      account_id: 'acct-1',
      source: 'synthetic-source',
      external_id: 'ext-1',
      media_kind: 'audio',
      original: null,
    };
    const resShape: UpsertItemResult['original'] = 'local';
    const pendingShape: PendingWorkItem['original'] = remoteOrig;
    const journalState: StoreJournalState = {
      clear_owed_since: null,
      originals_owed: 0,
      media_owed: 0,
    };

    expect(upsertLocal.original?.kind).toBe('local');
    expect(upsertClear.original).toBeNull();
    expect(resShape).toBe('local');
    expect(pendingShape.kind).toBe('remote');
    expect(journalState.originals_owed).toBe(0);
  });

  test('Amendment 21 (1/2): memory-core exports IngestEnvelope, IngestItemError, IngestResponse, and IngestHandler', async () => {
    const envelope: IngestEnvelope = {
      account_id: 'acct-1',
      source: 'synthetic-source',
      part: 'default',
    };
    const itemError: IngestItemError = {
      external_id: 'ext-bad',
      message: 'missing saved_at',
    };
    const response: IngestResponse = {
      accepted: 1,
      created: 1,
      updated: 0,
      rejected: 1,
      errors: [itemError],
    };
    const handler: IngestHandler = {
      async ingest(env) {
        expect(env.account_id).toBe('acct-1');
        return response;
      },
    };
    const out = await handler.ingest(
      envelope,
      { items: [] },
      {
        id: 'tok-1',
        surface: 'cli',
        label: 'cli',
        is_secure_model_agent: false,
        may_vouch_owner_turn: true,
        approval_channels: [],
        created_at: 1,
        revoked_at: null,
      },
    );
    expect(out.accepted).toBe(1);
    expect(out.errors?.[0]?.external_id).toBe('ext-bad');
  });

  test('Amendment 24 (part A): secureUnitKey, ReadScope.secureUnits minting rules, and scoped method extraction', () => {
    expect(secureUnitKey({ id: 'item-1', conversation_id: 'chat-42' })).toBe('conv:chat-42');
    expect(secureUnitKey({ id: 'item-1', conversation_id: null })).toBe('item:item-1');

    const priv = createPrivateReadScope('a24-priv');
    expect('secureUnits' in priv).toBe(false);
    expect(priv.secureUnits).toBeUndefined();

    const unrestricted = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a24-sec',
      reason: 'unrestricted secure scope',
    });
    expect('secureUnits' in unrestricted).toBe(false);
    expect(unrestricted.secureUnits).toBeUndefined();

    const inputSet = new Set(['conv:chat-1', 'item:item-2']);
    const unitScoped = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a24-units',
      reason: 'under raw secure limit',
      secureUnits: inputSet,
    });
    expect(Object.isFrozen(unitScoped)).toBe(true);
    expect(isMintedReadScope(unitScoped)).toBe(true);
    expect(() => assertMintedReadScope(unitScoped)).not.toThrow();
    const units = unitScoped.secureUnits;
    expect(units).toBeDefined();
    expect(units instanceof Set).toBe(false);
    expect(Object.isFrozen(units)).toBe(true);
    expect(units?.has('conv:chat-1')).toBe(true);
    expect(units?.has('item:item-2')).toBe(true);
    expect(units?.size).toBe(2);
    expect(units ? [...units] : []).toEqual(['conv:chat-1', 'item:item-2']);
    // Repeated iteration works cleanly.
    expect(units ? [...units] : []).toEqual(['conv:chat-1', 'item:item-2']);

    // Type-level check: secureUnits is a read-only interface, not a ReadonlySet backed by a Set.
    type ScopeUnits = NonNullable<ReadScope['secureUnits']>;
    type AssertFalse<T extends false> = T;
    const _notReadonlySet: AssertFalse<ScopeUnits extends ReadonlySet<string> ? true : false> =
      false;
    const _noAddMethod: AssertFalse<'add' extends keyof ScopeUnits ? true : false> = false;
    expect(_notReadonlySet).toBe(false);
    expect(_noAddMethod).toBe(false);

    // Copying: mutating the caller's set after minting must not affect the minted scope.
    inputSet.add('item:sneaky');
    expect(units?.has('item:sneaky')).toBe(false);
    expect(units?.size).toBe(2);
    expect(units ? [...units] : []).toEqual(['conv:chat-1', 'item:item-2']);

    // Tamper resistance: Set.prototype.add.call and cast-and-add cannot widen the minted scope.
    expect(() => Set.prototype.add.call(units, 'item:tampered-proto')).toThrow();
    expect(units?.has('item:tampered-proto')).toBe(false);
    expect(units?.size).toBe(2);
    expect(units ? [...units] : []).toEqual(['conv:chat-1', 'item:item-2']);

    expect(() => (units as unknown as Set<string>).add('item:tampered-cast')).toThrow();
    expect(units?.has('item:tampered-cast')).toBe(false);
    expect(units?.size).toBe(2);
    expect(units ? [...units] : []).toEqual(['conv:chat-1', 'item:item-2']);

    expect(() => Set.prototype.delete.call(units, 'conv:chat-1')).toThrow();
    expect(() => Set.prototype.clear.call(units)).toThrow();
    expect(units?.has('conv:chat-1')).toBe(true);
    expect(units?.size).toBe(2);
    expect(units ? [...units] : []).toEqual(['conv:chat-1', 'item:item-2']);

    // A minted scope's secureUnits view can itself be passed to createElevatedReadScope.
    const copiedFromView = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a24-units-copy',
      reason: 'copy from ReadonlySecureUnits view',
      secureUnits: units,
    });
    expect(copiedFromView.secureUnits?.size).toBe(2);
    expect(copiedFromView.secureUnits ? [...copiedFromView.secureUnits] : []).toEqual([
      'conv:chat-1',
      'item:item-2',
    ]);

    // Empty set is allowed.
    const emptyScoped = createElevatedReadScope({
      maxLevel: LEVEL_SECURE,
      callerId: 'a24-empty',
      reason: 'empty secureUnits allowed',
      secureUnits: new Set<string>(),
    });
    expect(emptyScoped.secureUnits?.size).toBe(0);
    expect(emptyScoped.secureUnits ? [...emptyScoped.secureUnits] : null).toEqual([]);
    expect(isMintedReadScope(emptyScoped)).toBe(true);

    // Non-Secure maxLevel with secureUnits throws.
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_PRIVATE,
        callerId: 'a24-bad',
        reason: 'private with secureUnits',
        secureUnits: new Set(['item:1']),
      }),
    ).toThrow(/LEVEL_SECURE|secureUnits/i);
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_RESERVED_LOCAL,
        callerId: 'a24-bad',
        reason: 'reserved with secureUnits',
        secureUnits: new Set(['item:1']),
      }),
    ).toThrow(/LEVEL_SECURE|secureUnits/i);
    expect(() =>
      createElevatedReadScope({
        maxLevel: LEVEL_SECRET as never,
        callerId: 'a24-bad',
        reason: 'secret with secureUnits',
        secureUnits: new Set(['item:1']),
      }),
    ).toThrow();

    // Hand-made and spread objects carrying secureUnits are rejected as unminted.
    const forgedPlain = {
      maxLevel: LEVEL_SECURE,
      callerId: 'forger',
      reason: 'forged',
      secureUnits: new Set(['item:1']),
    } as unknown as ReadScope;
    const forgedSpread = { ...unrestricted, secureUnits: new Set(['item:1']) } as ReadScope;
    const forgedCopy = { ...unitScoped } as ReadScope;
    for (const forged of [forgedPlain, forgedSpread, forgedCopy]) {
      expect(isMintedReadScope(forged)).toBe(false);
      expect(() => assertMintedReadScope(forged)).toThrow('Unminted');
    }

    // Scoped method extraction from contracts/store.ts finds all 17 ReadScope methods (Amendment 48 adds explainItemLevel).
    const scopedMethods = extractScopedStoreMethods();
    expect(scopedMethods).toHaveLength(17);
    expect(scopedMethods).toContain('getItem');
    expect(scopedMethods).toContain('listItems');
    expect(scopedMethods).toContain('searchFts');
    expect(scopedMethods).toContain('searchVectors');
    expect(scopedMethods).toContain('getReplyEdges');
    expect(scopedMethods).toContain('getCoverageStats');
  });

  test('Amendment 24 (part B): VerbCallOptions.probe, SecureUnitRef, and ReadResult.secure_units', () => {
    const opts: VerbCallOptions = { probe: true };
    const unitChat: SecureUnitRef = { unit: 'conv:chat-1', title: 'Private Thread' };
    const unitStandalone: SecureUnitRef = { unit: 'item:doc-7', title: null };
    const probeResult: ReadResult = {
      items: [],
      omitted_secure_count: 2,
      secure_units: [unitChat, unitStandalone],
    };
    const normalResult: ReadResult = {
      items: [],
      omitted_secure_count: 0,
    };

    expect(opts.probe).toBe(true);
    expect(probeResult.secure_units).toEqual([unitChat, unitStandalone]);
    expect(probeResult.omitted_secure_count).toBe(2);
    expect(normalResult.secure_units).toBeUndefined();
  });

  test('Amendment 24 (part C): OwnerRuleChange shapes, check/apply result types, and Store methods', () => {
    const setChange: SetOwnerRuleChange = {
      kind: 'set_rule',
      rule: {
        target_kind: 'folder',
        target_id: 'fld-1',
        rule_kind: 'tier',
        tier: LEVEL_SECURE,
        source_origin: 'agent',
      },
      summary: 'Raise folder to Secure',
    };
    const delChange: DeleteOwnerRuleChange = {
      kind: 'delete_rule',
      rule_id: 'rule-1',
    };
    const undoChange: UndoOwnerRuleChange = {
      kind: 'undo',
      change_id: 'chg-1',
    };
    const allChanges: readonly OwnerRuleChange[] = [setChange, delChange, undoChange];
    const check: OwnerRuleChangeCheck = { found: true, lowers: false };
    const applied: ApplyOwnerRuleChangeResult = {
      status: 'applied',
      rule: null,
      affected_item_count: 1,
      change_id: 'chg-2',
    };
    const needsTap: ApplyOwnerRuleChangeResult = { status: 'needs_tap' };
    const notFound: ApplyOwnerRuleChangeResult = { status: 'not_found' };
    const applyRef: Store['applyOwnerRuleChange'] | undefined = undefined;
    const checkRef: Store['checkOwnerRuleChange'] | undefined = undefined;

    expect(allChanges).toHaveLength(3);
    expect(check.found).toBe(true);
    expect(applied.status).toBe('applied');
    expect(needsTap.status).toBe('needs_tap');
    expect(notFound.status).toBe('not_found');
    expect(applyRef).toBeUndefined();
    expect(checkRef).toBeUndefined();
    expect(STORE_CONTRACT_METHODS).toContain('applyOwnerRuleChange');
    expect(STORE_CONTRACT_METHODS).toContain('checkOwnerRuleChange');
  });

  test('Amendment 32: mediaCachePath and the media debt count', () => {
    const dataDir = join('/', 'tmp', 'olympus-a32');
    const sha = 'ab'.repeat(32);
    expect(mediaCachePath(dataDir, sha)).toBe(join(dataDir, 'media-cache', `${sha}.jpg`));
    for (const bad of ['', 'AB'.repeat(32), 'ab'.repeat(31), `${'ab'.repeat(32)}0`, '../x']) {
      let caught: unknown;
      try {
        mediaCachePath(dataDir, bad);
      } catch (err) {
        caught = err;
      }
      expect(caught instanceof RangeError).toBe(true);
    }
    const owed: StoreJournalState = { clear_owed_since: 1, originals_owed: 0, media_owed: 2 };
    expect(owed.media_owed).toBe(2);
  });

  test('Amendment 33: Store.findConversation is a contract method', () => {
    const findRef: Store['findConversation'] | undefined = undefined;
    expect(findRef).toBeUndefined();
    expect(STORE_CONTRACT_METHODS).toContain('findConversation');
  });

  test('Amendment 34: a metered request carries its price; the connector books nothing itself', () => {
    const spend: ConnectorRequestSpend = {
      max_cost_microusd: 500,
      billed: (res) => ({ units: res.bodyText.length, cost_microusd: 5 }),
    };
    const req: ConnectorHttpRequest = { method: 'GET', url: 'https://api.example.test/x', spend };
    expect(req.spend?.max_cost_microusd).toBe(500);
    // Compile-time: ConnectorContext has no recordSpend (this line fails typecheck if it returns).
    const noRecordSpend: 'recordSpend' extends keyof ConnectorContext ? never : true = true;
    expect(noRecordSpend).toBe(true);
  });

  test('Amendment 37: Store.placeOriginal answers placed, not_wanted or failed', () => {
    type Answer = Awaited<ReturnType<Store['placeOriginal']>>;
    const answers: readonly Answer[] = ['placed', 'not_wanted', 'failed'];
    expect(answers).toHaveLength(3);
    expect(STORE_CONTRACT_METHODS).toContain('placeOriginal');
  });

  test('Amendment 38: folder membership has its own door', () => {
    const page = {
      folder_external_id: 'f-1',
      part: 'bookmarks',
      item_external_ids: ['p-1', 'p-2'],
      listing: 'pass-1',
      last: true,
    };
    expect(validateNormalizedBatch({ items: [], folder_members: [page] })).toBeNull();
    const tooMany = Array.from(
      { length: DEFAULT_LIMITS.PUSH_BATCH_MAX_ITEMS + 1 },
      (_, i) => `p-${i}`,
    );
    expect(
      validateNormalizedBatch({
        items: [],
        folder_members: [{ ...page, item_external_ids: tooMany }],
      }),
    ).not.toBeNull();
    expect(
      validateNormalizedBatch({ items: [], folder_members: [{ ...page, listing: '' }] }),
    ).not.toBeNull();
    const result: Awaited<ReturnType<Store['applyFolderMembers']>> = {
      stamped: 2,
      skipped: 0,
      removed: 1,
    };
    expect(Object.keys(result)).toHaveLength(3);
    expect(STORE_CONTRACT_METHODS).toContain('applyFolderMembers');
  });
});
