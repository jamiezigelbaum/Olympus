// People and identity resolution from sender facts and rosters (Plan 8, R41, R42).
// Links only on strong keys (normalized email/phone or explicit link_reason); name or
// co-occurrence alone never links. Weak identities are scoped to their source.

import type { NormalizedSenderFact, NormalizedSenderIdentity } from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import type { Identity, IdentityNameSource, Person } from '../types.ts';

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

interface ExistingHit {
  readonly person: Person;
  readonly identity: Identity;
  readonly rank: number;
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
  !isSharedIdentity(id, norm) &&
  (id.kind === 'email' || id.kind === 'phone' || Boolean(id.link_reason?.trim()));

async function findExisting(
  store: Store,
  entry: PreparedEntry,
  source: string,
): Promise<ExistingHit | null> {
  if (!entry.norm) return null;
  for (const candidate of await store.findPeopleByQuery(entry.norm)) {
    const full = await store.getPersonWithIdentities(candidate.id);
    const match = full?.identities.find(
      (id) =>
        id.kind === entry.raw.kind &&
        id.value_norm === entry.norm &&
        id.is_shared === entry.shared &&
        (entry.strong || entry.shared || id.source === source),
    );
    if (full && match) {
      let rank = -1;
      for (const id of full.identities) {
        if (id.display_name?.trim()) rank = Math.max(rank, NAME_RANK[id.name_source] ?? 0);
      }
      return { person: full.person, identity: match, rank };
    }
  }
  return null;
}

async function isExcluded(store: Store, a: string, b: string): Promise<boolean> {
  if (a === b) return false;
  const rows = await store.listPeopleExclusions(a);
  return rows.some((r) => r.person_a_id === b || r.person_b_id === b);
}

async function getOwnerPerson(store: Store): Promise<Person> {
  const existing = (await store.findPeopleByQuery('You')).find((p) => p.is_owner);
  return (
    existing ?? store.upsertPerson({ display_name: 'You', is_owner: true, is_exchanged: true })
  );
}

async function mergePersonIdentities(
  store: Store,
  fromPersonId: string,
  intoPersonId: string,
  linkReason: string,
): Promise<void> {
  if (fromPersonId === intoPersonId) return;
  const full = await store.getPersonWithIdentities(fromPersonId);
  for (const ident of full?.identities ?? []) {
    await store.upsertIdentity({
      person_id: intoPersonId,
      kind: ident.kind,
      value_norm: ident.value_norm,
      display_name: ident.display_name,
      name_source: ident.name_source,
      is_shared: ident.is_shared,
      link_reason: ident.link_reason || linkReason,
      source: ident.source,
    });
  }
}

async function upsertEntry(
  store: Store,
  entry: PreparedEntry,
  hit: ExistingHit | null,
  personId: string,
  linkReason: string,
  source: string,
): Promise<{
  readonly identity: Identity;
  readonly displayName: string | null;
  readonly inRank: number;
}> {
  const inRank = NAME_RANK[entry.raw.name_source] ?? 0;
  const oldRank = hit ? (NAME_RANK[hit.identity.name_source] ?? 0) : -1;
  const keepOld = Boolean(hit?.identity.display_name) && oldRank > inRank;
  const displayName = keepOld
    ? hit!.identity.display_name
    : entry.raw.display_name?.trim() || hit?.identity.display_name || null;
  const identity = await store.upsertIdentity({
    person_id: personId,
    kind: entry.raw.kind,
    value_norm: entry.norm,
    display_name: displayName,
    name_source: keepOld ? hit!.identity.name_source : entry.raw.name_source,
    is_shared: entry.shared,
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
      ? { identityId: null, personId: (await getOwnerPerson(store)).id }
      : { identityId: null, personId: null };
  }

  const hits = await Promise.all(entries.map((e) => findExisting(store, e, source)));
  const makePerson = (displayName: string, exchanged: boolean): Promise<Person> =>
    store.upsertPerson({ display_name: displayName, is_owner: false, is_exchanged: exchanged });

  // Only the primary entry and strong-linked entries (or all non-shared entries when is_from_me)
  // belong to the primary person group. Weak co-occurring identities stay independent.
  const linked = new Set<number>();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.shared) continue;
    if (sender.is_from_me || i === 0 || e.strong) linked.add(i);
  }

  let target: Person | null = null;
  let targetRank = -1;
  let strongReason: string | null = null;
  const linkedEntries = [...linked].map((i) => ({ i, e: entries[i]!, hit: hits[i] ?? null }));

  if (sender.is_from_me && linkedEntries.length > 0) {
    target = await getOwnerPerson(store);
    strongReason = 'owner_self';
  } else if (linkedEntries.length > 0) {
    const strongHit = linkedEntries.find(({ e, hit }) => e.strong && hit !== null);
    const anyHit = strongHit ?? linkedEntries.find(({ hit }) => hit !== null);
    const strongEntry = linkedEntries.find(({ e }) => e.strong)?.e;
    if (strongEntry) {
      strongReason = strongEntry.raw.link_reason?.trim() || `shared_${strongEntry.raw.kind}`;
    }
    if (anyHit?.hit) {
      target = anyHit.hit.person;
      targetRank = anyHit.hit.rank;
    } else {
      const best = [...linkedEntries].sort(
        (a, b) => (NAME_RANK[b.e.raw.name_source] ?? 0) - (NAME_RANK[a.e.raw.name_source] ?? 0),
      );
      const name =
        best.find(({ e }) => e.raw.display_name?.trim())?.e.raw.display_name?.trim() ??
        linkedEntries[0]!.e.norm;
      target = await makePerson(name, isExchanged);
    }
  }

  const mergedPeople = new Set<string>();
  let primaryId: string | null = null;
  let primaryPerson: string | null = target?.id ?? null;

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const hit = hits[i] ?? null;
    const label = e.raw.display_name?.trim() || e.norm;
    let personId: string;
    let linkReason = e.raw.link_reason?.trim() || 'self';

    if (e.shared) {
      personId = hit?.person.id ?? (await makePerson(label, false)).id;
      linkReason = 'shared_identity';
    } else if (!linked.has(i)) {
      personId = hit?.person.id ?? (await makePerson(label, isExchanged)).id;
    } else if (hit && target && hit.person.id !== target.id) {
      if (strongReason !== null && !(await isExcluded(store, hit.person.id, target.id))) {
        if (!mergedPeople.has(hit.person.id)) {
          mergedPeople.add(hit.person.id);
          await mergePersonIdentities(store, hit.person.id, target.id, strongReason);
        }
        personId = target.id;
        linkReason = strongReason;
      } else {
        personId = hit.person.id;
        linkReason = hit.identity.link_reason;
      }
    } else {
      personId = target?.id ?? (await makePerson(label, isExchanged)).id;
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
    if (
      target &&
      personId === target.id &&
      !target.is_owner &&
      displayName &&
      inRank > targetRank
    ) {
      targetRank = inRank;
      target = await store.upsertPerson({
        id: target.id,
        display_name: displayName,
        is_exchanged: isExchanged || target.is_exchanged,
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
