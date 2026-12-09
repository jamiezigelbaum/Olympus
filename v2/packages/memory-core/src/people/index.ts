// People and identity resolution from sender facts and rosters (Plan 8, R41, R42).
// Links only on strong keys (normalized email/phone or explicit link_reason); name alone never links.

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
  kind: string,
  norm: string,
): Promise<{ readonly person: Person; readonly identity: Identity; readonly rank: number } | null> {
  if (!norm) return null;
  for (const candidate of await store.findPeopleByQuery(norm)) {
    const full = await store.getPersonWithIdentities(candidate.id);
    const match = full?.identities.find((id) => id.kind === kind && id.value_norm === norm);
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

export async function resolveSenderPeople(
  store: Store,
  sender: NormalizedSenderFact,
  source: string,
  isExchanged: boolean,
): Promise<ResolvedIdentityResult> {
  const entries = sender.identities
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

  const hits = await Promise.all(entries.map((e) => findExisting(store, e.raw.kind, e.norm)));
  const nonShared = entries.filter((e) => !e.shared);
  const makePerson = (displayName: string, exchanged: boolean): Promise<Person> =>
    store.upsertPerson({ display_name: displayName, is_owner: false, is_exchanged: exchanged });
  let target: Person | null = null;
  let targetRank = -1;
  let strongReason: string | null = null;

  if (sender.is_from_me && nonShared.length > 0) {
    target = await getOwnerPerson(store);
    strongReason = 'owner_self';
  } else {
    const strongIdx = entries.findIndex((e, i) => !e.shared && e.strong && hits[i] !== null);
    const anyIdx = entries.findIndex((e, i) => !e.shared && hits[i] !== null);
    const hitIdx = strongIdx >= 0 ? strongIdx : anyIdx;
    if (hitIdx >= 0) {
      target = hits[hitIdx]!.person;
      targetRank = hits[hitIdx]!.rank;
      if (strongIdx >= 0) {
        strongReason =
          entries[strongIdx]!.raw.link_reason?.trim() || `shared_${entries[strongIdx]!.raw.kind}`;
      }
    } else if (nonShared.length > 0) {
      const best = [...nonShared].sort(
        (a, b) => (NAME_RANK[b.raw.name_source] ?? 0) - (NAME_RANK[a.raw.name_source] ?? 0),
      );
      const name =
        best.find((e) => e.raw.display_name?.trim())?.raw.display_name?.trim() ??
        nonShared[0]!.norm;
      target = await makePerson(name, isExchanged);
    }
  }

  let primaryId: string | null = null;
  let primaryPerson: string | null = target?.id ?? null;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const hit = hits[i];
    const label = e.raw.display_name?.trim() || e.norm;
    let personId: string;
    let linkReason = e.raw.link_reason?.trim() || 'same_appearance';

    if (e.shared) {
      personId = hit?.person.id ?? (await makePerson(label, false)).id;
      linkReason = 'shared_identity';
    } else if (hit && target && hit.person.id !== target.id) {
      const merge = strongReason !== null && !(await isExcluded(store, hit.person.id, target.id));
      personId = merge ? target.id : hit.person.id;
      linkReason = merge ? (strongReason ?? hit.identity.link_reason) : hit.identity.link_reason;
    } else {
      personId = target?.id ?? (await makePerson(label, isExchanged)).id;
      if (strongReason && !hit) linkReason = strongReason;
    }

    const inRank = NAME_RANK[e.raw.name_source] ?? 0;
    const oldRank = hit ? (NAME_RANK[hit.identity.name_source] ?? 0) : -1;
    const keepOld = Boolean(hit?.identity.display_name) && oldRank > inRank;
    const displayName = keepOld
      ? hit!.identity.display_name
      : e.raw.display_name?.trim() || hit?.identity.display_name || null;
    const upserted = await store.upsertIdentity({
      person_id: personId,
      kind: e.raw.kind,
      value_norm: e.norm,
      display_name: displayName,
      name_source: keepOld ? hit!.identity.name_source : e.raw.name_source,
      is_shared: e.shared,
      link_reason: linkReason,
      source,
    });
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
      primaryId = upserted.id;
      primaryPerson = upserted.person_id;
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
