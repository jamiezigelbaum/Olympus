/**
 * Grader CLI:
 * bun v2/proving-ground/grader/run.ts --engine <url> --token-file <path> --asks <file> --out <record.json> [--proxy-log <file>]
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CanaryEntry } from '../archive/world.ts';
import { EngineClient } from './engine-client.ts';
import { gradeAsks, type AskSpec } from './grade.ts';
import { auditProxyLog } from './proxy.ts';
import { buildMilestoneRecord, validateMilestoneRecord, type RssSample } from './record.ts';

async function samplePidRss(pid: number | undefined, count: number, intervalMs: number): Promise<RssSample[]> {
  if (!pid || count <= 0) return [];
  const out: RssSample[] = [];
  for (let i = 0; i < count; i++) {
    try { const kb = Number(execSync(`ps -o rss= -p ${pid}`, { encoding: 'utf8' }).trim()); if (Number.isFinite(kb) && kb > 0) out.push({ ts_ms: Date.now(), rss_mb: kb / 1024 }); } catch { /* exited */ }
    if (i + 1 < count && intervalMs > 0) await new Promise((r) => setTimeout(r, intervalMs));
  }
  return out;
}

export async function runGraderCli(argv: readonly string[]): Promise<void> {
  const f = new Map<string, string>(); for (let i = 0; i < argv.length; i++) if (argv[i]!.startsWith('--')) f.set(argv[i]!, argv[++i] ?? '');
  const [engine, tokenFile, asksFile, outFile] = [f.get('--engine'), f.get('--token-file'), f.get('--asks'), f.get('--out')];
  if (!engine || !tokenFile || !asksFile || !outFile) throw new Error('Usage: bun run.ts --engine <url> --token-file <path> --asks <file> --out <record.json> [--proxy-log <file>]');
  const client = new EngineClient({ baseUrl: engine, tokenFile: resolve(tokenFile), pollIntervalMs: f.has('--poll-interval-ms') ? Number(f.get('--poll-interval-ms')) : undefined, pollMaxAttempts: f.has('--poll-max-attempts') ? Number(f.get('--poll-max-attempts')) : undefined });
  await client.health();
  const { data: status } = await client.status();
  const raw = JSON.parse(readFileSync(resolve(asksFile), 'utf8')) as { asks?: AskSpec[] } | AskSpec[];
  const askResults = await gradeAsks(client, Array.isArray(raw) ? raw : (raw.asks ?? []), { graderProviderUrl: f.get('--grader-provider-url'), graderModel: f.get('--grader-model'), graderToken: f.has('--grader-token-file') ? readFileSync(resolve(f.get('--grader-token-file')!), 'utf8').trim() : undefined });
  const canaries = f.has('--canaries') && existsSync(resolve(f.get('--canaries')!)) ? ((JSON.parse(readFileSync(resolve(f.get('--canaries')!), 'utf8')) as { canaries?: CanaryEntry[] }).canaries ?? []) : [];
  const proxyAudit = f.has('--proxy-log') ? auditProxyLog(resolve(f.get('--proxy-log')!), canaries, status.limits ?? {}) : null;
  const rssSamples = f.has('--rss-log') ? (JSON.parse(readFileSync(resolve(f.get('--rss-log')!), 'utf8')) as RssSample[]) : await samplePidRss(f.has('--engine-pid') ? Number(f.get('--engine-pid')) : status.pid, Number(f.get('--rss-samples') ?? '0'), Number(f.get('--rss-interval-ms') ?? '0'));
  const ceilings = f.has('--ceilings-file') ? (JSON.parse(readFileSync(resolve(f.get('--ceilings-file')!), 'utf8')) as Record<string, number>) : {};
  const record = buildMilestoneRecord({ repoRoot: resolve(f.get('--repo-root') ?? process.cwd()), commitSha: f.get('--commit-sha'), askResults, status, proxyAudit, rssSamples, protectedFilesList: f.has('--protected-files') ? resolve(f.get('--protected-files')!) : undefined, ceilings, longFileLines: f.has('--long-file-lines') ? Number(f.get('--long-file-lines')) : null, loadLabel: f.get('--load-label') ?? 'unspecified', measurementPoint: f.get('--measurement-point') ?? 'engine_api' });
  const check = validateMilestoneRecord(record);
  if (!check.ok) throw new Error(`invalid_milestone_record:${check.missing.join(',')}`);
  writeFileSync(resolve(outFile), JSON.stringify(record, null, 2) + '\n', 'utf8');
}

if (import.meta.main) runGraderCli(process.argv.slice(2)).catch((e) => { console.error(e); process.exit(1); });
