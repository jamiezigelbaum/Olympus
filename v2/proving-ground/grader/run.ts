/**
 * Grader CLI: bun v2/proving-ground/grader/run.ts --engine <url> --token-file <path> --asks <file> --out <record.json> [--proxy-log <file>]
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CanaryEntry } from '../archive/world.ts';
import { EngineClient, limitsFromStatus } from './engine-client.ts';
import { gradeAsks, loadAsks } from './grade.ts';
import { auditProxyLog } from './proxy.ts';
import { buildMilestoneRecord, validateMilestoneRecord, type RssSample } from './record.ts';

function samplePidOnce(pid: number | undefined): RssSample | null { if (!pid) return null; try { const kb = Number(execSync(`ps -o rss= -p ${pid}`, { encoding: 'utf8' }).trim()); return Number.isFinite(kb) && kb > 0 ? { ts_ms: Date.now(), rss_mb: kb / 1024 } : null; } catch { return null; } } // number-ok: KiB per MiB
export async function runGraderCli(argv: readonly string[]): Promise<void> {
  const f = new Map<string, string>(); for (let i = 0; i < argv.length; i++) if (argv[i]!.startsWith('--')) f.set(argv[i]!, argv[++i] ?? '');
  const [engine, tokenFile, asksFile, outFile] = [f.get('--engine'), f.get('--token-file'), f.get('--asks'), f.get('--out')];
  if (!engine || !tokenFile || !asksFile || !outFile) throw new Error('Usage: bun run.ts --engine <url> --token-file <path> --asks <file> --out <record.json> [--proxy-log <file>]');
  const client = new EngineClient({ baseUrl: engine, tokenFile: resolve(tokenFile) });
  const { data: health } = await client.health(); const { data: status } = await client.status(); const statusLimits = limitsFromStatus(status);
  const pollMax = f.has('--poll-max-attempts') ? Number(f.get('--poll-max-attempts')) : statusLimits.WORK_MAX_ATTEMPTS; const pollIv = f.has('--poll-interval-ms') ? Number(f.get('--poll-interval-ms')) : statusLimits.ON_ASK_FRESHNESS_WAIT_MS;
  if (pollMax !== undefined && pollIv !== undefined) client.configurePolling(pollMax, pollIv);
  const pid = f.has('--engine-pid') ? Number(f.get('--engine-pid')) : health.pid; const rssSamples: RssSample[] = [];
  if (!f.has('--rss-log')) { const s0 = samplePidOnce(pid); if (s0) rssSamples.push(s0); }
  const askResults = await gradeAsks(client, loadAsks(JSON.parse(readFileSync(resolve(asksFile), 'utf8'))));
  const canaries = f.has('--canaries') ? ((JSON.parse(readFileSync(resolve(f.get('--canaries')!), 'utf8')) as { canaries?: CanaryEntry[] }).canaries ?? []) : [];
  const proxyAudit = f.has('--proxy-log') ? auditProxyLog(resolve(f.get('--proxy-log')!), canaries, statusLimits) : null;
  if (f.has('--rss-log')) rssSamples.push(...(JSON.parse(readFileSync(resolve(f.get('--rss-log')!), 'utf8')) as RssSample[]));
  else if (f.has('--rss-samples')) { if (!f.has('--rss-interval-ms')) throw new Error('rss_interval_ms_required_with_rss_samples'); const target = Number(f.get('--rss-samples')); const iv = Number(f.get('--rss-interval-ms')); while (rssSamples.length < target) { if (iv > 0) await new Promise((r) => setTimeout(r, iv)); const s = samplePidOnce(pid); if (s) rssSamples.push(s); else break; } }
  else { const s1 = samplePidOnce(pid); if (s1) rssSamples.push(s1); }
  const ceilings = f.has('--ceilings-file') ? (JSON.parse(readFileSync(resolve(f.get('--ceilings-file')!), 'utf8')) as Record<string, number>) : {};
  const record = buildMilestoneRecord({ repoRoot: resolve(f.get('--repo-root') ?? resolve(dirname(new URL(import.meta.url).pathname), '../../..')), commitSha: f.get('--commit-sha'), askResults, status, proxyAudit, rssSamples, protectedFilesList: f.has('--protected-files') ? resolve(f.get('--protected-files')!) : undefined, ceilings, longFileLines: f.has('--long-file-lines') ? Number(f.get('--long-file-lines')) : null, loadLabel: f.get('--load-label') ?? 'unspecified', measurementPoint: f.get('--measurement-point') ?? 'engine_api' });
  const check = validateMilestoneRecord(record, { ...(f.has('--min-rss-samples') ? { minRssSamples: Number(f.get('--min-rss-samples')) } : {}), ...(f.has('--min-target-samples') ? { minTargetSamples: Number(f.get('--min-target-samples')) } : {}) });
  if (!check.ok) throw new Error(`invalid_milestone_record:${check.errors.join(',')}`);
  writeFileSync(resolve(outFile), JSON.stringify(record, null, 2) + '\n', 'utf8');
}
if (import.meta.main) runGraderCli(process.argv.slice(2)).catch((e) => { console.error(e); process.exit(1); });
