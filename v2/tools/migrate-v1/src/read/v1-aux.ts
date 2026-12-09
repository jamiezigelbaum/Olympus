// Read-only readers for v1 auxiliary SQLite data: manual choice rules (with outcome counting),
// rule matching, people, copy-keyed streaming extraction lookup, and X reconcile folders.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { UpsertOwnerRuleInput } from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID } from './v1-levels.ts';
import {
  makeMigratedOwnerRule,
  type MigratedOwnerRule,
  type V1EntryOutcomeCount,
} from './v1-settings.ts';
import { joinKey, queryInChunks } from './v1-sidecars.ts';
import type { V1TierSet } from './v1-sources.ts';
import {
  columnExists,
  openV1ReadOnly,
  resolveV1PathInRoots,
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

function parseJsonStrings(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Collects every manual item choice (`tier_overrides`) with Wall 6 outcome counts. */
export function readV1ManualChoiceRules(
  tierSets: readonly V1TierSet[],
  ctx: V1ReadContext,
): { readonly rules: MigratedOwnerRule[]; readonly counts: V1EntryOutcomeCount } {
  const rules: MigratedOwnerRule[] = [];
  const counts: V1EntryOutcomeCount = { read: 0, yielded: 0, noLevel: 0, notUnderstood: 0 };
  const sql =
    'SELECT provider, account_scope, conversation_key, provider_item_id, override_json FROM tier_overrides';
  for (const set of tierSets) {
    for (const ledgerPath of set.ledgerPaths) {
      withV1Db(ledgerPath, ctx, (db) => {
        if (!tableExists(db, 'tier_overrides')) return;
        for (const o of db.all<Record<string, string>>(sql)) {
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
          if (rec.kind !== 'tier' || typeof rec.tier !== 'string') {
            counts.notUnderstood += 1;
            continue;
          }
          const mapped = V1_LEVEL_PLACE_BY_ID.tier_override.mapRaw(rec.tier);
          if (!mapped.known) {
            counts.notUnderstood += 1;
            continue;
          }
          const id = `v1-override:${set.spec.v2Source}:${o.account_scope}:${o.provider_item_id}`;
          const extra = {
            v1_source: set.spec.v1SourceId,
            account_scope: o.account_scope,
            conversation_key: o.conversation_key,
          };
          rules.push(
            makeMigratedOwnerRule({
              id,
              src: o.provider!,
              place: 'tier_override',
              kind: 'item',
              val: o.provider_item_id!,
              tier: mapped.claim,
              extra,
            }),
          );
          counts.yielded += 1;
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

export function readV1People(resolved: V1ResolvedRoots, ctx: V1ReadContext): MigratedPeopleData {
  const dbPath = join(resolved.primaryRoot, 'people-index.sqlite');
  resolveV1PathInRoots(dbPath, ctx.places.readRoots);
  if (!existsSync(dbPath))
    return { persons: [], identities: [], contactCards: [], corrections: [] };
  return withV1Db(dbPath, ctx, (db) => ({
    persons: tableExists(db, 'people_persons')
      ? db
          .all<{ personId: string; displayName: string; is_owner: number }>(
            'SELECT person_id AS personId, display_name AS displayName, is_owner FROM people_persons ORDER BY person_id',
          )
          .map(({ personId, displayName, is_owner }) => ({
            personId,
            displayName,
            isOwner: is_owner === 1,
          }))
      : [],
    identities: tableExists(db, 'people_identities')
      ? db
          .all<{
            identityKey: string;
            provider: string;
            senderId: string | null;
            senderLabel: string | null;
            keys_json: string;
            names_json: string;
            is_owner: number;
            personId: string;
            linkReason: string | null;
          }>(
            'SELECT identity_key AS identityKey, provider, sender_id AS senderId, sender_label AS senderLabel, keys_json, names_json, is_owner, person_id AS personId, link_reason AS linkReason FROM people_identities ORDER BY identity_key',
          )
          .map(({ keys_json, names_json, is_owner, ...rest }) => ({
            ...rest,
            keys: parseJsonStrings(keys_json),
            names: parseJsonStrings(names_json),
            isOwner: is_owner === 1,
          }))
      : [],
    contactCards: tableExists(db, 'people_contact_cards')
      ? db
          .all<{ cardId: string; name: string | null; keys_json: string }>(
            'SELECT card_id AS cardId, name, keys_json FROM people_contact_cards ORDER BY card_id',
          )
          .map(({ cardId, name, keys_json }) => ({
            cardId,
            name,
            keys: parseJsonStrings(keys_json),
          }))
      : [],
    corrections: tableExists(db, 'people_corrections')
      ? db
          .all<{
            correctionId: number;
            kind: 'not_same' | 'merge' | 'split' | 'rename';
            identityA: string;
            identityB: string | null;
            name: string | null;
            created_at: string;
          }>(
            'SELECT correction_id AS correctionId, kind, identity_a AS identityA, identity_b AS identityB, name, created_at FROM people_corrections ORDER BY correction_id',
          )
          .map((r) => {
            const target_id = r.identityB
              ? `${r.kind}:${r.identityA}:${r.identityB}`
              : `${r.kind}:${r.identityA}`;
            const value_json = JSON.stringify({
              kind: r.kind,
              identity_a: r.identityA,
              identity_b: r.identityB,
              name: r.name,
            });
            const ruleInput: UpsertOwnerRuleInput = {
              id: `v1-people-correction-${r.correctionId}`,
              target_kind: 'person',
              target_id,
              rule_kind: 'person_correction',
              tier: null,
              source_origin: 'migrator',
              value_json,
            };
            return {
              correctionId: r.correctionId,
              kind: r.kind,
              identityA: r.identityA,
              identityB: r.identityB,
              name: r.name,
              createdAtMs: Date.parse(r.created_at) || 0,
              ruleInput,
            };
          })
      : [],
  }));
}

/** Opens a streaming per-batch reader for `file-extraction-jobs.sqlite` keyed by account+copy. */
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
  const db: V1ReadOnlyDb = openV1ReadOnly(dbPath, ctx);
  const hasJobs = tableExists(db, 'extraction_jobs');
  const hasTextPreview =
    hasJobs &&
    tableExists(db, 'extraction_artifacts') &&
    columnExists(db, 'extraction_artifacts', 'text_preview');
  const errCol = !hasJobs
    ? 'NULL'
    : columnExists(db, 'extraction_jobs', 'last_error_kind')
      ? 'last_error_kind'
      : columnExists(db, 'extraction_jobs', 'error')
        ? 'error'
        : 'NULL';
  const hasAccountScope = !hasJobs || columnExists(db, 'extraction_jobs', 'account_scope');
  const hasSourceVersion = hasJobs && columnExists(db, 'extraction_jobs', 'source_version');
  const hasPolicyDecision = hasJobs && columnExists(db, 'extraction_jobs', 'policy_decision');
  const orderBy =
    hasJobs && columnExists(db, 'extraction_jobs', 'updated_at') ? ' ORDER BY updated_at ASC' : '';
  const hasAnyJob = hasJobs && Boolean(db.get('SELECT 1 FROM extraction_jobs LIMIT 1'));

  return {
    lookupForItems(providerItemIds) {
      const byKey = new Map<string, V1ExtractionInfo>();
      if (!hasAnyJob || providerItemIds.length === 0)
        return { byKey, hasAccountScope, hasSourceVersion };
      const uniqueIds = [...new Set(providerItemIds)];
      const jobs = queryInChunks(uniqueIds, (ph, slice) =>
        db.all<Record<string, string | null>>(
          `SELECT job_id, provider, ${hasAccountScope ? 'account_scope' : 'NULL'} AS account_scope, ` +
            `provider_item_id, ${hasSourceVersion ? 'source_version' : 'NULL'} AS source_version, ` +
            `status, ${hasPolicyDecision ? 'policy_decision' : 'NULL'} AS policy_decision, ` +
            `${errCol} AS err FROM extraction_jobs WHERE provider_item_id IN (${ph})${orderBy}`,
          ...slice,
        ),
      );
      const art = new Map<string, string>();
      if (hasTextPreview && jobs.length > 0) {
        const jobIds = [...new Set(jobs.map((j) => j.job_id!).filter(Boolean))];
        for (const a of queryInChunks(jobIds, (ph, slice) =>
          db.all<{ job_id: string; text_preview: string | null }>(
            `SELECT job_id, text_preview FROM extraction_artifacts WHERE job_id IN (${ph})`,
            ...slice,
          ),
        )) {
          if (a.text_preview) art.set(a.job_id, a.text_preview);
        }
      }
      for (const j of jobs) {
        const key = joinKey(
          hasAccountScope ? (j.account_scope ?? '') : '',
          j.provider!,
          j.provider_item_id!,
          hasSourceVersion ? (j.source_version ?? '') : '',
        );
        byKey.set(key, {
          status: j.status!,
          policyDecision: j.policy_decision ?? null,
          error: j.err ?? null,
          ocrText: art.get(j.job_id!) ?? null,
        });
      }
      return { byKey, hasAccountScope, hasSourceVersion };
    },
    close() {
      db.close();
    },
  };
}

export function readV1XReconcileFolders(
  reconcileDbPath: string | null,
  ctx: V1ReadContext,
): V1XFolderIndex {
  const byKey = new Map<string, string>();
  if (!reconcileDbPath) return { byKey, hasAccountId: true };
  resolveV1PathInRoots(reconcileDbPath, ctx.places.readRoots);
  if (!existsSync(reconcileDbPath)) return { byKey, hasAccountId: true };
  return withV1Db(reconcileDbPath, ctx, (db) => {
    if (!tableExists(db, 'x_reconcile_completed_folders')) return { byKey, hasAccountId: true };
    const hasAccountId = columnExists(db, 'x_reconcile_completed_folders', 'account_id');
    const sql = `SELECT ${hasAccountId ? 'account_id' : 'NULL'} AS account_id, folder_id, name FROM x_reconcile_completed_folders ORDER BY ordinal ASC`;
    for (const r of db.all<Record<string, string | null>>(sql)) {
      const account = hasAccountId ? (r.account_id ?? '') : '';
      byKey.set(joinKey(account, 'x', r.folder_id!), r.name!);
      byKey.set(joinKey(account, 'x', `x-folder:${r.folder_id!}`), r.name!);
    }
    return { byKey, hasAccountId };
  });
}
