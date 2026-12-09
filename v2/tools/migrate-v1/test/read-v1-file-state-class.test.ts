import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECRET } from '@olympus/memory-core';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { V1_DOMAINS, V1_TIERS, V1_WA_SOURCE } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Extraction,
  writeV1Ledger,
  writeV1NamedFile,
  writeV1OwnerConfig,
  writeV1SecretLocations,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  ACCOUNT,
  BODY,
  OTHER_ACCOUNT,
  TIMESTAMP,
  doorDeps,
  keyed,
  ledgerRow,
  locationRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';

const source = 'dropbox.files';
const scopeFolder = '/Workshop';
const currentVersion = 'current-file-version';
const olderVersion = 'old-file-version';

type FileStateInput = {
  id: string;
  body?: string;
  namesOnly?: boolean;
  neverRead?: boolean;
  failedExtract?: boolean;
  folder?: string;
};
type Paths = ReturnType<typeof makePaths>;
type FileSubject = { id: string; provider: string };

function writeFiles(paths: Paths, inputs: readonly FileStateInput[]) {
  const fixtures = inputs.map((input, i) => {
    const subject = { id: input.id, provider: 'dropbox' };
    const rows = storeRows(subject, input.body ?? '', i + 1);
    const folder = input.folder ?? (input.namesOnly ? scopeFolder : '/Working');
    return {
      syncRuns: rows.sync_runs.map((row) => ({ ...row, connector_id: source })),
      items: rows.items.map((row) => ({
        ...row,
        source_version: currentVersion,
        content_hash: input.body ? sha256Hex(input.body) : null,
        bytes_available: input.neverRead ? 0 : null,
        locator_uri: `${folder}/${input.id}`,
        source_scope_folder_keys_json: JSON.stringify([folder]),
      })),
      chunks: rows.chunks,
      ledger: { ...ledgerRow(subject), ...(input.neverRead ? { content_read: 0 } : {}) },
      jobs: input.failedExtract ? [failedJob(subject)] : [],
    };
  });
  const stem = storeStem(paths.root, V1_DOMAINS.internal, source);
  writeV1Store(`${stem}.sqlite`, {
    sync_runs: fixtures.flatMap(({ syncRuns }) => syncRuns),
    items: fixtures.flatMap(({ items }) => items),
    chunks: fixtures.flatMap(({ chunks }) => chunks),
  });
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, {
    tier_items: fixtures.map(({ ledger }) => ledger),
  });
  const jobs = fixtures.flatMap((plant) => plant.jobs);
  if (jobs.length > 0) writeV1Extraction(extractionFile(paths), { extraction_jobs: jobs });
}

function writeFile(paths: Paths, input: FileStateInput) {
  writeFiles(paths, [input]);
  return { id: input.id, provider: 'dropbox' };
}

function extractionFile(paths: Paths) {
  return join(paths.root, 'file-extraction-jobs.sqlite');
}

function failedJob(subject: FileSubject, account = ACCOUNT, version = currentVersion) {
  const { conversation_key: _conversation, ...keys } = keyed({ ...subject, account });
  return {
    ...keys,
    job_id: `${account}/${subject.id}/${version}`,
    corpus_id: 'file-state-corpus',
    approved_scope_key: scopeFolder,
    local_item_id: 'file-1',
    source_version: version,
    extractor_kind: 'local_text',
    extractor_version: 'fixture',
    policy_decision: 'allow',
    status: 'failed_terminal',
    last_error_kind: 'fixture-read-error',
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
}

function setFolderMode(paths: Paths) {
  // v1 source-scope-approval.ts stores the owner's folder dispositions here.
  writeV1NamedFile(
    join(paths.root, 'file-source-scopes.json'),
    JSON.stringify({
      selections: [{ source_id: source, key: scopeFolder, state: 'metadata_only' }],
    }),
  );
}

function state(snapshot: ReturnType<typeof readFixture>, id: string, folder: string) {
  const { item, settlement, envelope } = yieldedItem(snapshot, id);
  const group = envelope.batch.folders?.find(({ external_id }) => external_id === folder);
  if (!group) fail(`No source folder ${folder} for ${id}`);
  return {
    mode: group.sync_mode ?? 'full',
    text: item.body_text,
    extraction: settlement.extract_status,
    error: settlement.extract_error,
    chunkText: settlement.chunks.map(({ text }) => text),
  };
}

const cases = [
  {
    id: 'named-and-failed',
    namesOnly: true,
    failedExtract: true,
    expected: ['names_only', null, 'skipped', null, []],
  },
  {
    id: 'named-empty',
    namesOnly: true,
    expected: ['names_only', null, 'skipped', null, []],
  },
  {
    id: 'named-with-text',
    namesOnly: true,
    body: BODY,
    expected: ['names_only', null, 'skipped', null, []],
  },
  {
    id: 'named-with-text-and-failure',
    namesOnly: true,
    body: BODY,
    failedExtract: true,
    expected: ['names_only', null, 'skipped', null, []],
  },
  {
    id: 'current-failure',
    failedExtract: true,
    expected: ['full', null, 'failed', 'fixture-read-error', []],
  },
  {
    id: 'unread-in-regular-folder',
    neverRead: true,
    expected: ['full', null, 'skipped', null, []],
  },
  { id: 'empty-in-regular-folder', expected: ['full', null, 'skipped', null, []] },
  {
    id: 'text-and-failure',
    body: BODY,
    failedExtract: true,
    expected: ['full', null, 'failed', 'fixture-read-error', []],
  },
  { id: 'ordinary-text', body: BODY, expected: ['full', BODY, 'ready', null, [BODY]] },
] satisfies (FileStateInput & { expected: readonly unknown[] })[];

for (const row of cases) {
  test(`Wall 7 file-state row: ${row.id}`, () =>
    withTempDir('l8-file-state-', (dir) => {
      const paths = makePaths(dir);
      setFolderMode(paths);
      writeFile(paths, row);
      const snapshot = readFixture(paths);
      const actual = state(snapshot, row.id, row.namesOnly ? scopeFolder : '/Working');
      const [mode, text, extraction, error, chunkText] = row.expected;
      expect(actual).toEqual({ mode, text, extraction, error, chunkText });
      if (row.id === 'named-empty') {
        expect(snapshot.report.fileStateCounts.names_only_no_text).toEqual({
          ids: [row.id],
          count: 1,
        });
      }
    }));
}

test('Wall 7: a Secret file with text is counted once in the same row as its ordinary sibling', () =>
  withTempDir('l8-secret-file-state-', (dir) => {
    const paths = makePaths(dir);
    const ordinary = { id: 'ordinary-file', body: BODY };
    const secret = { id: 'secret-file', body: BODY };
    writeFiles(paths, [ordinary, secret]);
    writeV1OwnerConfig(paths.root, 'tier-rules.json', {
      rules: [
        {
          id: 'fixture-secret-file',
          tier: V1_TIERS.secret,
          match: { pathPrefix: `/Working/${secret.id}` },
        },
      ],
    });
    const snapshot = readFixture(paths);
    const { item, settlement } = yieldedItem(snapshot, secret.id);
    expect([settlement.tier, settlement.secret_tombstone, item.body_text]).toEqual([
      LEVEL_SECRET,
      true,
      undefined,
    ]);
    const populated = Object.entries(snapshot.report.fileStateCounts).filter(
      ([, value]) => value.count !== 0 || value.ids.length !== 0,
    );
    expect(
      populated.map(([row, value]) => [row, { count: value.count, ids: [...value.ids].sort() }]),
    ).toEqual([['ready_with_text', { count: 2, ids: [ordinary.id, secret.id].sort() }]]);
  }));

for (const chosen of [0, 1]) {
  test(`Wall 6: generated folder scopes stay names-only with copy ${chosen + 1} named`, () =>
    withTempDir('l8-protective-folder-scopes-', (dir) => {
      const paths = makePaths(dir);
      const folders = [paths.root, join(paths.root, 'olympus-config')];
      const modes = ['ingest', 'metadata_only'] as const;
      const dispositions = [
        ...modes.flatMap((first) => modes.map((second) => [first, second])),
        ['metadata_only', undefined],
        [undefined, 'metadata_only'],
      ];
      const scenarios = dispositions.map((states, index) => ({
        id: `scoped-file-${index}`,
        folder: `/Scope-${index}`,
        body: BODY,
        states,
      }));
      writeFiles(paths, scenarios);
      for (const [index, folder] of folders.entries()) {
        writeV1NamedFile(
          join(folder, 'file-source-scopes.json'),
          JSON.stringify({
            selections: scenarios.flatMap((row) => {
              const state = row.states[index];
              return state ? [{ source_id: source, key: row.folder, state }] : [];
            }),
          }),
        );
      }
      const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir: folders[chosen]! });
      const snapshot = reader.readDataRoot(paths.root);
      const actual = scenarios.map(({ id, folder }) => ({ id, ...state(snapshot, id, folder) }));
      expect(actual).toEqual(
        scenarios.map(({ id, states }) =>
          states.includes('metadata_only')
            ? {
                id,
                mode: 'names_only',
                text: null,
                extraction: 'skipped',
                error: null,
                chunkText: [],
              }
            : { id, mode: 'full', text: BODY, extraction: 'ready', error: null, chunkText: [BODY] },
        ),
      );
    }));
}

test('Wall 6: the unchosen ingestion exclusion keeps its file out and counts as protection', () =>
  withTempDir('l8-protective-exclusion-', (dir) => {
    const paths = makePaths(dir);
    const item = writeFile(paths, { id: 'excluded-file', folder: scopeFolder, body: BODY });
    const chosen = join(paths.root, 'olympus-config');
    const filename = 'sources/ingestion-exclusions.json';
    writeV1NamedFile(join(chosen, filename), JSON.stringify({ schemaVersion: 1, rules: [] }));
    const excluded = writeV1NamedFile(
      join(paths.root, filename),
      JSON.stringify({
        schemaVersion: 1,
        rules: [
          { id: 'keeps-out', mode: 'exclude', sources: [source], path_prefixes: [scopeFolder] },
        ],
      }),
    );

    const reader = createV1Reader({ ...doorDeps(paths), ownerConfigDir: chosen });
    const snapshot = reader.readDataRoot(paths.root);
    const items = [...snapshot.batches()].flatMap(({ batch, settlements }) =>
      batch.items.flatMap((candidate) => {
        if (candidate.external_id !== item.id) return [];
        const folder = batch.folders?.find((entry) => entry.external_id === scopeFolder);
        const settlement = settlements.find((entry) => entry.external_id === item.id);
        return [
          {
            mode: folder?.sync_mode ?? 'full',
            body: candidate.body_text ?? null,
            extraction: settlement?.extract_status,
            chunks: settlement?.chunks,
          },
        ];
      }),
    );
    // A skip disposition can be carried to the writer, or the item can be omitted entirely.
    if (items.length)
      expect(items).toEqual([{ mode: 'skip', body: null, extraction: 'skipped', chunks: [] }]);
    expect(snapshot.report.ignoredSettingsCopies).toEqual([
      { path: realpathSync(excluded), entries: 1, levelRaises: 0, protectiveEntriesApplied: 1 },
    ]);
  }));

test('Wall 7: an unread file leaves the mode of its shared folder unchanged', () =>
  withTempDir('l8-shared-folder-mode-', (dir) => {
    const basePaths = makePaths(join(dir, 'base'));
    const paths = makePaths(join(dir, 'augmented'));
    const normal = { id: 'ordinary-sibling', body: BODY };
    const unread = { id: 'unread-sibling', neverRead: true };
    writeFile(basePaths, normal);
    writeFiles(paths, [normal, unread]);
    const baseline = state(readFixture(basePaths), normal.id, '/Working');
    const snapshot = readFixture(paths);
    expect(state(snapshot, unread.id, '/Working').mode).toBe(baseline.mode);
    expect(state(snapshot, normal.id, '/Working')).toEqual(baseline);
  }));

test('Wall 7: a persisted ingestion path rule determines folder mode and suppresses text', () =>
  withTempDir('l8-ingestion-path-rule-', (dir) => {
    const paths = makePaths(dir);
    // v1 source-ingestion-exclusions.ts reads this document from the owner config.
    writeV1NamedFile(
      join(paths.root, 'olympus-config', 'sources', 'ingestion-exclusions.json'),
      JSON.stringify({
        schemaVersion: 1,
        rules: [
          {
            id: 'fixture-owner-rule',
            mode: 'metadata_only',
            sources: [source],
            path_prefixes: [scopeFolder],
            folder_ids: [],
            reason: 'fixture owner policy',
          },
        ],
      }),
    );
    const item = writeFile(paths, { id: 'under-path-rule', folder: scopeFolder, body: BODY });
    expect(state(readFixture(paths), item.id, scopeFolder)).toEqual({
      mode: 'names_only',
      text: null,
      extraction: 'skipped',
      error: null,
      chunkText: [],
    });
  }));

test('Wall 7: the v1 Dropbox Archive default supplies names-only mode without item evidence', () =>
  withTempDir('l8-source-default-mode-', (dir) => {
    const paths = makePaths(dir);
    // v1 source-ingestion-policy.ts default Dropbox rules defer /Archive.
    const folder = '/Archive';
    const item = writeFile(paths, { id: 'under-default', folder, body: BODY });
    expect(state(readFixture(paths), item.id, folder)).toEqual({
      mode: 'names_only',
      text: null,
      extraction: 'skipped',
      error: null,
      chunkText: [],
    });
  }));

test('Wall 7: the report partitions the planted files by state, with ids and counts only', () =>
  withTempDir('l8-file-state-counts-', (dir) => {
    const paths = makePaths(dir);
    setFolderMode(paths);
    const rows = cases.filter(({ id }) =>
      ['named-with-text', 'unread-in-regular-folder', 'text-and-failure'].includes(id),
    );
    writeFiles(paths, rows);
    const snapshot = readFixture(paths);
    const ids = [...snapshot.batches()]
      .flatMap(({ batch }) => batch.items.map((item) => item.external_id))
      .sort();
    expect(ids).toEqual(rows.map(({ id }) => id).sort());
    const report = snapshot.report as typeof snapshot.report & {
      fileStateCounts?: Record<string, { ids: readonly string[]; count: number }>;
    };
    const populated = Object.values(report.fileStateCounts ?? {}).filter(
      ({ count }) => count !== 0,
    );
    expect(populated.sort((a, b) => (a.ids[0] ?? '').localeCompare(b.ids[0] ?? ''))).toEqual(
      ids.map((id) => ({ ids: [id], count: 1 })),
    );
  }));

const irrelevantExtractionRows = {
  'another account with the same provider id': { account: OTHER_ACCOUNT, version: currentVersion },
  'an older copy of the same item': { account: ACCOUNT, version: olderVersion },
} as const;

for (const [label, { account, version }] of Object.entries(irrelevantExtractionRows)) {
  test(`Add one thing: a failed extraction for ${label} keeps the yield identical`, () =>
    withTempDir('l8-irrelevant-extraction-', (dir) => {
      const paths = makePaths(dir);
      const item = writeFile(paths, { id: 'body-never-read', neverRead: true });
      const base = JSON.stringify([...readFixture(paths).batches()]);
      writeV1Extraction(extractionFile(paths), {
        extraction_jobs: [failedJob(item, account, version)],
      });
      expect(JSON.stringify([...readFixture(paths).batches()])).toBe(base);
    }));
}

const fileYieldRows = [
  'names_only_with_failure',
  'names_only_no_text',
  'names_only_with_text',
  'names_only_with_text_and_failure',
  'failed_extract_no_text',
  'unread_no_text',
  'empty_no_text',
  'text_and_failed_extract',
  'ready_with_text',
] as const satisfies readonly import('../src/read/index.ts').V1FileStateId[];

// v1 source, provider and family -> v2 source and part. Include each archive family.
const sourceYieldRows = [
  ['x.bookmarks', 'x', 'x', 'x', 'bookmarks'],
  [V1_WA_SOURCE, 'whatsapp', 'chat', 'whatsapp', 'messages'],
  ['telegram.messages', 'telegram', 'chat', 'telegram', 'messages'],
  ['readwise.library', 'readwise', 'readwise', 'readwise', 'library'],
  ['gmail.email', 'gmail', 'email', 'gmail', 'email'],
  ['google_drive.docs', 'google_drive', 'file', 'gdrive', 'docs'],
  ['dropbox.files', 'dropbox', 'file', 'dropbox', 'files'],
  ['evernote.notes', 'evernote', 'note', 'evernote', 'notes'],
  ['local.files', 'local_files', 'file', 'local-files', 'files'],
  ['archive.imports', 'archive', 'email', 'archive-imports', 'email'],
  ['archive.imports', 'archive', 'chat', 'archive-imports', 'chat'],
  ['archive.imports', 'archive', 'note', 'archive-imports', 'note'],
] as const;

test('Yield table: every file-state row retains its id, including Secret files and a location-only tombstone', () =>
  withTempDir('l8-yield-file-ids-', (dir) => {
    const paths = makePaths(dir);
    setFolderMode(paths);
    const files = cases.flatMap((plant, index) =>
      [false, true].map((secret) => ({
        ...plant,
        id: `${secret ? 'secret' : 'ordinary'}-${plant.id}`,
        row: fileYieldRows[index]!,
        secret,
      })),
    );
    writeFiles(paths, files);
    const dropbox = storeStem(paths.root, V1_DOMAINS.internal, source);
    writeV1SecretLocations(`${dropbox}.secret-locations.sqlite`, {
      secret_locations: files
        .filter(({ secret }) => secret)
        .map(({ id }) => locationRow({ id, provider: 'dropbox' }, 1)),
    });

    // Discovery has a store for the source, but this file has no item, ledger or extraction row.
    const orphan = { id: 'secret-local-location-only' };
    const local = storeStem(paths.root);
    writeV1Store(`${local}.sqlite`, {});
    writeV1SecretLocations(`${local}.secret-locations.sqlite`, {
      secret_locations: [locationRow(orphan, 0)],
    });

    const sourcePlants = sourceYieldRows.flatMap(([v1, provider, family, source, part], i) => {
      const stem = storeStem(paths.root, V1_DOMAINS.internal, v1);
      const dst = v1 === 'archive.imports' ? stem.replace(/internal$/, `${family}.internal`) : stem;
      return (['live', 'deleted', 'secret'] as const).map((state, index) => {
        const subject = {
          id: `source-row-${i}-${state}`,
          provider,
          conversation: `source-thread-${i}`,
        };
        const pk = (i + 1) * 10 + index;
        const rows = storeRows(subject, BODY, pk);
        writeV1Store(`${dst}.sqlite`, {
          ...rows,
          items: rows.items.map((row) => ({
            ...row,
            family,
            locator_uri: `/Export/${subject.id}.txt`,
            tombstoned: Number(state === 'deleted'),
          })),
        });
        writeV1Ledger(`${dst}.tier-ledger.sqlite`, {
          tier_items: [
            {
              ...ledgerRow(subject),
              family,
              content_tier: state === 'secret' ? V1_TIERS.secret : V1_TIERS.low,
            },
          ],
        });
        return { ...subject, v1, source, part, state, file: family === 'file' };
      });
    });

    const snapshot = readFixture(paths);
    const yielded = [...snapshot.batches()].flatMap(
      ({ v1_source_id, source, part, slot, account_external_id, batch, settlements }) =>
        batch.items.map((item, index) => {
          const settlement = settlements[index]!;
          return {
            account: account_external_id,
            v1: v1_source_id,
            source,
            slot,
            part,
            id: item.external_id,
            itemPart: item.part,
            settlementId: settlement.external_id,
            tier: settlement.tier,
            tombstone: settlement.secret_tombstone,
            body: item.body_text,
            status: item.status,
            conversation: item.conversation_external_id,
            folders: item.folder_external_ids,
          };
        }),
    );
    const byId = new Map(yielded.map((item) => [item.id, item]));
    expect(yielded.map(({ id }) => id).sort()).toEqual(
      [...files, ...sourcePlants, orphan].map(({ id }) => id).sort(),
    );
    for (const { id, secret, expected } of files) {
      expect(byId.get(id)).toEqual({
        account: ACCOUNT,
        v1: source,
        source: 'dropbox',
        slot: '1',
        part: 'files',
        itemPart: 'files',
        id,
        settlementId: id,
        tier: secret ? LEVEL_SECRET : LEVEL_PRIVATE,
        tombstone: secret,
        body: secret ? undefined : expected[1],
        status: secret ? undefined : 'live',
        conversation: secret ? undefined : 'archive-conversation',
        folders: secret
          ? undefined
          : [id.includes('named-') ? scopeFolder : '/Working', 'archive-label'],
      });
    }
    expect(byId.get(orphan.id)).toEqual({
      account: ACCOUNT,
      v1: 'local.files',
      source: 'local-files',
      slot: '1',
      part: 'files',
      itemPart: 'files',
      id: orphan.id,
      settlementId: orphan.id,
      tier: LEVEL_SECRET,
      tombstone: true,
      body: undefined,
      status: undefined,
      conversation: undefined,
      folders: undefined,
    });

    for (const { id, v1, source, part, state, conversation } of sourcePlants) {
      const secret = state === 'secret';
      expect(byId.get(id)).toEqual({
        account: ACCOUNT,
        v1,
        source,
        slot: '1',
        part,
        itemPart: part,
        id,
        settlementId: id,
        tier: secret ? LEVEL_SECRET : LEVEL_PRIVATE,
        tombstone: secret,
        body: secret ? undefined : state === 'live' ? BODY : null,
        status: secret ? undefined : state,
        conversation: secret ? undefined : conversation,
        folders: secret ? undefined : ['archive-folder', 'archive-label'],
      });
    }
    const sourceFileIds = sourcePlants
      .filter(({ file, state }) => file && state !== 'deleted')
      .map(({ id }) => id);
    const accountedIds: string[] = [];
    for (const [row, { ids, count }] of Object.entries(snapshot.report.fileStateCounts)) {
      expect(count).toBe(ids.length);
      expect(ids.filter((id) => id !== orphan.id).sort()).toEqual(
        [
          ...files.filter((file) => file.row === row).map(({ id }) => id),
          ...(row === 'ready_with_text' ? sourceFileIds : []),
        ].sort(),
      );
      accountedIds.push(...ids);
    }
    expect(accountedIds.sort()).toEqual(
      [...files.map(({ id }) => id), ...sourceFileIds, orphan.id].sort(),
    );
  }));
