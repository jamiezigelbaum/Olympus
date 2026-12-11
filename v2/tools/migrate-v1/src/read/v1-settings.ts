// Wall 6: two-table settings evaluator (SELECTOR_TABLE & EFFECT_TABLE), copy discovery,
// byte-equality conflict check, and 3-outcome loader (zero entry field names outside shapes).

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
import {
  V1_GMAIL_CATEGORY_LABELS,
  V1_LEVEL_PLACE_BY_ID,
  type V1LevelPlaceId,
} from './v1-levels.ts';
import {
  SETTINGS_SHAPES,
  checkShape,
  extractEntries,
  verifySettingsShapes,
  type ExtractedEntry,
  type SelAtom,
  type StopCode,
  type V1SettingsFileKind,
  type V1SettingsNoteField,
} from './v1-settings-shapes.ts';
import { findV1SourceSpec } from './v1-sources.ts';
import {
  readV1FileBytes,
  resolveV1PathInRoots,
  type V1ReadContext,
  type V1ResolvedRoots,
} from './v1-sql.ts';

export type { V1SettingsFileKind, V1SettingsNoteField } from './v1-settings-shapes.ts';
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
export type V1OwnerRulesOptions = {
  readonly ownerConfigDir: string | null;
  readonly homeConfigRoots: readonly string[];
};
export type V1SettingsEntryCount = { read: number; yielded: number; noLevel: number };
export type V1EntryOutcomeCount = V1SettingsEntryCount & { notUnderstood: number };
export type V1IgnoredSettingsCopy = {
  readonly path: string;
  readonly entries: number;
  readonly levelRaises: number;
  readonly protectiveEntriesApplied: number;
};
export type V1PolicyTarget = {
  readonly v1SourceId: string;
  readonly provider: string;
  readonly conv: string;
  readonly path: string | null;
  readonly folders: readonly string[];
  readonly labels: readonly string[];
  readonly sender: string | null;
  readonly receivedMs: number | null;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly isFolderTarget?: boolean;
};
export type V1AppliedAccess = {
  readonly mode: SyncMode;
  readonly place: 'ingestion_exclusions' | 'file_source_scopes' | 'mail_source_scopes';
  readonly key: string | null;
};
export type V1AppliedPolicy = {
  readonly rules: readonly MigratedOwnerRule[];
  readonly access: V1AppliedAccess | null;
  readonly accountConfig: Readonly<Record<string, string>>;
};

export const V1_SETTINGS_PLACES = Object.freeze(
  (
    [
      ['tier_rules', 'tier-rules.json'],
      ['privacy_profile', 'privacy.json'],
      ['mail_source_scopes', 'mail-source-scopes.json'],
      ['chat_floors', 'chat-floors.json'],
      ['file_source_scopes', 'file-source-scopes.json'],
      ['ingestion_exclusions', 'sources/ingestion-exclusions.json'],
      ['whatsapp_capture_grant', 'messaging-capture.whatsapp.json'],
    ] as const
  ).map(([kind, relPath]) => Object.freeze({ kind, relPath })),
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
const SYNC_MODE_MAP: Readonly<Record<string, SyncMode>> = {
  metadata_only: 'names_only',
  on_demand: 'names_only',
  ingest: 'full',
  exclude: 'skip',
};
export const MODE_RANK: Readonly<Record<SyncMode, number>> = { full: 0, names_only: 1, skip: 2 };
const fmtPair = (raw: string, real: string) => (raw === real ? real : `${raw} (${real})`);
const lo = (s: string) => s.trim().toLowerCase();
export const normalizeScopePath = (k: string) => lo(k).replace(/\/+$/, '');
export const under = (p: string, pfx: string) => p === pfx || p.startsWith(`${pfx}/`);
const hasCI = (xs: readonly string[], v: string) => xs.some((x) => lo(x) === lo(v));
const leafExt = (p: string | null) => {
  const leaf = p?.split(/[\\/]/).at(-1)?.trim() ?? '';
  const dot = leaf.lastIndexOf('.');
  return dot > 0 && dot < leaf.length - 1 ? lo(leaf.slice(dot)) : null;
};
const matchPathPfx = (v: unknown, t: V1PolicyTarget) => {
  const pfx = normalizeScopePath(v as string);
  return t.path !== null && (!pfx || under(normalizeScopePath(t.path), pfx));
};
const matchExt = (v: unknown, t: V1PolicyTarget) => {
  const ext = leafExt(t.path);
  return (
    ext !== null && (v as readonly string[]).some((e) => `.${lo(e).replace(/^\./, '')}` === ext)
  );
};
const matchMime = (v: unknown, t: V1PolicyTarget) =>
  t.mimeType !== null && (v as readonly string[]).some((p) => lo(t.mimeType!).startsWith(lo(p)));
const matchMin = (v: unknown, t: V1PolicyTarget) =>
  t.sizeBytes === null || t.sizeBytes >= (v as number);
const matchMax = (v: unknown, t: V1PolicyTarget) =>
  t.sizeBytes === null || t.sizeBytes <= (v as number);

function exclPath(p: string | null | undefined): string | null {
  if (!p || p.includes('\0')) return null;
  const parts = p.normalize('NFC').trim().split(/[\\/]/).filter(Boolean);
  return parts.length && !parts.some((x) => x === '.' || x === '..')
    ? `/${parts.join('/').toLowerCase()}`
    : null;
}
function matchSender(sender: string | null, ruleVal: string): boolean {
  if (!sender) return false;
  const tgt = lo(ruleVal);
  const addr =
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(sender)?.[0].toLowerCase() ?? lo(sender);
  if (!tgt.startsWith('@')) return addr === tgt;
  const dom = tgt.slice(1);
  const sDom = addr.split('@')[1] ?? '';
  return sDom === dom || sDom.endsWith(`.${dom}`);
}

const matchProvider = (v: unknown, t: V1PolicyTarget) => lo(t.provider) === lo(v as string);
const matchFileScopeKey = (k: string, t: V1PolicyTarget): boolean => {
  const pfx = normalizeScopePath(k);
  return (
    t.folders.some((f) => under(normalizeScopePath(f), pfx)) ||
    (t.path !== null && under(normalizeScopePath(t.path), pfx))
  );
};

// Table 1: Selector table (one row per selector kind across all settings files)
const SELECTOR_TABLE: Readonly<Record<string, (v: unknown, t: V1PolicyTarget) => boolean>> = {
  source_id: (v, t) => {
    const raw = lo(v as string);
    const prov = findV1SourceSpec(raw)?.v1Provider.toLowerCase();
    return lo(t.v1SourceId) === raw || (prov !== undefined && lo(t.provider) === prov);
  },
  provider: matchProvider,
  source: matchProvider,
  pathPrefix: matchPathPfx,
  folderKey: (v, t) => hasCI(t.folders, v as string),
  privacy_folder: (v, t) =>
    lo(t.v1SourceId) === 'dropbox.files' || lo(t.provider) === 'dropbox'
      ? matchPathPfx(v, t)
      : hasCI(t.folders, v as string),
  chat: (v, t) => lo(t.conv) === lo(v as string) || hasCI(t.folders, v as string),
  label: (v, t) => hasCI(t.labels, v as string),
  sender: (v, t) => matchSender(t.sender, v as string),
  file_scope_key: (v, t) => matchFileScopeKey(v as string, t),
  not_in_selection_keys: (v, t) =>
    !t.isFolderTarget && !(v as readonly string[]).some((k) => matchFileScopeKey(k, t)),
  mail_category: (v, t) => {
    const lbl = V1_GMAIL_CATEGORY_LABELS[lo(v as string)];
    return Boolean(lbl && hasCI(t.labels, lbl));
  },
  mail_system_denied: (v, t) => (v as readonly string[]).some((lbl) => hasCI(t.labels, lbl)),
  received_before: (v, t) => {
    if (t.isFolderTarget || t.receivedMs === null) return false;
    const cutoff = Math.floor(Date.parse(v as string) / 1_000) * 1_000;
    return Number.isFinite(cutoff) && t.receivedMs < cutoff;
  },
  exclusion_sources: (v, t) => {
    const ns = (v as readonly string[]).map(lo);
    if (!ns.length) return true;
    const [src, prov] = [lo(t.v1SourceId), lo(t.provider)];
    return (
      !ns.includes(`!${src}`) &&
      !ns.includes(`!${prov}`) &&
      (ns.includes('*') || ns.includes(src) || ns.includes(prov))
    );
  },
  exclusion_path_prefixes: (v, t) => {
    const pfxs = v as readonly string[];
    if (!pfxs.length) return false;
    const p = exclPath(t.path);
    return !p
      ? !t.isFolderTarget
      : pfxs.some((r) => Boolean(exclPath(r) && under(p, exclPath(r)!)));
  },
  exclusion_folder_ids: (v, t) => (v as readonly string[]).some((id) => hasCI(t.folders, id)),
  media_extensions: matchExt,
  media_mime_prefixes: matchMime,
  media_min_bytes: matchMin,
  media_max_bytes: matchMax,
  media: (v, t) => {
    if (t.isFolderTarget) return false;
    const map = new Map((v as readonly SelAtom[]).map((a) => [a.kind, a.value]));
    const [exts, mimes, minB, maxB] = [
      map.get('media_extensions'),
      map.get('media_mime_prefixes'),
      map.get('media_min_bytes'),
      map.get('media_max_bytes'),
    ];
    const hasBound = minB !== undefined || maxB !== undefined;
    const inBounds =
      (minB === undefined || matchMin(minB, t)) && (maxB === undefined || matchMax(maxB, t));
    if ((exts && matchExt(exts, t)) || (mimes && matchMime(mimes, t))) return !hasBound || inBounds;
    const mime = t.mimeType ? lo(t.mimeType) : '';
    const unk = leafExt(t.path) === null && (!mime || mime === 'application/octet-stream');
    return hasBound && unk && t.sizeBytes !== null && inBounds;
  },
};

// Table 2: Effect table (one row per effect kind across all settings files)
type ResolvedEffect =
  | { readonly kind: 'rule'; readonly rule: MigratedOwnerRule; readonly protective: boolean }
  | { readonly kind: 'access'; readonly access: V1AppliedAccess; readonly protective: boolean }
  | {
      readonly kind: 'account_config';
      readonly key: string;
      readonly value: string;
      readonly protective: boolean;
    }
  | { readonly kind: 'modifier' };
const findSel = (e: ExtractedEntry, ...ks: readonly string[]) =>
  e.selectors.find((s) => ks.includes(s.kind)) ?? null;
const ruleEff = (s: Parameters<typeof makeMigratedOwnerRule>[0]): ResolvedEffect => ({
  kind: 'rule',
  protective: s.tier > LEVEL_PRIVATE,
  rule: makeMigratedOwnerRule(s),
});
const accEff = (
  mode: SyncMode,
  place: V1AppliedAccess['place'],
  key: string | null,
  protective = mode !== 'full',
): ResolvedEffect => ({ kind: 'access', access: { mode, place, key }, protective });

const EFFECT_TABLE: Readonly<Record<string, (v: unknown, e: ExtractedEntry) => ResolvedEffect>> = {
  rule_strength: () => ({ kind: 'modifier' }),
  owner_tier_level: (v, e) => {
    const m = findSel(e, 'pathPrefix', 'folderKey', 'label', 'sender', 'chat', 'source')!;
    const tier = V1_LEVEL_PLACE_BY_ID.owner_tier_rule.mapRaw(v as string).claim;
    const str =
      (e.effects.find((x) => x.kind === 'rule_strength')?.value as 'prior' | 'force') ?? 'force';
    const src = (findSel(e, 'provider')?.value as string | undefined) ?? null;
    return ruleEff({
      id: e.identity ?? `v1-tier-rule-${e.index}`,
      src,
      place: 'owner_tier_rule',
      kind: m.kind as V1RuleMatchKind,
      val: (m.value as string).trim(),
      tier,
      str,
    });
  },
  privacy_secure_level: (_v, e) => {
    const srcId = (findSel(e, 'source_id')!.value as string).trim();
    const src = findV1SourceSpec(srcId)?.v1Provider ?? srcId;
    const m = findSel(e, 'privacy_folder', 'label', 'sender', 'chat')!;
    const kind: V1RuleMatchKind =
      m.kind === 'privacy_folder'
        ? src === 'dropbox'
          ? 'pathPrefix'
          : 'folderKey'
        : (m.kind as V1RuleMatchKind);
    return ruleEff({
      id: `privacy-${src}-${kind}-${e.index}`,
      src,
      place: 'privacy_profile_rule',
      kind,
      val: (m.value as string).trim(),
      tier: LEVEL_SECURE,
    });
  },
  source_scope_level: (v, e) => {
    const src = (findSel(e, 'provider')?.value as string | undefined) ?? null;
    const tier = V1_LEVEL_PLACE_BY_ID.source_scope_rule.mapRaw(v as string).claim;
    const val = (findSel(e, 'chat')!.value as string).trim();
    return ruleEff({
      id: `v1-chat-floor-${src ?? 'any'}-${e.index}`,
      src,
      place: 'source_scope_rule',
      kind: 'chat',
      val,
      tier,
    });
  },
  mail_always_private_level: (_v, e) =>
    ruleEff({
      id: `v1-mail-scope-sender-${e.index}`,
      src: 'gmail',
      place: 'source_scope_rule',
      kind: 'sender',
      val: lo(findSel(e, 'sender')!.value as string),
      tier: LEVEL_SECURE,
    }),
  file_scope_state: (v, e) => {
    const k = (findSel(e, 'file_scope_key')?.value as string | undefined)?.trim() ?? null;
    return accEff(SYNC_MODE_MAP[v as string]!, 'file_source_scopes', k);
  },
  file_scope_whole_account: (v) =>
    accEff(v === false ? 'skip' : 'full', 'file_source_scopes', null),
  access_mode: (v) => accEff(v as SyncMode, 'mail_source_scopes', null),
  exclusion_mode: (v, e) => {
    const pfxs = findSel(e, 'exclusion_path_prefixes')?.value as readonly string[] | undefined;
    const fids = findSel(e, 'exclusion_folder_ids')?.value as readonly string[] | undefined;
    const key = pfxs?.[0] ?? fids?.[0] ?? null;
    return accEff(SYNC_MODE_MAP[v as string]!, 'ingestion_exclusions', key, true);
  },
  whatsapp_capture_scope: (v) => {
    const scope = (v as string).trim();
    return {
      kind: 'account_config',
      key: 'capture_scope',
      value: scope,
      protective: scope !== '*',
    };
  },
};

export const V1_SETTINGS_NOTE_FIELDS: readonly V1SettingsNoteField[] = verifySettingsShapes(
  SELECTOR_TABLE,
  EFFECT_TABLE,
);
export type V1AppliedSettingsEntry = {
  readonly entry: ExtractedEntry;
  readonly resolved: Exclude<ResolvedEffect, { kind: 'modifier' }>;
};

/** Sole function that evaluates any settings entry against a target via SELECTOR_TABLE & EFFECT_TABLE. */
export function applyV1SettingsEntry(applied: V1AppliedSettingsEntry, target: V1PolicyTarget) {
  let [hasAny, anyMatched] = [false, false];
  for (const sel of applied.entry.selectors) {
    const hit = SELECTOR_TABLE[sel.kind]!(sel.value, target);
    if (sel.group === 'all') {
      if (!hit) return null;
    } else {
      hasAny = true;
      if (hit) anyMatched = true;
    }
  }
  return hasAny && !anyMatched ? null : applied.resolved;
}

export function applyV1SettingsToTarget(
  entries: readonly V1AppliedSettingsEntry[],
  target: V1PolicyTarget,
): V1AppliedPolicy {
  const rules: MigratedOwnerRule[] = [];
  let access: V1AppliedAccess | null = null;
  const accountConfig: Record<string, string> = {};
  for (const applied of entries) {
    const res = applyV1SettingsEntry(applied, target);
    if (!res) continue;
    if (res.kind === 'rule') rules.push(res.rule);
    else if (res.kind === 'account_config') {
      if (
        !Object.hasOwn(accountConfig, res.key) ||
        (accountConfig[res.key] === '*' && res.protective)
      )
        accountConfig[res.key] = res.value;
    } else if (!access || MODE_RANK[res.access.mode] > MODE_RANK[access.mode]) access = res.access;
  }
  return { rules, access, accountConfig };
}

export function resolveV1AccountConfig(
  entries: readonly V1AppliedSettingsEntry[],
  v1SourceId: string,
  provider: string,
): Readonly<Record<string, string>> {
  return applyV1SettingsToTarget(entries, {
    v1SourceId,
    provider,
    conv: '',
    path: null,
    folders: [],
    labels: [],
    sender: null,
    receivedMs: null,
    mimeType: null,
    sizeBytes: null,
  }).accountConfig;
}

export function makeMigratedOwnerRule(s: {
  id: string;
  src: string | null;
  str?: 'prior' | 'force';
  place: V1RulePlace;
  kind: V1RuleMatchKind;
  val: string;
  tier: Level;
  extra?: Record<string, unknown>;
}): MigratedOwnerRule {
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

type DiscoveredCopy = { rawPath: string; realPath: string; bytes: Buffer };
type ValidatedCopy = DiscoveredCopy & { doc: unknown };

function validateCopy(kind: V1SettingsFileKind, copy: DiscoveredCopy): ValidatedCopy {
  const stop = (place: string, code: StopCode): never => {
    const label = fmtPair(copy.rawPath, copy.realPath);
    throw new Error(`v1_settings_shape_invalid: ${label} (${kind}) at ${place}: ${code}`);
  };
  let doc: unknown;
  try {
    doc = JSON.parse(copy.bytes.toString('utf8'));
  } catch {
    stop('$', 'not a document');
  }
  const fail = checkShape(doc, SETTINGS_SHAPES[kind], '$');
  if (fail) stop(fail.place, fail.code);
  return { ...copy, doc };
}

function discoverCopies(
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
    if (!byReal.has(realPath))
      byReal.set(realPath, { rawPath, realPath, bytes: readV1FileBytes(rawPath, ctx) });
  }
  return [...byReal.values()];
}

function resolveEffect(entry: ExtractedEntry): Exclude<ResolvedEffect, { kind: 'modifier' }> {
  let primary: Exclude<ResolvedEffect, { kind: 'modifier' }> | null = null;
  for (const eff of entry.effects) {
    const res = EFFECT_TABLE[eff.kind]!(eff.value, entry);
    if (res.kind !== 'modifier') primary = res;
  }
  if (!primary) throw new Error(`v1_settings_missing_effect: ${entry.fileKind}[${entry.index}]`);
  return primary;
}

/** Validates every copy whole across all settings files before reading any entry (Wall 6). */
export function loadV1Settings(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: V1OwnerRulesOptions,
) {
  const chosenDir = options.ownerConfigDir ?? null;
  if (chosenDir !== null) resolveV1PathInRoots(chosenDir, ctx.places.readRoots);
  const discovered = V1_SETTINGS_PLACES.map(({ kind, relPath }) => ({
    kind,
    relPath,
    copies: discoverCopies(resolved, ctx, relPath, options).map((c) => validateCopy(kind, c)),
  }));
  const ownerRules: MigratedOwnerRule[] = [];
  const appliedEntries: V1AppliedSettingsEntry[] = [];
  const settingsEntryCounts: Record<string, V1SettingsEntryCount> = {};
  const ignoredSettingsCopies: V1IgnoredSettingsCopy[] = [];

  const applyCopy = (kind: V1SettingsFileKind, copy: ValidatedCopy, chosen: boolean) => {
    const counts: V1SettingsEntryCount = { read: 0, yielded: 0, noLevel: 0 };
    let [levelRaises, protectiveEntriesApplied] = [0, 0];
    const entries: ExtractedEntry[] = [];
    extractEntries(kind, SETTINGS_SHAPES[kind], copy.doc, [], entries);
    for (const entry of entries) {
      const res = resolveEffect(entry);
      const countIt = !entry.implicit;
      if (countIt) counts.read += 1;
      if (!chosen && !res.protective) {
        if (countIt && res.kind !== 'rule') counts.noLevel += 1;
        continue;
      }
      if (countIt && !chosen) protectiveEntriesApplied += 1;
      appliedEntries.push({ entry, resolved: res });
      if (res.kind === 'rule') {
        if (countIt) {
          counts.yielded += 1;
          if (res.protective) levelRaises += 1;
        }
        ownerRules.push(res.rule);
      } else if (countIt) counts.noLevel += 1;
    }
    settingsEntryCounts[copy.realPath] = counts;
    if (!chosen)
      ignoredSettingsCopies.push({
        path: copy.realPath,
        entries: counts.read,
        levelRaises,
        protectiveEntriesApplied,
      });
  };

  for (const { kind, relPath, copies } of discovered) {
    if (!copies.length) continue;
    let active: ValidatedCopy | null = null;
    let ignored: ValidatedCopy[] = [];
    if (chosenDir === null) {
      const [first, ...rest] = copies;
      const bad = rest.find((o) => !first!.bytes.equals(o.bytes));
      if (bad) {
        const [p1, p2] = [
          fmtPair(first!.rawPath, first!.realPath),
          fmtPair(bad.rawPath, bad.realPath),
        ];
        throw new Error(
          `v1_settings_conflict: conflicting copies of ${relPath} at ${p1} and ${p2}; select one via ownerConfigDir`,
        );
      }
      active = first!;
    } else {
      const selRaw = join(chosenDir, relPath);
      const selReal = existsSync(selRaw)
        ? resolveV1PathInRoots(selRaw, ctx.places.readRoots)
        : null;
      active = selReal ? (copies.find((c) => c.realPath === selReal) ?? null) : null;
      ignored = copies.filter(
        (c) => c.realPath !== selReal && !(active && c.bytes.equals(active.bytes)),
      );
    }
    if (active) applyCopy(kind, active, true);
    for (const copy of ignored) applyCopy(kind, copy, false);
  }
  return { ownerRules, appliedEntries, settingsEntryCounts, ignoredSettingsCopies };
}
