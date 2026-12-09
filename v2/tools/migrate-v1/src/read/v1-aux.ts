// Read-only readers for v1 auxiliary data: owner rules (all directions, zero de-duplication),
// file-source scopes (names_only folders), people, streaming extraction lookup, and X folders.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEVEL_SECURE,
  type Level,
  type OwnerRuleTargetKind,
  type SyncMode,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID, type V1LevelPlaceId } from './v1-levels.ts';
import { joinKey, queryInChunks } from './v1-sidecars.ts';
import { findV1SourceSpec, type V1TierSet } from './v1-sources.ts';
import {
  columnExists,
  openV1ReadOnly,
  readV1TextFile,
  resolveV1PathInRoots,
  tableExists,
  withV1Db,
  type V1ReadContext,
  type V1ReadOnlyDb,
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
  readonly policyDecision: string | null;
  readonly error: string | null;
  readonly ocrText: string | null;
}
export interface V1ExtractionIndex {
  readonly byKey: ReadonlyMap<string, V1ExtractionInfo>;
  readonly hasAccountScope: boolean;
}
export interface V1ExtractionReader {
  lookupForItems(providerItemIds: readonly string[]): V1ExtractionIndex;
  close(): void;
}
export interface V1XFolderIndex {
  readonly byKey: ReadonlyMap<string, string>;
  readonly hasAccountId: boolean;
}
export interface V1FileSourceScopes {
  folderSyncMode(v1SourceId: string, v1Provider: string, folderKey: string): SyncMode | null;
  matchPathScope(
    v1SourceId: string,
    v1Provider: string,
    locatorUri: string | null,
  ): { readonly key: string; readonly syncMode: SyncMode } | null;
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
  ctx: V1ReadContext,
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
    resolveV1PathInRoots(c, ctx.roots);
    if (existsSync(c)) return JSON.parse(readV1TextFile(c, ctx)) as Record<string, unknown>;
  }
  return null;
}

const asList = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : [];

/** Reads every owner rule without dropping, merging, or de-duplicating equivalent rules. */
export function readV1OwnerRules(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: V1OwnerRulesOptions = {},
): MigratedOwnerRule[] {
  const out: MigratedOwnerRule[] = [];
  const add = (s: RuleSpec) => {
    out.push(mkRule(s));
  };

  for (const r of asList(readCfg(resolved, ctx, 'tier-rules.json', options)?.rules)) {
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

  asList(readCfg(resolved, ctx, 'privacy.json', options)?.rules).forEach((r, i) => {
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

  const mailDoc = readCfg(resolved, ctx, 'mail-source-scopes.json', options) as {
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

  asList(readCfg(resolved, ctx, 'chat-floors.json', options)?.floors).forEach((f, i) => {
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
}

/** Collects every manual item choice (`tier_overrides`) as frozen 2.0 owner-rule inputs without de-duplication. */
export function readV1ManualChoiceRules(
  tierSets: readonly V1TierSet[],
  ctx: V1ReadContext,
): MigratedOwnerRule[] {
  const out: MigratedOwnerRule[] = [];
  const sql =
    'SELECT provider, account_scope, conversation_key, provider_item_id, override_json FROM tier_overrides';
  for (const set of tierSets) {
    for (const ledgerPath of set.ledgerPaths) {
      withV1Db(ledgerPath, ctx, (db) => {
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

function mapV1DispositionToSyncMode(state: unknown): SyncMode | null {
  if (state === 'metadata_only' || state === 'on_demand' || state === 'names_only')
    return 'names_only';
  if (state === 'ingest' || state === 'full') return 'full';
  if (state === 'exclude' || state === 'skip') return 'skip';
  return null;
}

const normalizeScopeKey = (k: string): string => k.trim().replace(/\/+$/, '').toLowerCase();

/** Reads v1 `file-source-scopes.json` folder dispositions (metadata_only / on_demand -> names_only). */
export function readV1FileSourceScopes(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: V1OwnerRulesOptions = {},
): V1FileSourceScopes {
  const doc = readCfg(resolved, ctx, 'file-source-scopes.json', options);
  const entries: Array<{
    readonly sourceId: string | null;
    readonly provider: string | null;
    readonly rawKey: string;
    readonly normKey: string;
    readonly syncMode: SyncMode;
  }> = [];

  const pushSelection = (sourceId: string | null, sel: Record<string, unknown>) => {
    if (typeof sel.key !== 'string' || !sel.key.trim()) return;
    const syncMode = mapV1DispositionToSyncMode(sel.state);
    if (!syncMode) return;
    const spec = sourceId ? findV1SourceSpec(sourceId) : undefined;
    entries.push({
      sourceId: sourceId?.toLowerCase() ?? null,
      provider: spec?.v1Provider.toLowerCase() ?? sourceId?.toLowerCase() ?? null,
      rawKey: sel.key.trim(),
      normKey: normalizeScopeKey(sel.key),
      syncMode,
    });
  };

  for (const app of asList(doc?.approvals)) {
    if (app.status !== undefined && app.status !== 'approved') continue;
    const sid = typeof app.source_id === 'string' ? app.source_id : null;
    for (const sel of asList(app.selections)) pushSelection(sid, sel);
  }
  for (const sel of asList(doc?.selections)) {
    const sid = typeof sel.source_id === 'string' ? sel.source_id : null;
    pushSelection(sid, sel);
  }

  const findBest = (
    v1SourceId: string,
    v1Provider: string,
    target: string,
  ): { readonly key: string; readonly syncMode: SyncMode } | null => {
    const norm = normalizeScopeKey(target);
    let best: { len: number; key: string; syncMode: SyncMode } | null = null;
    for (const e of entries) {
      if (
        e.sourceId !== null &&
        e.sourceId !== v1SourceId.toLowerCase() &&
        e.provider !== v1Provider.toLowerCase()
      ) {
        continue;
      }
      if (norm === e.normKey || norm.startsWith(`${e.normKey}/`)) {
        if (!best || e.normKey.length > best.len)
          best = { len: e.normKey.length, key: e.rawKey, syncMode: e.syncMode };
      }
    }
    return best ? { key: best.key, syncMode: best.syncMode } : null;
  };

  return {
    folderSyncMode: (v1SourceId, v1Provider, folderKey) =>
      findBest(v1SourceId, v1Provider, folderKey)?.syncMode ?? null,
    matchPathScope: (v1SourceId, v1Provider, locatorUri) =>
      locatorUri ? findBest(v1SourceId, v1Provider, locatorUri) : null,
  };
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
  resolveV1PathInRoots(dbPath, ctx.roots);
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

/** Opens a streaming per-batch reader for `file-extraction-jobs.sqlite` (never holds all rows in memory). */
export function openV1ExtractionReader(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
): V1ExtractionReader {
  const dbPath = join(resolved.primaryRoot, 'file-extraction-jobs.sqlite');
  resolveV1PathInRoots(dbPath, ctx.roots);
  if (!existsSync(dbPath)) {
    return {
      lookupForItems: () => ({ byKey: new Map(), hasAccountScope: true }),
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
  const hasPolicyDecision = hasJobs && columnExists(db, 'extraction_jobs', 'policy_decision');
  const orderBy =
    hasJobs && columnExists(db, 'extraction_jobs', 'updated_at') ? ' ORDER BY updated_at ASC' : '';
  const hasAnyJob = hasJobs && Boolean(db.get('SELECT 1 FROM extraction_jobs LIMIT 1'));

  return {
    lookupForItems(providerItemIds) {
      const byKey = new Map<string, V1ExtractionInfo>();
      if (!hasAnyJob || providerItemIds.length === 0) return { byKey, hasAccountScope };
      const uniqueIds = [...new Set(providerItemIds)];
      const jobs = queryInChunks(uniqueIds, (ph, slice) =>
        db.all<Record<string, string | null>>(
          `SELECT job_id, provider, ${hasAccountScope ? 'account_scope' : 'NULL'} AS account_scope, ` +
            `provider_item_id, status, ${hasPolicyDecision ? 'policy_decision' : 'NULL'} AS policy_decision, ` +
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
        );
        byKey.set(key, {
          status: j.status!,
          policyDecision: j.policy_decision ?? null,
          error: j.err ?? null,
          ocrText: art.get(j.job_id!) ?? null,
        });
      }
      return { byKey, hasAccountScope };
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
  resolveV1PathInRoots(reconcileDbPath, ctx.roots);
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
