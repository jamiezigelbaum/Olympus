// Read-only keyset-paged readers for v1 auxiliary SQLite data: manual choice rules,
// rule matching, keyset-streamed people pages, and SQL-fact extraction / X folder lookups.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { UpsertOwnerRuleInput } from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID } from './v1-levels.ts';
import {
  makeMigratedOwnerRule,
  type MigratedOwnerRule,
  type V1EntryOutcomeCount,
} from './v1-settings.ts';
import type { V1TierSet } from './v1-sources.ts';
import {
  columnExists,
  openV1ReadOnly,
  resolveV1PathInRoots,
  streamRowidPages,
  tableExists,
  withV1Db,
  type V1ReadContext,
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
export type MigratedPeoplePage =
  | { readonly kind: 'persons'; readonly rows: MigratedPeopleData['persons'] }
  | { readonly kind: 'identities'; readonly rows: MigratedPeopleData['identities'] }
  | { readonly kind: 'contactCards'; readonly rows: MigratedPeopleData['contactCards'] }
  | { readonly kind: 'corrections'; readonly rows: MigratedPeopleData['corrections'] };

export interface V1ExtractionInfo {
  readonly status: string;
  readonly policyDecision: string | null;
  readonly error: string | null;
  readonly ocrText: string | null;
}
export interface V1ExtractionReader {
  lookupItem(key: {
    readonly account: string;
    readonly provider: string;
    readonly providerItemId: string;
    readonly sourceVersion: string;
  }): V1ExtractionInfo | null;
  close(): void;
}
export interface V1XFolderReader {
  lookupFolder(account: string, folderId: string): string | null;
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
            const rec =
              parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? (parsed as { kind?: unknown; tier?: unknown })
                : null;
            if (rec?.kind === 'not_secret') {
              counts.noLevel += 1;
              continue;
            }
            const mapped =
              rec?.kind === 'tier' && typeof rec.tier === 'string'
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

function* streamPeopleKind<K extends keyof MigratedPeopleData, Key = string>(
  db: ReturnType<typeof openV1ReadOnly>,
  kind: K,
  from: string,
  keyCol: string,
  cols: string,
  // biome-ignore lint/suspicious/noExplicitAny: SQLite row projection
  map: (r: any) => MigratedPeopleData[K][number],
): Generator<MigratedPeoplePage, void, void> {
  if (!tableExists(db, from.slice('FROM '.length))) return;
  for (const page of streamRowidPages<unknown, Key>(db, from, cols, '', [], undefined, keyCol)) {
    yield { kind, rows: page.map(map) } as MigratedPeoplePage;
  }
}

/** Streams people tables as bounded keyset pages in fixed kind order (no gather-and-sort). */
export function* streamV1PeoplePages(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
): Generator<MigratedPeoplePage, void, void> {
  const dbPath = join(resolved.primaryRoot, 'people-index.sqlite');
  resolveV1PathInRoots(dbPath, ctx.places.readRoots);
  if (!existsSync(dbPath)) return;
  const db = openV1ReadOnly(dbPath, ctx);
  try {
    yield* streamPeopleKind(
      db,
      'persons',
      'FROM people_persons',
      'person_id',
      'person_id AS personId, display_name AS displayName, is_owner',
      (r) => ({ personId: r.personId, displayName: r.displayName, isOwner: r.is_owner === 1 }),
    );
    yield* streamPeopleKind(
      db,
      'identities',
      'FROM people_identities',
      'identity_key',
      'identity_key AS identityKey, provider, sender_id AS senderId, sender_label AS senderLabel, keys_json, names_json, is_owner, person_id AS personId, link_reason AS linkReason',
      (r) => ({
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
    );
    yield* streamPeopleKind(
      db,
      'contactCards',
      'FROM people_contact_cards',
      'card_id',
      'card_id AS cardId, name, keys_json',
      (r) => ({ cardId: r.cardId, name: r.name, keys: parseJsonStrings(r.keys_json) }),
    );
    yield* streamPeopleKind<'corrections', number>(
      db,
      'corrections',
      'FROM people_corrections',
      'correction_id',
      'correction_id AS correctionId, kind, identity_a AS identityA, identity_b AS identityB, name, created_at',
      (r) => ({
        correctionId: r.correctionId,
        kind: r.kind,
        identityA: r.identityA,
        identityB: r.identityB,
        name: r.name,
        createdAtMs: Date.parse(r.created_at) || 0,
        ruleInput: {
          id: `v1-people-correction-${r.correctionId}`,
          target_kind: 'person',
          target_id: r.identityB
            ? `${r.kind}:${r.identityA}:${r.identityB}`
            : `${r.kind}:${r.identityA}`,
          rule_kind: 'person_correction',
          tier: null,
          source_origin: 'migrator',
          value_json: JSON.stringify({
            kind: r.kind,
            identity_a: r.identityA,
            identity_b: r.identityB,
            name: r.name,
          }),
        },
      }),
    );
  } finally {
    db.close();
  }
}

/** Opens a SQL-fact reader for `file-extraction-jobs.sqlite` (newest winning job per item+copy). */
export function openV1ExtractionReader(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
): V1ExtractionReader {
  const dbPath = join(resolved.primaryRoot, 'file-extraction-jobs.sqlite');
  resolveV1PathInRoots(dbPath, ctx.places.readRoots);
  if (!existsSync(dbPath)) return { lookupItem: () => null, close: () => {} };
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
  const jobSql =
    `SELECT job_id, status, ${col('policy_decision') ? 'policy_decision' : 'NULL'} AS policy_decision, ${errCol} AS err ` +
    `FROM extraction_jobs WHERE provider = ? AND provider_item_id = ?` +
    `${hasAccountScope ? " AND COALESCE(account_scope, '') = ?" : ''}` +
    `${hasSourceVersion ? " AND COALESCE(source_version, '') = ?" : ''} ` +
    `ORDER BY ${hasUpdatedAt ? "COALESCE(updated_at, '') DESC, " : ''}rowid DESC LIMIT 1`;
  const artSql =
    "SELECT text_preview FROM extraction_artifacts WHERE job_id = ? AND text_preview IS NOT NULL AND text_preview != '' ORDER BY rowid DESC LIMIT 1";

  return {
    lookupItem(key) {
      if (!hasAnyJob) return null;
      const params: unknown[] = [key.provider, key.providerItemId];
      if (hasAccountScope) params.push(key.account);
      if (hasSourceVersion) params.push(key.sourceVersion);
      const win = db.get<{
        job_id: string;
        status: string;
        policy_decision: string | null;
        err: string | null;
      }>(jobSql, ...params);
      if (!win) return null;
      const ocrText = hasTextPreview
        ? (db.get<{ text_preview: string }>(artSql, win.job_id)?.text_preview ?? null)
        : null;
      return {
        status: win.status,
        policyDecision: win.policy_decision ?? null,
        error: win.err ?? null,
        ocrText,
      };
    },
    close: () => db.close(),
  };
}

/** Opens a SQL-fact reader for `x-reconcile.sqlite` folder names (highest ordinal per account+folder). */
export function openV1XFolderReader(
  reconcileDbPath: string | null,
  ctx: V1ReadContext,
): V1XFolderReader {
  const empty: V1XFolderReader = { lookupFolder: () => null, close: () => {} };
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
  const sql =
    `SELECT name FROM x_reconcile_completed_folders WHERE folder_id = ?` +
    `${hasAccountId ? " AND COALESCE(account_id, '') = ?" : ''} ` +
    `ORDER BY ${hasOrdinal ? 'COALESCE(ordinal, 0) DESC, ' : ''}rowid DESC LIMIT 1`;
  const stripPfx = (id: string) => (id.startsWith('x-folder:') ? id.slice('x-folder:'.length) : id);

  return {
    lookupFolder(account, folderId) {
      const id = stripPfx(folderId);
      const row = hasAccountId
        ? db.get<{ name: string }>(sql, id, account)
        : db.get<{ name: string }>(sql, id);
      return row?.name ?? null;
    },
    close: () => db.close(),
  };
}
