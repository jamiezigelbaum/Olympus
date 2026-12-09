/**
 * Standalone read-only SQLite opener and v1 folder-layout tier-set discoverer
 * for grader/test proofs. Zero imports from v2/proving-ground/m0/.
 */
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { V1Domain } from '../../archive/v1-names.ts';

export interface V1TierSet {
  source: string;
  slot: string;
  family: string | null;
  stores: Partial<Record<V1Domain, string>>;
  ledgerPath: string | null;
  snifferPath: string | null;
  secretLocationsPath: string | null;
}

export function openV1ReadOnly(dbPath: string): Database {
  if (!existsSync(dbPath)) {
    throw new Error(`sqlite_missing:${dbPath}`);
  }
  try {
    const db = new Database(dbPath, { readonly: true, create: false });
    db.exec('PRAGMA query_only = ON;');
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch {
    const encoded = encodeURI(dbPath).replace(/\?/g, '%3F').replace(/#/g, '%23');
    const db = new Database(`file:${encoded}?mode=ro&immutable=1`, {
      readonly: true,
      create: false,
    });
    db.exec('PRAGMA query_only = ON;');
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  }
}

function parseStoreName(file: string): { family: string | null; domain: V1Domain } | null {
  if (
    !file.endsWith('.sqlite') ||
    file.endsWith('.tier-ledger.sqlite') ||
    file.endsWith('.tier-sniffer.sqlite') ||
    file.endsWith('.secret-locations.sqlite')
  ) {
    return null;
  }
  const parts = file.slice(0, -'.sqlite'.length).split('.');
  const tier = parts[parts.length - 1];
  if (tier !== 'public_safe' && tier !== 'internal' && tier !== 'secure_local') {
    return null;
  }
  if (parts.length === 1) {
    return { family: null, domain: tier };
  }
  if (parts.length === 2) {
    return { family: parts[0]!, domain: tier };
  }
  return null;
}

export function discoverV1TierSets(dataDir: string): V1TierSet[] {
  const byKey = new Map<string, V1TierSet>();
  const sourcesDir = join(dataDir, 'sources');
  if (!existsSync(sourcesDir) || !statSync(sourcesDir).isDirectory()) {
    return [];
  }
  for (const source of readdirSync(sourcesDir).sort()) {
    const sourcePath = join(sourcesDir, source);
    if (!statSync(sourcePath).isDirectory()) {
      continue;
    }
    for (const slot of readdirSync(sourcePath).sort()) {
      const storesDir = join(sourcePath, slot, 'stores');
      if (!existsSync(storesDir) || !statSync(storesDir).isDirectory()) {
        continue;
      }
      for (const file of readdirSync(storesDir).sort()) {
        const parsed = parseStoreName(file);
        if (!parsed) {
          continue;
        }
        const key = `${source}::${slot}::${parsed.family ?? ''}`;
        let set = byKey.get(key);
        if (!set) {
          set = {
            source,
            slot,
            family: parsed.family,
            stores: {},
            ledgerPath: null,
            snifferPath: null,
            secretLocationsPath: null,
          };
          byKey.set(key, set);
        }
        set.stores[parsed.domain] = join(storesDir, file);
      }
    }
  }
  const sets = [...byKey.values()];
  for (const set of sets) {
    const ordered = [set.stores.secure_local, set.stores.internal, set.stores.public_safe].filter(
      (p): p is string => Boolean(p),
    );
    for (const dbPath of ordered) {
      const base = dbPath.slice(0, -'.sqlite'.length);
      if (!set.ledgerPath && existsSync(`${base}.tier-ledger.sqlite`)) {
        set.ledgerPath = `${base}.tier-ledger.sqlite`;
      }
      if (!set.snifferPath && existsSync(`${base}.tier-sniffer.sqlite`)) {
        set.snifferPath = `${base}.tier-sniffer.sqlite`;
      }
      if (!set.secretLocationsPath && existsSync(`${base}.secret-locations.sqlite`)) {
        set.secretLocationsPath = `${base}.secret-locations.sqlite`;
      }
    }
  }
  return sets;
}
