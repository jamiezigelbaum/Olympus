// Wall 6: multi-location v1 settings discovery, byte-equality conflict detection,
// per-entry outcome classification (no strict flag), and ignored-copy reporting.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  type Level,
  type OwnerRuleTargetKind,
  type SyncMode,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import { V1_LEVEL_PLACE_BY_ID, type V1LevelPlaceId } from './v1-levels.ts';
import { findV1SourceSpec } from './v1-sources.ts';
import {
  readV1FileBytes,
  resolveV1PathInRoots,
  type V1ReadContext,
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
  readonly ownerConfigDir: string | null;
  readonly homeConfigRoots: readonly string[];
}
export interface V1EntryOutcomeCount {
  read: number;
  yielded: number;
  noLevel: number;
  notUnderstood: number;
}
export type V1IgnoredSettingsCopy =
  | {
      readonly path: string;
      readonly entries: number;
      readonly levelRaises: number;
      readonly protectiveEntriesApplied: number;
    }
  | { readonly path: string; readonly readable: false };

export interface V1FolderScopeSelection {
  readonly sourceId: string | null;
  readonly provider: string | null;
  readonly rawKey: string;
  readonly normKey: string;
  readonly syncMode: SyncMode;
  readonly fromUnchosenCopy?: boolean;
}
export interface V1IngestionExclusionRule {
  readonly sources: readonly string[];
  readonly providers: readonly string[];
  readonly pathPrefixes: readonly { readonly raw: string; readonly norm: string }[];
  readonly folderIds: readonly string[];
  readonly syncMode: SyncMode;
}
export interface V1FolderModeSettings {
  readonly fileSourceScopes: readonly V1FolderScopeSelection[];
  readonly ingestionExclusions: readonly V1IngestionExclusionRule[];
}
export interface V1LoadedSettings {
  readonly ownerRules: readonly MigratedOwnerRule[];
  readonly folderModeSettings: V1FolderModeSettings;
  readonly settingsEntryCounts: Record<string, V1EntryOutcomeCount>;
  readonly ignoredSettingsCopies: readonly V1IgnoredSettingsCopy[];
}
export type V1SettingsFileKind =
  | 'tier_rules'
  | 'privacy_profile'
  | 'mail_source_scopes'
  | 'chat_floors'
  | 'file_source_scopes'
  | 'ingestion_exclusions';

type SettingsPayload =
  | { readonly kind: 'rule'; readonly rule: MigratedOwnerRule; readonly raisesLevel: boolean }
  | { readonly kind: 'scope'; readonly scope: V1FolderScopeSelection }
  | { readonly kind: 'exclusion'; readonly exclusion: V1IngestionExclusionRule };

/** Closed outcome list for reading one v1 settings entry (chosen or unchosen copy alike). */
export type V1SettingsEntryOutcome =
  | { readonly outcome: 'applied'; readonly payload: SettingsPayload }
  | { readonly outcome: 'applied_protective'; readonly payload: SettingsPayload }
  | { readonly outcome: 'not_applied'; readonly carriesLevel: boolean }
  | { readonly outcome: 'unreadable' };

const SETTINGS_ROWS: readonly [V1SettingsFileKind, string][] = [
  ['tier_rules', 'tier-rules.json'],
  ['privacy_profile', 'privacy.json'],
  ['mail_source_scopes', 'mail-source-scopes.json'],
  ['chat_floors', 'chat-floors.json'],
  ['file_source_scopes', 'file-source-scopes.json'],
  ['ingestion_exclusions', 'sources/ingestion-exclusions.json'],
];
export const V1_SETTINGS_PLACES = Object.freeze(
  SETTINGS_ROWS.map(([kind, relPath]) => Object.freeze({ kind, relPath })),
);

const MATCH_TO_TARGET: Readonly<Record<V1RuleMatchKind, OwnerRuleTargetKind>> = {
  pathPrefix: 'folder',
  folderKey: 'folder',
  chat: 'conversation',
  label: 'label',
  sender: 'person',
  source: 'source',
  item: 'item',
};
const MAIL_SENDER_RE = /^(?:[^\s@"()]+)?@[a-z0-9.-]+\.[a-z]{2,}$/;
const DISPOSITION_MODE: Readonly<Record<string, SyncMode>> = {
  metadata_only: 'names_only',
  on_demand: 'names_only',
  names_only: 'names_only',
  ingest: 'full',
  full: 'full',
  exclude: 'skip',
  skip: 'skip',
};
const EXCLUSION_MODE: Readonly<Record<string, SyncMode>> = {
  metadata_only: 'names_only',
  on_demand: 'names_only',
  exclude: 'skip',
};
const UNREADABLE: V1SettingsEntryOutcome = Object.freeze({ outcome: 'unreadable' });

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const formatPair = (raw: string, real: string): string =>
  raw === real ? real : `${raw} (${real})`;
export const normalizeScopePath = (k: string): string => k.trim().replace(/\/+$/, '').toLowerCase();

export interface RuleSpec {
  readonly id: string;
  readonly src: string | null;
  readonly str?: 'prior' | 'force';
  readonly place: V1RulePlace;
  readonly kind: V1RuleMatchKind;
  readonly val: string;
  readonly tier: Level;
  readonly extra?: Record<string, unknown>;
}

export function makeMigratedOwnerRule(s: RuleSpec): MigratedOwnerRule {
  const strength = s.str ?? 'force';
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
    match: { kind: s.kind, value: s.val },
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

function parseRuleMatch(raw: unknown): MigratedOwnerRule['match'] | null {
  if (!isObj(raw)) return null;
  const val = str(raw.value);
  if (typeof raw.kind === 'string' && val && Object.hasOwn(MATCH_TO_TARGET, raw.kind)) {
    return { kind: raw.kind as V1RuleMatchKind, value: val };
  }
  for (const kind of Object.keys(MATCH_TO_TARGET) as V1RuleMatchKind[]) {
    const v = str(raw[kind]);
    if (v) return { kind, value: v };
  }
  return null;
}

function parseStringList(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    const v = str(item);
    if (!v) return null;
    out.push(v);
  }
  return out;
}

interface DiscoveredCopy {
  readonly rawPath: string;
  readonly realPath: string;
  readonly bytes: Buffer;
}
interface RawEntry {
  readonly raw: unknown;
  readonly index: number;
  readonly seq: number;
  readonly sourceId?: string | null;
  readonly approved?: boolean;
  readonly badContainer?: boolean;
}

function discoverSettingsCopies(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  relPath: string,
  opts: V1OwnerRulesOptions,
): readonly DiscoveredCopy[] {
  const dirs = [
    ...(opts.ownerConfigDir ? [opts.ownerConfigDir] : []),
    join(resolved.primaryRoot, 'olympus-config'),
    resolved.primaryRoot,
    ...resolved.configRoots,
    ...opts.homeConfigRoots,
  ];
  const byReal = new Map<string, DiscoveredCopy>();
  for (const dir of dirs) {
    const rawPath = join(dir, relPath);
    resolveV1PathInRoots(rawPath, ctx.places.readRoots);
    if (!existsSync(rawPath)) continue;
    const realPath = resolveV1PathInRoots(rawPath, ctx.places.readRoots);
    if (!byReal.has(realPath)) {
      byReal.set(realPath, { rawPath, realPath, bytes: readV1FileBytes(rawPath, ctx) });
    }
  }
  return [...byReal.values()];
}

/** Parses JSON and extracts raw entry envelopes; returns null when the file is not a document. */
function extractSettingsEntries(
  kind: V1SettingsFileKind,
  bytes: Buffer,
): readonly RawEntry[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (!isObj(doc)) return null;
  const entries: RawEntry[] = [];
  let seq = 0;
  const pushList = (list: unknown, extra?: Partial<RawEntry>): boolean => {
    if (list === undefined) return true;
    if (!Array.isArray(list)) return false;
    for (let i = 0; i < list.length; i += 1) {
      entries.push({ raw: list[i], index: i, seq: seq++, ...extra });
    }
    return true;
  };

  if (kind === 'tier_rules' || kind === 'privacy_profile' || kind === 'ingestion_exclusions') {
    return pushList(doc.rules) ? entries : null;
  }
  if (kind === 'chat_floors') return pushList(doc.floors) ? entries : null;
  if (kind === 'mail_source_scopes') {
    const readScope = (o: unknown) => isObj(o) && pushList(o.always_private_senders);
    if (doc.mail_scope !== undefined && !readScope(doc.mail_scope)) return null;
    if (doc.carried_owner_rules !== undefined && !readScope(doc.carried_owner_rules)) return null;
    if (doc.approvals !== undefined) {
      const vals = Array.isArray(doc.approvals)
        ? doc.approvals
        : isObj(doc.approvals)
          ? Object.values(doc.approvals)
          : null;
      if (
        !vals ||
        vals.some((a) => !isObj(a) || (a.mail_scope !== undefined && !readScope(a.mail_scope)))
      ) {
        return null;
      }
    }
    return entries;
  }
  if (doc.approvals !== undefined) {
    if (!Array.isArray(doc.approvals)) return null;
    for (let a = 0; a < doc.approvals.length; a += 1) {
      const app = doc.approvals[a];
      if (!isObj(app)) {
        entries.push({ raw: app, index: a, seq: seq++, badContainer: true });
        continue;
      }
      const approved = app.status === undefined || app.status === 'approved';
      const sourceId = typeof app.source_id === 'string' ? app.source_id : null;
      if (!pushList(app.selections, { sourceId, approved })) return null;
    }
  }
  return pushList(doc.selections, { sourceId: null, approved: true }) ? entries : null;
}

function ruleOutcome(rule: MigratedOwnerRule, chosen: boolean): V1SettingsEntryOutcome {
  const raisesLevel = (rule.ruleInput.tier ?? LEVEL_PRIVATE) > LEVEL_PRIVATE;
  if (chosen) return { outcome: 'applied', payload: { kind: 'rule', rule, raisesLevel } };
  return raisesLevel
    ? { outcome: 'applied_protective', payload: { kind: 'rule', rule, raisesLevel: true } }
    : { outcome: 'not_applied', carriesLevel: true };
}

function parseRuleEntry(kind: V1SettingsFileKind, entry: RawEntry): RuleSpec | null {
  const r = entry.raw;
  if (kind === 'tier_rules') {
    if (!isObj(r)) return null;
    const id = str(r.id);
    const tierRaw = str(r.tier);
    const m = parseRuleMatch(r.match);
    const badStr = r.strength !== undefined && r.strength !== 'prior' && r.strength !== 'force';
    if (!id || !tierRaw || !m || badStr) return null;
    return {
      id: r.id as string,
      src: typeof r.source === 'string' ? r.source : null,
      str: r.strength === 'force' ? 'force' : 'prior',
      place: 'owner_tier_rule',
      kind: m.kind,
      val: m.value,
      tier: V1_LEVEL_PLACE_BY_ID.owner_tier_rule.mapRaw(tierRaw).claim,
    };
  }
  if (kind === 'privacy_profile') {
    if (!isObj(r) || typeof r.kind !== 'string') return null;
    const val = str(r.key) ?? str(r.value);
    const src =
      typeof r.source_id === 'string'
        ? (findV1SourceSpec(r.source_id)?.v1Provider ?? r.source_id)
        : null;
    const mk: V1RuleMatchKind | null =
      r.kind === 'folder'
        ? src === 'dropbox'
          ? 'pathPrefix'
          : 'folderKey'
        : r.kind === 'chat' || r.kind === 'label' || r.kind === 'sender'
          ? r.kind
          : null;
    return val && mk
      ? {
          id: `privacy-${src ?? 'any'}-${mk}-${entry.index}`,
          src,
          place: 'privacy_profile_rule',
          kind: mk,
          val,
          tier: LEVEL_SECURE,
        }
      : null;
  }
  if (kind === 'chat_floors') {
    if (!isObj(r)) return null;
    const chat = str(r.chat);
    const tierRaw = str(r.tier);
    if (!chat || !tierRaw) return null;
    const src = typeof r.source === 'string' ? r.source : null;
    return {
      id: `v1-chat-floor-${src ?? 'any'}-${entry.index}`,
      src,
      place: 'source_scope_rule',
      kind: 'chat',
      val: chat,
      tier: V1_LEVEL_PLACE_BY_ID.source_scope_rule.mapRaw(tierRaw).claim,
    };
  }
  const sender = str(r)?.toLowerCase() ?? '';
  return sender && MAIL_SENDER_RE.test(sender)
    ? {
        id: `v1-mail-scope-sender-${entry.seq}`,
        src: 'gmail',
        place: 'source_scope_rule',
        kind: 'sender',
        val: sender,
        tier: LEVEL_SECURE,
      }
    : null;
}

/** Sole entry reader for both chosen and unchosen settings copies (closed 4-outcome union). */
export function readV1SettingsEntry(
  kind: V1SettingsFileKind,
  entry: RawEntry,
  chosen: boolean,
): V1SettingsEntryOutcome {
  if (entry.badContainer) return UNREADABLE;
  if (kind !== 'file_source_scopes' && kind !== 'ingestion_exclusions') {
    const spec = parseRuleEntry(kind, entry);
    return spec ? ruleOutcome(makeMigratedOwnerRule(spec), chosen) : UNREADABLE;
  }
  const r = entry.raw;
  if (!isObj(r)) return UNREADABLE;

  if (kind === 'file_source_scopes') {
    const key = str(r.key);
    const syncMode = typeof r.state === 'string' ? (DISPOSITION_MODE[r.state] ?? null) : null;
    if (!key || !syncMode) return UNREADABLE;
    if (entry.approved === false) return { outcome: 'not_applied', carriesLevel: false };
    const sid = entry.sourceId ?? (typeof r.source_id === 'string' ? r.source_id : null);
    const scope: V1FolderScopeSelection = {
      sourceId: sid?.toLowerCase() ?? null,
      provider:
        (sid ? findV1SourceSpec(sid)?.v1Provider : null)?.toLowerCase() ??
        sid?.toLowerCase() ??
        null,
      rawKey: key,
      normKey: normalizeScopePath(key),
      syncMode,
      ...(chosen ? {} : { fromUnchosenCopy: true }),
    };
    if (chosen) return { outcome: 'applied', payload: { kind: 'scope', scope } };
    return syncMode === 'names_only' || syncMode === 'skip'
      ? { outcome: 'applied_protective', payload: { kind: 'scope', scope } }
      : { outcome: 'not_applied', carriesLevel: false };
  }

  const syncMode = typeof r.mode === 'string' ? (EXCLUSION_MODE[r.mode] ?? null) : null;
  const rawSources = parseStringList(r.sources);
  const rawPrefixes = parseStringList(r.path_prefixes);
  const rawFolders = parseStringList(r.folder_ids);
  if (!syncMode || !rawSources || !rawPrefixes || !rawFolders) return UNREADABLE;
  return {
    outcome: chosen ? 'applied' : 'applied_protective',
    payload: {
      kind: 'exclusion',
      exclusion: {
        sources: rawSources.map((s) => s.toLowerCase()),
        providers: rawSources.map(
          (s) => findV1SourceSpec(s)?.v1Provider.toLowerCase() ?? s.toLowerCase(),
        ),
        pathPrefixes: rawPrefixes.map((p) => ({ raw: p, norm: normalizeScopePath(p) })),
        folderIds: rawFolders.map((f) => f.toLowerCase()),
        syncMode,
      },
    },
  };
}

/** Loads every v1 settings file across all candidate locations with Wall 6 guarantees. */
export function loadV1Settings(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: V1OwnerRulesOptions,
): V1LoadedSettings {
  const ownerRules: MigratedOwnerRule[] = [];
  const fileSourceScopes: V1FolderScopeSelection[] = [];
  const ingestionExclusions: V1IngestionExclusionRule[] = [];
  const settingsEntryCounts: Record<string, V1EntryOutcomeCount> = {};
  const ignoredSettingsCopies: V1IgnoredSettingsCopy[] = [];

  const chosenDir = options.ownerConfigDir ?? null;
  if (chosenDir !== null) resolveV1PathInRoots(chosenDir, ctx.places.readRoots);

  const applyCopy = (kind: V1SettingsFileKind, copy: DiscoveredCopy, chosen: boolean): void => {
    const entries = extractSettingsEntries(kind, copy.bytes);
    if (entries === null) {
      if (chosen)
        throw new Error(
          `v1_settings_invalid: cannot read ${formatPair(copy.rawPath, copy.realPath)}`,
        );
      ignoredSettingsCopies.push({ path: copy.realPath, readable: false });
      return;
    }
    const counts: V1EntryOutcomeCount = { read: 0, yielded: 0, noLevel: 0, notUnderstood: 0 };
    let levelRaises = 0;
    let protectiveEntriesApplied = 0;
    for (const entry of entries) {
      counts.read += 1;
      const res = readV1SettingsEntry(kind, entry, chosen);
      if (res.outcome === 'unreadable') {
        counts.notUnderstood += 1;
        if (chosen) {
          throw new Error(
            `v1_settings_entry_invalid: ${formatPair(copy.rawPath, copy.realPath)} entry at index ${entry.index} is not understood`,
          );
        }
        continue;
      }
      if (res.outcome === 'not_applied') {
        if (!res.carriesLevel) counts.noLevel += 1;
        continue;
      }
      if (res.outcome === 'applied_protective') protectiveEntriesApplied += 1;
      if (res.payload.kind === 'rule') {
        counts.yielded += 1;
        if (res.payload.raisesLevel) levelRaises += 1;
        ownerRules.push(res.payload.rule);
      } else if (res.payload.kind === 'scope') {
        counts.noLevel += 1;
        fileSourceScopes.push(res.payload.scope);
      } else {
        counts.noLevel += 1;
        ingestionExclusions.push(res.payload.exclusion);
      }
    }
    settingsEntryCounts[copy.realPath] = counts;
    if (!chosen) {
      ignoredSettingsCopies.push({
        path: copy.realPath,
        entries: counts.read,
        levelRaises,
        protectiveEntriesApplied,
      });
    }
  };

  for (const { kind, relPath } of V1_SETTINGS_PLACES) {
    const copies = discoverSettingsCopies(resolved, ctx, relPath, options);
    if (copies.length === 0) continue;
    let active: DiscoveredCopy | null = null;
    let ignored: DiscoveredCopy[] = [];
    if (chosenDir === null) {
      const first = copies[0]!;
      for (const other of copies.slice(1)) {
        if (!first.bytes.equals(other.bytes)) {
          throw new Error(
            `v1_settings_conflict: conflicting copies of ${relPath} at ${formatPair(first.rawPath, first.realPath)} and ${formatPair(other.rawPath, other.realPath)}; select one via ownerConfigDir`,
          );
        }
      }
      active = first;
    } else {
      const selectedRaw = join(chosenDir, relPath);
      const selectedReal = existsSync(selectedRaw)
        ? resolveV1PathInRoots(selectedRaw, ctx.places.readRoots)
        : null;
      active = selectedReal ? (copies.find((c) => c.realPath === selectedReal) ?? null) : null;
      ignored = copies.filter(
        (c) => c.realPath !== selectedReal && !(active && c.bytes.equals(active.bytes)),
      );
    }
    if (active) applyCopy(kind, active, true);
    for (const copy of ignored) applyCopy(kind, copy, false);
  }

  return {
    ownerRules,
    folderModeSettings: { fileSourceScopes, ingestionExclusions },
    settingsEntryCounts,
    ignoredSettingsCopies,
  };
}
