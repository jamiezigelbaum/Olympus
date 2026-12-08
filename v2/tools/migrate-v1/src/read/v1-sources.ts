// Declarative table of all ten v1 sources and read-only store/sidecar discovery.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConversationKind, GroupingKind, MediaKind } from '@olympus/memory-core';
import { V1_LEGACY_WHATSAPP_SOURCE_ID } from './v1-levels.ts';
import { resolveV1PathInRoots, withV1AllowedRoots } from './v1-sql.ts';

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

export interface V1DiscoverOptions {
  readonly whatsappStateDir?: string;
}

const ALL_DOMAINS: readonly V1TrustDomainName[] = ['secure_local', 'internal', 'public_safe'];

type SourceRow = [string, string, string, string, MediaKind, ConversationKind, GroupingKind];
const SOURCE_ROWS: readonly SourceRow[] = [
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
  SOURCE_ROWS.map(([v1SourceId, v2Source, defaultPart, v1Provider, media, conv, group]) => ({
    v1SourceId,
    v2Source,
    defaultPart,
    v1Provider,
    defaultMediaKind: media,
    defaultConversationKind: conv,
    groupingKind: group,
  })),
);

const SPEC_BY_V1_ID = new Map<string, V1SourceSpec>(
  V1_SOURCE_TABLE.map((s) => [s.v1SourceId, s]),
);

export function findV1SourceSpec(v1SourceId: string): V1SourceSpec | undefined {
  return SPEC_BY_V1_ID.get(v1SourceId);
}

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

const LEGACY_ARCHIVE_RE =
  /^archive-([a-z0-9_]+?)(?:-(internal|public))?-connector-store\.sqlite$/;

const LEGACY_WA_FILES: readonly [string, V1TrustDomainName][] = [
  ['connector-store.db', 'secure_local'],
  ['connector-store-internal.db', 'internal'],
];

export function inferHomeFromV1DataDir(
  dataDir: string,
): { readonly home: string; readonly standaloneLinux: boolean } | null {
  const posix = resolve(dataDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (posix.endsWith('/.local/share/openclaw/olympus')) {
    return { home: resolve(dataDir, '../../../..'), standaloneLinux: false };
  }
  if (posix.endsWith('/.local/share/olympus')) {
    return { home: resolve(dataDir, '../../..'), standaloneLinux: true };
  }
  return null;
}

export function allowedRootsForV1DataDir(dataDir: string): string[] {
  const roots = [dataDir];
  const inf = inferHomeFromV1DataDir(dataDir);
  if (inf) {
    roots.push(join(inf.home, '.olympus'), join(inf.home, '.config', 'olympus'));
    if (!inf.standaloneLinux) {
      roots.push(join(inf.home, '.local', 'share', 'olympus', 'whatsapp-live'));
    }
  }
  return roots;
}

function parseStoreFile(
  file: string,
): { family: string | null; domain: V1TrustDomainName } | null {
  if (
    !file.endsWith('.sqlite') ||
    /\.(?:tier-ledger|tier-sniffer|secret-locations)\.sqlite$/.test(file)
  ) {
    return null;
  }
  const parts = file.slice(0, -'.sqlite'.length).split('.');
  const tail = parts[parts.length - 1];
  if (tail !== 'public_safe' && tail !== 'internal' && tail !== 'secure_local') return null;
  if (parts.length === 1) return { family: null, domain: tail };
  if (parts.length === 2) return { family: parts[0]!, domain: tail };
  return null;
}

function safeDir(dirPath: string): string | null {
  if (!existsSync(dirPath)) return null;
  const real = resolveV1PathInRoots(dirPath);
  return statSync(real).isDirectory() ? real : null;
}

function safeFile(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return resolveV1PathInRoots(filePath);
}

export function discoverV1TierSets(
  dataDir: string,
  options: V1DiscoverOptions = {},
): V1TierSet[] {
  return withV1AllowedRoots(allowedRootsForV1DataDir(dataDir), () => {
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
      reconcileDbPath: string | null,
      storesDir: string | null,
    ) => {
      const k = `${spec.v1SourceId}\0${slot}\0${family ?? ''}`;
      const cur = byKey.get(k) ?? { spec, slot, family, storesDir, stores: {}, reconcileDbPath };
      if (!cur.stores[domain]) cur.stores[domain] = dbPath;
      byKey.set(k, cur);
    };

    const sourcesDir = safeDir(join(dataDir, 'sources'));
    if (sourcesDir) {
      for (const sourceDir of readdirSync(sourcesDir).sort()) {
        const spec = findV1SourceSpec(sourceDir);
        const sourcePath = spec ? safeDir(join(sourcesDir, sourceDir)) : null;
        if (!spec || !sourcePath) continue;
        for (const slot of readdirSync(sourcePath).sort()) {
          const storesDir = safeDir(join(sourcePath, slot, 'stores'));
          if (!storesDir) continue;
          const recPath = safeFile(join(sourcePath, slot, 'raw', 'x-reconcile.sqlite'));
          for (const file of readdirSync(storesDir).sort()) {
            const parsed = parseStoreFile(file);
            if (!parsed) continue;
            const realStore = safeFile(join(storesDir, file));
            if (realStore) {
              add(spec, slot, parsed.family, parsed.domain, realStore, recPath, storesDir);
            }
          }
        }
      }
    }

    for (const [file, id, domain] of LEGACY_FILES) {
      const spec = findV1SourceSpec(id);
      const full = spec ? safeFile(join(dataDir, file)) : null;
      if (spec && full) add(spec, 'legacy', null, domain, full, null, null);
    }

    const archiveSpec = findV1SourceSpec('archive.imports');
    const realDataDir = safeDir(dataDir);
    if (archiveSpec && realDataDir) {
      for (const file of readdirSync(realDataDir).sort()) {
        const m = LEGACY_ARCHIVE_RE.exec(file);
        if (!m) continue;
        const domain: V1TrustDomainName =
          m[2] === 'internal' ? 'internal' : m[2] === 'public' ? 'public_safe' : 'secure_local';
        const full = safeFile(join(realDataDir, file));
        if (full) add(archiveSpec, 'legacy', m[1]!, domain, full, null, null);
      }
    }

    const waSpec = findV1SourceSpec(V1_LEGACY_WHATSAPP_SOURCE_ID);
    if (waSpec) {
      const inf = inferHomeFromV1DataDir(dataDir);
      const waDirs = [
        dataDir,
        join(dataDir, 'whatsapp-live'),
        ...(options.whatsappStateDir ? [options.whatsappStateDir] : []),
        ...(inf && !inf.standaloneLinux
          ? [join(inf.home, '.local', 'share', 'olympus', 'whatsapp-live')]
          : []),
      ];
      for (const dir of waDirs) {
        for (const [file, domain] of LEGACY_WA_FILES) {
          const full = safeFile(join(dir, file));
          if (full) add(waSpec, 'legacy', null, domain, full, null, null);
        }
      }
    }

    return [...byKey.values()].map((entry) => {
      const collectSidecars = (suffix: string): string[] => {
        const seen = new Set<string>();
        const out: string[] = [];
        const tryPush = (candidate: string) => {
          const real = safeFile(candidate);
          if (real && !seen.has(real)) {
            seen.add(real);
            out.push(real);
          }
        };
        for (const domain of ALL_DOMAINS) {
          const storePath = entry.stores[domain];
          if (storePath) tryPush(`${storePath.replace(/\.sqlite$/, '')}${suffix}`);
          if (entry.storesDir) {
            const pfx = entry.family ? `${entry.family}.` : '';
            tryPush(join(entry.storesDir, `${pfx}${domain}${suffix}`));
          }
        }
        return out;
      };
      const ledgerPaths = collectSidecars('.tier-ledger.sqlite');
      const snifferPaths = collectSidecars('.tier-sniffer.sqlite');
      const secretLocationsPaths = collectSidecars('.secret-locations.sqlite');
      return {
        spec: entry.spec,
        slot: entry.slot,
        family: entry.family,
        stores: entry.stores,
        ledgerPath: ledgerPaths[0] ?? null,
        snifferPath: snifferPaths[0] ?? null,
        secretLocationsPath: secretLocationsPaths[0] ?? null,
        ledgerPaths,
        snifferPaths,
        secretLocationsPaths,
        reconcileDbPath: entry.reconcileDbPath,
      };
    });
  });
}

export function inferV2MediaKind(
  mimeType: string | null,
  spec: V1SourceSpec,
  family: string | null,
): MediaKind {
  const mime = (mimeType ?? '').toLowerCase();
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'message/rfc822') return 'email';
  if (
    mime === 'application/pdf' ||
    mime.startsWith('application/vnd.') ||
    mime === 'application/octet-stream'
  ) {
    return 'document';
  }
  if (family === 'email') return 'email';
  if (family === 'chat') return 'text';
  if (family === 'note') return 'document';
  return spec.defaultMediaKind;
}
