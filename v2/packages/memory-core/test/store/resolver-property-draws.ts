// A real store fixture and one generator for each write that changes a resolver input.
import { strict as assert } from 'node:assert';
import { SCRIPTED_SECRET_CANARY } from '../fixtures/secret-screen.ts';
import type {
  ImportSettledItemInput,
  Store,
  UpsertItemInput,
  UpsertOwnerRuleInput,
} from '../../src/contracts/store.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type Level,
  type OwnerRule,
} from '../../src/types.ts';
import type { ResolverInputWrite } from './resolver-input-writes.ts';
import { account, chat, message } from './stepback-fixtures.ts';

function tierRule(
  target_kind: UpsertOwnerRuleInput['target_kind'],
  target_id: string,
  tier: Level,
): UpsertOwnerRuleInput {
  return { target_kind, target_id, tier, rule_kind: 'tier', source_origin: 'dashboard' };
}

export async function folderFixture(store: Store, accountId: string) {
  function folder(external_id: string, parent_folder_id: string | null = null) {
    return store.upsertFolder({
      account_id: accountId,
      external_id,
      name: external_id,
      parent_folder_id,
    });
  }
  const ruled = await folder('ruled-parent');
  const moved = await folder('moving-folder');
  const descendant = await folder('descendant', moved.id);
  const rule = await store.upsertOwnerRule(tierRule('folder', ruled.id, LEVEL_SECURE));
  return { ruled, moved, descendant, rule: rule.rule, folder };
}

const secondAccount = {
  id: 'draw-account',
  source: 'synthetic-other',
  external_account_id: 'draw-account',
  display_name: 'Draw account',
};

export async function propertyFixture(store: Store) {
  const owner = await account(store);
  const folders = await folderFixture(store, owner.id);
  const room = await chat(store, owner.id, 'room');
  const ruledRoom = await chat(store, owner.id, 'ruled-room');
  await store.upsertOwnerRule(tierRule('conversation', ruledRoom.id, LEVEL_SECURE));
  const person = await store.upsertPerson({ display_name: 'Sender' });
  const other = await store.upsertPerson({ display_name: 'Other person' });
  await store.upsertOwnerRule(tierRule('person', other.id, LEVEL_SECURE));
  const sender = await store.upsertIdentity({
    kind: 'handle',
    value_norm: 'sender',
    source: owner.source,
    person_id: person.id,
    link_reason: 'explicit_link',
  });
  const movable = await message(store, owner.id, 'movable', {
    folder_ids: [folders.descendant.id],
    conversation_id: room.id,
    sender_identity_id: sender.id,
  });
  const part = await message(store, owner.id, 'part', { parent_item_id: movable.item_id });
  const editable = await message(store, owner.id, 'editable');
  const pending = await store.upsertItem({
    ...editable.input,
    external_id: 'pending',
    body_hash: 'pending-hash',
  });
  const secret = await store.upsertItem({
    ...movable.input,
    external_id: 'screened-secret',
    body_text: SCRIPTED_SECRET_CANARY,
    body_hash: 'screen-hit-hash',
  });
  assert.equal(secret.tier, LEVEL_SECRET);
  assert.equal(secret.tier_source, 'secret_screen');

  const obsolete = await store.upsertOwnerRule(tierRule('item', editable.item_id, LEVEL_SECURE));
  const reversible = await store.upsertOwnerRule({
    ...tierRule('item', pending.item_id, LEVEL_PRIVATE),
    change: { actor: 'owner_dashboard', op: 'fixture rule' },
  });
  assert.ok(reversible.change_id);
  await store.upsertOwnerRule(tierRule('source', secondAccount.source, LEVEL_SECURE));
  return {
    owner,
    folders,
    room,
    ruledRoom,
    person,
    other,
    sender,
    movable,
    part,
    editable,
    pending,
    secret,
    obsolete,
    changeId: reversible.change_id,
  };
}

type Fixture = Awaited<ReturnType<typeof propertyFixture>>;
type Generate = (store: Store, fixture: Fixture, draw: number) => Promise<unknown>;
export const generatedWrites = {
  applyFolderMembers: (store, f, draw) =>
    store.applyFolderMembers({
      account_id: f.owner.id,
      folder_external_id: f.folders.ruled.external_id,
      part: 'default',
      item_external_ids: draw % 2 ? [] : [f.movable.input.external_id],
      listing: `draw-${draw}`,
      last: true,
    }),
  upsertItem: async (store, f, draw) => {
    const identity = await store.findIdentity({
      kind: 'handle',
      value_norm: 'draw-sender',
      source: f.owner.source,
    });
    if (draw % 4 === 3) {
      return store.upsertItem({
        ...f.movable.input,
        external_id: 'screened-secret',
        body_text: 'A later clean edit',
        body_hash: 'later-clean-edit',
      });
    }
    const target = [f.movable, f.part, f.editable][draw % 4]!;
    return store.upsertItem({
      ...target.input,
      parent_item_id: target === f.movable ? null : f.movable.item_id,
      conversation_id: target === f.part ? null : f.room.id,
      folder_ids: draw % 2 ? [f.folders.descendant.id] : [],
      sender_identity_id: identity?.id ?? f.sender.id,
      people: draw % 2 ? [{ person_id: f.other.id, role: 'sender' }] : [],
    });
  },
  recordJudgeVerdict: (store, f, draw) =>
    store.recordJudgeVerdict({
      item_id: f.pending.item_id,
      judged_hash: 'pending-hash',
      level: draw % 2 ? LEVEL_SECURE : LEVEL_PRIVATE,
      judge_version: 'fixture',
      model: 'synthetic',
    }),
  recordExtractResult: (store, f, draw) =>
    store.recordExtractResult({
      item_id: draw % 3 === 0 ? f.secret.item_id : f.movable.item_id,
      extract_status: 'ready',
      body_text: `Synthetic extraction ${draw}`,
      body_hash: `extract-${draw}`,
    }),
  importSettledItem: async (store, _f, draw) => {
    const picked = importDraws[draw % importDraws.length]!;
    const { input } = await prepareImportDraw(store, picked, `sequence-${draw}`);
    return store.importSettledItem(input);
  },
  upsertAccount: (store) => store.upsertAccount(secondAccount),
  upsertConversation: (store, f, draw) =>
    store.upsertConversation({
      account_id: f.owner.id,
      external_id: f.room.external_id,
      kind: f.room.kind,
      title: f.room.title,
      parent_conversation_id: draw % 2 ? null : f.ruledRoom.id,
    }),
  upsertFolder: (_store, f, draw) =>
    f.folders.folder(f.folders.moved.external_id, draw % 2 ? null : f.folders.ruled.id),
  upsertIdentity: async (store, f) => {
    const into = (await store.getPersonWithIdentities(f.person.id)) ? f.person : f.other;
    return store.upsertIdentity({
      kind: 'handle',
      value_norm: 'draw-sender',
      source: f.owner.source,
      person_id: into.id,
      link_reason: 'explicit_link',
    });
  },
  joinPeople: (store, f) => store.joinPeople(f.person.id, f.other.id, 'explicit_link'),
  applyOwnerRuleChange: (store, f, draw) =>
    store.applyOwnerRuleChange(
      {
        kind: 'set_rule',
        rule: tierRule('account', f.owner.id, draw % 2 ? LEVEL_PRIVATE : LEVEL_SECURE),
      },
      { tap: 'given', actor: 'owner_dashboard', op: 'fixture rule', nowMs: draw },
    ),
  upsertOwnerRule: (store, f, draw) =>
    store.upsertOwnerRule(
      tierRule('item', f.movable.item_id, [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET][draw % 3]!),
    ),
  deleteOwnerRule: (store, f) => store.deleteOwnerRule(f.obsolete.rule.id),
  undoOwnerRuleChange: (store, f, draw) => store.undoOwnerRuleChange(f.changeId, draw),
} satisfies Record<ResolverInputWrite, Generate>;

export type Operation = { write: ResolverInputWrite; draw: number };
export const generatorNames = Object.keys(generatedWrites) as ResolverInputWrite[];

export function drawSequence(seed: number): Operation[] {
  let state = seed;
  const draw = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 8;
  };
  const writes = [...generatorNames];
  const sequence: Operation[] = [];
  while (writes.length) {
    const [write] = writes.splice(draw() % writes.length, 1);
    sequence.push({ write: write!, draw: draw() });
  }
  for (let i = 0; i < generatorNames.length; i++) {
    sequence.push({ write: generatorNames[draw() % generatorNames.length]!, draw: draw() });
  }
  return sequence;
}

const levels = [LEVEL_PRIVATE, LEVEL_SECURE, LEVEL_SECRET] as const;
const placements = [
  'source',
  'account',
  'conversation',
  'conversation-ancestor',
  'folder',
  'folder-parent',
  'folder-grandparent',
  'label',
  'tag',
  'notebook',
  'person',
  'item',
  'parent-item',
] as const;
type Placement = (typeof placements)[number];

export type ImportDraw = Pick<ImportSettledItemInput, 'settled_tier' | 'settled_tier_source'> & {
  rule: { placement: Placement; tier: Level } | null;
};

const rules: ImportDraw['rule'][] = [
  null,
  ...placements.flatMap((placement) => levels.map((tier) => ({ placement, tier }))),
];
export const importDrawBatches = levels.flatMap((settled_tier) =>
  (['judge', 'manual', 'owner_rule', 'pending', 'secret_screen'] as const)
    .filter((source) => source !== 'secret_screen' || settled_tier === LEVEL_SECRET)
    .map((settled_tier_source) => ({
      settled_tier,
      settled_tier_source,
      draws: rules.map((rule) => ({ settled_tier, settled_tier_source, rule })),
    })),
);
const importDraws = importDrawBatches.flatMap(({ draws }) => draws);

async function prepareRuleTarget(
  store: Store,
  placement: Placement,
  input: UpsertItemInput,
): Promise<{
  target: [UpsertOwnerRuleInput['target_kind'], string];
  fields?: Partial<UpsertItemInput>;
}> {
  const accountId = input.account_id;
  switch (placement) {
    case 'source':
      return { target: ['source', input.source] };
    case 'account':
      return { target: ['account', accountId] };
    case 'conversation':
    case 'conversation-ancestor': {
      const room = await chat(store, accountId, 'room');
      const leaf =
        placement === 'conversation'
          ? room
          : await store.upsertConversation({
              account_id: accountId,
              external_id: 'thread',
              kind: 'thread',
              title: 'Synthetic thread',
              parent_conversation_id: room.id,
            });
      return { target: ['conversation', room.id], fields: { conversation_id: leaf.id } };
    }
    case 'folder':
    case 'folder-parent':
    case 'folder-grandparent':
    case 'tag':
    case 'label':
    case 'notebook': {
      const kind =
        placement === 'folder-parent' || placement === 'folder-grandparent' ? 'folder' : placement;
      const folder = (key: string, parent?: string) =>
        store.upsertFolder({
          account_id: accountId,
          external_id: key,
          grouping_kind: kind,
          name: key,
          parent_folder_id: parent,
        });
      const root = await folder('root');
      let leaf = root;
      if (placement === 'folder-parent' || placement === 'folder-grandparent') {
        leaf = await folder('branch', root.id);
      }
      if (placement === 'folder-grandparent') leaf = await folder('leaf', leaf.id);
      return { target: [kind, root.id], fields: { folder_ids: [leaf.id] } };
    }
    case 'person': {
      const person = await store.upsertPerson({ display_name: 'Synthetic sender' });
      const sender = await store.upsertIdentity({
        kind: 'handle',
        value_norm: `sender-${accountId}`,
        source: input.source,
        person_id: person.id,
        link_reason: 'explicit_link',
      });
      return { target: ['person', person.id], fields: { sender_identity_id: sender.id } };
    }
    case 'item': {
      const item = await store.upsertItem(input);
      return { target: ['item', item.item_id] };
    }
    case 'parent-item': {
      const parent = await store.upsertItem({ ...input, external_id: 'attachment-parent' });
      return { target: ['item', parent.item_id], fields: { parent_item_id: parent.item_id } };
    }
  }
}

export async function prepareImportDraw(store: Store, draw: ImportDraw, key: string) {
  // A separate account and source keep one draw's rules from affecting any other draw.
  const source = `synthetic-import-${key}`;
  const owner = await store.upsertAccount({
    source,
    external_account_id: key,
    display_name: 'Synthetic import account',
  });
  const hash = `import-hash-${key}`;
  let input: ImportSettledItemInput = {
    account_id: owner.id,
    source,
    external_id: 'import-item',
    media_kind: 'text',
    extract_status: 'ready',
    body_text: 'Synthetic imported text',
    body_hash: hash,
    settled_tier: draw.settled_tier,
    settled_tier_source: draw.settled_tier_source,
    ...(draw.settled_tier_source === 'judge' && { judged_hash: hash }),
  };
  let existingRule: OwnerRule | null = null;
  if (draw.rule) {
    const { target, fields } = await prepareRuleTarget(store, draw.rule.placement, input);
    input = { ...input, ...fields };
    ({ rule: existingRule } = await store.upsertOwnerRule(tierRule(...target, draw.rule.tier)));
  }
  return { input, existingRule };
}
