import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { UpsertOwnerRuleInput } from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID } from './v1-levels.ts';
import { canonicalV1ExternalId, parseJsonStrings } from './v1-records.ts';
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
export type MigratedPeoplePage = {
  [K in keyof MigratedPeopleData]: { readonly kind: K; readonly rows: MigratedPeopleData[K] };
}[keyof MigratedPeopleData];

export interface V1ExtractionInfo {
  readonly status: string;
  readonly policyDecision: string | null;
  readonly error: string | null;
  readonly ocr: boolean;
  readonly partial: boolean;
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
            const canonicalVal = canonicalV1ExternalId(
              o.provider!,
              o.conversation_key ?? '',
              o.provider_item_id!,
            );
            rules.push(
              makeMigratedOwnerRule({
                id: `v1-override:${set.spec.v2Source}:${o.account_scope}:${canonicalVal}`,
                src: o.provider!,
                place: 'tier_override',
                kind: 'item',
                val: canonicalVal,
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

function* streamPeopleKind<K extends keyof MigratedPeopleData, Key = string>(
  db: V1ReadOnlyDb,
  kind: K,
  from: string,
  keyCol: string,
  cols: string,
  // biome-ignore lint/suspicious/noExplicitAny: SQLite row projection
  map: (r: any) => MigratedPeopleData[K][number],
): Generator<MigratedPeoplePage, void, void> {
  if (!tableExists(db, from.slice('FROM '.length))) return;
  for (const page of streamRowidPages<unknown, Key>(db, from, cols, '', [], undefined, keyCol))
    yield { kind, rows: page.map(map) } as MigratedPeoplePage;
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

const ART_FACT_SQL =
  'SELECT COUNT(*) AS cnt, ' +
  "COALESCE(MAX(CASE WHEN artifact_kind = 'ocr_text' OR LOWER(COALESCE(extractor_kind, '')) LIKE '%ocr%' THEN 1 ELSE 0 END), 0) AS has_ocr, " +
  'COALESCE(MAX(CASE WHEN ' +
  "(json_valid(warnings_json) = 1 AND json_type(warnings_json) = 'array' AND INSTR(json(warnings_json), '\"bounded_text_truncated\"') > 0) " +
  "OR (json_valid(structural_ref_json) = 1 AND json_type(structural_ref_json) = 'object' " +
  "AND json_type(structural_ref_json, '$.sourceChars') IN ('integer', 'real') " +
  "AND json_extract(structural_ref_json, '$.sourceChars') > chars) " +
  'THEN 1 ELSE 0 END), 0) AS is_cut ' +
  'FROM extraction_artifacts WHERE job_id = ?';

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
  const hasArts = hasJobs && tableExists(db, 'extraction_artifacts');
  const hasAccountScope = !hasJobs || col('account_scope');
  const hasSourceVersion = col('source_version');
  const hasUpdatedAt = col('updated_at');
  const errCol = col('last_error_kind') ? 'last_error_kind' : 'NULL';
  const extKindCol = col('extractor_kind') ? 'extractor_kind' : 'NULL';
  const hasAnyJob = hasJobs && Boolean(db.get('SELECT 1 FROM extraction_jobs LIMIT 1'));
  const jobSqlPrefix =
    `SELECT job_id, status, ${col('policy_decision') ? 'policy_decision' : 'NULL'} AS policy_decision, ` +
    `${errCol} AS err, ${extKindCol} AS extractor_kind FROM extraction_jobs WHERE `;
  const jobSqlSuffix =
    `${hasSourceVersion ? " AND COALESCE(source_version, '') = ?" : ''} ` +
    `ORDER BY ${hasUpdatedAt ? "COALESCE(updated_at, '') DESC, " : ''}rowid DESC LIMIT 1`;
  // Bare `account_scope = ?` keeps SQLite on idx_extraction_jobs_identity(provider, account_scope, provider_item_id).
  const jobSqlWithAccount = `${jobSqlPrefix}provider = ? AND account_scope = ? AND provider_item_id = ?${jobSqlSuffix}`;
  const jobSqlEmptyAccount = `${jobSqlPrefix}provider = ? AND (account_scope = '' OR account_scope IS NULL) AND provider_item_id = ?${jobSqlSuffix}`;
  const jobSqlNoAccount = `${jobSqlPrefix}provider = ? AND provider_item_id = ?${jobSqlSuffix}`;

  const provHasJob = new Map<string, boolean>();
  const hasProv = (prov: string) => {
    let ok = provHasJob.get(prov);
    if (ok === undefined) {
      ok = Boolean(db.get('SELECT 1 FROM extraction_jobs WHERE provider = ? LIMIT 1', prov));
      provHasJob.set(prov, ok);
    }
    return ok;
  };
  return {
    lookupItem(key) {
      if (!hasAnyJob || !hasProv(key.provider)) return null;
      let sql: string;
      const params: unknown[] = [];
      if (!hasAccountScope) {
        sql = jobSqlNoAccount;
        params.push(key.provider, key.providerItemId);
      } else if (key.account !== '') {
        sql = jobSqlWithAccount;
        params.push(key.provider, key.account, key.providerItemId);
      } else {
        sql = jobSqlEmptyAccount;
        params.push(key.provider, key.providerItemId);
      }
      if (hasSourceVersion) params.push(key.sourceVersion);
      const win = db.get<{
        job_id: string;
        status: string;
        policy_decision: string | null;
        err: string | null;
        extractor_kind: string | null;
      }>(sql, ...params);
      if (!win) return null;
      const art = hasArts
        ? db.get<{ cnt: number; has_ocr: number; is_cut: number }>(ART_FACT_SQL, win.job_id)
        : null;
      const ocr =
        art?.has_ocr === 1 ||
        (Boolean(art && art.cnt > 0) && /ocr/i.test(win.extractor_kind ?? ''));
      return {
        status: win.status,
        policyDecision: win.policy_decision ?? null,
        error: win.err ?? null,
        ocr,
        partial: art?.is_cut === 1,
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
