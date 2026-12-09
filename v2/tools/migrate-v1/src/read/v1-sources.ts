// Declarative table of all ten v1 sources and read-only store/sidecar discovery.
// Source/slot/store directories are owner configuration; top-level dataDir is streamed via opendirSync.

import { existsSync, opendirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationKind, GroupingKind, MediaKind } from '@olympus/memory-core';
import { V1_LEGACY_WHATSAPP_SOURCE_ID } from './v1-levels.ts';
import { resolveV1PathInRoots, type V1ReadContext, type V1ResolvedRoots } from './v1-sql.ts';

export type V1TrustDomainName = 'public_safe' | 'internal' | 'secure_local';

export interface V1SourceSpec {
  readonly v1SourceId: string;
  readonly v2Source: string;
  readonly defaultPart: string;
  readonly v1Provider: string;
  readonly defaultMediaKind: MediaKind;
  readonly defaultConversationKind: ConversationKind;
  readonly groupingKind: GroupingKind;
}
export interface V1TierSet {
  readonly spec: V1SourceSpec;
  readonly slot: string;
  readonly family: string | null;
  readonly stores: Partial<Record<V1TrustDomainName, string>>;
  readonly ledgerPath: string | null;
  readonly snifferPath: string | null;
  readonly secretLocationsPath: string | null;
  readonly ledgerPaths: readonly string[];
  readonly snifferPaths: readonly string[];
  readonly secretLocationsPaths: readonly string[];
  readonly reconcileDbPath: string | null;
}

const ALL_DOMAINS: readonly V1TrustDomainName[] = ['secure_local', 'internal', 'public_safe'];
const FILE_SOURCE_IDS = new Set(['local.files', 'dropbox.files', 'google_drive.docs']);
const SOURCE_ROWS: readonly [
  string,
  string,
  string,
  string,
  MediaKind,
  ConversationKind,
  GroupingKind,
][] = [
  ['x.bookmarks', 'x', 'bookmarks', 'x', 'bookmark', 'channel', 'folder'],
  [V1_LEGACY_WHATSAPP_SOURCE_ID, 'whatsapp', 'messages', 'whatsapp', 'text', 'dm', 'folder'],
  ['telegram.messages', 'telegram', 'messages', 'telegram', 'text', 'dm', 'folder'],
  ['readwise.library', 'readwise', 'library', 'readwise', 'bookmark', 'channel', 'tag'],
  ['gmail.email', 'gmail', 'email', 'gmail', 'email', 'thread', 'label'],
  ['google_drive.docs', 'gdrive', 'docs', 'google_drive', 'document', 'channel', 'folder'],
  ['dropbox.files', 'dropbox', 'files', 'dropbox', 'document', 'channel', 'folder'],
  ['evernote.notes', 'evernote', 'notes', 'evernote', 'document', 'channel', 'notebook'],
  ['local.files', 'local-files', 'files', 'local_files', 'document', 'channel', 'folder'],
  ['archive.imports', 'archive-imports', 'note', 'archive', 'document', 'thread', 'folder'],
];

export const V1_SOURCE_TABLE: readonly V1SourceSpec[] = Object.freeze(
  SOURCE_ROWS.map((r) => ({
    v1SourceId: r[0],
    v2Source: r[1],
    defaultPart: r[2],
    v1Provider: r[3],
    defaultMediaKind: r[4],
    defaultConversationKind: r[5],
    groupingKind: r[6],
  })),
);

const SPEC_BY_V1_ID = new Map(V1_SOURCE_TABLE.map((s) => [s.v1SourceId, s]));
export const findV1SourceSpec = (id: string): V1SourceSpec | undefined => SPEC_BY_V1_ID.get(id);
export const isV1FileSource = (v1SourceId: string): boolean => FILE_SOURCE_IDS.has(v1SourceId);

const LEGACY_FILES: readonly [string, string, V1TrustDomainName][] = [
  ['gmail-connector-store.sqlite', 'gmail.email', 'internal'],
  ['gmail-secure-connector-store.sqlite', 'gmail.email', 'secure_local'],
  ['gmail-public-connector-store.sqlite', 'gmail.email', 'public_safe'],
  ['google-drive-connector-store.sqlite', 'google_drive.docs', 'internal'],
  ['google-drive-secure-connector-store.sqlite', 'google_drive.docs', 'secure_local'],
  ['google-drive-public-connector-store.sqlite', 'google_drive.docs', 'public_safe'],
  ['dropbox-files-connector-store.sqlite', 'dropbox.files', 'secure_local'],
  ['dropbox-files-internal-connector-store.sqlite', 'dropbox.files', 'internal'],
  ['dropbox-files-public-connector-store.sqlite', 'dropbox.files', 'public_safe'],
  ['local-files-connector-store.sqlite', 'local.files', 'secure_local'],
  ['local-files-internal-connector-store.sqlite', 'local.files', 'internal'],
  ['local-files-public-connector-store.sqlite', 'local.files', 'public_safe'],
  ['readwise-connector-store.sqlite', 'readwise.library', 'internal'],
  ['readwise-secure-connector-store.sqlite', 'readwise.library', 'secure_local'],
  ['x-bookmarks-connector-store.sqlite', 'x.bookmarks', 'internal'],
  ['x-bookmarks-secure-connector-store.sqlite', 'x.bookmarks', 'secure_local'],
  ['telegram-internal-connector-store.sqlite', 'telegram.messages', 'internal'],
  ['telegram-protected-connector-store.sqlite', 'telegram.messages', 'secure_local'],
];
const LEGACY_ARCHIVE_RE = /^archive-([a-z0-9_]+?)(?:-(internal|public))?-connector-store\.sqlite$/;
const LEGACY_WA: readonly [string, V1TrustDomainName][] = [
  ['connector-store.db', 'secure_local'],
  ['connector-store-internal.db', 'internal'],
];

function parseStoreFile(file: string): { family: string | null; domain: V1TrustDomainName } | null {
  if (
    !file.endsWith('.sqlite') ||
    /\.(?:tier-ledger|tier-sniffer|secret-locations)\.sqlite$/.test(file)
  ) {
    return null;
  }
  const parts = file.slice(0, -'.sqlite'.length).split('.');
  const tail = parts[parts.length - 1];
  if (tail !== 'public_safe' && tail !== 'internal' && tail !== 'secure_local') return null;
  return parts.length === 1
    ? { family: null, domain: tail }
    : parts.length === 2
      ? { family: parts[0]!, domain: tail }
      : null;
}

/** Streams directory entry names one at a time without materializing an unbounded listing. */
function forEachDirName(dirPath: string, onName: (name: string) => void): void {
  const dir = opendirSync(dirPath);
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      onName(entry.name);
    }
  } finally {
    dir.closeSync();
  }
}

export function discoverV1TierSets(
  resolved: V1ResolvedRoots,
  ctx: V1ReadContext,
  options: {
    readonly whatsappStateDir?: string | null;
    readonly extraWhatsappDirs?: readonly string[];
  } = {},
): V1TierSet[] {
  const dataDir = resolved.primaryRoot;
  const safeDir = (p: string): string | null => {
    if (!existsSync(p)) return null;
    const r = resolveV1PathInRoots(p, ctx.places.readRoots);
    return statSync(r).isDirectory() ? r : null;
  };
  const safeFile = (p: string): string | null =>
    existsSync(p) ? resolveV1PathInRoots(p, ctx.places.readRoots) : null;

  const byKey = new Map<
    string,
    {
      spec: V1SourceSpec;
      slot: string;
      family: string | null;
      storesDir: string | null;
      stores: Partial<Record<V1TrustDomainName, string>>;
      reconcileDbPath: string | null;
    }
  >();
  const add = (
    spec: V1SourceSpec,
    slot: string,
    family: string | null,
    domain: V1TrustDomainName,
    dbPath: string,
    reconcileDbPath: string | null = null,
    storesDir: string | null = null,
  ) => {
    const k = `${spec.v1SourceId}\0${slot}\0${family ?? ''}`;
    const cur = byKey.get(k) ?? { spec, slot, family, storesDir, stores: {}, reconcileDbPath };
    if (!cur.stores[domain]) cur.stores[domain] = dbPath;
    byKey.set(k, cur);
  };

  // Configuration layout: sources/<sourceId>/<slot>/stores/<domain>.sqlite.
  const sourcesDir = safeDir(join(dataDir, 'sources'));
  if (sourcesDir) {
    for (const srcDir of readdirSync(sourcesDir).sort()) {
      const spec = findV1SourceSpec(srcDir);
      const srcPath = spec ? safeDir(join(sourcesDir, srcDir)) : null;
      if (!spec || !srcPath) continue;
      for (const slot of readdirSync(srcPath).sort()) {
        const storesDir = safeDir(join(srcPath, slot, 'stores'));
        if (!storesDir) continue;
        const recPath = safeFile(join(srcPath, slot, 'raw', 'x-reconcile.sqlite'));
        for (const file of readdirSync(storesDir).sort()) {
          const parsed = parseStoreFile(file);
          const realStore = parsed ? safeFile(join(storesDir, file)) : null;
          if (parsed && realStore)
            add(spec, slot, parsed.family, parsed.domain, realStore, recPath, storesDir);
        }
      }
    }
  }

  for (const [file, id, domain] of LEGACY_FILES) {
    const spec = findV1SourceSpec(id);
    const full = spec ? safeFile(join(dataDir, file)) : null;
    if (spec && full) add(spec, 'legacy', null, domain, full);
  }

  const archiveSpec = findV1SourceSpec('archive.imports');
  const realDataDir = safeDir(dataDir);
  if (archiveSpec && realDataDir) {
    const matched: string[] = [];
    forEachDirName(realDataDir, (file) => {
      if (LEGACY_ARCHIVE_RE.test(file)) matched.push(file);
    });
    for (const file of matched.sort()) {
      const m = LEGACY_ARCHIVE_RE.exec(file);
      const full = m ? safeFile(join(realDataDir, file)) : null;
      if (m && full) {
        const dom: V1TrustDomainName =
          m[2] === 'internal' ? 'internal' : m[2] === 'public' ? 'public_safe' : 'secure_local';
        add(archiveSpec, 'legacy', m[1]!, dom, full);
      }
    }
  }

  const waSpec = findV1SourceSpec(V1_LEGACY_WHATSAPP_SOURCE_ID);
  if (waSpec) {
    const waDirs = [
      dataDir,
      join(dataDir, 'whatsapp-live'),
      ...(options.whatsappStateDir ? [options.whatsappStateDir] : []),
      ...resolved.whatsappLegacyDirs,
      ...(options.extraWhatsappDirs ?? []),
    ];
    for (const dir of waDirs) {
      for (const [file, dom] of LEGACY_WA) {
        const full = safeFile(join(dir, file));
        if (full) add(waSpec, 'legacy', null, dom, full);
      }
    }
  }

  return [...byKey.values()].map((e) => {
    const sidecars = (suffix: string): string[] => {
      const seen = new Set<string>();
      for (const d of ALL_DOMAINS) {
        for (const p of [
          e.stores[d] ? `${e.stores[d]!.replace(/\.sqlite$/, '')}${suffix}` : null,
          e.storesDir ? join(e.storesDir, `${e.family ? `${e.family}.` : ''}${d}${suffix}`) : null,
        ]) {
          const ok = p ? safeFile(p) : null;
          if (ok) seen.add(ok);
        }
      }
      return [...seen];
    };
    const [ledgerPaths, snifferPaths, secretLocationsPaths] = [
      sidecars('.tier-ledger.sqlite'),
      sidecars('.tier-sniffer.sqlite'),
      sidecars('.secret-locations.sqlite'),
    ];
    return {
      spec: e.spec,
      slot: e.slot,
      family: e.family,
      stores: e.stores,
      ledgerPath: ledgerPaths[0] ?? null,
      snifferPath: snifferPaths[0] ?? null,
      secretLocationsPath: secretLocationsPaths[0] ?? null,
      ledgerPaths,
      snifferPaths,
      secretLocationsPaths,
      reconcileDbPath: e.reconcileDbPath,
    };
  });
}

export function inferV2MediaKind(
  mimeType: string | null,
  spec: V1SourceSpec,
  family: string | null,
): MediaKind {
  const m = (mimeType ?? '').toLowerCase();
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m === 'message/rfc822') return 'email';
  if (
    m === 'application/pdf' ||
    m.startsWith('application/vnd.') ||
    m === 'application/octet-stream'
  )
    return 'document';
  if (family === 'email') return 'email';
  if (family === 'chat') return 'text';
  if (family === 'note') return 'document';
  return spec.defaultMediaKind;
}
