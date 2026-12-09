import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECRET } from '@olympus/memory-core';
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
  ledgerRow,
  locationRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';

import {
  cases,
  currentVersion,
  extractionFile,
  failedJob,
  fileApprovalDocument,
  scopeFolder,
  setFolderMode,
  source,
  writeFile,
  writeFiles,
} from './file-state-fixtures.ts';

const olderVersion = 'old-file-version';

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
        expect(snapshot.report.fileStateCounts.names_only_no_text.count).toBe(1);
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
      ([, value]) => value.count !== 0,
    );
    expect(populated.map(([row, value]) => [row, value.count])).toEqual([['ready_with_text', 2]]);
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
          JSON.stringify(
            fileApprovalDocument(
              scenarios.flatMap((row) => {
                const state = row.states[index];
                return state ? [{ key: row.folder, state }] : [];
              }),
            ),
          ),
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

test('Yield identity: every v1 source and archive family keeps its file or item identity', () =>
  withTempDir('l8-yield-file-ids-', (dir) => {
    const paths = makePaths(dir);
    setFolderMode(paths);
    const files = cases.flatMap((plant) =>
      [false, true].map((secret) => ({
        ...plant,
        id: `${secret ? 'secret' : 'ordinary'}-${plant.id}`,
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
  }));
