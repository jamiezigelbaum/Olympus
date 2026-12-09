/**
 * Read-only discovery of v1 connector stores, sidecars, and owner tier rules.
 *
 * Learns paths strictly from v1's layout rules (`src/core/olympus-layout.ts`
 * and `src/workers/classification/tier-ledger-path.ts`) without importing v1.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { SOURCE_IDS } from './schemas.ts';

export type V1TrustDomain = 'public_safe' | 'internal' | 'secure_local';
export type KnownSourceId = (typeof SOURCE_IDS)[number];

export interface V1StoreFile {
  source: KnownSourceId;
  slot: string;
  family: string | null; // non-null for archive.imports (<family>.<tier>.sqlite)
  trustDomain: V1TrustDomain;
  dbPath: string;
}

export interface V1TierSet {
  source: KnownSourceId;
  slot: string;
  family: string | null;
  stores: Partial<Record<V1TrustDomain, string>>;
  ledgerPath: string | null;
  snifferPath: string | null;
  secretLocationsPath: string | null;
}

export interface V1OwnerTierRule {
  id: string;
  source?: string;
  match: {
    pathPrefix?: string;
    folderKey?: string;
    chat?: string;
    label?: string;
    sender?: string;
    source?: string;
  };
  tier: 'public' | 'private' | 'secure' | 'secrets';
  strength?: 'prior' | 'force';
}

const KNOWN_SOURCES = new Set<string>(SOURCE_IDS);

export function normalizeSourceId(raw: string): KnownSourceId {
  return KNOWN_SOURCES.has(raw) ? (raw as KnownSourceId) : 'unknown';
}

function sidecarBase(dbPath: string): string {
  return dbPath.endsWith('.sqlite') ? dbPath.slice(0, -'.sqlite'.length) : dbPath;
}

function findSidecars(stores: Partial<Record<V1TrustDomain, string>>): {
  ledgerPath: string | null;
  snifferPath: string | null;
  secretLocationsPath: string | null;
} {
  // Sidecars sit beside secure_local first, else internal/public_safe.
  const ordered = [stores.secure_local, stores.internal, stores.public_safe].filter(
    (p): p is string => Boolean(p),
  );
  let ledgerPath: string | null = null;
  let snifferPath: string | null = null;
  let secretLocationsPath: string | null = null;
  for (const dbPath of ordered) {
    const base = sidecarBase(dbPath);
    if (!ledgerPath && existsSync(`${base}.tier-ledger.sqlite`)) ledgerPath = `${base}.tier-ledger.sqlite`;
    if (!snifferPath && existsSync(`${base}.tier-sniffer.sqlite`)) snifferPath = `${base}.tier-sniffer.sqlite`;
    if (!secretLocationsPath && existsSync(`${base}.secret-locations.sqlite`)) {
      secretLocationsPath = `${base}.secret-locations.sqlite`;
    }
  }
  return { ledgerPath, snifferPath, secretLocationsPath };
}

function parseFolderStoreName(filename: string): { family: string | null; trustDomain: V1TrustDomain } | null {
  if (!filename.endsWith('.sqlite')) return null;
  if (
    filename.endsWith('.tier-ledger.sqlite') ||
    filename.endsWith('.tier-sniffer.sqlite') ||
    filename.endsWith('.secret-locations.sqlite')
  ) {
    return null;
  }
  const stem = filename.slice(0, -'.sqlite'.length);
  const parts = stem.split('.');
  const tier = parts[parts.length - 1];
  if (tier !== 'public_safe' && tier !== 'internal' && tier !== 'secure_local') return null;
  if (parts.length === 1) return { family: null, trustDomain: tier };
  if (parts.length === 2) return { family: parts[0]!, trustDomain: tier };
  return null;
}

const LEGACY_FILE_MAP: Array<{ file: string; source: KnownSourceId; trustDomain: V1TrustDomain }> = [
  { file: 'gmail-connector-store.sqlite', source: 'gmail.email', trustDomain: 'internal' },
  { file: 'gmail-secure-connector-store.sqlite', source: 'gmail.email', trustDomain: 'secure_local' },
  { file: 'gmail-public-connector-store.sqlite', source: 'gmail.email', trustDomain: 'public_safe' },
  { file: 'google-drive-connector-store.sqlite', source: 'google_drive.docs', trustDomain: 'internal' },
  { file: 'google-drive-secure-connector-store.sqlite', source: 'google_drive.docs', trustDomain: 'secure_local' },
  { file: 'google-drive-public-connector-store.sqlite', source: 'google_drive.docs', trustDomain: 'public_safe' },
  { file: 'dropbox-files-connector-store.sqlite', source: 'dropbox.files', trustDomain: 'secure_local' },
  { file: 'dropbox-files-internal-connector-store.sqlite', source: 'dropbox.files', trustDomain: 'internal' },
  { file: 'dropbox-files-public-connector-store.sqlite', source: 'dropbox.files', trustDomain: 'public_safe' },
  { file: 'local-files-connector-store.sqlite', source: 'local.files', trustDomain: 'secure_local' },
  { file: 'local-files-internal-connector-store.sqlite', source: 'local.files', trustDomain: 'internal' },
  { file: 'local-files-public-connector-store.sqlite', source: 'local.files', trustDomain: 'public_safe' },
  { file: 'readwise-connector-store.sqlite', source: 'readwise.library', trustDomain: 'internal' },
  { file: 'readwise-secure-connector-store.sqlite', source: 'readwise.library', trustDomain: 'secure_local' },
  { file: 'x-bookmarks-connector-store.sqlite', source: 'x.bookmarks', trustDomain: 'internal' },
  { file: 'x-bookmarks-secure-connector-store.sqlite', source: 'x.bookmarks', trustDomain: 'secure_local' },
  { file: 'telegram-internal-connector-store.sqlite', source: 'telegram.messages', trustDomain: 'internal' },
  { file: 'telegram-protected-connector-store.sqlite', source: 'telegram.messages', trustDomain: 'secure_local' },
  { file: 'reflect-notes.sqlite', source: 'reflect.notes', trustDomain: 'secure_local' },
  { file: 'roam-notes.sqlite', source: 'roam.notes', trustDomain: 'secure_local' },
];

export function discoverV1TierSets(dataDir: string): V1TierSet[] {
  const byKey = new Map<string, V1TierSet>();

  const addStore = (source: KnownSourceId, slot: string, family: string | null, domain: V1TrustDomain, dbPath: string) => {
    const key = `${source}::${slot}::${family ?? ''}`;
    let set = byKey.get(key);
    if (!set) {
      set = { source, slot, family, stores: {}, ledgerPath: null, snifferPath: null, secretLocationsPath: null };
      byKey.set(key, set);
    }
    set.stores[domain] = dbPath;
  };

  // 1. Folder layout: <dataDir>/sources/<source_id>/<slot>/stores/*.sqlite
  const sourcesDir = join(dataDir, 'sources');
  if (existsSync(sourcesDir) && statSync(sourcesDir).isDirectory()) {
    for (const sourceDir of readdirSync(sourcesDir).sort()) {
      const sourcePath = join(sourcesDir, sourceDir);
      if (!statSync(sourcePath).isDirectory()) continue;
      const source = normalizeSourceId(sourceDir);
      for (const slot of readdirSync(sourcePath).sort()) {
        const storesDir = join(sourcePath, slot, 'stores');
        if (!existsSync(storesDir) || !statSync(storesDir).isDirectory()) continue;
        for (const file of readdirSync(storesDir).sort()) {
          const parsed = parseFolderStoreName(file);
          if (!parsed) continue;
          addStore(source, slot, parsed.family, parsed.trustDomain, join(storesDir, file));
        }
      }
    }
  }

  // 2. Legacy layout directly under <dataDir>
  for (const entry of LEGACY_FILE_MAP) {
    const full = join(dataDir, entry.file);
    if (existsSync(full)) {
      addStore(entry.source, 'legacy', null, entry.trustDomain, full);
    }
  }

  // 3. Populate sidecars for every tier set
  const sets = [...byKey.values()];
  for (const set of sets) {
    const sidecars = findSidecars(set.stores);
    set.ledgerPath = sidecars.ledgerPath;
    set.snifferPath = sidecars.snifferPath;
    set.secretLocationsPath = sidecars.secretLocationsPath;
  }

  return sets;
}

export function discoverAllStoreFiles(dataDir: string): V1StoreFile[] {
  const out: V1StoreFile[] = [];
  for (const set of discoverV1TierSets(dataDir)) {
    for (const domain of ['public_safe', 'internal', 'secure_local'] as const) {
      const dbPath = set.stores[domain];
      if (dbPath) {
        out.push({ source: set.source, slot: set.slot, family: set.family, trustDomain: domain, dbPath });
      }
    }
  }
  return out;
}

export function loadOwnerTierRules(dataDir: string): V1OwnerTierRule[] {
  const candidates = [
    process.env.M0_OLYMPUS_CONFIG_DIR ? join(process.env.M0_OLYMPUS_CONFIG_DIR, 'tier-rules.json') : null,
    join(dataDir, 'olympus-config', 'tier-rules.json'),
    join(dataDir, 'tier-rules.json'),
  ].filter((p): p is string => Boolean(p));

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { rules?: V1OwnerTierRule[] };
      if (Array.isArray(parsed.rules)) return parsed.rules;
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Resolve a photo JPEG inside <dataDir>/media-cache/ by SHA-256 first
 * (because chunks.media_path in Sparta's DB holds Sparta's original absolute path).
 */
export function resolveMediaCachePhoto(dataDir: string, mediaSha256: string | null, mediaPath: string | null): string | null {
  if (mediaSha256 && /^[0-9a-f]{64}$/i.test(mediaSha256)) {
    const byHash = join(dataDir, 'media-cache', `${mediaSha256.toLowerCase()}.jpg`);
    if (existsSync(byHash)) return byHash;
  }
  if (mediaPath) {
    const base = basename(mediaPath);
    const byBase = join(dataDir, 'media-cache', base);
    if (existsSync(byBase)) return byBase;
    // Only use mediaPath directly if it resides inside dataDir.
    if (mediaPath.startsWith(dataDir) && existsSync(mediaPath)) return mediaPath;
  }
  return null;
}

export function findBuiltInEmbeddingPaths(dataDir: string): {
  modelPath: string | null;
  libraryPath: string | null;
  cacheDir: string | null;
} {
  const root = process.env.M0_EMBED_MODELS_DIR || join(dataDir, 'models', 'built-in-embedding');
  if (!existsSync(root)) return { modelPath: null, libraryPath: null, cacheDir: null };

  const modelDir = join(root, 'embeddinggemma-2-litert-24d962e');
  const modelPath = join(modelDir, 'embeddinggemma-2-740m.litertlm');
  const platKey = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  const libName = process.platform === 'darwin' ? 'liblitert-lm.dylib' : 'liblitert-lm.so';

  let libraryPath: string | null = null;
  for (const entry of readdirSync(root)) {
    if (entry.startsWith('litert-lm-') && entry.includes(platKey)) {
      const candidate = join(root, entry, libName);
      if (existsSync(candidate)) {
        libraryPath = candidate;
        break;
      }
    }
  }
  // Also allow explicit library override env for proving-ground layout variations.
  if (!libraryPath && process.env.M0_LITERT_LIB && existsSync(process.env.M0_LITERT_LIB)) {
    libraryPath = process.env.M0_LITERT_LIB;
  }
  const resolvedModel = process.env.M0_LITERT_MODEL && existsSync(process.env.M0_LITERT_MODEL)
    ? process.env.M0_LITERT_MODEL
    : existsSync(modelPath) ? modelPath : null;

  return {
    modelPath: resolvedModel,
    libraryPath,
    cacheDir: resolvedModel ? join(dirname(resolvedModel), 'cache') : null,
  };
}
