import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type {
  NormalizedAttachmentRef,
  NormalizedBatch,
  NormalizedConversation,
  NormalizedFolder,
  NormalizedItem,
  NormalizedSenderFact,
  NormalizedSenderIdentity,
} from '../../src/contracts/connector.ts';
import { observeStore } from '../queue/class-store.ts';
import { addAccount, epoch, item, limits, part, source, withStore } from '../queue/fixture.ts';
import { token } from './push-fixture.ts';

type Complete<T> = { [K in keyof T]-?: Exclude<T[K], undefined> };
type RequiredFields<T> = {
  [K in keyof T as {} extends Pick<T, K> ? never : K]-?: true;
};
type PushAttachment = Omit<NormalizedAttachmentRef, 'local_path'>;

const identity = {
  kind: 'email',
  value_norm: 'walker@fixture.invalid',
  display_name: 'Walker',
  name_source: 'contact',
  is_shared: false,
  link_reason: 'fixture directory',
} satisfies Complete<NormalizedSenderIdentity>;
const sender = {
  identities: [identity],
  is_from_me: false,
  forwarded_from: 'Original Sender',
  quoted_author: 'Quoted Sender',
} satisfies Complete<NormalizedSenderFact>;
const attachment = {
  url: 'https://fixture.invalid/photo',
  mime_type: 'image/png',
  filename: 'photo.png',
  size_bytes: 20,
} satisfies Complete<PushAttachment>;
const conversation = {
  external_id: 'trail-thread',
  alias_external_ids: ['other-id'],
  parent_external_id: 'camp-chat',
  kind: 'thread',
  title: 'Trail Chat',
  last_item_at: epoch,
  participants: [identity],
  metadata: { origin: 'fixture' },
} satisfies Complete<NormalizedConversation>;
const folder = {
  external_id: 'trail-folder',
  grouping_kind: 'folder',
  name: 'Trail notes',
  parent_external_id: 'camp-folder',
  path: 'Camp/Trail',
  metadata: { origin: 'fixture' },
} satisfies Complete<NormalizedFolder>;
const fullItem = {
  part,
  external_id: 'full-item',
  parent_external_id: 'valid-prefix',
  conversation_external_id: conversation.external_id,
  folder_external_ids: [folder.external_id],
  reply_to_external_ids: ['earlier-item'],
  media_kind: 'image',
  message_kind: 'message',
  title: 'Trail map',
  sender,
  recipients: [identity],
  canonical_url: 'https://fixture.invalid/record',
  body_text: 'Map of the trail',
  authored_at: epoch,
  saved_at: epoch,
  saved_at_estimated: false,
  status: 'live',
  superseded_by_external_id: 'valid-prefix',
  attachment_ref: attachment,
  metadata: { origin: 'fixture' },
} satisfies Complete<NormalizedItem>;
const batch = {
  conversations: [{ external_id: 'camp-chat', kind: 'group', title: 'Camp Chat' }, conversation],
  folders: [{ external_id: 'camp-folder', grouping_kind: 'folder', name: 'Camp' }, folder],
  items: [item('valid-prefix'), fullItem],
  // Amendment 38 adds membership pages to the complete batch shape.
  folder_members: [],
  cursor: { after: 'full-item' },
  done: false,
} satisfies Complete<NormalizedBatch>;

const requiredIdentity = {
  kind: true,
  value_norm: true,
  name_source: true,
} satisfies RequiredFields<NormalizedSenderIdentity>;
const shapes = [
  { path: [], sample: batch, required: { items: true } satisfies RequiredFields<NormalizedBatch> },
  {
    path: ['conversations', 1],
    sample: conversation,
    required: {
      external_id: true,
      kind: true,
      title: true,
    } satisfies RequiredFields<NormalizedConversation>,
  },
  {
    path: ['folders', 1],
    sample: folder,
    required: {
      external_id: true,
      grouping_kind: true,
      name: true,
    } satisfies RequiredFields<NormalizedFolder>,
  },
  {
    path: ['items', 1],
    sample: fullItem,
    required: {
      part: true,
      external_id: true,
      media_kind: true,
      saved_at: true,
    } satisfies RequiredFields<NormalizedItem>,
  },
  {
    path: ['items', 1, 'sender'],
    sample: sender,
    required: { identities: true, is_from_me: true } satisfies RequiredFields<NormalizedSenderFact>,
  },
  { path: ['items', 1, 'sender', 'identities', 0], sample: identity, required: requiredIdentity },
  { path: ['items', 1, 'recipients', 0], sample: identity, required: requiredIdentity },
  { path: ['conversations', 1, 'participants', 0], sample: identity, required: requiredIdentity },
  {
    path: ['items', 1, 'attachment_ref'],
    sample: attachment,
    required: { mime_type: true } satisfies RequiredFields<PushAttachment>,
  },
] as const;

type Path = readonly (string | number)[];
type Mutation = { path: Path; remove: true } | { path: Path; wrongValue: unknown };

function* mutations(): Iterable<Mutation> {
  for (const { path, sample, required } of shapes) {
    for (const [field, value] of Object.entries(sample)) {
      yield { path: [...path, field], wrongValue: typeof value === 'string' ? 42 : 'wrong type' };
      if (Object.hasOwn(required, field)) {
        yield { path: [...path, field], remove: true };
      }
      if (Array.isArray(value) && value.length > 0) {
        const index = value.length - 1;
        yield { path: [...path, field, index], wrongValue: 42 };
      }
    }
  }
  // The attachment's other shape is connector-only. Push must refuse it even with a valid type.
  yield { path: ['items', 1, 'attachment_ref', 'local_path'], wrongValue: 'handover/photo.png' };
}

function mutate(mutation: Mutation): unknown {
  // Wire JSON has no shared object references. Each mutation changes one field only.
  const copy = JSON.parse(JSON.stringify(batch)) as typeof batch;
  const parent = mutation.path
    .slice(0, -1)
    .reduce<Record<string | number, unknown>>(
      (row, field) => row[field] as Record<string | number, unknown>,
      copy,
    );
  const field = mutation.path.at(-1)!;
  if ('remove' in mutation) {
    delete parent[field];
  } else {
    parent[field] = mutation.wrongValue;
  }
  return copy;
}

function diagnosticLocation(path: Path) {
  const [table, index, ...fields] = path;
  const row = shapes.find(
    ({ path }) => path.length === 2 && path[0] === table && path[1] === index,
  );
  const rowId = row && 'external_id' in row.sample ? row.sample.external_id : 'batch';
  const address = typeof index === 'number' ? `${table}[${index}]` : 'batch';
  const deepestField = [...fields].reverse().find((field) => typeof field === 'string');
  return {
    id:
      fields[0] === 'external_id' || (fields.length === 0 && address !== 'batch') ? address : rowId,
    field: String(
      deepestField ?? (address === 'batch' ? table : table === 'items' ? 'item' : table),
    ),
  };
}

test('(e) every malformed batch names the offending field and makes no writes', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const envelope = { account_id: account.id, source, part };
    const accepted = await createIngestHandler({ store, limits }).ingest(envelope, batch, token);
    expect(accepted.accepted).toBe(batch.items.length);
    expect(accepted.errors).toBeUndefined();
  });

  await withStore(async (store) => {
    const account = await addAccount(store);
    const writes: string[] = [];
    const recorded = observeStore(store, (method, _args, run) => {
      if (/^(upsert|update|record)/.test(method)) {
        writes.push(method);
      }
      return run();
    });
    const envelope = { account_id: account.id, source, part };
    const { ingest } = createIngestHandler({ store: recorded, limits });
    const failures: string[] = [];
    for (const mutation of mutations()) {
      writes.length = 0;
      const { id, field } = diagnosticLocation(mutation.path);
      const label = `${mutation.path.join('.')} (${'remove' in mutation ? 'missing' : 'wrong type'})`;
      try {
        const reply = await ingest(envelope, mutate(mutation), token);
        if (
          reply.accepted ||
          !reply.rejected ||
          !reply.errors?.some((error) => error.external_id === id && error.message.includes(field))
        ) {
          failures.push(
            `${label}: expected a typed refusal naming ${id} and ${field}; got ${JSON.stringify(reply)}`,
          );
        }
      } catch (error) {
        failures.push(`${label}: threw ${String(error)}`);
      }
      if (writes.length) {
        failures.push(`${label}: attempted ${writes.join(', ')}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
