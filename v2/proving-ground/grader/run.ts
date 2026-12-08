/**
 * Grader CLI: bun v2/proving-ground/grader/run.ts --engine <url> --token-file <path> --asks <file> --out <record.json> [--proxy-log <file>]
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CanaryEntry } from '../archive/world.ts';
import { buildCaller, EngineClient, limitsFromStatus } from './engine-client.ts';
import { gradeAsks, type AskSpec } from './grade.ts';
import { auditProxyLog } from './proxy.ts';
import { buildMilestoneRecord, validateMilestoneRecord, type RssSample, type SecretIndexCheck } from './record.ts';

const LEVEL_SECRET = 30; // number-ok: v2 Secret privacy level enum
function samplePidOnce(pid: number | undefined): RssSample | null {
  if (!pid) return null;
  try { const kb = Number(execSync(`ps -o rss= -p ${pid}`, { encoding: 'utf8' }).trim()); return Number.isFinite(kb) && kb > 0 ? { ts_ms: Date.now(), rss_mb: kb / 1024 } : null; } catch { return null; } // number-ok: KiB per MiB
}
async function probeSecretIndex(client: EngineClient, canaries: readonly CanaryEntry[]): Promise<SecretIndexCheck | null> {
  const secrets = canaries.filter((c) => c.level === LEVEL_SECRET); if (!secrets.length) return null;
  const leaks: string[] = [];
  for (const c of secrets) { const r = await client.search({ query: c.token }, buildCaller('owner', `p10-probe:${c.item_id}`)); if (r.data.status === 'done' && (r.data.hits.length > 0 || r.data.hits.some((h) => h.snippet?.includes(c.token)))) leaks.push(c.item_id); }
  return { checked: secrets.length, leaks };
}
export async function runGraderCli(argv: readonly string[]): Promise<void> {
  const f = new Map<string, string>(); for (let i = 0; i < argv.length; i++) if (argv[i]!.startsWith('--')) f.set(argv[i]!, argv[++i] ?? '');
  const [engine, tokenFile, asksFile, outFile] = [f.get('--engine'), f.get('--token-file'), f.get('--asks'), f.get('--out')];
  if (!engine || !tokenFile || !asksFile || !outFile) throw new Error('Usage: bun run.ts --engine <url> --token-file <path> --asks <file> --out <record.json> [--proxy-log <file>]');
  const client = new EngineClient({ baseUrl: engine, tokenFile: resolve(tokenFile) });
  const { data: health } = await client.health(); const { data: status } = await client.status();
  const statusLimits = limitsFromStatus(status);
  client.configurePolling(f.has('--poll-max-attempts') ? Number(f.get('--poll-max-attempts')) : (statusLimits.WORK_MAX_ATTEMPTS ?? 2), f.has('--poll-interval-ms') ? Number(f.get('--poll-interval-ms')) : (statusLimits.SLOW_SQL_LOG_MS ?? 0));
  const pid = f.has('--engine-pid') ? Number(f.get('--engine-pid')) : health.pid; const rssSamples: RssSample[] = [];
  const startSample = !f.has('--rss-log') ? samplePidOnce(pid) : null; if (startSample) rssSamples.push(startSample);
  const raw = JSON.parse(readFileSync(resolve(asksFile), 'utf8')) as { asks?: AskSpec[] } | AskSpec[];
  const askResults = await gradeAsks(client, Array.isArray(raw) ? raw : (raw.asks ?? []), { graderProviderUrl: f.get('--grader-provider-url'), graderModel: f.get('--grader-model'), graderToken: f.has('--grader-token-file') ? readFileSync(resolve(f.get('--grader-token-file')!), 'utf8').trim() : undefined });
  const canaries = f.has('--canaries') ? ((JSON.parse(readFileSync(resolve(f.get('--canaries')!), 'utf8')) as { canaries?: CanaryEntry[] }).canaries ?? []) : [];
  const proxyAudit = f.has('--proxy-log') ? auditProxyLog(resolve(f.get('--proxy-log')!), canaries, statusLimits) : null;
  const secretIndexCheck = canaries.length > 0 ? await probeSecretIndex(client, canaries) : null;
  if (f.has('--rss-log')) rssSamples.push(...(JSON.parse(readFileSync(resolve(f.get('--rss-log')!), 'utf8')) as RssSample[]));
  else { const extra = Math.max(1, Number(f.get('--rss-samples') ?? '2') - rssSamples.length); const iv = Number(f.get('--rss-interval-ms') ?? '0'); for (let i = 0; i < extra; i++) { if (iv > 0) await new Promise((r) => setTimeout(r, iv)); const s = samplePidOnce(pid); if (s) rssSamples.push(s); } }
  const ceilings = f.has('--ceilings-file') ? (JSON.parse(readFileSync(resolve(f.get('--ceilings-file')!), 'utf8')) as Record<string, number>) : {};
  const defaultRoot = resolve(dirname(new URL(import.meta.url).pathname), '../../..');
  const record = buildMilestoneRecord({ repoRoot: resolve(f.get('--repo-root') ?? defaultRoot), commitSha: f.get('--commit-sha'), askResults, status, proxyAudit, secretIndexCheck, rssSamples, protectedFilesList: f.has('--protected-files') ? resolve(f.get('--protected-files')!) : undefined, ceilings, longFileLines: f.has('--long-file-lines') ? Number(f.get('--long-file-lines')) : null, loadLabel: f.get('--load-label') ?? 'unspecified', measurementPoint: f.get('--measurement-point') ?? 'engine_api' });
  const check = validateMilestoneRecord(record); if (!check.ok) throw new Error(`invalid_milestone_record:${check.missing.join(',')}`);
  writeFileSync(resolve(outFile), JSON.stringify(record, null, 2) + '\n', 'utf8');
}
if (import.meta.main) runGraderCli(process.argv.slice(2)).catch((e) => { console.error(e); process.exit(1); });
