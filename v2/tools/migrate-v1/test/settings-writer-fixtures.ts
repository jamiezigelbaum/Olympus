import { join } from 'node:path';
import { V1_ALL_TIERS, V1_WA_SOURCE } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1NamedFile, writeV1OwnerConfig } from '../../../proving-ground/archive/v1-writer.ts';
import { TIMESTAMP } from './reader-door-fixtures.ts';

const tierValues = V1_ALL_TIERS; // v1-archive: tier-classifier.ts (TIER_KEYS).
const matchKeys = ['pathPrefix', 'folderKey', 'label', 'sender', 'chat', 'source'];
const strengthValues = ['prior', 'force'];
const fileStates = ['ingest', 'metadata_only', 'on_demand', 'exclude'];
const exclusionModes = ['exclude', 'metadata_only', 'on_demand'];
const mailWindows = ['6m', '1y', '2y', '5y', 'all'];
const mailCategories = ['primary', 'social', 'promotions', 'updates', 'forums'];
const privacySources = [
  'dropbox.files',
  'google_drive.docs',
  'evernote.notes',
  'gmail.email',
  'telegram.messages',
  V1_WA_SOURCE,
];
const version = [1];
const approved = ['approved'];
const sender = 'planted-sender@example.invalid';

function approval(source_id: string, index: number) {
  return {
    source_id,
    account_generation: 'a'.repeat(64),
    grant_generation: 'b'.repeat(64),
    revision: `deadbeef-0000-4000-8000-00000000000${index}`,
    status: 'approved',
    approved_at: TIMESTAMP,
  };
}

export function fileScopeApproval(
  source: string,
  selections: readonly { key: string; state: string }[],
) {
  return { ...approval(source, 1), whole_account: false, selections };
}

const selections = fileStates.map((state, index) => ({
  key: `/archive/planted-folder-${index}`,
  state,
  ancestorKeys: ['/archive/planted-parent'],
}));
const fileApproval = (source: string, index: number) => ({
  ...approval(source, index),
  whole_account: false,
  selections,
  replaced_revision: 'planted-old-revision',
  previous_permissions: { wholeAccount: false, selections },
});

const mailApproval = (window: string) => ({
  ...approval('gmail.email', 0),
  mail_scope: {
    window,
    ...(window === 'all' ? {} : { content_after: TIMESTAMP }),
    skipped_categories: mailCategories,
    skipped_labels: [{ id: 'planted-label-id', name: 'planted-label-name' }],
    always_private_senders: [sender],
    skip_senders: ['planted-skipped@example.invalid'],
  },
  owner_tier_rules: [
    {
      id: 'planted-mail-rule',
      source: 'gmail',
      match: { sender },
      tier: 'secure',
      strength: 'force',
    },
  ],
});

const exclusionRules = [
  {
    id: 'planted-folder-exclusion',
    mode: 'metadata_only',
    sources: ['dropbox.files'],
    path_prefixes: ['/archive/planted-path'],
    folder_ids: [{ id: 'planted-folder-id', name: 'planted-folder-name' }],
    reason: 'planted reason for withholding folders',
  },
  {
    id: 'planted-media-exclusion',
    mode: 'on_demand',
    reason: 'planted reason for withholding media',
    media: {
      extensions: ['.pdf'],
      mime_prefixes: ['application/pdf'],
      min_bytes: 14,
      max_bytes: 95,
    },
  },
];

type OwnerFile = Parameters<typeof writeV1OwnerConfig>[1];
type Document = Record<string, unknown>;
type SettingsFixture = {
  file: OwnerFile | 'file-source-scopes.json' | 'sources/ingestion-exclusions.json';
  kind: string;
  populated: Document;
  other: readonly Document[];
  // Field paths normalize list positions to []. These annotate the writer's examples
  // for mutations, so removing an optional field is never treated as corruption.
  optional?: readonly string[];
  finite: Readonly<Record<string, readonly (string | number)[]>>;
};

const ruleEnums = (prefix: string) => ({
  [`${prefix}.tier`]: tierValues,
  [`${prefix}.strength`]: strengthValues,
});
// File-scope source IDs come from an extensible registry; unlike mail's
// single source, these are not a closed enum in the persisted writer.
const fileApprovalEnums = {
  'approvals[].status': approved,
  'approvals[].selections[].state': fileStates,
  'approvals[].previous_permissions.selections[].state': fileStates,
};

export const settingsFixtures: readonly SettingsFixture[] = [
  {
    // v1-archive: src/workers/classification/tier-rules.ts (serializeOwnerTierRule).
    file: 'tier-rules.json',
    kind: 'tier_rules',
    populated: {
      schemaVersion: 1,
      rules: matchKeys.map((key, index) => ({
        id: `planted-owner-rule-${index}`,
        source: 'local_files',
        match: {
          [key]:
            key === 'sender'
              ? sender
              : key === 'source'
                ? 'planted-provider'
                : `/archive/planted-match-${index}`,
        },
        tier: tierValues[index % tierValues.length],
        strength: strengthValues[index % strengthValues.length],
      })),
    },
    other: [{ schemaVersion: 1, rules: [] }],
    optional: ['rules[].source'],
    finite: { schemaVersion: version, ...ruleEnums('rules[]') },
  },
  {
    // v1-archive: src/workers/classification/privacy-profile.ts (writePrivacyProfile).
    file: 'privacy.json',
    kind: 'privacy_profile',
    populated: {
      schemaVersion: 1,
      description: 'planted privacy prose',
      updatedAt: TIMESTAMP,
      rules: [
        ...privacySources.slice(0, 3).map((source_id) => ({
          kind: 'folder',
          source_id,
          key: '/archive/planted-private-folder',
          display: 'planted folder display',
        })),
        {
          kind: 'label',
          source_id: 'gmail.email',
          key: 'planted-private-label-id',
          value: 'planted label display',
        },
        { kind: 'sender', source_id: 'gmail.email', value: sender },
        ...privacySources.slice(4).map((source_id) => ({
          kind: 'chat',
          source_id,
          key: 'planted-private-chat',
          display: 'planted chat display',
        })),
      ],
    },
    other: [
      { schemaVersion: 1, description: '', updatedAt: TIMESTAMP, rules: [] },
      {
        schemaVersion: 1,
        rules: [{ kind: 'chat', source_id: 'telegram.messages', key: 'studio' }],
      },
    ],
    optional: ['description', 'updatedAt', 'rules[].display'],
    finite: {
      schemaVersion: version,
      'rules[].kind': ['folder', 'label', 'sender', 'chat'],
      'rules[].source_id': privacySources,
    },
  },
  {
    // The LH writer fixture emits floors; v1-archive has no chat-floors.json writer.
    file: 'chat-floors.json',
    kind: 'chat_floors',
    populated: {
      floors: tierValues.map((tier, i) => ({
        chat: `planted-chat-${i}`,
        tier,
        source: 'planted-chat-provider',
      })),
    },
    other: [{ floors: [] }, { floors: [{ chat: 'studio', tier: 'secrets' }] }],
    optional: ['floors[].source'],
    finite: { 'floors[].tier': tierValues },
  },
  {
    // v1-archive: src/core/mail-source-scope.ts (approveMailSourceScope, carryMailOwnerRules).
    file: 'mail-source-scopes.json',
    kind: 'mail_source_scopes',
    populated: { version: 1, approvals: [mailApproval('6m')] },
    other: [
      ...mailWindows.slice(1).map((window) => ({ version: 1, approvals: [mailApproval(window)] })),
      {
        version: 1,
        approvals: [],
        carried_owner_rules: { source_id: 'gmail.email', always_private_senders: [sender] },
      },
      { version: 1, approvals: [] },
      { mail_scope: { always_private_senders: ['@synthetic.example'] } }, // LH fixture writer test
    ],
    optional: [
      'carried_owner_rules',
      'approvals[].grant_generation',
      'approvals[].mail_scope.content_after',
      'approvals[].owner_tier_rules[].source',
    ],
    finite: {
      version,
      'approvals[].source_id': ['gmail.email'],
      'approvals[].status': approved,
      'carried_owner_rules.source_id': ['gmail.email'],
      'approvals[].mail_scope.window': mailWindows,
      'approvals[].mail_scope.skipped_categories[]': mailCategories,
      ...ruleEnums('approvals[].owner_tier_rules[]'),
    },
  },
  {
    // v1-archive: src/core/source-scope-approval.ts (approveFileSourceScope, reconnect).
    file: 'file-source-scopes.json',
    kind: 'file_source_scopes',
    populated: {
      version: 1,
      approvals: [fileApproval('dropbox.files', 1), fileApproval('google_drive.docs', 2)],
    },
    other: [
      { version: 1, approvals: [] },
      {
        version: 1,
        approvals: [
          {
            ...approval('local.files', 3),
            whole_account: true,
            selections: [],
          },
        ],
      },
    ],
    optional: [
      'approvals[].grant_generation',
      'approvals[].replaced_revision',
      'approvals[].previous_permissions',
      'approvals[].selections[].ancestorKeys',
      'approvals[].previous_permissions.selections[].ancestorKeys',
    ],
    finite: { version, ...fileApprovalEnums },
  },
  {
    // v1-archive: src/workers/source-dispositions.ts (serializeSourceIngestionExclusions).
    file: 'sources/ingestion-exclusions.json',
    kind: 'ingestion_exclusions',
    populated: {
      schemaVersion: 1,
      rules: exclusionRules,
      previous_read_rules: {
        schemaVersion: 1,
        rules: exclusionRules.map((rule) => ({
          ...rule,
          sources: rule.sources ?? [],
          path_prefixes: rule.path_prefixes ?? [],
          folder_ids: rule.folder_ids ?? [],
        })),
      },
    },
    other: [{ schemaVersion: 1, rules: [] }],
    optional: [
      'previous_read_rules',
      'rules[].sources',
      'rules[].path_prefixes',
      'rules[].folder_ids',
      'rules[].media.min_bytes',
      'rules[].media.max_bytes',
      'previous_read_rules.rules[].media.min_bytes',
      'previous_read_rules.rules[].media.max_bytes',
    ],
    finite: {
      schemaVersion: version,
      'rules[].mode': exclusionModes,
      'previous_read_rules.schemaVersion': version,
      'previous_read_rules.rules[].mode': exclusionModes,
    },
  },
];

const writerEnvelopes = {
  'tier-rules.json': { schemaVersion: 1 },
  'privacy.json': { schemaVersion: 1, description: '', updatedAt: TIMESTAMP },
  'chat-floors.json': {},
  'mail-source-scopes.json': { version: 1 },
  'file-source-scopes.json': { version: 1 },
  'sources/ingestion-exclusions.json': { schemaVersion: 1 },
} satisfies Record<SettingsFixture['file'], Document>;

export function plantSettingsCopy(
  directory: string,
  file: SettingsFixture['file'],
  input: Document,
) {
  // Exact specimens preserve compatibility forms and deliberate corruption.
  // Raw bytes let the same writer plant invalid JSON.
  const document = 'exact' in input ? input.exact : { ...writerEnvelopes[file], ...input };
  if (
    file === 'file-source-scopes.json' ||
    file === 'sources/ingestion-exclusions.json' ||
    document instanceof Uint8Array ||
    document === null ||
    typeof document !== 'object' ||
    Array.isArray(document)
  ) {
    return writeV1NamedFile(
      join(directory, file),
      document instanceof Uint8Array ? document : JSON.stringify(document, null, 2) + '\n',
    );
  }
  return writeV1OwnerConfig(directory, file, document as Document);
}
