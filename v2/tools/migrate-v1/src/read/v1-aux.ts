// Read-only readers for v1 auxiliary data: owner rules, people, extraction jobs, and X folders.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEVEL_PRIVATE, type OwnerRuleTargetKind, type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { mapV1LedgerTier } from './v1-levels.ts';
import { allowedRootsForV1DataDir, inferHomeFromV1DataDir } from './v1-sources.ts';
import {
  columnExists, readV1TextFile, resolveV1PathInRoots, tableExists, withV1AllowedRoots, withV1Db,
} from './v1-sql.ts';

export type V1RuleMatchKind = 'pathPrefix' | 'folderKey' | 'chat' | 'label' | 'sender' | 'source';

export interface MigratedOwnerRule {
  readonly id: string;
  readonly source: string | null;
  readonly strength: 'prior' | 'force';
  readonly match: { readonly kind: V1RuleMatchKind; readonly value: string };
  readonly ruleInput: UpsertOwnerRuleInput;
}

export interface V1OwnerRulesOptions {
  readonly ownerConfigDir?: string;
  readonly homeDir?: string;
}

export interface V1PersonRecord {
  readonly personId: string;
  readonly displayName: string;
  readonly isOwner: boolean;
}

export interface V1IdentityRecord {
  readonly identityKey: string;
  readonly provider: string;
  readonly senderId: string | null;
  readonly senderLabel: string | null;
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly isOwner: boolean;
  readonly personId: string;
  readonly linkReason: string | null;
}

export interface V1ContactCardRecord {
  readonly cardId: string;
  readonly name: string | null;
  readonly keys: readonly string[];
}

export interface V1PeopleCorrection {
  readonly correctionId: number;
  readonly kind: 'not_same' | 'merge' | 'split' | 'rename';
  readonly identityA: string;
  readonly identityB: string | null;
  readonly name: string | null;
  readonly createdAtMs: number;
  readonly ruleInput: UpsertOwnerRuleInput;
}

export interface MigratedPeopleData {
  readonly persons: readonly V1PersonRecord[];
  readonly identities: readonly V1IdentityRecord[];
  readonly contactCards: readonly V1ContactCardRecord[];
  readonly corrections: readonly V1PeopleCorrection[];
}

export interface V1ExtractionInfo {
  readonly status: string;
  readonly error: string | null;
  readonly ocrText: string | null;
}

const MATCH_TO_TARGET: Readonly<Record<V1RuleMatchKind, OwnerRuleTargetKind>> = {
  pathPrefix: 'folder',
  folderKey: 'folder',
  chat: 'conversation',
  label: 'label',
  sender: 'person',
  source: 'source',
};

function parseJsonStrings(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseRuleMatch(raw: unknown): MigratedOwnerRule['match'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.kind === 'string' &&
    typeof rec.value === 'string' &&
    Object.hasOwn(MATCH_TO_TARGET, rec.kind)
  ) {
    return { kind: rec.kind as V1RuleMatchKind, value: rec.value };
  }
  for (const kind of Object.keys(MATCH_TO_TARGET) as V1RuleMatchKind[]) {
    if (typeof rec[kind] === 'string' && rec[kind].trim()) return { kind, value: rec[kind] };
  }
  return null;
}

export function readV1OwnerRules(
  dataDir: string,
  options: V1OwnerRulesOptions = {},
): MigratedOwnerRule[] {
  return withV1AllowedRoots(allowedRootsForV1DataDir(dataDir), () => {
    const cands: string[] = [];
    if (options.ownerConfigDir) cands.push(join(options.ownerConfigDir, 'tier-rules.json'));
    cands.push(
      join(dataDir, 'olympus-config', 'tier-rules.json'),
      join(dataDir, 'tier-rules.json'),
    );
    const inf = inferHomeFromV1DataDir(dataDir);
    if (inf) {
      const homeCands = [
        join(inf.home, '.olympus', 'tier-rules.json'),
        join(inf.home, '.config', 'olympus', 'tier-rules.json'),
      ];
      cands.push(...(inf.standaloneLinux ? homeCands.reverse() : homeCands));
    }
    if (options.homeDir) {
      cands.push(
        join(options.homeDir, '.olympus', 'tier-rules.json'),
        join(options.homeDir, '.config', 'olympus', 'tier-rules.json'),
      );
    }
    const filePath = cands.find((candidate) => {
      resolveV1PathInRoots(candidate);
      return existsSync(candidate);
    });
    if (!filePath) return [];
    const parsed = JSON.parse(readV1TextFile(filePath)) as { rules?: unknown[] };
    if (!Array.isArray(parsed.rules)) return [];
    const out: MigratedOwnerRule[] = [];
    for (const entry of parsed.rules) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Record<string, unknown>;
      const match = parseRuleMatch(r.match);
      if (typeof r.id !== 'string' || typeof r.tier !== 'string' || !match) continue;
      const tier = mapV1LedgerTier(r.tier);
      const strength = r.strength === 'force' ? 'force' : 'prior';
      const source = typeof r.source === 'string' ? r.source : null;
      out.push({
        id: r.id,
        source,
        strength,
        match,
        ruleInput: {
          id: r.id,
          target_kind: MATCH_TO_TARGET[match.kind],
          target_id: match.value,
          rule_kind: 'tier',
          tier,
          value_json: JSON.stringify({
            strength,
            v1_match_kind: match.kind,
            ...(source ? { v1_source: source } : {}),
          }),
          source_origin: 'migrator',
        },
      });
    }
    return out;
  });
}

export function matchesForceLowestOwnerRule(
  rules: readonly MigratedOwnerRule[],
  item: {
    readonly provider: string;
    readonly locatorUri: string | null;
    readonly senderLabel: string | null;
    readonly senderId: string | null;
    readonly folderKeys: readonly string[];
    readonly labels: readonly string[];
  },
): boolean {
  for (const r of rules) {
    if (
      r.strength !== 'force' ||
      r.ruleInput.tier !== LEVEL_PRIVATE ||
      (r.source && r.source.toLowerCase() !== item.provider.toLowerCase())
    ) {
      continue;
    }
    const val = r.match.value.trim().toLowerCase();
    if (r.match.kind === 'source' && val === item.provider.toLowerCase()) return true;
    if (r.match.kind === 'pathPrefix' && item.locatorUri) {
      const pfx = val.replace(/\/+$/, '');
      const loc = item.locatorUri.trim().toLowerCase();
      if (loc === pfx || loc.startsWith(`${pfx}/`)) return true;
    }
    if (
      (r.match.kind === 'folderKey' || r.match.kind === 'chat') &&
      item.folderKeys.some((k) => k.toLowerCase() === val)
    ) {
      return true;
    }
    if (r.match.kind === 'label' && item.labels.some((l) => l.toLowerCase() === val)) return true;
    if (r.match.kind === 'sender') {
      const addr = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
        .exec(item.senderLabel ?? item.senderId ?? '')?.[0]
        .toLowerCase();
      if (!addr) continue;
      if (val.startsWith('@')) {
        const dom = addr.split('@')[1] ?? '';
        if (dom === val.slice(1) || dom.endsWith(`.${val.slice(1)}`)) return true;
      } else if (addr === val) {
        return true;
      }
    }
  }
  return false;
}

export function readV1People(dataDir: string): MigratedPeopleData {
  return withV1AllowedRoots(allowedRootsForV1DataDir(dataDir), () => {
    const dbPath = join(dataDir, 'people-index.sqlite');
    resolveV1PathInRoots(dbPath);
    if (!existsSync(dbPath)) {
      return { persons: [], identities: [], contactCards: [], corrections: [] };
    }
    return withV1Db(dbPath, (db) => {
      const persons = tableExists(db, 'people_persons')
        ? db
            .all<{ person_id: string; display_name: string; is_owner: number }>(
              'SELECT person_id, display_name, is_owner FROM people_persons ORDER BY person_id',
            )
            .map((r) => ({
              personId: r.person_id,
              displayName: r.display_name,
              isOwner: r.is_owner === 1,
            }))
        : [];
      const identities = tableExists(db, 'people_identities')
        ? db
            .all<{
              identity_key: string;
              provider: string;
              sender_id: string | null;
              sender_label: string | null;
              keys_json: string;
              names_json: string;
              is_owner: number;
              person_id: string;
              link_reason: string | null;
            }>(
              'SELECT identity_key, provider, sender_id, sender_label, keys_json, names_json, ' +
                'is_owner, person_id, link_reason FROM people_identities ORDER BY identity_key',
            )
            .map((r) => ({
              identityKey: r.identity_key,
              provider: r.provider,
              senderId: r.sender_id,
              senderLabel: r.sender_label,
              keys: parseJsonStrings(r.keys_json),
              names: parseJsonStrings(r.names_json),
              isOwner: r.is_owner === 1,
              personId: r.person_id,
              linkReason: r.link_reason,
            }))
        : [];
      const contactCards = tableExists(db, 'people_contact_cards')
        ? db
            .all<{ card_id: string; name: string | null; keys_json: string }>(
              'SELECT card_id, name, keys_json FROM people_contact_cards ORDER BY card_id',
            )
            .map((r) => ({
              cardId: r.card_id,
              name: r.name,
              keys: parseJsonStrings(r.keys_json),
            }))
        : [];
      const corrections = tableExists(db, 'people_corrections')
        ? db
            .all<{
              correction_id: number;
              kind: V1PeopleCorrection['kind'];
              identity_a: string;
              identity_b: string | null;
              name: string | null;
              created_at: string;
            }>(
              'SELECT correction_id, kind, identity_a, identity_b, name, created_at ' +
                'FROM people_corrections ORDER BY correction_id',
            )
            .map((r) => ({
              correctionId: r.correction_id,
              kind: r.kind,
              identityA: r.identity_a,
              identityB: r.identity_b,
              name: r.name,
              createdAtMs: Date.parse(r.created_at) || 0,
              ruleInput: {
                id: `v1-people-correction-${r.correction_id}`,
                target_kind: 'person' as const,
                target_id: r.identity_b
                  ? `${r.kind}:${r.identity_a}:${r.identity_b}`
                  : `${r.kind}:${r.identity_a}`,
                rule_kind: 'person_correction' as const,
                tier: null,
                value_json: JSON.stringify({
                  kind: r.kind,
                  identity_a: r.identity_a,
                  identity_b: r.identity_b,
                  name: r.name,
                }),
                source_origin: 'migrator' as const,
              },
            }))
        : [];
      return { persons, identities, contactCards, corrections };
    });
  });
}

export function readV1ExtractionJobs(dataDir: string): Map<string, V1ExtractionInfo> {
  return withV1AllowedRoots(allowedRootsForV1DataDir(dataDir), () => {
    const out = new Map<string, V1ExtractionInfo>();
    const dbPath = join(dataDir, 'file-extraction-jobs.sqlite');
    resolveV1PathInRoots(dbPath);
    if (!existsSync(dbPath)) return out;
    return withV1Db(dbPath, (db) => {
      if (!tableExists(db, 'extraction_jobs')) return out;
      const art = new Map<string, string>();
      if (
        tableExists(db, 'extraction_artifacts') &&
        columnExists(db, 'extraction_artifacts', 'text_preview')
      ) {
        const rows = db.all<{ job_id: string; text_preview: string | null }>(
          'SELECT job_id, text_preview FROM extraction_artifacts',
        );
        for (const a of rows) {
          if (a.text_preview) art.set(a.job_id, a.text_preview);
        }
      }
      const errCol = columnExists(db, 'extraction_jobs', 'last_error_kind')
        ? 'last_error_kind'
        : columnExists(db, 'extraction_jobs', 'error')
          ? 'error'
          : 'NULL';
      const scopeCol = columnExists(db, 'extraction_jobs', 'account_scope')
        ? 'account_scope'
        : 'NULL';
      const orderBy = columnExists(db, 'extraction_jobs', 'updated_at')
        ? ' ORDER BY updated_at ASC'
        : '';
      const sql =
        `SELECT job_id, provider, ${scopeCol} AS account_scope, provider_item_id, ` +
        `status, ${errCol} AS err FROM extraction_jobs${orderBy}`;
      for (const j of db.all<{
        job_id: string;
        provider: string;
        account_scope: string | null;
        provider_item_id: string;
        status: string;
        err: string | null;
      }>(sql)) {
        const info: V1ExtractionInfo = {
          status: j.status,
          error: j.err,
          ocrText: art.get(j.job_id) ?? null,
        };
        if (j.account_scope) {
          out.set(`${j.provider}\0${j.account_scope}\0${j.provider_item_id}`, info);
        }
        out.set(`${j.provider}\0${j.provider_item_id}`, info);
      }
      return out;
    });
  });
}

export function readV1XReconcileFolders(reconcileDbPath: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!reconcileDbPath) return out;
  resolveV1PathInRoots(reconcileDbPath);
  if (!existsSync(reconcileDbPath)) return out;
  return withV1Db(reconcileDbPath, (db) => {
    if (!tableExists(db, 'x_reconcile_completed_folders')) return out;
    const rows = db.all<{ folder_id: string; name: string }>(
      'SELECT folder_id, name FROM x_reconcile_completed_folders ORDER BY ordinal ASC',
    );
    for (const r of rows) {
      out.set(r.folder_id, r.name);
      out.set(`x-folder:${r.folder_id}`, r.name);
    }
    return out;
  });
}
