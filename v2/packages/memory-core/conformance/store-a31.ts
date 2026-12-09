import { expect, test, withTempDir } from '../../../testkit.ts';
import type { ChunkMemberInput } from '../src/contracts/store.ts';
import { createPrivateReadScope } from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';

async function expectRangeError(call: () => Promise<unknown>, limitName?: string): Promise<void> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (limitName !== undefined) expect(error.message).toContain(limitName);
    return;
  }
  throw new Error('Expected the store to refuse with a RangeError');
}

export function registerStoreA31Conformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge, makeChunk } = helpers;

  test('A31: replaceChunks refuses an over-cap member list and preserves existing chunks', async () => {
    await withTempDir('olympus-store-a31-members-', async (dir) => {
      const options = makeOptions();
      const limits = Object.freeze({ ...options.limits, CHAT_STRETCH_MAX_MESSAGES: 2 });
      const store = await makeStore(dir, { ...options, limits });
      try {
        await store.setActiveIndexVersion('v1');
        const accountId = await seedAccount(store);
        const conversation = await store.upsertConversation({
          account_id: accountId,
          external_id: 'a31-conversation',
          kind: 'group',
          title: 'Synthetic stretch',
        });
        const members: ChunkMemberInput[] = [];
        const messages: string[] = [];
        for (let i = 0; i <= limits.CHAT_STRETCH_MAX_MESSAGES; i += 1) {
          const bodyHash = `a31-message-hash-${i}`;
          const message = `Synthetic message ${i}`;
          const item = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: `a31-message-${i}`,
            conversation_id: conversation.id,
            media_kind: 'text',
            body_text: message,
            body_hash: bodyHash,
            authored_at: Date.UTC(2026, 0, 1, 0, 0, i),
            saved_at: Date.UTC(2026, 0, 1, 0, 0, i),
            extract_status: 'ready',
          });
          await settlePrivateViaJudge(store, item.item_id, bodyHash);
          members.push({ item_id: item.item_id, body_hash: bodyHash });
          messages.push(message);
        }

        const anchor = members[0]!;
        const target = { item_id: anchor.item_id, expected_body_hash: anchor.body_hash };
        const atCap = members.slice(0, limits.CHAT_STRETCH_MAX_MESSAGES);
        const initialChunk = {
          ...makeChunk(messages.slice(0, atCap.length).join('\n'), 'a31-chunk-at-cap'),
          members: atCap,
        };
        expect((await store.replaceChunks({ ...target, chunks: [initialChunk] })).applied).toBe(
          true,
        );

        const scope = createPrivateReadScope('conformance-a31-members');
        const window = { limit: limits.LIST_MAX_LIMIT };
        const before = await store.getChunksForItem(scope, anchor.item_id, window);
        expect(before.map((chunk) => chunk.text_hash)).toEqual([initialChunk.text_hash]);

        const oversizedChunk = {
          ...makeChunk(messages.join('\n'), 'a31-chunk-over-cap'),
          members,
        };
        await expectRangeError(() => store.replaceChunks({ ...target, chunks: [oversizedChunk] }));
        expect(await store.getChunksForItem(scope, anchor.item_id, window)).toEqual(before);
      } finally {
        await store.close();
      }
    });
  });

  test('A31: getPersonWithIdentities returns all identities at the cap and refuses one more', async () => {
    await withTempDir('olympus-store-a31-identities-', async (dir) => {
      const options = makeOptions();
      const limits = Object.freeze({ ...options.limits, TOTAL_MATCHING_CAP: 2 });
      const store = await makeStore(dir, { ...options, limits });
      try {
        const person = await store.upsertPerson({ display_name: 'Rowan Ash' });
        const addIdentity = (index: number) =>
          store.upsertIdentity({
            person_id: person.id,
            kind: 'email',
            value_norm: `rowan-${index}@example.test`,
            link_reason: 'shared_email',
            source: 'synthetic-source',
          });
        const identityIds: string[] = [];
        for (let i = 0; i < limits.TOTAL_MATCHING_CAP; i += 1) {
          identityIds.push((await addIdentity(i)).id);
        }

        const result = await store.getPersonWithIdentities(person.id);
        expect(result?.person.id).toBe(person.id);
        expect(result?.identities.map(({ id }) => id).sort()).toEqual(identityIds.sort());

        await addIdentity(limits.TOTAL_MATCHING_CAP);
        await expectRangeError(
          () => store.getPersonWithIdentities(person.id),
          'TOTAL_MATCHING_CAP',
        );
      } finally {
        await store.close();
      }
    });
  });

  test('A31: listPeopleExclusions returns all exclusions at the cap and refuses one more', async () => {
    await withTempDir('olympus-store-a31-exclusions-', async (dir) => {
      const options = makeOptions();
      const limits = Object.freeze({ ...options.limits, TOTAL_MATCHING_CAP: 2 });
      const store = await makeStore(dir, { ...options, limits });
      try {
        const person = await store.upsertPerson({ display_name: 'Rowan Ash' });
        const addExclusion = async (index: number) => {
          const other = await store.upsertPerson({ display_name: `Synthetic person ${index}` });
          return store.addPeopleExclusion(person.id, other.id);
        };
        const pairs: string[] = [];
        for (let i = 0; i < limits.TOTAL_MATCHING_CAP; i += 1) {
          const exclusion = await addExclusion(i);
          pairs.push(JSON.stringify([exclusion.person_a_id, exclusion.person_b_id]));
        }

        const exclusions = await store.listPeopleExclusions(person.id);
        const actualPairs = exclusions.map(({ person_a_id, person_b_id }) =>
          JSON.stringify([person_a_id, person_b_id]),
        );
        expect(actualPairs.sort()).toEqual(pairs.sort());

        await addExclusion(limits.TOTAL_MATCHING_CAP);
        await expectRangeError(() => store.listPeopleExclusions(person.id), 'TOTAL_MATCHING_CAP');
      } finally {
        await store.close();
      }
    });
  });
}
