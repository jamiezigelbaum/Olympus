// People and identity resolution from sender facts and rosters (Plan 8, R41, R42).
// Links only on strong keys (normalized email/phone or explicit link_reason); name or
// co-occurrence alone never links. Weak identities are scoped to their source.
// Decides names and links from the person row and identity in hand, never listing a person's identities.

import type { NormalizedSenderFact, NormalizedSenderIdentity } from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import {
  type Identity,
  type IdentityNameSource,
  isStrongIdentityKind,
  type Person,
} from '../types.ts';

const SHARED_EMAIL_RE =
  /^(?:no-?reply|donotreply|info|support|notifications?|mailer-daemon|admin)@/i;
const NAME_RANK: Readonly<Record<IdentityNameSource, number>> = { raw: 0, profile: 1, contact: 2 };

export interface ResolvedIdentityResult {
  readonly identityId: string | null;
  readonly personId: string | null;
}

interface PreparedEntry {
  readonly raw: NormalizedSenderIdentity;
  readonly norm: string;
  readonly shared: boolean;
  readonly strong: boolean;
}

export function normalizeIdentityValue(kind: string, raw: string): string {
  const s = raw.trim();
  if (kind === 'email') return s.toLowerCase();
  if (kind === 'phone') {
    const digits = s.replace(/\D/g, '');
    return digits ? `${s.startsWith('+') ? '+' : ''}${digits}` : s;
  }
  return s;
}

export const isSharedIdentity = (id: NormalizedSenderIdentity, norm: string): boolean =>
  Boolean(id.is_shared) || (id.kind === 'email' && SHARED_EMAIL_RE.test(norm));

const isStrongKey = (id: NormalizedSenderIdentity, norm: string): boolean =>
  !isSharedIdentity(id, norm) && (isStrongIdentityKind(id.kind) || Boolean(id.link_reason?.trim()));

const identityRank = (id: Identity | null): number =>
  id?.display_name?.trim() ? (NAME_RANK[id.name_source] ?? 0) : -1;

async function upsertEntry(
  store: Store,
  entry: PreparedEntry,
  hit: Identity | null,
  personId: string,
  linkReason: string,
  source: string,
): Promise<{
  readonly identity: Identity;
  readonly displayName: string | null;
  readonly inRank: number;
}> {
  const inRank = NAME_RANK[entry.raw.name_source] ?? 0;
  const oldRank = identityRank(hit);
  const keepOld = Boolean(hit?.display_name) && oldRank > inRank;
  const displayName = keepOld
    ? hit!.display_name
    : entry.raw.display_name?.trim() || hit?.display_name || null;
  const identity = await store.upsertIdentity({
    person_id: personId,
    kind: entry.raw.kind,
    value_norm: entry.norm,
    display_name: displayName,
    name_source: keepOld ? hit!.name_source : entry.raw.name_source,
    is_shared: entry.shared || Boolean(hit?.is_shared),
    link_reason: linkReason,
    source,
  });
  return { identity, displayName, inRank };
}

export async function resolveSenderPeople(
  store: Store,
  sender: NormalizedSenderFact,
  source: string,
  isExchanged: boolean,
): Promise<ResolvedIdentityResult> {
  const entries: PreparedEntry[] = sender.identities
    .map((raw) => {
      const norm = normalizeIdentityValue(raw.kind, raw.value_norm);
      return { raw, norm, shared: isSharedIdentity(raw, norm), strong: isStrongKey(raw, norm) };
    })
    .filter((e) => e.norm.length > 0);
  if (entries.length === 0) {
    return sender.is_from_me
      ? { identityId: null, personId: (await store.ensureOwnerPerson()).id }
      : { identityId: null, personId: null };
  }

  const hits = await Promise.all(
    entries.map((e) => store.findIdentity({ source, kind: e.raw.kind, value_norm: e.norm })),
  );
  const makePerson = (displayName: string, exchanged: boolean): Promise<Person> =>
    store.upsertPerson({ display_name: displayName, is_owner: false, is_exchanged: exchanged });

  // Only the primary entry and strong-linked entries (or all non-shared entries when is_from_me)
  // belong to the primary person group. Weak co-occurring identities stay independent.
  const linked = new Set<number>();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.shared || hits[i]?.is_shared) continue;
    if (sender.is_from_me || i === 0 || e.strong) linked.add(i);
  }

  let targetId: string | null = null;
  let targetIsOwner = false;
  let targetRank = -1;
  let strongReason: string | null = null;
  const linkedEntries = [...linked].map((i) => ({ i, e: entries[i]!, hit: hits[i] ?? null }));

  if (sender.is_from_me && linkedEntries.length > 0) {
    const owner = await store.ensureOwnerPerson();
    targetId = owner.id;
    targetIsOwner = true;
    strongReason = 'owner_self';
  } else if (linkedEntries.length > 0) {
    const strongHit = linkedEntries.find(({ e, hit }) => e.strong && hit !== null);
    const anyHit = strongHit ?? linkedEntries.find(({ hit }) => hit !== null);
    const strongEntry =
      linkedEntries.find(({ e }) => Boolean(e.raw.link_reason?.trim()))?.e ??
      linkedEntries.find(({ e }) => e.strong)?.e;
    if (strongEntry) {
      strongReason = strongEntry.raw.link_reason?.trim() || `shared_${strongEntry.raw.kind}`;
    }
    if (anyHit?.hit) {
      targetId = anyHit.hit.person_id;
      targetRank = identityRank(anyHit.hit);
    } else {
      const best = [...linkedEntries].sort(
        (a, b) => (NAME_RANK[b.e.raw.name_source] ?? 0) - (NAME_RANK[a.e.raw.name_source] ?? 0),
      );
      const bestNamed = best.find(({ e }) => e.raw.display_name?.trim());
      const name = bestNamed?.e.raw.display_name?.trim() ?? linkedEntries[0]!.e.norm;
      const created = await makePerson(name, isExchanged);
      targetId = created.id;
      if (bestNamed) targetRank = NAME_RANK[bestNamed.e.raw.name_source] ?? 0;
    }
  }

  const mergedPeople = new Set<string>();
  const refusedMerges = new Set<string>();
  let primaryId: string | null = null;
  let primaryPerson: string | null = targetId;

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const hit = hits[i] ?? null;
    const isShared = e.shared || Boolean(hit?.is_shared);
    const label = e.raw.display_name?.trim() || e.norm;
    let personId: string;
    let linkReason = e.raw.link_reason?.trim() || 'self';

    if (isShared) {
      personId = hit?.person_id ?? (await makePerson(label, false)).id;
      linkReason = 'shared_identity';
    } else if (!linked.has(i)) {
      personId = hit?.person_id ?? (await makePerson(label, isExchanged)).id;
    } else if (hit && targetId && hit.person_id !== targetId) {
      if (strongReason !== null && !refusedMerges.has(hit.person_id)) {
        if (mergedPeople.has(hit.person_id)) {
          personId = targetId;
          linkReason = strongReason;
        } else {
          const joinRes = await store.joinPeople(hit.person_id, targetId, strongReason);
          if (joinRes.status === 'joined' || joinRes.status === 'same') {
            mergedPeople.add(hit.person_id);
            personId = targetId;
            linkReason = strongReason;
          } else if (joinRes.reason === 'from_is_owner') {
            const flipped = await store.joinPeople(targetId, hit.person_id, strongReason);
            if (flipped.status === 'joined' || flipped.status === 'same') {
              mergedPeople.add(targetId);
              targetId = hit.person_id;
              targetIsOwner = true;
              personId = targetId;
              linkReason = strongReason;
            } else {
              refusedMerges.add(hit.person_id);
              personId = hit.person_id;
              linkReason = hit.link_reason;
            }
          } else {
            refusedMerges.add(hit.person_id);
            personId = hit.person_id;
            linkReason = hit.link_reason;
          }
        }
      } else {
        personId = hit.person_id;
        linkReason = hit.link_reason;
      }
    } else {
      personId = targetId ?? (await makePerson(label, isExchanged)).id;
      if (strongReason && !hit) linkReason = strongReason;
    }

    const { identity, displayName, inRank } = await upsertEntry(
      store,
      e,
      hit,
      personId,
      linkReason,
      source,
    );
    if (targetId && personId === targetId && !targetIsOwner && displayName && inRank > targetRank) {
      targetRank = inRank;
      await store.upsertPerson({
        id: targetId,
        display_name: displayName,
        ...(isExchanged ? { is_exchanged: true } : {}),
      });
    }
    if (i === 0) {
      primaryId = identity.id;
      primaryPerson = identity.person_id;
    }
  }
  return { identityId: primaryId, personId: primaryPerson };
}

export const resolveIdentityPerson = (
  store: Store,
  identity: NormalizedSenderIdentity,
  source: string,
  isExchanged: boolean,
): Promise<ResolvedIdentityResult> =>
  resolveSenderPeople(store, { identities: [identity], is_from_me: false }, source, isExchanged);
