import { join } from 'node:path';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { V1_DOMAINS, V1_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Extraction,
  writeV1Ledger,
  writeV1NamedFile,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import {
  ACCOUNT,
  BODY,
  TIMESTAMP,
  keyed,
  ledgerRow,
  makePaths,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';

export const source = 'dropbox.files';
export const scopeFolder = '/Workshop';
export const currentVersion = 'current-file-version';

export type FileStateInput = {
  id: string;
  body?: string;
  namesOnly?: boolean;
  neverRead?: boolean;
  failedExtract?: boolean;
  folder?: string;
  deleted?: boolean;
  secret?: boolean;
};
export type Paths = ReturnType<typeof makePaths>;
type FileSubject = { id: string; provider: string };

export function writeFiles(paths: Paths, inputs: readonly FileStateInput[]) {
  const fixtures = inputs.map((input, i) => {
    const subject = { id: input.id, provider: 'dropbox' };
    const rows = storeRows(subject, input.body ?? '', i + 1);
    const folder = input.folder ?? (input.namesOnly ? scopeFolder : '/Working');
    return {
      syncRuns: rows.sync_runs.map((row) => ({ ...row, connector_id: source })),
      items: rows.items.map((row) => ({
        ...row,
        tombstoned: Number(input.deleted ?? false),
        source_version: currentVersion,
        content_hash: input.body ? sha256Hex(input.body) : null,
        bytes_available: input.neverRead ? 0 : null,
        locator_uri: `${folder}/${input.id}`,
        source_scope_folder_keys_json: JSON.stringify([folder]),
      })),
      chunks: rows.chunks,
      ledger: {
        ...ledgerRow(subject),
        ...(input.neverRead ? { content_read: 0 } : {}),
        ...(input.secret ? { content_tier: V1_TIERS.secret } : {}),
      },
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

export function writeFile(paths: Paths, input: FileStateInput) {
  writeFiles(paths, [input]);
  return { id: input.id, provider: 'dropbox' };
}

export function extractionFile(paths: Paths) {
  return join(paths.root, 'file-extraction-jobs.sqlite');
}

export function failedJob(subject: FileSubject, account = ACCOUNT, version = currentVersion) {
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

export function fileApprovalDocument(selections: readonly { key: string; state: string }[]) {
  return {
    version: 1,
    approvals: [
      {
        source_id: source,
        account_generation: 'a'.repeat(64),
        revision: 'deadbeef-0000-4000-8000-000000000001',
        status: 'approved',
        selections,
        whole_account: false,
        approved_at: TIMESTAMP,
      },
    ],
  };
}

export function setFolderMode(paths: Paths) {
  // v1 source-scope-approval.ts stores the owner's folder dispositions here.
  writeV1NamedFile(
    join(paths.root, 'file-source-scopes.json'),
    JSON.stringify(fileApprovalDocument([{ key: scopeFolder, state: 'metadata_only' }])),
  );
}

export const cases = [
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

export const fileYieldRows = [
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
