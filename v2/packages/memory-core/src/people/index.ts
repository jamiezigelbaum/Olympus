// People and identity resolution from sender facts and rosters (Plan 8, R41, R42).
// Links only on strong keys (normalized email/phone or explicit link_reason); name or
// co-occurrence alone never links. Weak identities are scoped to their source.
// Decides links from the person row and identity in hand, never listing a person's identities;
// name precedence is owned by the store (L0 Amendment 39).

import type { NormalizedSenderFact, NormalizedSenderIdentity } from '../contracts/connector.ts';
import type { Store } from '../contracts/store.ts';
import {
  type Identity,
  isStrongIdentityKind,
  LINK_REASON_CODES,
  type LinkReasonCode,
  type Person,
} from '../types.ts';

const SHARED_EMAIL_RE =
  /^(?:no-?reply|donotreply|info|support|notifications?|mailer-daemon|admin)@/i;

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

function toLinkReasonCode(
  input:
    | {
        readonly link_reason?: string;
        readonly kind?: string;
        readonly useStrongKind?: boolean;
      }
    | LinkReasonCode,
): LinkReasonCode {
  if (typeof input === 'string') {
    return Object.hasOwn(LINK_REASON_CODES, input) ? input : 'self';
  }
  if (input.link_reason !== undefined && input.link_reason.trim().length > 0) {
    return 'explicit_link';
  }
  if (input.useStrongKind) {
    if (input.kind === 'email') return 'shared_email';
    if (input.kind === 'phone') return 'shared_phone';
  }
  return 'self';
}

async function upsertEntry(
  store: Store,
  entry: PreparedEntry,
  hit: Identity | null,
  personId: string,
  linkReason: LinkReasonCode,
  source: string,
): Promise<Identity> {
  return store.upsertIdentity({
    person_id: personId,
    kind: entry.raw.kind,
    value_norm: entry.norm,
    display_name: entry.raw.display_name?.trim() || null,
    name_source: entry.raw.name_source,
    is_shared: entry.shared || Boolean(hit?.is_shared),
    link_reason: toLinkReasonCode(linkReason),
    source,
  });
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
  let strongReason: LinkReasonCode | null = null;
  const linkedEntries = [...linked].map((i) => ({ i, e: entries[i]!, hit: hits[i] ?? null }));

  if (sender.is_from_me && linkedEntries.length > 0) {
    const owner = await store.ensureOwnerPerson();
    targetId = owner.id;
    strongReason = 'self';
  } else if (linkedEntries.length > 0) {
    const strongHit = linkedEntries.find(({ e, hit }) => e.strong && hit !== null);
    const anyHit = strongHit ?? linkedEntries.find(({ hit }) => hit !== null);
    const strongEntry =
      linkedEntries.find(({ e }) => Boolean(e.raw.link_reason?.trim()))?.e ??
      linkedEntries.find(({ e }) => e.strong)?.e;
    if (strongEntry) {
      strongReason = toLinkReasonCode({
        link_reason: strongEntry.raw.link_reason,
        kind: strongEntry.raw.kind,
        useStrongKind: true,
      });
    }
    if (anyHit?.hit) {
      targetId = anyHit.hit.person_id;
    } else {
      const name = linkedEntries[0]!.e.raw.display_name?.trim() || linkedEntries[0]!.e.norm;
      targetId = (await makePerson(name, isExchanged)).id;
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
    let linkReason: LinkReasonCode = toLinkReasonCode({ link_reason: e.raw.link_reason });

    if (isShared) {
      personId = hit?.person_id ?? (await makePerson(label, false)).id;
      linkReason = 'self';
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

    const identity = await upsertEntry(store, e, hit, personId, linkReason, source);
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
