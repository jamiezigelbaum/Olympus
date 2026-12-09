// Read-only keyset-paged readers for v1 auxiliary SQLite data: manual choice rules,
// rule matching, people, per-page copy-keyed extraction lookup, and per-page X reconcile folders.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { UpsertOwnerRuleInput } from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID } from './v1-levels.ts';
import {
  makeMigratedOwnerRule,
  type MigratedOwnerRule,
  type V1EntryOutcomeCount,
} from './v1-settings.ts';
import { joinKey } from './v1-sidecars.ts';
import type { V1TierSet } from './v1-sources.ts';
import {
  columnExists,
  forEachInRow,
  openV1ReadOnly,
  resolveV1PathInRoots,
  streamRowidPages,
  tableExists,
  withV1Db,
  type V1ReadContext,
  type V1ReadOnlyDb,
  type V1ResolvedRoots,
} from './v1-sql.ts';

export interface MigratedPeopleData {
  readonly persons: readonly { personId: string; displayName: string; isOwner: boolean }[];
  readonly identities: readonly {
    identityKey: string;
    provider: string;
    senderId: string | null;
    senderLabel: string | null;
    keys: readonly string[];
    names: readonly string[];
    isOwner: boolean;
    personId: string;
    linkReason: string | null;
  }[];
  readonly contactCards: readonly {
    cardId: string;
    name: string | null;
    keys: readonly string[];
  }[];
  readonly corrections: readonly {
    correctionId: number;
    kind: 'not_same' | 'merge' | 'split' | 'rename';
    identityA: string;
    identityB: string | null;
    name: string | null;
    createdAtMs: number;
    ruleInput: UpsertOwnerRuleInput;
  }[];
}
export interface V1ExtractionInfo {
  readonly status: string;
  readonly policyDecision: string | null;
  readonly error: string | null;
  readonly ocrText: string | null;
}
export interface V1ExtractionIndex {
  readonly byKey: ReadonlyMap<string, V1ExtractionInfo>;
  readonly hasAccountScope: boolean;
  readonly hasSourceVersion: boolean;
}
export interface V1ExtractionReader {
  lookupForItems(providerItemIds: readonly string[]): V1ExtractionIndex;
  close(): void;
}
export interface V1XFolderIndex {
  readonly byKey: ReadonlyMap<string, string>;
  readonly hasAccountId: boolean;
}
export interface V1XFolderReader {
  lookupForFolders(folderIds: readonly string[]): V1XFolderIndex;
  close(): void;
}

function parseJsonStrings(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Collects every manual item choice (`tier_overrides`) in keyset pages with Wall 6 counts. */
export function readV1ManualChoiceRules(
  tierSets: readonly V1TierSet[],
  ctx: V1ReadContext,
): { readonly rules: MigratedOwnerRule[]; readonly counts: V1EntryOutcomeCount } {
  const rules: MigratedOwnerRule[] = [];
  const counts: V1EntryOutcomeCount = { read: 0, yielded: 0, noLevel: 0, notUnderstood: 0 };
  const cols = 'provider, account_scope, conversation_key, provider_item_id, override_json';
  for (const set of tierSets) {
    for (const ledgerPath of set.ledgerPaths) {
      withV1Db(ledgerPath, ctx, (db) => {
        if (!tableExists(db, 'tier_overrides')) return;
        for (const page of streamRowidPages<Record<string, string>>(
          db,
          'FROM tier_overrides',
          cols,
        )) {
          for (const o of page) {
            counts.read += 1;
            let parsed: unknown;
            try {
              parsed = JSON.parse(o.override_json!);
            } catch {
              counts.notUnderstood += 1;
              continue;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              counts.notUnderstood += 1;
              continue;
            }
            const rec = parsed as { kind?: unknown; tier?: unknown };
            if (rec.kind === 'not_secret') {
              counts.noLevel += 1;
              continue;
            }
            const mapped =
              rec.kind === 'tier' && typeof rec.tier === 'string'
                ? V1_LEVEL_PLACE_BY_ID.tier_override.mapRaw(rec.tier)
                : null;
            if (!mapped?.known) {
              counts.notUnderstood += 1;
              continue;
            }
            rules.push(
              makeMigratedOwnerRule({
                id: `v1-override:${set.spec.v2Source}:${o.account_scope}:${o.provider_item_id}`,
                src: o.provider!,
                place: 'tier_override',
                kind: 'item',
                val: o.provider_item_id!,
                tier: mapped.claim,
                extra: {
                  v1_source: set.spec.v1SourceId,
                  account_scope: o.account_scope,
                  conversation_key: o.conversation_key,
                },
              }),
            );
            counts.yielded += 1;
          }
        }
      });
    }
  }
  return { rules, counts };
}

/** Returns EVERY owner rule matching this item, with zero filtering on tier direction or strength. */
export function matchingOwnerRules(
  rules: readonly MigratedOwnerRule[],
  item: {
    readonly provider: string;
    readonly conv: string;
    readonly locatorUri: string | null;
    readonly senderLabel: string | null;
    readonly senderId: string | null;
    readonly folderKeys: readonly string[];
    readonly labels: readonly string[];
  },
): MigratedOwnerRule[] {
  const matched: MigratedOwnerRule[] = [];
  const prov = item.provider.toLowerCase();
  const conv = item.conv.trim().toLowerCase();
  for (const r of rules) {
    if (r.match.kind === 'item' || (r.source && r.source.toLowerCase() !== prov)) continue;
    const val = r.match.value.trim().toLowerCase();
    let hit = false;
    if (r.match.kind === 'source') hit = val === prov;
    else if (r.match.kind === 'pathPrefix' && item.locatorUri) {
      const pfx = val.replace(/\/+$/, '');
      const loc = item.locatorUri.trim().toLowerCase();
      hit = loc === pfx || loc.startsWith(`${pfx}/`);
    } else if (r.match.kind === 'folderKey')
      hit = item.folderKeys.some((k) => k.toLowerCase() === val);
    else if (r.match.kind === 'chat')
      hit = conv === val || item.folderKeys.some((k) => k.toLowerCase() === val);
    else if (r.match.kind === 'label') hit = item.labels.some((l) => l.toLowerCase() === val);
    else if (r.match.kind === 'sender') {
      const addr = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
        .exec(item.senderLabel ?? item.senderId ?? '')?.[0]
        .toLowerCase();
      if (addr) {
        const dom = addr.split('@')[1] ?? '';
        hit = val.startsWith('@')
          ? dom === val.slice(1) || dom.endsWith(`.${val.slice(1)}`)
          : addr === val;
      }
    }
    if (hit) matched.push(r);
  }
  return matched;
}

function readPaged<Raw, Out>(
  db: V1ReadOnlyDb,
  table: string,
  from: string,
  cols: string,
  mapRow: (r: Raw) => Out,
  cmp: (a: Out, b: Out) => number,
): Out[] {
  if (!tableExists(db, table)) return [];
  const out: Out[] = [];
  for (const page of streamRowidPages<Raw>(db, from, cols)) {
    for (const row of page) out.push(mapRow(row));
  }
  return out.sort(cmp);
}

export function readV1People(resolved: V1ResolvedRoots, ctx: V1ReadContext): MigratedPeopleData {
  const dbPath = join(resolved.primaryRoot, 'people-index.sqlite');
  resolveV1PathInRoots(dbPath, ctx.places.readRoots);
  if (!existsSync(dbPath))
    return { persons: [], identities: [], contactCards: [], corrections: [] };
  return withV1Db(dbPath, ctx, (db) => ({
    persons: readPaged(
      db,
      'people_persons',
      'FROM people_persons',
      'person_id AS personId, display_name AS displayName, is_owner',
      (r: { personId: string; displayName: string; is_owner: number }) => ({
        personId: r.personId,
        displayName: r.displayName,
        isOwner: r.is_owner === 1,
      }),
      (a, b) => a.personId.localeCompare(b.personId),
    ),
    identities: readPaged(
      db,
      'people_identities',
      'FROM people_identities',
      'identity_key AS identityKey, provider, sender_id AS senderId, sender_label AS senderLabel, keys_json, names_json, is_owner, person_id AS personId, link_reason AS linkReason',
      (r: {
        identityKey: string;
        provider: string;
        senderId: string | null;
        senderLabel: string | null;
        keys_json: string;
        names_json: string;
        is_owner: number;
        personId: string;
        linkReason: string | null;
      }) => ({
        identityKey: r.identityKey,
        provider: r.provider,
        senderId: r.senderId,
        senderLabel: r.senderLabel,
        keys: parseJsonStrings(r.keys_json),
        names: parseJsonStrings(r.names_json),
        isOwner: r.is_owner === 1,
        personId: r.personId,
        linkReason: r.linkReason,
      }),
      (a, b) => a.identityKey.localeCompare(b.identityKey),
    ),
    contactCards: readPaged(
      db,
      'people_contact_cards',
      'FROM people_contact_cards',
      'card_id AS cardId, name, keys_json',
      (r: { cardId: string; name: string | null; keys_json: string }) => ({
        cardId: r.cardId,
        name: r.name,
        keys: parseJsonStrings(r.keys_json),
      }),
      (a, b) => a.cardId.localeCompare(b.cardId),
    ),
    corrections: readPaged(
      db,
      'people_corrections',
      'FROM people_corrections',
      'correction_id AS correctionId, kind, identity_a AS identityA, identity_b AS identityB, name, created_at',
      (r: {
        correctionId: number;
        kind: 'not_same' | 'merge' | 'split' | 'rename';
        identityA: string;
        identityB: string | null;
        name: string | null;
        created_at: string;
      }) => ({
        correctionId: r.correctionId,
        kind: r.kind,
        identityA: r.identityA,
        identityB: r.identityB,
        name: r.name,
        createdAtMs: Date.parse(r.created_at) || 0,
        ruleInput: {
          id: `v1-people-correction-${r.correctionId}`,
          target_kind: 'person' as const,
          target_id: r.identityB
            ? `${r.kind}:${r.identityA}:${r.identityB}`
            : `${r.kind}:${r.identityA}`,
          rule_kind: 'person_correction' as const,
          tier: null,
          source_origin: 'migrator' as const,
          value_json: JSON.stringify({
            kind: r.kind,
            identity_a: r.identityA,
            identity_b: r.identityB,
            name: r.name,
          }),
        },
      }),
      (a, b) => a.correctionId - b.correctionId,
    ),
  }));
}

/** Opens a streaming per-page reader for `file-extraction-jobs.sqlite` keyed by account+copy. */
export function openV1ExtractionReader(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
): V1ExtractionReader {
  const dbPath = join(resolved.primaryRoot, 'file-extraction-jobs.sqlite');
  resolveV1PathInRoots(dbPath, ctx.places.readRoots);
  if (!existsSync(dbPath)) {
    return {
      lookupForItems: () => ({ byKey: new Map(), hasAccountScope: true, hasSourceVersion: true }),
      close: () => {},
    };
  }
  const db = openV1ReadOnly(dbPath, ctx);
  const hasJobs = tableExists(db, 'extraction_jobs');
  const col = (c: string) => hasJobs && columnExists(db, 'extraction_jobs', c);
  const hasTextPreview =
    hasJobs &&
    tableExists(db, 'extraction_artifacts') &&
    columnExists(db, 'extraction_artifacts', 'text_preview');
  const hasAccountScope = !hasJobs || col('account_scope');
  const hasSourceVersion = col('source_version');
  const hasUpdatedAt = col('updated_at');
  const errCol = col('last_error_kind') ? 'last_error_kind' : col('error') ? 'error' : 'NULL';
  const hasAnyJob = hasJobs && Boolean(db.get('SELECT 1 FROM extraction_jobs LIMIT 1'));
  const jobCols =
    `job_id, provider, ${hasAccountScope ? 'account_scope' : 'NULL'} AS account_scope, ` +
    `provider_item_id, ${hasSourceVersion ? 'source_version' : 'NULL'} AS source_version, ` +
    `status, ${col('policy_decision') ? 'policy_decision' : 'NULL'} AS policy_decision, ` +
    `${errCol} AS err, ${hasUpdatedAt ? 'updated_at' : 'NULL'} AS updated_at`;

  return {
    lookupForItems(providerItemIds) {
      const byKey = new Map<string, V1ExtractionInfo>();
      if (!hasAnyJob || providerItemIds.length === 0)
        return { byKey, hasAccountScope, hasSourceVersion };
      const winners = new Map<string, V1ExtractionInfo & { jobId: string; updated: string }>();
      forEachInRow<Record<string, string | null>>(
        db,
        'FROM extraction_jobs',
        'provider_item_id',
        jobCols,
        [...new Set(providerItemIds)],
        (j) => {
          const key = joinKey(
            hasAccountScope ? (j.account_scope ?? '') : '',
            j.provider!,
            j.provider_item_id!,
            hasSourceVersion ? (j.source_version ?? '') : '',
          );
          const updated = j.updated_at ?? '';
          const prev = winners.get(key);
          if (!prev || !hasUpdatedAt || updated >= prev.updated) {
            winners.set(key, {
              jobId: j.job_id!,
              status: j.status!,
              policyDecision: j.policy_decision ?? null,
              error: j.err ?? null,
              ocrText: null,
              updated,
            });
          }
        },
      );
      const art = new Map<string, string>();
      if (hasTextPreview && winners.size > 0) {
        forEachInRow<{ job_id: string; text_preview: string | null }>(
          db,
          'FROM extraction_artifacts',
          'job_id',
          'job_id, text_preview',
          [...new Set([...winners.values()].map((w) => w.jobId).filter(Boolean))],
          (a) => {
            if (a.text_preview) art.set(a.job_id, a.text_preview);
          },
        );
      }
      for (const [key, { jobId, updated: _u, ...info }] of winners) {
        byKey.set(key, { ...info, ocrText: art.get(jobId) ?? null });
      }
      return { byKey, hasAccountScope, hasSourceVersion };
    },
    close: () => db.close(),
  };
}

/** Opens a per-page keyset reader for `x-reconcile.sqlite` folder names (zero cross-page cache). */
export function openV1XFolderReader(
  reconcileDbPath: string | null,
  ctx: V1ReadContext,
): V1XFolderReader {
  const empty: V1XFolderReader = {
    lookupForFolders: () => ({ byKey: new Map(), hasAccountId: true }),
    close: () => {},
  };
  if (!reconcileDbPath) return empty;
  resolveV1PathInRoots(reconcileDbPath, ctx.places.readRoots);
  if (!existsSync(reconcileDbPath)) return empty;
  const db = openV1ReadOnly(reconcileDbPath, ctx);
  if (!tableExists(db, 'x_reconcile_completed_folders')) {
    db.close();
    return empty;
  }
  const hasAccountId = columnExists(db, 'x_reconcile_completed_folders', 'account_id');
  const hasOrdinal = columnExists(db, 'x_reconcile_completed_folders', 'ordinal');
  const cols = `${hasAccountId ? 'account_id' : 'NULL'} AS account_id, folder_id, name, ${hasOrdinal ? 'ordinal' : '0'} AS ordinal`;
  const stripPfx = (id: string) => (id.startsWith('x-folder:') ? id.slice('x-folder:'.length) : id);

  return {
    lookupForFolders(folderIds) {
      const byKey = new Map<string, string>();
      if (folderIds.length === 0) return { byKey, hasAccountId };
      const bestOrd = new Map<string, number>();
      forEachInRow<{ account_id: string | null; folder_id: string; name: string; ordinal: number }>(
        db,
        'FROM x_reconcile_completed_folders',
        'folder_id',
        cols,
        [...new Set(folderIds.map(stripPfx))],
        (r) => {
          const account = hasAccountId ? (r.account_id ?? '') : '';
          const k = joinKey(account, 'x', r.folder_id);
          const ord = Number(r.ordinal ?? 0);
          if (!bestOrd.has(k) || ord >= bestOrd.get(k)!) {
            bestOrd.set(k, ord);
            byKey.set(k, r.name);
            byKey.set(joinKey(account, 'x', `x-folder:${r.folder_id}`), r.name);
          }
        },
      );
      return { byKey, hasAccountId };
    },
    close: () => db.close(),
  };
}
