/**
 * M0 Test 4: Long items from v1.
 *
 * Pure read-only SQL over all discovered v1 stores and sidecars.
 * Partitions 100% of active items per source into 9 MECE groups, isolating
 * v1's lowest-level items > 1,200 chars with no owner rule, no manual choice,
 * and lacking a stored chunk_window_verdicts row for at least one window.
 *
 * Vocabulary reminder (verified from v1-archive):
 *   tier_items.metadata_tier / content_tier:
 *     'public'  -> Public (retired lowest)
 *     'private' -> Personal (v1 active lowest level)
 *     'secure'  -> Private (2.0 Secure)
 *     'secrets' -> Secrets (2.0 Secret)
 */
import { createHash } from 'node:crypto';
import {
  detectArch,
  detectDataMode,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type SafeError,
} from '../lib/result-writer.ts';
import { nowMs, round } from '../lib/stats.ts';
import {
  discoverV1TierSets,
  loadOwnerTierRules,
  type KnownSourceId,
  type V1OwnerTierRule,
  type V1TrustDomain,
} from '../lib/v1-discover.ts';
import { columnExists, openV1ReadOnly, tableExists } from '../lib/v1-sql.ts';

const EXCERPT_MAX_CHARS = 1200;

interface SourceBuckets {
  source: KnownSourceId;
  total_active_items: number;
  secrets: number;
  held_or_pending: number;
  private_settled: number;
  lowest_manual_override: number;
  lowest_owner_rule: number;
  lowest_no_text_or_names_only: number;
  lowest_short_lte_1200: number;
  lowest_long_all_windows_verdicted: number;
  lowest_long_missing_window_verdict: number;
  partition_sum_matches: boolean;
  target_total_raw_chars: number;
  target_total_norm_chars: number;
  target_missing_windows_1200: number;
  target_windows_2000: number;
  target_windows_4000: number;
}

function emptyBuckets(source: KnownSourceId): SourceBuckets {
  return {
    source,
    total_active_items: 0,
    secrets: 0,
    held_or_pending: 0,
    private_settled: 0,
    lowest_manual_override: 0,
    lowest_owner_rule: 0,
    lowest_no_text_or_names_only: 0,
    lowest_short_lte_1200: 0,
    lowest_long_all_windows_verdicted: 0,
    lowest_long_missing_window_verdict: 0,
    partition_sum_matches: true,
    target_total_raw_chars: 0,
    target_total_norm_chars: 0,
    target_missing_windows_1200: 0,
    target_windows_2000: 0,
    target_windows_4000: 0,
  };
}

function computeSubjectKey(provider: string, accountScope: string, conv: string, itemId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([provider, accountScope, conv, itemId]))
    .digest('hex');
}

/** Exact surrogate-safe 1,200-char window count matching v1 chunk-release.ts:158-165. */
function countChunkWindows(text: string): number {
  if (!text.trim()) return 0;
  let count = 0;
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + EXCERPT_MAX_CHARS);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end = Math.max(offset + 1, end - 1);
    }
    offset = end;
    count++;
  }
  return count;
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { labels?: unknown }).labels)) {
      return (parsed as { labels: unknown[] }).labels.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

function extractEmailAddr(sender: string | null): string | null {
  if (!sender) return null;
  const m = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(sender);
  return m ? m[0].toLowerCase() : null;
}

function matchesForceLowestRule(
  rules: readonly V1OwnerTierRule[],
  item: {
    provider: string;
    locatorUri: string | null;
    senderLabel: string | null;
    senderId: string | null;
    folderKeys: string[];
    labels: string[];
  },
): boolean {
  for (const r of rules) {
    if (r.strength !== 'force') continue;
    if (r.tier !== 'public' && r.tier !== 'private') continue;
    if (r.source && r.source.toLowerCase() !== item.provider.toLowerCase()) continue;

    const m = r.match;
    if (m.source && m.source.toLowerCase() === item.provider.toLowerCase()) return true;
    if (m.pathPrefix && item.locatorUri) {
      const pfx = m.pathPrefix.trim().toLowerCase().replace(/\/+$/, '');
      const loc = item.locatorUri.trim().toLowerCase();
      if (loc === pfx || loc.startsWith(`${pfx}/`)) return true;
    }
    if (m.folderKey && item.folderKeys.some((k) => k.toLowerCase() === m.folderKey!.toLowerCase())) return true;
    if (m.chat && item.folderKeys.some((k) => k.toLowerCase() === m.chat!.toLowerCase())) return true;
    if (m.label && item.labels.some((l) => l.toLowerCase() === m.label!.toLowerCase())) return true;
    if (m.sender) {
      const addr = extractEmailAddr(item.senderLabel) ?? extractEmailAddr(item.senderId);
      const target = m.sender.trim().toLowerCase();
      if (addr) {
        if (target.startsWith('@')) {
          const dom = target.slice(1);
          const addrDom = addr.split('@')[1] ?? '';
          if (addrDom === dom || addrDom.endsWith(`.${dom}`)) return true;
        } else if (addr === target) {
          return true;
        }
      }
    }
  }
  return false;
}

interface StoreItemRec {
  key: string;
  provider: string;
  accountScope: string;
  conv: string;
  itemId: string;
  trustDomain: V1TrustDomain;
  locatorUri: string | null;
  senderLabel: string | null;
  senderId: string | null;
  folderKeys: string[];
  labels: string[];
  chunks: Array<{ chunkIndex: number; text: string; contentHash: string }>;
}

interface LedgerRow {
  metadata_tier: string;
  content_tier: string;
  target_metadata_tier: string | null;
  target_content_tier: string | null;
  decided_by: string;
  reasons_json: string;
  metadata_pending: number;
  content_pending: number;
  routed: number;
}

function main(): void {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-4.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const errors: SafeError[] = [];
  const rules = loadOwnerTierRules(dataDir);
  const tierSets = discoverV1TierSets(dataDir);
  const bySource = new Map<KnownSourceId, SourceBuckets>();

  const getBucket = (src: KnownSourceId): SourceBuckets => {
    let b = bySource.get(src);
    if (!b) {
      b = emptyBuckets(src);
      bySource.set(src, b);
    }
    return b;
  };

  for (const set of tierSets) {
    const bucket = getBucket(set.source);
    const ledgerMap = new Map<string, LedgerRow>();
    const activeCopyDomains = new Map<string, Set<V1TrustDomain>>();
    const overrideTierMap = new Map<string, string>();
    const writeIntentKindMap = new Map<string, string>();
    const secretOnlyKeys = new Set<string>();
    const windowVerdictsMap = new Map<string, Set<number>>(); // `${subject_key}::${content_hash}` -> Set<window_index>

    // 1. Read ledger sidecar
    if (set.ledgerPath) {
      try {
        const ldb = openV1ReadOnly(set.ledgerPath);
        try {
          if (tableExists(ldb, 'tier_items')) {
            const rows = ldb
              .query(
                `SELECT provider, account_scope, conversation_key, provider_item_id,
                        metadata_tier, content_tier, target_metadata_tier, target_content_tier,
                        decided_by, reasons_json, metadata_pending, content_pending, routed
                 FROM tier_items`,
              )
              .all() as Array<LedgerRow & { provider: string; account_scope: string; conversation_key: string; provider_item_id: string }>;
            for (const r of rows) {
              const k = `${r.provider}\0${r.account_scope}\0${r.conversation_key}\0${r.provider_item_id}`;
              ledgerMap.set(k, r);
            }
          }
          if (tableExists(ldb, 'tier_copies')) {
            const copies = ldb
              .query(
                `SELECT provider, account_scope, conversation_key, provider_item_id, trust_domain
                 FROM tier_copies
                 WHERE copy_state = 'current' AND layers IN ('content', 'both')`,
              )
              .all() as Array<{ provider: string; account_scope: string; conversation_key: string; provider_item_id: string; trust_domain: V1TrustDomain }>;
            for (const c of copies) {
              const k = `${c.provider}\0${c.account_scope}\0${c.conversation_key}\0${c.provider_item_id}`;
              let s = activeCopyDomains.get(k);
              if (!s) {
                s = new Set();
                activeCopyDomains.set(k, s);
              }
              s.add(c.trust_domain);
            }
          }
          if (tableExists(ldb, 'tier_overrides')) {
            const overrides = ldb
              .query(
                `SELECT provider, account_scope, conversation_key, provider_item_id, override_json
                 FROM tier_overrides`,
              )
              .all() as Array<{ provider: string; account_scope: string; conversation_key: string; provider_item_id: string; override_json: string }>;
            for (const o of overrides) {
              const k = `${o.provider}\0${o.account_scope}\0${o.conversation_key}\0${o.provider_item_id}`;
              try {
                const parsed = JSON.parse(o.override_json) as { kind?: string; tier?: string };
                if (parsed.kind === 'tier' && typeof parsed.tier === 'string') {
                  overrideTierMap.set(k, parsed.tier);
                }
              } catch {
                // ignore
              }
            }
          }
          if (tableExists(ldb, 'tier_write_intents')) {
            const intents = ldb
              .query(
                `SELECT provider, account_scope, conversation_key, provider_item_id, kind
                 FROM tier_write_intents`,
              )
              .all() as Array<{ provider: string; account_scope: string; conversation_key: string; provider_item_id: string; kind: string }>;
            for (const w of intents) {
              const k = `${w.provider}\0${w.account_scope}\0${w.conversation_key}\0${w.provider_item_id}`;
              writeIntentKindMap.set(k, w.kind);
            }
          }
        } finally {
          ldb.close();
        }
      } catch (err) {
        localLog(outDir, '4', `ledger open error (${set.source}): ${String(err)}`);
        errors.push(makeError('sqlite_open_failed', 'tests/test-4.ts', 214));
      }
    }

    // 2. Read sniffer sidecar window verdicts
    if (set.snifferPath) {
      try {
        const sdb = openV1ReadOnly(set.snifferPath);
        try {
          if (tableExists(sdb, 'chunk_window_verdicts')) {
            const wrows = sdb
              .query(`SELECT subject_key, content_hash, window_index FROM chunk_window_verdicts`)
              .all() as Array<{ subject_key: string; content_hash: string; window_index: number }>;
            for (const w of wrows) {
              const wk = `${w.subject_key}::${w.content_hash}`;
              let ws = windowVerdictsMap.get(wk);
              if (!ws) {
                ws = new Set();
                windowVerdictsMap.set(wk, ws);
              }
              ws.add(w.window_index);
            }
          }
        } finally {
          sdb.close();
        }
      } catch (err) {
        localLog(outDir, '4', `sniffer open error (${set.source}): ${String(err)}`);
        errors.push(makeError('sqlite_open_failed', 'tests/test-4.ts', 284));
      }
    }

    // 3. Read secret-locations sidecar
    if (set.secretLocationsPath) {
      try {
        const xdb = openV1ReadOnly(set.secretLocationsPath);
        try {
          if (tableExists(xdb, 'secret_locations')) {
            const srows = xdb
              .query(`SELECT provider, account_scope, conversation_key, provider_item_id FROM secret_locations`)
              .all() as Array<{ provider: string; account_scope: string; conversation_key: string; provider_item_id: string }>;
            for (const s of srows) {
              secretOnlyKeys.add(`${s.provider}\0${s.account_scope}\0${s.conversation_key}\0${s.provider_item_id}`);
            }
          }
        } finally {
          xdb.close();
        }
      } catch (err) {
        localLog(outDir, '4', `secrets open error (${set.source}): ${String(err)}`);
        errors.push(makeError('sqlite_open_failed', 'tests/test-4.ts', 311));
      }
    }

    // 4. Read all physical stores in this tier set and deduplicate to active content copy per canonical key
    const itemsByKey = new Map<string, StoreItemRec>();
    const domainPriority: Record<V1TrustDomain, number> = { public_safe: 1, internal: 2, secure_local: 3 };

    for (const domain of ['public_safe', 'internal', 'secure_local'] as const) {
      const dbPath = set.stores[domain];
      if (!dbPath) continue;
      try {
        const db = openV1ReadOnly(dbPath);
        try {
          if (!tableExists(db, 'items')) continue;
          const hasNormConv = columnExists(db, 'items', 'normalized_conversation');
          const hasSenderLabel = columnExists(db, 'items', 'sender_label');
          const hasSenderId = columnExists(db, 'items', 'sender_id');
          const hasFolders = columnExists(db, 'items', 'source_scope_folder_keys_json');
          const hasLabels = columnExists(db, 'items', 'classification_labels_json');

          const convExpr = hasNormConv ? 'normalized_conversation' : "COALESCE(provider_conversation_id, '')";
          const iRows = db
            .query(
              `SELECT item_pk, provider, account_scope, ${convExpr} AS conv, provider_item_id,
                      locator_uri,
                      ${hasSenderLabel ? 'sender_label' : 'NULL AS sender_label'},
                      ${hasSenderId ? 'sender_id' : 'NULL AS sender_id'},
                      ${hasFolders ? 'source_scope_folder_keys_json' : 'NULL AS source_scope_folder_keys_json'},
                      ${hasLabels ? 'classification_labels_json' : 'NULL AS classification_labels_json'}
               FROM items
               WHERE tombstoned = 0`,
            )
            .all() as Array<{
              item_pk: number;
              provider: string;
              account_scope: string;
              conv: string;
              provider_item_id: string;
              locator_uri: string | null;
              sender_label: string | null;
              sender_id: string | null;
              source_scope_folder_keys_json: string | null;
              classification_labels_json: string | null;
            }>;

          const chunksByItemPk = new Map<number, Array<{ chunkIndex: number; text: string; contentHash: string }>>();
          if (tableExists(db, 'chunks')) {
            const cRows = db
              .query(`SELECT item_pk, chunk_index, bounded_text, content_hash FROM chunks ORDER BY item_pk, chunk_index ASC`)
              .all() as Array<{ item_pk: number; chunk_index: number; bounded_text: string; content_hash: string }>;
            for (const c of cRows) {
              let arr = chunksByItemPk.get(c.item_pk);
              if (!arr) {
                arr = [];
                chunksByItemPk.set(c.item_pk, arr);
              }
              arr.push({ chunkIndex: c.chunk_index, text: c.bounded_text, contentHash: c.content_hash });
            }
          }

          for (const row of iRows) {
            const k = `${row.provider}\0${row.account_scope}\0${row.conv}\0${row.provider_item_id}`;
            const ledger = ledgerMap.get(k);
            // If routed in ledger, honor tier_copies current content domain
            if (ledger && ledger.routed === 1) {
              const domains = activeCopyDomains.get(k);
              if (domains && domains.size > 0 && !domains.has(domain)) continue;
            }
            const existing = itemsByKey.get(k);
            // If same item appears in two stores (unrouted/duplicate), keep higher tier domain (R24b)
            if (existing && domainPriority[existing.trustDomain] > domainPriority[domain]) continue;

            itemsByKey.set(k, {
              key: k,
              provider: row.provider,
              accountScope: row.account_scope,
              conv: row.conv,
              itemId: row.provider_item_id,
              trustDomain: domain,
              locatorUri: row.locator_uri,
              senderLabel: row.sender_label,
              senderId: row.sender_id,
              folderKeys: parseJsonStringArray(row.source_scope_folder_keys_json),
              labels: parseJsonStringArray(row.classification_labels_json),
              chunks: chunksByItemPk.get(row.item_pk) ?? [],
            });
          }
        } finally {
          db.close();
        }
      } catch (err) {
        localLog(outDir, '4', `store open error (${set.source}/${domain}): ${String(err)}`);
        errors.push(makeError('sqlite_open_failed', 'tests/test-4.ts', 339));
      }
    }

    // 5. Partition every canonical item (including secret-only items absent from stores)
    const allKeys = new Set<string>([...itemsByKey.keys(), ...secretOnlyKeys]);
    for (const k of allKeys) {
      const intent = writeIntentKindMap.get(k);
      if (intent === 'deletion') continue;

      const ledger = ledgerMap.get(k);
      const item = itemsByKey.get(k);
      const overrideTier = overrideTierMap.get(k);
      const inSecretsTable = secretOnlyKeys.has(k);

      // Skip ledger-routed items that have no current copy and aren't secrets
      if (!item && !inSecretsTable) continue;

      bucket.total_active_items++;

      const tiers = ledger
        ? [ledger.metadata_tier, ledger.content_tier, ledger.target_metadata_tier ?? '', ledger.target_content_tier ?? '']
        : [];

      // Group 1: Secrets
      if (
        intent === 'secret' ||
        tiers.includes('secrets') ||
        overrideTier === 'secrets' ||
        (inSecretsTable && (!ledger || tiers.includes('secrets')))
      ) {
        bucket.secrets++;
        continue;
      }

      // Group 2: Held / pending
      const reasonsStr = ledger?.reasons_json ?? '[]';
      if (
        ledger &&
        (ledger.metadata_pending === 1 ||
          ledger.content_pending === 1 ||
          reasonsStr.includes('"content:owner_override_secret_review"'))
      ) {
        bucket.held_or_pending++;
        continue;
      }

      // Group 3: Private settled (v1 'secure' / secure_local)
      const isPrivateSettled =
        tiers.includes('secure') ||
        overrideTier === 'secure' ||
        (!ledger && item?.trustDomain === 'secure_local');
      if (isPrivateSettled) {
        bucket.private_settled++;
        continue;
      }

      // Remaining items are at v1's lowest level ('public' or 'private' = Personal)
      // Group 4: Manual override
      if (overrideTier === 'public' || overrideTier === 'private' || ledger?.decided_by === 'override') {
        bucket.lowest_manual_override++;
        continue;
      }

      // Group 5: Owner rule
      const hasOwnerRule =
        ledger?.decided_by === 'owner_rule' ||
        reasonsStr.includes('"metadata:owner_rule:') ||
        (item !== undefined && matchesForceLowestRule(rules, item));
      if (hasOwnerRule) {
        bucket.lowest_owner_rule++;
        continue;
      }

      // Group 6: No text or names-only
      const rawText = item ? item.chunks.map((c) => c.text).join('') : '';
      const normText = rawText.replace(/\s+/g, ' ').trim();
      if (normText.length === 0 || reasonsStr.includes('"content:names_only"')) {
        bucket.lowest_no_text_or_names_only++;
        continue;
      }

      // Group 7: Short <= 1,200 chars
      if (normText.length <= EXCERPT_MAX_CHARS) {
        bucket.lowest_short_lte_1200++;
        continue;
      }

      // Groups 8 & 9: Long (> 1,200 chars) — check per-chunk 1,200-char window coverage
      const subj = item ? computeSubjectKey(item.provider, item.accountScope, item.conv, item.itemId) : '';
      let missingWindows = 0;
      for (const ch of item!.chunks) {
        const wCount = countChunkWindows(ch.text);
        if (wCount === 0) continue;
        const stored = windowVerdictsMap.get(`${subj}::${ch.contentHash}`);
        for (let w = 0; w < wCount; w++) {
          if (!stored || !stored.has(w)) missingWindows++;
        }
      }

      if (missingWindows === 0) {
        bucket.lowest_long_all_windows_verdicted++;
      } else {
        bucket.lowest_long_missing_window_verdict++;
        bucket.target_total_raw_chars += rawText.length;
        bucket.target_total_norm_chars += normText.length;
        bucket.target_missing_windows_1200 += missingWindows;
        bucket.target_windows_2000 += Math.ceil(normText.length / 2000);
        bucket.target_windows_4000 += Math.ceil(normText.length / 4000);
      }
    }
  }

  const sources = [...bySource.values()].sort((a, b) => a.source.localeCompare(b.source));
  const totals = emptyBuckets('unknown');

  for (const s of sources) {
    const sum =
      s.secrets +
      s.held_or_pending +
      s.private_settled +
      s.lowest_manual_override +
      s.lowest_owner_rule +
      s.lowest_no_text_or_names_only +
      s.lowest_short_lte_1200 +
      s.lowest_long_all_windows_verdicted +
      s.lowest_long_missing_window_verdict;
    s.partition_sum_matches = sum === s.total_active_items;

    totals.total_active_items += s.total_active_items;
    totals.secrets += s.secrets;
    totals.held_or_pending += s.held_or_pending;
    totals.private_settled += s.private_settled;
    totals.lowest_manual_override += s.lowest_manual_override;
    totals.lowest_owner_rule += s.lowest_owner_rule;
    totals.lowest_no_text_or_names_only += s.lowest_no_text_or_names_only;
    totals.lowest_short_lte_1200 += s.lowest_short_lte_1200;
    totals.lowest_long_all_windows_verdicted += s.lowest_long_all_windows_verdicted;
    totals.lowest_long_missing_window_verdict += s.lowest_long_missing_window_verdict;
    totals.target_total_raw_chars += s.target_total_raw_chars;
    totals.target_total_norm_chars += s.target_total_norm_chars;
    totals.target_missing_windows_1200 += s.target_missing_windows_1200;
    totals.target_windows_2000 += s.target_windows_2000;
    totals.target_windows_4000 += s.target_windows_4000;
  }

  const totalSum =
    totals.secrets +
    totals.held_or_pending +
    totals.private_settled +
    totals.lowest_manual_override +
    totals.lowest_owner_rule +
    totals.lowest_no_text_or_names_only +
    totals.lowest_short_lte_1200 +
    totals.lowest_long_all_windows_verdicted +
    totals.lowest_long_missing_window_verdict;
  totals.partition_sum_matches = totalSum === totals.total_active_items;

  const { source: _drop, ...totalsClean } = totals;
  void _drop;

  const payload = {
    test_id: '4' as const,
    status: errors.length === 0 ? ('ok' as const) : ('partial' as const),
    data_mode: detectDataMode(dataDir),
    platform: detectPlatform(),
    arch: detectArch(),
    seed,
    elapsed_ms: round(nowMs() - t0, 2),
    errors,
    excerpt_threshold_chars: EXCERPT_MAX_CHARS,
    owner_rules_loaded: rules.length,
    sources,
    totals: totalsClean,
  };

  writeValidatedResult(outDir, '4', payload);
  console.log(
    `Test 4 complete: ${totalsClean.total_active_items} items across ${sources.length} sources; ` +
      `target long missing-window items=${totalsClean.lowest_long_missing_window_verdict} (${totalsClean.target_total_norm_chars} norm chars)`,
  );
}

main();
