// Declarative table of all ten v1 sources and read-only store/sidecar discovery.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConversationKind, GroupingKind, MediaKind } from '@olympus/memory-core';
import { V1_LEGACY_WHATSAPP_SOURCE_ID } from './v1-levels.ts';

export type V1TrustDomainName = 'public_safe' | 'internal' | 'secure_local';
export interface V1SourceSpec { readonly v1SourceId: string; readonly v2Source: string; readonly defaultPart: string; readonly v1Provider: string; readonly defaultMediaKind: MediaKind; readonly defaultConversationKind: ConversationKind; readonly groupingKind: GroupingKind; }
export interface V1TierSet { readonly spec: V1SourceSpec; readonly slot: string; readonly family: string | null; readonly stores: Partial<Record<V1TrustDomainName, string>>; readonly ledgerPath: string | null; readonly snifferPath: string | null; readonly secretLocationsPath: string | null; readonly reconcileDbPath: string | null; }
export interface V1DiscoverOptions { readonly whatsappStateDir?: string; }

const SOURCE_ROWS: readonly [string, string, string, string, MediaKind, ConversationKind, GroupingKind][] = [
  ['x.bookmarks', 'x', 'bookmarks', 'x', 'bookmark', 'channel', 'folder'], [V1_LEGACY_WHATSAPP_SOURCE_ID, 'whatsapp', 'messages', 'whatsapp', 'text', 'dm', 'folder'],
  ['telegram.messages', 'telegram', 'messages', 'telegram', 'text', 'dm', 'folder'], ['readwise.library', 'readwise', 'library', 'readwise', 'bookmark', 'channel', 'tag'],
  ['gmail.email', 'gmail', 'email', 'gmail', 'email', 'thread', 'label'], ['google_drive.docs', 'gdrive', 'docs', 'google_drive', 'document', 'channel', 'folder'],
  ['dropbox.files', 'dropbox', 'files', 'dropbox', 'document', 'channel', 'folder'], ['evernote.notes', 'evernote', 'notes', 'evernote', 'document', 'channel', 'notebook'],
  ['local.files', 'local-files', 'files', 'local_files', 'document', 'channel', 'folder'], ['archive.imports', 'archive-imports', 'note', 'archive', 'document', 'thread', 'folder'],
];
export const V1_SOURCE_TABLE: readonly V1SourceSpec[] = Object.freeze(SOURCE_ROWS.map(([v1SourceId, v2Source, defaultPart, v1Provider, defaultMediaKind, defaultConversationKind, groupingKind]) => ({ v1SourceId, v2Source, defaultPart, v1Provider, defaultMediaKind, defaultConversationKind, groupingKind })));
const SPEC_BY_V1_ID = new Map<string, V1SourceSpec>(V1_SOURCE_TABLE.map((s) => [s.v1SourceId, s]));
export const findV1SourceSpec = (v1SourceId: string): V1SourceSpec | undefined => SPEC_BY_V1_ID.get(v1SourceId);

const LEGACY_FILES: readonly [string, string, V1TrustDomainName][] = [
  ['gmail-connector-store.sqlite', 'gmail.email', 'internal'], ['gmail-secure-connector-store.sqlite', 'gmail.email', 'secure_local'], ['gmail-public-connector-store.sqlite', 'gmail.email', 'public_safe'],
  ['google-drive-connector-store.sqlite', 'google_drive.docs', 'internal'], ['google-drive-secure-connector-store.sqlite', 'google_drive.docs', 'secure_local'], ['google-drive-public-connector-store.sqlite', 'google_drive.docs', 'public_safe'],
  ['dropbox-files-connector-store.sqlite', 'dropbox.files', 'secure_local'], ['dropbox-files-internal-connector-store.sqlite', 'dropbox.files', 'internal'], ['dropbox-files-public-connector-store.sqlite', 'dropbox.files', 'public_safe'],
  ['local-files-connector-store.sqlite', 'local.files', 'secure_local'], ['local-files-internal-connector-store.sqlite', 'local.files', 'internal'], ['local-files-public-connector-store.sqlite', 'local.files', 'public_safe'],
  ['readwise-connector-store.sqlite', 'readwise.library', 'internal'], ['readwise-secure-connector-store.sqlite', 'readwise.library', 'secure_local'],
  ['x-bookmarks-connector-store.sqlite', 'x.bookmarks', 'internal'], ['x-bookmarks-secure-connector-store.sqlite', 'x.bookmarks', 'secure_local'],
  ['telegram-internal-connector-store.sqlite', 'telegram.messages', 'internal'], ['telegram-protected-connector-store.sqlite', 'telegram.messages', 'secure_local'],
];
const LEGACY_ARCHIVE_RE = /^archive-([a-z0-9_]+?)(?:-(internal|public))?-connector-store\.sqlite$/;
const LEGACY_WA_FILES: readonly [string, V1TrustDomainName][] = [['connector-store.db', 'secure_local'], ['connector-store-internal.db', 'internal']];

export function inferHomeFromV1DataDir(dataDir: string): { readonly home: string; readonly standaloneLinux: boolean } | null {
  const posix = resolve(dataDir).replace(/\\/g, '/').replace(/\/+$/, '');
  if (posix.endsWith('/.local/share/openclaw/olympus')) return { home: resolve(dataDir, '../../../..'), standaloneLinux: false };
  if (posix.endsWith('/.local/share/olympus')) return { home: resolve(dataDir, '../../..'), standaloneLinux: true };
  return null;
}

function parseStoreFile(file: string): { family: string | null; domain: V1TrustDomainName } | null {
  if (!file.endsWith('.sqlite') || /\.(?:tier-ledger|tier-sniffer|secret-locations)\.sqlite$/.test(file)) return null;
  const parts = file.slice(0, -'.sqlite'.length).split('.'), tail = parts[parts.length - 1];
  if (tail !== 'public_safe' && tail !== 'internal' && tail !== 'secure_local') return null;
  return parts.length === 1 ? { family: null, domain: tail } : parts.length === 2 ? { family: parts[0]!, domain: tail } : null;
}

export function discoverV1TierSets(dataDir: string, options: V1DiscoverOptions = {}): V1TierSet[] {
  const byKey = new Map<string, { spec: V1SourceSpec; slot: string; family: string | null; stores: Partial<Record<V1TrustDomainName, string>>; reconcileDbPath: string | null }>();
  const add = (spec: V1SourceSpec, slot: string, family: string | null, domain: V1TrustDomainName, dbPath: string, reconcileDbPath: string | null) => {
    const k = `${spec.v1SourceId}\0${slot}\0${family ?? ''}`; const e = byKey.get(k) ?? { spec, slot, family, stores: {}, reconcileDbPath };
    if (!e.stores[domain]) e.stores[domain] = dbPath;
    byKey.set(k, e);
  };
  const sourcesDir = join(dataDir, 'sources');
  if (existsSync(sourcesDir) && statSync(sourcesDir).isDirectory()) for (const sourceDir of readdirSync(sourcesDir).sort()) {
    const spec = findV1SourceSpec(sourceDir), sourcePath = join(sourcesDir, sourceDir);
    if (!spec || !statSync(sourcePath).isDirectory()) continue;
    for (const slot of readdirSync(sourcePath).sort()) {
      const storesDir = join(sourcePath, slot, 'stores');
      if (!existsSync(storesDir) || !statSync(storesDir).isDirectory()) continue;
      const rec = join(sourcePath, slot, 'raw', 'x-reconcile.sqlite');
      for (const file of readdirSync(storesDir).sort()) { const p = parseStoreFile(file); if (p) add(spec, slot, p.family, p.domain, join(storesDir, file), existsSync(rec) ? rec : null); }
    }
  }
  for (const [file, id, domain] of LEGACY_FILES) { const full = join(dataDir, file), spec = findV1SourceSpec(id); if (spec && existsSync(full)) add(spec, 'legacy', null, domain, full, null); }
  const archiveSpec = findV1SourceSpec('archive.imports');
  if (archiveSpec && existsSync(dataDir) && statSync(dataDir).isDirectory()) for (const file of readdirSync(dataDir).sort()) {
    const m = LEGACY_ARCHIVE_RE.exec(file);
    if (m) add(archiveSpec, 'legacy', m[1]!, m[2] === 'internal' ? 'internal' : m[2] === 'public' ? 'public_safe' : 'secure_local', join(dataDir, file), null);
  }
  const waSpec = findV1SourceSpec(V1_LEGACY_WHATSAPP_SOURCE_ID);
  if (waSpec) {
    const inf = inferHomeFromV1DataDir(dataDir);
    const waDirs = [dataDir, join(dataDir, 'whatsapp-live'), ...(options.whatsappStateDir ? [options.whatsappStateDir] : []), ...(inf && !inf.standaloneLinux ? [join(inf.home, '.local', 'share', 'olympus', 'whatsapp-live')] : [])];
    for (const dir of waDirs) for (const [file, domain] of LEGACY_WA_FILES) { const full = join(dir, file); if (existsSync(full)) add(waSpec, 'legacy', null, domain, full, null); }
  }
  return [...byKey.values()].map((e) => {
    const pick = (sfx: string) => [e.stores.secure_local, e.stores.internal, e.stores.public_safe].filter((p): p is string => Boolean(p)).map((p) => `${p.replace(/\.sqlite$/, '')}${sfx}`).find(existsSync) ?? null;
    return { ...e, ledgerPath: pick('.tier-ledger.sqlite'), snifferPath: pick('.tier-sniffer.sqlite'), secretLocationsPath: pick('.secret-locations.sqlite') };
  });
}

export function inferV2MediaKind(mimeType: string | null, spec: V1SourceSpec, family: string | null): MediaKind {
  const m = (mimeType ?? '').toLowerCase();
  if (m.startsWith('audio/')) return 'audio'; if (m.startsWith('image/')) return 'image'; if (m.startsWith('video/')) return 'video';
  if (m === 'message/rfc822') return 'email';
  if (m === 'application/pdf' || m.startsWith('application/vnd.') || m === 'application/octet-stream') return 'document';
  return family === 'email' ? 'email' : family === 'chat' ? 'text' : family === 'note' ? 'document' : spec.defaultMediaKind;
}
