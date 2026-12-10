// Keyed people, identities, contact cards, corrections, and owner-rule writer
// (Amendments 25, 39, 41, 42; Audit rule 8: O(page) memory, no in-memory people map).

import { createHash } from 'node:crypto';
import {
  IDENTITY_NAME_SOURCE_ORDER,
  isStrongIdentityKind,
  LEVEL_SECURE,
  type Identity,
  type IdentityKey,
  type IdentityKind,
  type IdentityNameSource,
  type LinkReasonCode,
  type NormalizedSenderFact,
  type Store,
} from '@olympus/memory-core';
import type { MigratedOwnerRule, MigratedPeoplePage } from '../read/index.ts';
import { V1_SOURCE_TABLE } from '../read/v1-sources.ts';
import { writeOwnerRuleIfNeeded, writePersonOwnerRulesForIdentity } from './rules.ts';

const ID_HEX_LEN = 32; // number-ok: 128-bit SHA-256 prefix for deterministic safe IDs
const WA_JID_SUFFIX = '@s.whatsapp.net';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?\d[\d\s()-]{6,}$/;

const PROVIDER_TO_V2_SOURCE = new Map<string, string>();
for (const spec of V1_SOURCE_TABLE) {
  PROVIDER_TO_V2_SOURCE.set(spec.v1Provider.toLowerCase(), spec.v2Source);
  PROVIDER_TO_V2_SOURCE.set(spec.v2Source.toLowerCase(), spec.v2Source);
  PROVIDER_TO_V2_SOURCE.set(spec.v1SourceId.toLowerCase(), spec.v2Source);
}

export function deterministicId(prefix: string, ...parts: readonly string[]): string {
  const hash = createHash('sha256').update(prefix);
  for (const part of parts) hash.update('\0').update(part);
  return `${prefix}_${hash.digest('hex').slice(0, ID_HEX_LEN)}`;
}

export function mapV1SourceName(raw: string): string {
  const key = raw.trim().toLowerCase();
  return PROVIDER_TO_V2_SOURCE.get(key) ?? key;
}

export function normalizeV1Identity(raw: string, provider: string): IdentityKey | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const source = mapV1SourceName(provider);
  if (trimmed.endsWith('@lid')) return { kind: 'whatsapp_lid', value_norm: trimmed, source };
  if (trimmed.endsWith(WA_JID_SUFFIX)) {
    const digits = trimmed.slice(0, -WA_JID_SUFFIX.length).replace(/\D/g, '');
    return { kind: 'phone', value_norm: digits ? `+${digits}` : trimmed, source };
  }
  if (EMAIL_RE.test(trimmed)) return { kind: 'email', value_norm: trimmed.toLowerCase(), source };
  if (PHONE_RE.test(trimmed)) {
    return { kind: 'phone', value_norm: `+${trimmed.replace(/\D/g, '')}`, source };
  }
  if (trimmed.startsWith('@')) {
    return { kind: 'handle', value_norm: trimmed.slice(1).toLowerCase(), source };
  }
  return { kind: 'provider_id', value_norm: trimmed, source };
}

function parseV1IdentityRef(ref: string): IdentityKey | null {
  if (ref.startsWith('sender:')) {
    const rest = ref.slice('sender:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) return normalizeV1Identity(rest.slice(sep + 1), rest.slice(0, sep));
  }
  return normalizeV1Identity(ref, '');
}

function mapLinkReason(raw: string | null, kind: IdentityKind): LinkReasonCode {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'email' || lower === 'shared_email') return 'shared_email';
  if (lower === 'phone' || lower === 'shared_phone') return 'shared_phone';
  if (lower === 'explicit' || lower === 'explicit_link') return 'explicit_link';
  return kind === 'email' ? 'shared_email' : kind === 'phone' ? 'shared_phone' : 'self';
}

function identityWouldChange(
  ex: Identity,
  name: string | null,
  src: IdentityNameSource,
  reason: LinkReasonCode,
): boolean {
  if (ex.link_reason !== reason) return true;
  if (!name?.trim()) return false;
  const exRank = ex.display_name?.trim() ? IDENTITY_NAME_SOURCE_ORDER.indexOf(ex.name_source) : -1;
  if (IDENTITY_NAME_SOURCE_ORDER.indexOf(src) < exRank) return false;
  return ex.display_name !== name || ex.name_source !== src;
}

async function updateExistingIdentity(
  store: Store,
  ex: Identity,
  lookedUpSrc: string,
  name: string | null,
  src: IdentityNameSource,
  reason: LinkReasonCode,
): Promise<number> {
  if (!identityWouldChange(ex, name, src, reason)) return 0;
  if (ex.source !== lookedUpSrc) {
    await store.findIdentity({ kind: ex.kind, value_norm: ex.value_norm, source: ex.source });
  }
  await store.upsertIdentity({
    person_id: ex.person_id,
    kind: ex.kind,
    value_norm: ex.value_norm,
    display_name: name,
    name_source: src,
    link_reason: reason,
    source: ex.source,
  });
  return 1;
}

export async function writePeoplePage(
  store: Store,
  page: MigratedPeoplePage,
  ownerRules: readonly MigratedOwnerRule[] = [],
): Promise<number> {
  return store.withWriteBatch((tx) => writePeoplePageInTx(tx, page, ownerRules));
}

async function writePeoplePageInTx(
  store: Store,
  page: MigratedPeoplePage,
  ownerRules: readonly MigratedOwnerRule[] = [],
): Promise<number> {
  let writes = 0;
  if (page.kind === 'persons') {
    for (const row of page.rows) {
      const ex = await store.getPersonWithIdentities(row.personId);
      if (
        ex &&
        ex.person.is_owner === row.isOwner &&
        ex.person.is_exchanged &&
        (!row.isOwner || ex.person.display_name === row.displayName)
      ) {
        continue;
      }
      await store.upsertPerson({
        id: row.personId,
        display_name: row.displayName,
        is_owner: row.isOwner,
        is_exchanged: true,
      });
      writes += 1;
    }
    return writes;
  }

  if (page.kind === 'identities') {
    for (const row of page.rows) {
      const rawKeys = [...(row.senderId ? [row.senderId] : []), ...row.keys];
      if (rawKeys.length === 0) rawKeys.push(row.identityKey);
      const name = row.senderLabel?.trim() || row.names.find((n) => n.trim())?.trim() || null;
      const nameSource: IdentityNameSource = name ? 'profile' : 'raw';
      const seen = new Set<string>();
      for (const rawKey of rawKeys) {
        const key = normalizeV1Identity(rawKey, row.provider);
        if (!key) continue;
        const scopeSrc = isStrongIdentityKind(key.kind) ? '' : key.source;
        const dedup = `${key.kind}\0${key.value_norm}\0${scopeSrc}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        const linkReason = mapLinkReason(row.linkReason, key.kind);
        const existing = await store.findIdentity(key);
        if (!existing) {
          const personCreated = !(await store.getPersonWithIdentities(row.personId));
          if (personCreated) {
            await store.upsertPerson({
              id: row.personId,
              display_name: name ?? key.value_norm,
              is_owner: row.isOwner,
              is_exchanged: true,
            });
            writes += 1;
          }
          const created = await store.upsertIdentity({
            id: deterministicId('id', scopeSrc, key.kind, key.value_norm),
            person_id: row.personId,
            kind: key.kind,
            value_norm: key.value_norm,
            display_name: name,
            name_source: nameSource,
            link_reason: linkReason,
            source: key.source,
          });
          writes += 1;
          writes += await writePersonOwnerRulesForIdentity(
            store,
            ownerRules,
            created,
            personCreated ? undefined : LEVEL_SECURE,
          );
        } else {
          writes += await updateExistingIdentity(
            store,
            existing,
            key.source,
            name,
            nameSource,
            linkReason,
          );
          writes += await writePersonOwnerRulesForIdentity(
            store,
            ownerRules,
            existing,
            LEVEL_SECURE,
          );
        }
      }
    }
    return writes;
  }

  if (page.kind === 'contactCards') {
    for (const card of page.rows) {
      const cardName = card.name?.trim();
      if (!cardName) continue;
      for (const rawKey of card.keys) {
        const key = normalizeV1Identity(rawKey, '');
        if (!key || !isStrongIdentityKind(key.kind)) continue;
        const ex = await store.findIdentity(key);
        if (ex) {
          writes += await updateExistingIdentity(
            store,
            ex,
            key.source,
            cardName,
            'contact',
            ex.link_reason,
          );
        }
      }
    }
    return writes;
  }

  for (const corr of page.rows) {
    const keyA = parseV1IdentityRef(corr.identityA);
    const idA = keyA ? await store.findIdentity(keyA) : null;
    const keyB = corr.identityB ? parseV1IdentityRef(corr.identityB) : null;
    const idB = keyB ? await store.findIdentity(keyB) : null;
    if (corr.kind === 'not_same' && idA && idB && idA.person_id !== idB.person_id) {
      const excls = await store.listPeopleExclusions(idA.person_id);
      const has = excls.some(
        (e) =>
          (e.person_a_id === idA.person_id && e.person_b_id === idB.person_id) ||
          (e.person_a_id === idB.person_id && e.person_b_id === idA.person_id),
      );
      if (!has) {
        await store.addPeopleExclusion(idA.person_id, idB.person_id);
        writes += 1;
      }
    } else if (corr.kind === 'merge' && idA && idB) {
      let [fromId, intoId] = [idB.person_id, idA.person_id];
      if (fromId !== intoId && (await store.getPersonWithIdentities(fromId))?.person.is_owner) {
        [fromId, intoId] = [intoId, fromId];
      }
      if ((await store.joinPeople(fromId, intoId, 'explicit_link')).status === 'joined')
        writes += 1;
    } else if (corr.kind === 'rename' && idA && corr.name?.trim()) {
      writes += await updateExistingIdentity(
        store,
        idA,
        keyA?.source ?? idA.source,
        corr.name.trim(),
        'contact',
        idA.link_reason,
      );
    }
    writes += await writeOwnerRuleIfNeeded(store, corr.ruleInput);
  }
  return writes;
}

export interface ResolvedItemSender {
  readonly senderIdentityId: string | null;
  readonly isFromMe: boolean;
  readonly people: readonly { readonly person_id: string; readonly role: 'sender' }[];
  readonly writes: number;
}

export async function resolveItemSender(
  store: Store,
  source: string,
  sender: NormalizedSenderFact | null | undefined,
  ownerRules: readonly MigratedOwnerRule[] = [],
): Promise<ResolvedItemSender> {
  if (!sender) return { senderIdentityId: null, isFromMe: false, people: [], writes: 0 };
  let writes = 0;
  let senderIdentityId: string | null = null;
  const personIds = new Set<string>();
  for (const idFact of sender.identities) {
    const key: IdentityKey = { kind: idFact.kind, value_norm: idFact.value_norm, source };
    let identity = await store.findIdentity(key);
    let personCreated = false;
    if (!identity) {
      const scopeSrc = isStrongIdentityKind(idFact.kind) ? '' : source;
      let personId: string;
      if (sender.is_from_me) {
        personId = (await store.ensureOwnerPerson()).id;
      } else {
        personId = deterministicId('person', scopeSrc, idFact.kind, idFact.value_norm);
        if (!(await store.getPersonWithIdentities(personId))) {
          await store.upsertPerson({
            id: personId,
            display_name: idFact.display_name ?? idFact.value_norm,
            is_owner: false,
            is_exchanged: false,
          });
          writes += 1;
          personCreated = true;
        }
      }
      identity = await store.upsertIdentity({
        id: deterministicId('id', scopeSrc, idFact.kind, idFact.value_norm),
        person_id: personId,
        kind: idFact.kind,
        value_norm: idFact.value_norm,
        display_name: idFact.display_name ?? null,
        name_source: idFact.name_source ?? 'raw',
        link_reason: mapLinkReason(null, idFact.kind),
        source,
      });
      writes += 1;
    }
    writes += await writePersonOwnerRulesForIdentity(
      store,
      ownerRules,
      identity,
      personCreated ? undefined : LEVEL_SECURE,
    );
    if (senderIdentityId === null) senderIdentityId = identity.id;
    personIds.add(identity.person_id);
  }
  return {
    senderIdentityId,
    isFromMe: sender.is_from_me,
    people: [...personIds].map((person_id) => ({ person_id, role: 'sender' as const })),
    writes,
  };
}
