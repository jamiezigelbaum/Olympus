// Read-only readers for v1 auxiliary data: owner rules (all directions + privacy profile +
// source floors + manual item choices), people, extraction jobs, and X folders.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEVEL_SECURE,
  type Level,
  type OwnerRuleTargetKind,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID, type V1LevelPlaceId } from './v1-levels.ts';
import { joinKey } from './v1-sidecars.ts';
import { findV1SourceSpec, type V1TierSet } from './v1-sources.ts';
import {
  columnExists,
  readV1TextFile,
  resolveV1PathInRoots,
  resolveV1Roots,
  tableExists,
  withV1AllowedRoots,
  withV1Db,
  type V1ResolvedRoots,
} from './v1-sql.ts';

export type V1RuleMatchKind =
  | 'pathPrefix'
  | 'folderKey'
  | 'chat'
  | 'label'
  | 'sender'
  | 'source'
  | 'item';
export type V1RulePlace = Extract<
  V1LevelPlaceId,
  'owner_tier_rule' | 'privacy_profile_rule' | 'source_scope_rule' | 'tier_override'
>;
export interface MigratedOwnerRule {
  readonly id: string;
  readonly source: string | null;
  readonly strength: 'prior' | 'force';
  readonly place: V1RulePlace;
  readonly match: { readonly kind: V1RuleMatchKind; readonly value: string };
  readonly ruleInput: UpsertOwnerRuleInput;
}
export interface V1OwnerRulesOptions {
  readonly ownerConfigDir?: string;
  readonly homeDir?: string;
}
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
  readonly error: string | null;
  readonly ocrText: string | null;
}
export interface V1ExtractionIndex {
  readonly byKey: ReadonlyMap<string, V1ExtractionInfo>;
  readonly hasAccountScope: boolean;
}
export interface V1XFolderIndex {
  readonly byKey: ReadonlyMap<string, string>;
  readonly hasAccountId: boolean;
}

const MATCH_TO_TARGET: Readonly<Record<V1RuleMatchKind, OwnerRuleTargetKind>> = {
  pathPrefix: 'folder',
  folderKey: 'folder',
  chat: 'conversation',
  label: 'label',
  sender: 'person',
  source: 'source',
  item: 'item',
};

function parseJsonStrings(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseRuleMatch(raw: unknown): MigratedOwnerRule['match'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.kind === 'string' &&
    typeof r.value === 'string' &&
    Object.hasOwn(MATCH_TO_TARGET, r.kind)
  ) {
    return { kind: r.kind as V1RuleMatchKind, value: r.value };
  }
  for (const kind of Object.keys(MATCH_TO_TARGET) as V1RuleMatchKind[]) {
    if (typeof r[kind] === 'string' && r[kind].trim()) return { kind, value: r[kind] };
  }
  return null;
}

interface RuleSpec {
  id: string;
  src: string | null;
  str?: 'prior' | 'force';
  place: V1RulePlace;
  kind: V1RuleMatchKind;
  val: string;
  tier: Level;
  extra?: Record<string, unknown>;
}

function mkRule(s: RuleSpec): MigratedOwnerRule {
  const strength = s.str ?? 'force';
  const match = { kind: s.kind, value: s.val };
  const meta = {
    strength,
    v1_match_kind: s.kind,
    ...(s.src ? { v1_source: s.src } : {}),
    ...(s.place === 'owner_tier_rule' ? {} : { place: s.place }),
    ...s.extra,
  };
  return {
    id: s.id,
    source: s.src,
    strength,
    place: s.place,
    match,
    ruleInput: {
      id: s.id,
      target_kind: MATCH_TO_TARGET[s.kind],
      target_id: s.val,
      rule_kind: 'tier',
      tier: s.tier,
      source_origin: 'migrator',
      value_json: JSON.stringify(meta),
    },
  };
}

function readCfg(
  resolved: V1ResolvedRoots,
  file: string,
  opts: V1OwnerRulesOptions,
): Record<string, unknown> | null {
  const cands = [
    ...(opts.ownerConfigDir ? [join(opts.ownerConfigDir, file)] : []),
    join(resolved.primaryRoot, 'olympus-config', file),
    join(resolved.primaryRoot, file),
    ...resolved.configRoots.map((d) => join(d, file)),
    ...(opts.homeDir
      ? [join(opts.homeDir, '.olympus', file), join(opts.homeDir, '.config', 'olympus', file)]
      : []),
  ];
  for (const c of cands) {
    resolveV1PathInRoots(c);
    if (existsSync(c)) return JSON.parse(readV1TextFile(c)) as Record<string, unknown>;
  }
  return null;
}

const asList = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : [];

export function readV1OwnerRules(
  dataDirOrRoots: string | V1ResolvedRoots,
  options: V1OwnerRulesOptions = {},
): MigratedOwnerRule[] {
  const resolved =
    typeof dataDirOrRoots === 'string' ? resolveV1Roots(dataDirOrRoots) : dataDirOrRoots;
  return withV1AllowedRoots(resolved.roots, () => {
    const out: MigratedOwnerRule[] = [];
    const seen = new Set<string>();
    const add = (s: RuleSpec) => {
      const k = JSON.stringify([
        (s.src ?? '').toLowerCase(),
        s.kind,
        s.val.trim().toLowerCase(),
        s.tier,
      ]);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(mkRule(s));
      }
    };

    for (const r of asList(readCfg(resolved, 'tier-rules.json', options)?.rules)) {
      const m = parseRuleMatch(r.match);
      if (typeof r.id !== 'string' || typeof r.tier !== 'string' || !m) continue;
      const tier = V1_LEVEL_PLACE_BY_ID.owner_tier_rule.mapRaw(r.tier).claim;
      add({
        id: r.id,
        src: typeof r.source === 'string' ? r.source : null,
        str: r.strength === 'force' ? 'force' : 'prior',
        place: 'owner_tier_rule',
        kind: m.kind,
        val: m.value,
        tier,
      });
    }

    asList(readCfg(resolved, 'privacy.json', options)?.rules).forEach((r, i) => {
      if (typeof r.kind !== 'string') return;
      const val =
        (typeof r.key === 'string' && r.key.trim()) ||
        (typeof r.value === 'string' && r.value.trim()) ||
        '';
      if (!val) return;
      const src =
        typeof r.source_id === 'string'
          ? (findV1SourceSpec(r.source_id)?.v1Provider ?? r.source_id)
          : null;
      const kind: V1RuleMatchKind | null =
        r.kind === 'folder'
          ? src === 'dropbox'
            ? 'pathPrefix'
            : 'folderKey'
          : r.kind === 'chat' || r.kind === 'label' || r.kind === 'sender'
            ? r.kind
            : null;
      if (kind)
        add({
          id: `privacy-${src ?? 'any'}-${kind}-${i}`,
          src,
          place: 'privacy_profile_rule',
          kind,
          val,
          tier: LEVEL_SECURE,
        });
    });

    const mailDoc = readCfg(resolved, 'mail-source-scopes.json', options) as {
      approvals?: Record<string, { mail_scope?: { always_private_senders?: unknown[] } }>;
      mail_scope?: { always_private_senders?: unknown[] };
    } | null;
    let mailIdx = 0;
    const scopes = [
      ...(mailDoc?.mail_scope ? [mailDoc.mail_scope] : []),
      ...Object.values(mailDoc?.approvals ?? {}).flatMap((a) =>
        a?.mail_scope ? [a.mail_scope] : [],
      ),
    ];
    for (const s of scopes) {
      for (const sender of s.always_private_senders ?? []) {
        if (typeof sender === 'string' && sender.trim()) {
          add({
            id: `v1-mail-scope-sender-${mailIdx++}`,
            src: 'gmail',
            place: 'source_scope_rule',
            kind: 'sender',
            val: sender.trim(),
            tier: LEVEL_SECURE,
          });
        }
      }
    }

    asList(readCfg(resolved, 'chat-floors.json', options)?.floors).forEach((f, i) => {
      if (typeof f.chat !== 'string' || !f.chat.trim() || typeof f.tier !== 'string') return;
      const src = typeof f.source === 'string' ? f.source : null;
      const tier = V1_LEVEL_PLACE_BY_ID.source_scope_rule.mapRaw(f.tier).claim;
      add({
        id: `v1-chat-floor-${src ?? 'any'}-${i}`,
        src,
        place: 'source_scope_rule',
        kind: 'chat',
        val: f.chat.trim(),
        tier,
      });
    });
    return out;
  });
}

/** Collects every manual item choice (`tier_overrides`) as frozen 2.0 owner-rule inputs. */
export function readV1ManualChoiceRules(tierSets: readonly V1TierSet[]): MigratedOwnerRule[] {
  const out: MigratedOwnerRule[] = [];
  const seen = new Set<string>();
  const sql =
    'SELECT provider, account_scope, conversation_key, provider_item_id, override_json FROM tier_overrides';
  for (const set of tierSets) {
    for (const ledgerPath of set.ledgerPaths) {
      withV1Db(ledgerPath, (db) => {
        if (!tableExists(db, 'tier_overrides')) return;
        for (const o of db.all<Record<string, string>>(sql)) {
          let parsed: { kind?: string; tier?: string };
          try {
            parsed = JSON.parse(o.override_json!) as { kind?: string; tier?: string };
          } catch {
            continue;
          }
          if (parsed.kind !== 'tier' || typeof parsed.tier !== 'string') continue;
          const tier = V1_LEVEL_PLACE_BY_ID.tier_override.mapRaw(parsed.tier).claim;
          const id = `v1-override:${set.spec.v2Source}:${o.account_scope}:${o.provider_item_id}`;
          if (seen.has(`${id}:${tier}`)) continue;
          seen.add(`${id}:${tier}`);
          const extra = {
            v1_source: set.spec.v1SourceId,
            account_scope: o.account_scope,
            conversation_key: o.conversation_key,
          };
          out.push(
            mkRule({
              id,
              src: o.provider!,
              place: 'tier_override',
              kind: 'item',
              val: o.provider_item_id!,
              tier,
              extra,
            }),
          );
        }
      });
    }
  }
  return out;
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

export function readV1People(dataDirOrRoots: string | V1ResolvedRoots): MigratedPeopleData {
  const resolved =
    typeof dataDirOrRoots === 'string' ? resolveV1Roots(dataDirOrRoots) : dataDirOrRoots;
  return withV1AllowedRoots(resolved.roots, () => {
    const dbPath = join(resolved.primaryRoot, 'people-index.sqlite');
    resolveV1PathInRoots(dbPath);
    if (!existsSync(dbPath))
      return { persons: [], identities: [], contactCards: [], corrections: [] };
    return withV1Db(dbPath, (db) => ({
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
  });
}

export function readV1ExtractionJobs(dataDirOrRoots: string | V1ResolvedRoots): V1ExtractionIndex {
  const resolved =
    typeof dataDirOrRoots === 'string' ? resolveV1Roots(dataDirOrRoots) : dataDirOrRoots;
  return withV1AllowedRoots(resolved.roots, () => {
    const byKey = new Map<string, V1ExtractionInfo>();
    const dbPath = join(resolved.primaryRoot, 'file-extraction-jobs.sqlite');
    resolveV1PathInRoots(dbPath);
    if (!existsSync(dbPath)) return { byKey, hasAccountScope: true };
    return withV1Db(dbPath, (db) => {
      if (!tableExists(db, 'extraction_jobs')) return { byKey, hasAccountScope: true };
      const art = new Map<string, string>();
      if (
        tableExists(db, 'extraction_artifacts') &&
        columnExists(db, 'extraction_artifacts', 'text_preview')
      ) {
        for (const a of db.all<{ job_id: string; text_preview: string | null }>(
          'SELECT job_id, text_preview FROM extraction_artifacts',
        )) {
          if (a.text_preview) art.set(a.job_id, a.text_preview);
        }
      }
      const errCol = columnExists(db, 'extraction_jobs', 'last_error_kind')
        ? 'last_error_kind'
        : columnExists(db, 'extraction_jobs', 'error')
          ? 'error'
          : 'NULL';
      const hasAccountScope = columnExists(db, 'extraction_jobs', 'account_scope');
      const orderBy = columnExists(db, 'extraction_jobs', 'updated_at')
        ? ' ORDER BY updated_at ASC'
        : '';
      const sql = `SELECT job_id, provider, ${hasAccountScope ? 'account_scope' : 'NULL'} AS account_scope, provider_item_id, status, ${errCol} AS err FROM extraction_jobs${orderBy}`;
      for (const j of db.all<Record<string, string | null>>(sql)) {
        const key = joinKey(
          hasAccountScope ? (j.account_scope ?? '') : '',
          j.provider!,
          j.provider_item_id!,
        );
        byKey.set(key, {
          status: j.status!,
          error: j.err ?? null,
          ocrText: art.get(j.job_id!) ?? null,
        });
      }
      return { byKey, hasAccountScope };
    });
  });
}

export function readV1XReconcileFolders(reconcileDbPath: string | null): V1XFolderIndex {
  const byKey = new Map<string, string>();
  if (!reconcileDbPath) return { byKey, hasAccountId: true };
  resolveV1PathInRoots(reconcileDbPath);
  if (!existsSync(reconcileDbPath)) return { byKey, hasAccountId: true };
  return withV1Db(reconcileDbPath, (db) => {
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
