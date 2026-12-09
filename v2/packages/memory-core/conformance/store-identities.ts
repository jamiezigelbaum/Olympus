// Identity key scope and joinPeople conformance cases for Store (L0 Amendment 25, part B).
// Split from conformance/store.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test, withTempDir } from '../../../testkit.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  createPrivateReadScope,
  type Level,
  type ReadScope,
} from '../src/types.ts';
import type { StoreCoreHelpers } from './store.ts';
import { allOwnerRules } from './owner-rules-pages.ts';

async function effectiveTier(store: Store, scope: ReadScope, itemId: string): Promise<Level> {
  const row = await store.getItem(scope, itemId);
  return row === null ? LEVEL_SECRET : row.tier;
}

export function registerStoreIdentitiesConformance(helpers: StoreCoreHelpers): void {
  const { makeStore, makeOptions, seedAccount, settlePrivateViaJudge } = helpers;

  test(
    'A25/B: strong identity keys span sources, weak keys are per-source, upsertIdentity never' +
      ' moves person/source, and findIdentity follows key scope',
    async () => {
      await withTempDir('olympus-store-a25-id-keys-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const personA = await store.upsertPerson({ display_name: 'Walker One' });
          const personB = await store.upsertPerson({ display_name: 'Walker Two' });

          // 1. One handle on two sources gives two distinct rows and stays two people.
          const handleSrc1 = await store.upsertIdentity({
            person_id: personA.id,
            kind: 'handle',
            value_norm: 'walker-1',
            display_name: 'Walker (Alpha)',
            name_source: 'profile',
            link_reason: 'explicit_link',
            source: 'synthetic-alpha',
          });
          const handleSrc2 = await store.upsertIdentity({
            person_id: personB.id,
            kind: 'handle',
            value_norm: 'walker-1',
            display_name: 'Walker (Beta)',
            name_source: 'profile',
            link_reason: 'explicit_link',
            source: 'synthetic-beta',
          });
          expect(handleSrc1.id).not.toBe(handleSrc2.id);
          expect(handleSrc1.person_id).toBe(personA.id);
          expect(handleSrc2.person_id).toBe(personB.id);
          expect(handleSrc1.source).toBe('synthetic-alpha');
          expect(handleSrc2.source).toBe('synthetic-beta');

          // findIdentity needs source for weak kinds.
          expect(
            (
              await store.findIdentity({
                kind: 'handle',
                value_norm: 'walker-1',
                source: 'synthetic-alpha',
              })
            )?.id,
          ).toBe(handleSrc1.id);
          expect(
            (
              await store.findIdentity({
                kind: 'handle',
                value_norm: 'walker-1',
                source: 'synthetic-beta',
              })
            )?.id,
          ).toBe(handleSrc2.id);
          expect(
            await store.findIdentity({
              kind: 'handle',
              value_norm: 'walker-1',
              source: 'synthetic-gamma',
            }),
          ).toBeNull();

          // 2. One email (and one phone) on two sources is one row; upsertIdentity naming another
          //    person returns the row with its first person and keeps its original source.
          const emailFirst = await store.upsertIdentity({
            person_id: personA.id,
            kind: 'email',
            value_norm: 'sam@example.test',
            display_name: 'Sam Raw',
            name_source: 'raw',
            is_shared: false,
            link_reason: 'shared_email',
            source: 'synthetic-mail-a',
          });
          const emailSecond = await store.upsertIdentity({
            person_id: personB.id,
            kind: 'email',
            value_norm: 'sam@example.test',
            display_name: 'Sam Contact',
            name_source: 'contact',
            is_shared: true,
            link_reason: 'explicit_link',
            source: 'synthetic-mail-b',
          });
          expect(emailSecond.id).toBe(emailFirst.id);
          expect(emailSecond.person_id).toBe(personA.id);
          expect(emailSecond.source).toBe('synthetic-mail-a');
          expect(emailSecond.display_name).toBe('Sam Contact');
          expect(emailSecond.name_source).toBe('contact');
          expect(emailSecond.is_shared).toBe(true);
          expect(emailSecond.link_reason).toBe('explicit_link');

          // findIdentity ignores source for strong kinds (email and phone).
          expect(
            (
              await store.findIdentity({
                kind: 'email',
                value_norm: 'sam@example.test',
                source: 'synthetic-other-source',
              })
            )?.id,
          ).toBe(emailFirst.id);

          const phoneFirst = await store.upsertIdentity({
            person_id: personA.id,
            kind: 'phone',
            value_norm: '+15550001111',
            display_name: null,
            name_source: 'raw',
            link_reason: 'shared_phone',
            source: 'synthetic-chat-a',
          });
          const phoneSecond = await store.upsertIdentity({
            person_id: personB.id,
            kind: 'phone',
            value_norm: '+15550001111',
            display_name: 'Sam Phone',
            name_source: 'contact',
            link_reason: 'explicit_link',
            source: 'synthetic-chat-b',
          });
          expect(phoneSecond.id).toBe(phoneFirst.id);
          expect(phoneSecond.person_id).toBe(personA.id);
          expect(phoneSecond.source).toBe('synthetic-chat-a');
          expect(
            (
              await store.findIdentity({
                kind: 'phone',
                value_norm: '+15550001111',
                source: 'synthetic-chat-c',
              })
            )?.id,
          ).toBe(phoneFirst.id);

          // Same weak key on same source naming another person also never moves person_id.
          const handleAttemptMove = await store.upsertIdentity({
            person_id: personB.id,
            kind: 'handle',
            value_norm: 'walker-1',
            display_name: 'Walker Renamed',
            name_source: 'contact',
            is_shared: false,
            link_reason: 'explicit_link',
            source: 'synthetic-alpha',
          });
          expect(handleAttemptMove.id).toBe(handleSrc1.id);
          expect(handleAttemptMove.person_id).toBe(personA.id);
          expect(handleAttemptMove.source).toBe('synthetic-alpha');
          expect(handleAttemptMove.display_name).toBe('Walker Renamed');

          const aWithIds = await store.getPersonWithIdentities(personA.id);
          const bWithIds = await store.getPersonWithIdentities(personB.id);
          expect(aWithIds?.identities.map((i) => i.id).sort()).toEqual(
            [handleSrc1.id, emailFirst.id, phoneFirst.id].sort(),
          );
          expect(bWithIds?.identities.map((i) => i.id)).toEqual([handleSrc2.id]);
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A25/B: joinPeople moves identities, item_people, rules, and exclusions, removes from,' +
      ' refuses excluded/owner/missing with nothing changed, and raises joined items under Secure rule',
    async () => {
      await withTempDir('olympus-store-a25-join-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const privScope = createPrivateReadScope('conformance-a25-join-priv');
          const secScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a25-join-sec',
            reason: 'verify joinPeople moves rows and preserves rules',
          });
          const baseTs = Date.UTC(2026, 11, 9, 6, 0);

          const owner = await store.upsertPerson({
            display_name: 'Owner',
            is_owner: true,
            is_exchanged: true,
          });
          const personFrom = await store.upsertPerson({
            display_name: 'Sender With Rule',
            is_exchanged: true,
          });
          const personInto = await store.upsertPerson({
            display_name: 'Target No Rule',
            is_exchanged: false,
          });
          const personExcluded = await store.upsertPerson({
            display_name: 'Excluded Third',
            is_exchanged: false,
          });

          const idFrom = await store.upsertIdentity({
            person_id: personFrom.id,
            kind: 'email',
            value_norm: 'from@example.test',
            display_name: 'From',
            name_source: 'contact',
            link_reason: 'explicit_link',
            source: 'synthetic-mail-a',
          });
          const idInto = await store.upsertIdentity({
            person_id: personInto.id,
            kind: 'handle',
            value_norm: 'into-handle',
            display_name: 'Into',
            name_source: 'profile',
            link_reason: 'explicit_link',
            source: 'synthetic-chat-a',
          });
          await store.upsertIdentity({
            person_id: personExcluded.id,
            kind: 'email',
            value_norm: 'excl@example.test',
            display_name: 'Excluded',
            name_source: 'contact',
            link_reason: 'explicit_link',
            source: 'synthetic-mail-a',
          });

          // Exclude personFrom <-> personExcluded so we can test both refusal and exclusion transfer.
          await store.addPeopleExclusion(personFrom.id, personExcluded.id);

          // Items: one sent by personFrom, one sent by personInto, one where both are participants.
          const itemFrom = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'join-item-from',
            sender_identity_id: idFrom.id,
            media_kind: 'text',
            title: 'From Item',
            body_text: 'Message sent by personFrom',
            body_hash: 'h-join-from',
            authored_at: baseTs + 1000,
            saved_at: baseTs + 1000,
            extract_status: 'ready',
            people: [{ person_id: personFrom.id, role: 'sender' }],
          });
          const itemInto = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'join-item-into',
            sender_identity_id: idInto.id,
            media_kind: 'text',
            title: 'Into Item',
            body_text: 'Message sent by personInto',
            body_hash: 'h-join-into',
            authored_at: baseTs + 2000,
            saved_at: baseTs + 2000,
            extract_status: 'ready',
            people: [{ person_id: personInto.id, role: 'sender' }],
          });
          const itemBoth = await store.upsertItem({
            account_id: accountId,
            source: 'synthetic-source',
            external_id: 'join-item-both',
            media_kind: 'text',
            title: 'Shared Item',
            body_text: 'Shared chat item mentioning both',
            body_hash: 'h-join-both',
            authored_at: baseTs + 3000,
            saved_at: baseTs + 3000,
            extract_status: 'ready',
            people: [
              { person_id: personFrom.id, role: 'participant' },
              { person_id: personInto.id, role: 'participant' },
            ],
          });
          await settlePrivateViaJudge(store, itemFrom.item_id, 'h-join-from');
          await settlePrivateViaJudge(store, itemInto.item_id, 'h-join-into');
          await settlePrivateViaJudge(store, itemBoth.item_id, 'h-join-both');

          // Rules on personFrom: Secure tier rule, plus a person_about rule referencing personFrom in value_json.
          await store.upsertOwnerRule({
            target_kind: 'person',
            target_id: personFrom.id,
            rule_kind: 'tier',
            tier: LEVEL_SECURE,
            source_origin: 'dashboard',
          });
          await store.upsertOwnerRule({
            target_kind: 'item',
            target_id: itemFrom.item_id,
            rule_kind: 'person_about',
            value_json: JSON.stringify({ person_id: personFrom.id, note: 'about sender' }),
            source_origin: 'dashboard',
          });

          // Before join: itemFrom is Secure, itemInto is Private.
          expect((await store.getItem(privScope, itemFrom.item_id))?.tier).toBe(LEVEL_SECURE);
          expect((await store.getItem(privScope, itemInto.item_id))?.tier).toBe(LEVEL_PRIVATE);

          // Refusals and same:
          expect(await store.joinPeople(personFrom.id, personFrom.id, 'self')).toEqual({
            status: 'same',
          });
          expect(
            await store.joinPeople('missing-person-id', personInto.id, 'explicit_link'),
          ).toEqual({
            status: 'refused',
            reason: 'not_found',
          });
          expect(
            await store.joinPeople(personFrom.id, 'missing-person-id', 'explicit_link'),
          ).toEqual({
            status: 'refused',
            reason: 'not_found',
          });
          expect(await store.joinPeople(owner.id, personInto.id, 'explicit_link')).toEqual({
            status: 'refused',
            reason: 'from_is_owner',
          });

          // Refused for excluded pair with nothing changed.
          expect(await store.joinPeople(personFrom.id, personExcluded.id, 'explicit_link')).toEqual(
            {
              status: 'refused',
              reason: 'excluded',
            },
          );
          expect(await store.getPersonWithIdentities(personFrom.id)).not.toBeNull();
          expect(await store.getPersonWithIdentities(personExcluded.id)).not.toBeNull();
          expect(
            (
              await store.findIdentity({
                kind: 'email',
                value_norm: 'from@example.test',
                source: '',
              })
            )?.person_id,
          ).toBe(personFrom.id);
          expect((await store.getItem(privScope, itemInto.item_id))?.tier).toBe(LEVEL_PRIVATE);

          // Actual join: personFrom -> personInto.
          const joined = await store.joinPeople(personFrom.id, personInto.id, 'shared_email');
          expect(joined.status).toBe('joined');
          if (joined.status === 'joined') {
            expect(joined.affected_item_count).toBeGreaterThanOrEqual(1);
          }

          // personFrom is gone; personInto holds both identities and is_exchanged became true.
          expect(await store.getPersonWithIdentities(personFrom.id)).toBeNull();
          const intoAfter = await store.getPersonWithIdentities(personInto.id);
          expect(intoAfter).not.toBeNull();
          expect(intoAfter!.person.is_exchanged).toBe(true);
          expect(intoAfter!.identities.map((i) => i.id).sort()).toEqual(
            [idFrom.id, idInto.id].sort(),
          );

          // Exclusion transferred: personInto is now excluded from personExcluded.
          const exclAfter = await store.listPeopleExclusions(personInto.id);
          expect(
            exclAfter.some(
              (e) =>
                (e.person_a_id === personInto.id && e.person_b_id === personExcluded.id) ||
                (e.person_a_id === personExcluded.id && e.person_b_id === personInto.id),
            ),
          ).toBe(true);
          expect(await store.joinPeople(personInto.id, personExcluded.id, 'explicit_link')).toEqual(
            {
              status: 'refused',
              reason: 'excluded',
            },
          );

          // Rules moved to personInto; person_about value_json updated to personInto.
          const intoTierRules = await allOwnerRules(store, {
            target_kind: 'person',
            target_id: personInto.id,
            rule_kind: 'tier',
          });
          expect(intoTierRules).toHaveLength(1);
          expect(intoTierRules[0]?.tier).toBe(LEVEL_SECURE);
          expect(
            await allOwnerRules(store, { target_kind: 'person', target_id: personFrom.id }),
          ).toHaveLength(0);
          const aboutRules = await allOwnerRules(store, {
            target_kind: 'item',
            target_id: itemFrom.item_id,
            rule_kind: 'person_about',
          });
          expect(aboutRules).toHaveLength(1);
          expect(aboutRules[0]?.value_json).toContain(personInto.id);
          expect(aboutRules[0]?.value_json).not.toContain(personFrom.id);

          // All three items are found under personInto and are Secure (itemFrom stayed Secure, itemInto & itemBoth raised).
          const byPerson = await store.listItems(secScope, {
            filter: { person: personInto.id },
            limit: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT,
          });
          expect(new Set(byPerson.items.map((i) => i.id))).toEqual(
            new Set([itemFrom.item_id, itemInto.item_id, itemBoth.item_id]),
          );
          for (const itemId of [itemFrom.item_id, itemInto.item_id, itemBoth.item_id]) {
            const privView = await store.getItem(privScope, itemId);
            expect(privView?.tier).toBe(LEVEL_SECURE);
            expect(privView?.content_withheld).toBe(true);
            expect(privView?.body_text).toBeNull();
          }
        } finally {
          await store.close();
        }
      });
    },
  );

  test(
    'A25/B: a join never lowers any item across generated pairs of person rules' +
      ' (tier, person_about, person_correction on either side or both)',
    async () => {
      await withTempDir('olympus-store-a25-join-monotone-', async (dir) => {
        const store = await makeStore(dir, makeOptions());
        try {
          const accountId = await seedAccount(store);
          const secScope = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'conformance-a25-join-monotone',
            reason: 'verify joinPeople never lowers any item tier across all rule combinations',
          });

          const tierChoices: readonly (Level | null)[] = [
            null,
            LEVEL_PRIVATE,
            LEVEL_SECURE,
            LEVEL_SECRET,
          ];
          const extraKinds: readonly ('none' | 'about' | 'correction' | 'both')[] = [
            'none',
            'about',
            'correction',
            'both',
          ];

          let seq = 0;
          const baseTs = Date.UTC(2026, 11, 9, 7, 0);

          for (const fromTier of tierChoices) {
            for (const intoTier of tierChoices) {
              seq += 1;
              const extraFrom = extraKinds[seq % extraKinds.length]!;
              const extraInto = extraKinds[(seq + 1) % extraKinds.length]!;

              const pFrom = await store.upsertPerson({ display_name: `GenFrom ${seq}` });
              const pInto = await store.upsertPerson({ display_name: `GenInto ${seq}` });
              const idFrom = await store.upsertIdentity({
                person_id: pFrom.id,
                kind: 'handle',
                value_norm: `gen-from-${seq}`,
                display_name: `GenFrom ${seq}`,
                name_source: 'profile',
                link_reason: 'explicit_link',
                source: 'synthetic-source',
              });
              const idInto = await store.upsertIdentity({
                person_id: pInto.id,
                kind: 'handle',
                value_norm: `gen-into-${seq}`,
                display_name: `GenInto ${seq}`,
                name_source: 'profile',
                link_reason: 'explicit_link',
                source: 'synthetic-source',
              });

              const seedPairItem = async (
                ext: string,
                personId: string,
                senderIdentityId: string,
                judged: typeof LEVEL_PRIVATE | typeof LEVEL_SECURE,
              ): Promise<string> => {
                const hash = `h-${ext}`;
                const ts = baseTs + seq * 1000;
                const written = await store.upsertItem({
                  account_id: accountId,
                  source: 'synthetic-source',
                  external_id: ext,
                  sender_identity_id: senderIdentityId,
                  media_kind: 'text',
                  title: `Item ${ext}`,
                  body_text: `Body for ${ext}`,
                  body_hash: hash,
                  authored_at: ts,
                  saved_at: ts,
                  extract_status: 'ready',
                  people: [{ person_id: personId, role: 'sender' }],
                });
                const v = await store.recordJudgeVerdict({
                  item_id: written.item_id,
                  judged_hash: hash,
                  level: judged,
                  judge_version: 'conformance-a25',
                  model: 'synthetic-judge',
                });
                expect(v.applied).toBe(true);
                return written.item_id;
              };

              const itemIds = [
                await seedPairItem(`g-${seq}-from-p`, pFrom.id, idFrom.id, LEVEL_PRIVATE),
                await seedPairItem(`g-${seq}-from-s`, pFrom.id, idFrom.id, LEVEL_SECURE),
                await seedPairItem(`g-${seq}-into-p`, pInto.id, idInto.id, LEVEL_PRIVATE),
                await seedPairItem(`g-${seq}-into-s`, pInto.id, idInto.id, LEVEL_SECURE),
              ];

              const attachRules = async (
                personId: string,
                tier: Level | null,
                extra: 'none' | 'about' | 'correction' | 'both',
              ): Promise<void> => {
                if (tier !== null) {
                  await store.upsertOwnerRule({
                    target_kind: 'person',
                    target_id: personId,
                    rule_kind: 'tier',
                    tier,
                    source_origin: 'dashboard',
                  });
                }
                if (extra === 'about' || extra === 'both') {
                  await store.upsertOwnerRule({
                    target_kind: 'person',
                    target_id: personId,
                    rule_kind: 'person_about',
                    value_json: JSON.stringify({ person_id: personId, tag: `about-${seq}` }),
                    source_origin: 'dashboard',
                  });
                }
                if (extra === 'correction' || extra === 'both') {
                  await store.upsertOwnerRule({
                    target_kind: 'person',
                    target_id: personId,
                    rule_kind: 'person_correction',
                    value_json: JSON.stringify({ person_id: personId, alias: `corr-${seq}` }),
                    source_origin: 'dashboard',
                  });
                }
              };

              await attachRules(pFrom.id, fromTier, extraFrom);
              await attachRules(pInto.id, intoTier, extraInto);

              const beforeTiers = new Map<string, Level>();
              for (const id of itemIds) {
                beforeTiers.set(id, await effectiveTier(store, secScope, id));
              }

              const joinRes = await store.joinPeople(pFrom.id, pInto.id, 'explicit_link');
              expect(joinRes.status).toBe('joined');

              // Invariant: no item is ever lowered by a join.
              for (const id of itemIds) {
                const afterTier = await effectiveTier(store, secScope, id);
                expect(afterTier).toBeGreaterThanOrEqual(beforeTiers.get(id)!);
              }

              // When both sides had a tier rule, the more private tier stands on into.
              const afterTierRules = await allOwnerRules(store, {
                target_kind: 'person',
                target_id: pInto.id,
                rule_kind: 'tier',
              });
              if (fromTier !== null && intoTier !== null) {
                expect(afterTierRules).toHaveLength(1);
                expect(afterTierRules[0]?.tier).toBe(fromTier > intoTier ? fromTier : intoTier);
              }
              expect(
                await allOwnerRules(store, { target_kind: 'person', target_id: pFrom.id }),
              ).toHaveLength(0);
            }
          }
          expect(seq).toBe(16);
        } finally {
          await store.close();
        }
      });
    },
  );
}
