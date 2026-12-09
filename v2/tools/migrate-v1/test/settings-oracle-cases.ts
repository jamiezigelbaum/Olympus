import { V1_WA_SOURCE } from '../../../proving-ground/archive/v1-names.ts';
import { TIMESTAMP } from './reader-door-fixtures.ts';
import { fileScopeApproval, settingsFixtures } from './settings-writer-fixtures.ts';
import {
  categoryLabels,
  type ItemFacts,
  type SettingsKind,
  v1Decision,
} from './v1-settings-oracle.ts';

type Doc = Record<string, unknown>;
export type Case = {
  kind: SettingsKind;
  file: (typeof settingsFixtures)[number]['file'];
  name: string;
  doc: Doc;
  items: ItemFacts[];
};

const DROPBOX = 'dropbox.files';
const GMAIL = 'gmail.email';
const TELEGRAM = 'telegram.messages';
const SENDER = 'demo@synthetic.example';
const FOLDER = 'sample-folder';
const LABEL = 'sample-label';
const CHAT = 'sample-chat';
const ROOT = '/fixture/sample';
const cutoff = Date.parse(TIMESTAMP);
const providers = {
  [DROPBOX]: 'dropbox',
  [GMAIL]: 'gmail',
  [TELEGRAM]: 'telegram',
  'google_drive.docs': 'google_drive',
  'evernote.notes': 'evernote',
  [V1_WA_SOURCE]: 'whatsapp',
};
type Source = keyof typeof providers;

function combos<T>(selectors: readonly T[], max = 2): T[][] {
  return selectors.flatMap((first, index) => [
    [first],
    ...(max > 1 ? selectors.slice(index + 1).map((second) => [first, second]) : []),
  ]);
}

const binary = [false, true];
function facts(source: Source, patch: Partial<ItemFacts> = {}): ItemFacts {
  return {
    source,
    provider: providers[source],
    path: '/fixture/other/note.txt',
    mimeType: 'text/plain',
    folders: [],
    labels: [],
    sender: 'other@invalid.example',
    received: cutoff + 1_000,
    ...patch,
  };
}

const matchingItem = (source: Source) =>
  binary.flatMap((matches) => [
    facts(source),
    facts(source, {
      path: matches ? ROOT + '/note.txt' : ROOT + '-neighbor/note.txt',
      folders: matches ? [FOLDER, CHAT] : ['other-folder'],
      labels: matches ? [LABEL] : ['other-label'],
      sender: matches ? SENDER : 'demo@wrong-synthetic.example',
    }),
  ]);

export const oracleCases: Case[] = [];
function add(kind: SettingsKind, name: string, doc: Doc, items: ItemFacts[]) {
  const shape = settingsFixtures.find((fixture) => fixture.kind === kind)!;
  oracleCases.push({ kind, file: shape.file, name, doc, items });
}

const matches = {
  pathPrefix: ROOT,
  folderKey: FOLDER,
  label: LABEL,
  sender: '@synthetic.example',
  chat: CHAT,
  source: 'dropbox',
};
for (const [key, value] of Object.entries(matches)) {
  for (const source of [undefined, 'dropbox']) {
    add(
      'tier_rules',
      [key, source].filter(Boolean).join(' + '),
      {
        schemaVersion: 1,
        rules: [
          {
            id: 'oracle-rule',
            ...(source ? { source } : {}),
            match: { [key]: value },
            strength: 'force',
            tier: 'secure',
          },
        ],
      },
      [...matchingItem(DROPBOX), ...matchingItem(GMAIL)],
    );
  }
}
add(
  'tier_rules',
  'force takes precedence over prior',
  {
    schemaVersion: 1,
    rules: [
      { id: 'prior', match: { label: LABEL }, strength: 'prior', tier: 'secrets' },
      { id: 'force', match: { label: LABEL }, strength: 'force', tier: 'private' },
    ],
  },
  matchingItem(DROPBOX),
);

for (const [kind, source_id, selector] of [
  ['folder', DROPBOX, { key: ROOT }],
  ['folder', 'google_drive.docs', { key: FOLDER }],
  ['folder', 'evernote.notes', { key: FOLDER }],
  ['label', GMAIL, { key: LABEL, value: 'Demo label' }],
  ['sender', GMAIL, { value: '@synthetic.example' }],
  ['chat', TELEGRAM, { key: CHAT }],
  ['chat', V1_WA_SOURCE, { key: CHAT }],
] as const) {
  add(
    'privacy_profile',
    kind + ' + ' + source_id,
    {
      schemaVersion: 1,
      description: 'Synthetic privacy settings',
      updatedAt: TIMESTAMP,
      rules: [{ kind, source_id, ...selector, display: 'Synthetic display' }],
    },
    [...matchingItem(source_id), ...matchingItem(source_id === DROPBOX ? GMAIL : DROPBOX)],
  );
}

for (const source of [undefined, 'telegram']) {
  add(
    'chat_floors',
    source ? 'chat + source' : 'chat alone',
    {
      floors: [{ chat: CHAT, tier: 'secure', ...(source ? { source } : {}) }],
    },
    [...matchingItem(TELEGRAM), ...matchingItem(DROPBOX)],
  );
}

for (const whole_account of binary) {
  for (const [index, states] of combos([
    'ingest',
    'metadata_only',
    'on_demand',
    'exclude',
  ]).entries()) {
    const selections = states.map((state, i) => ({
      key: i === 0 ? FOLDER : CHAT,
      state,
      ancestorKeys: ['sample-root'],
    }));
    add(
      'file_source_scopes',
      `selections ${index}, whole account ${whole_account}`,
      {
        version: 1,
        approvals: [
          {
            ...fileScopeApproval(DROPBOX, selections),
            whole_account,
            replaced_revision: 'previous-selection',
            previous_permissions: { wholeAccount: true, selections },
          },
        ],
      },
      [
        facts(DROPBOX),
        facts(DROPBOX, { folders: [FOLDER] }),
        facts(DROPBOX, { folders: [CHAT] }),
        facts(DROPBOX, { folders: [CHAT, FOLDER] }),
        facts(GMAIL, { folders: [FOLDER] }),
      ],
    );
  }
}

const mailSelectors = ['date', 'category', 'label', 'skip sender', 'always private'] as const;
for (const selection of combos(mailSelectors)) {
  const scope = {
    window: selection.includes('date') ? '6m' : 'all',
    ...(selection.includes('date') ? { content_after: TIMESTAMP } : {}),
    skipped_categories: selection.includes('category') ? ['social'] : [],
    skipped_labels: selection.includes('label') ? [{ id: LABEL, name: 'Demo label' }] : [],
    skip_senders: selection.includes('skip sender') ? ['demo@synthetic.example'] : [],
    always_private_senders: selection.includes('always private') ? ['@synthetic.example'] : [],
  };
  add(
    'mail_source_scopes',
    selection.join(' + '),
    {
      version: 1,
      approvals: [
        {
          ...fileScopeApproval(GMAIL, []),
          mail_scope: scope,
          owner_tier_rules: scope.always_private_senders.map((value) => ({
            id: 'scope-owner-rule',
            source: 'gmail',
            match: { kind: 'sender', value },
            tier: 'secure',
            strength: 'force',
          })),
        },
      ].map(({ whole_account: _whole, selections: _selections, ...approval }) => approval),
    },
    binary.flatMap((old) =>
      binary.flatMap((category) =>
        binary.flatMap((label) =>
          binary.map((sender) =>
            facts(GMAIL, {
              received: old ? cutoff - 1 : cutoff,
              labels: [...(category ? [categoryLabels.social] : []), ...(label ? [LABEL] : [])],
              sender: sender ? SENDER : 'other@invalid.example',
            }),
          ),
        ),
      ),
    ),
  );
}
for (const flat of binary) {
  add(
    'mail_source_scopes',
    flat ? 'flat legacy sender policy' : 'carried sender policy',
    flat
      ? { mail_scope: { always_private_senders: ['@synthetic.example'] } }
      : {
          version: 1,
          approvals: [],
          carried_owner_rules: { source_id: GMAIL, always_private_senders: ['@synthetic.example'] },
        },
    matchingItem(GMAIL),
  );
}

const exclusion = { id: 'oracle-exclusion', reason: 'Synthetic archive policy' };
const fileFacts = binary.flatMap((path) =>
  binary.flatMap((folder) =>
    binary.map((pdf) =>
      facts(DROPBOX, {
        path: path ? ROOT + '/demo.txt' : ROOT + '-neighbor/demo.txt',
        folders: folder ? [FOLDER] : [],
        mimeType: pdf ? 'application/pdf' : 'text/plain',
        sizeBytes: pdf ? 20 : 100,
      }),
    ),
  ),
);
for (const mode of ['exclude', 'metadata_only', 'on_demand']) {
  for (const selection of [
    { path_prefixes: [ROOT] },
    { sources: [DROPBOX], folder_ids: [{ id: FOLDER, name: 'Demo folder' }] },
    { sources: [DROPBOX], path_prefixes: [ROOT] },
    {
      sources: [DROPBOX],
      path_prefixes: [ROOT],
      folder_ids: [{ id: FOLDER, name: 'Demo folder' }],
    },
  ]) {
    const rule = { ...exclusion, mode, ...selection };
    add(
      'ingestion_exclusions',
      mode + ' ' + Object.keys(selection).join(' + '),
      {
        schemaVersion: 1,
        rules: [rule],
        previous_read_rules: {
          schemaVersion: 1,
          rules: [{ sources: [], path_prefixes: [], folder_ids: [], ...rule }],
        },
      },
      [
        ...fileFacts,
        ...fileFacts.map((item) =>
          facts('google_drive.docs', { path: item.path, folders: item.folders }),
        ),
      ],
    );
  }
}
const mediaSelectors = [
  { extensions: ['.pdf'] },
  { mime_prefixes: ['application/pdf'] },
  { min_bytes: 10 },
  { max_bytes: 50 },
];
for (const selection of combos(mediaSelectors)) {
  for (const scoped of binary) {
    const media = Object.assign({ extensions: [], mime_prefixes: [] }, ...selection);
    // A numeric bound needs a type in a document accepted by v1.
    if (!media.extensions.length && !media.mime_prefixes.length)
      media.mime_prefixes = ['application/pdf'];
    add(
      'ingestion_exclusions',
      [scoped ? DROPBOX : '*', ...selection.flatMap(Object.keys)].join(' + '),
      {
        schemaVersion: 1,
        rules: [
          { ...exclusion, mode: 'metadata_only', ...(scoped ? { sources: [DROPBOX] } : {}), media },
        ],
      },
      [
        ...fileFacts,
        ...['/fixture/demo.pdf', '/fixture/demo.txt', '/fixture/opaque'].flatMap((path) =>
          ['application/pdf', 'application/octet-stream', 'text/plain'].flatMap((mimeType) =>
            [undefined, 9, 10, 50, 51].map((sizeBytes) =>
              facts(DROPBOX, { path, mimeType, sizeBytes }),
            ),
          ),
        ),
        facts('google_drive.docs', {
          path: '/fixture/demo.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 20,
        }),
      ],
    );
  }
}

export function oracleFor(scenario: Case, item: ItemFacts) {
  // The writer accepts raw documents, while the oracle models their typed payloads.
  return v1Decision(scenario.kind, scenario.doc as Parameters<typeof v1Decision>[1], item);
}
