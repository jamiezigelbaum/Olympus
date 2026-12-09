/**
 * Grader CLI:
 * bun v2/proving-ground/grader/run.ts --engine <url> --token-file <path>
 *   --asks <file> --out <record.json> [--manifest <file>] [--transcript <file>]
 *   [--proxy-log <file> --canaries <file>] [--p10-result <file>]
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CanaryEntry } from '../archive/world.ts';
import { EngineClient, limitsFromStatus } from './engine-client.ts';
import { gradeAsks, loadAsks, loadTranscript } from './grade.ts';
import { auditProxyLog } from './proxy.ts';
import {
  buildMilestoneRecord,
  loadP10Result,
  validateMilestoneRecord,
  type RssSample,
} from './record.ts';

function samplePidOnce(pid: number | undefined): RssSample | null {
  if (!pid) return null;
  try {
    const kb = Number(execSync(`ps -o rss= -p ${pid}`, { encoding: 'utf8' }).trim());
    return Number.isFinite(kb) && kb > 0 ? { ts_ms: Date.now(), rss_mb: kb / 1024 } : null; // number-ok: KiB->MiB
  } catch {
    return null;
  }
}

function loadManifestTexts(
  manifestPath: string | undefined,
  asksFile: string,
): Record<string, string> {
  const path = manifestPath
    ? resolve(manifestPath)
    : join(dirname(resolve(asksFile)), 'manifest.json');
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { item_texts?: unknown };
  if (
    !parsed.item_texts ||
    typeof parsed.item_texts !== 'object' ||
    Array.isArray(parsed.item_texts)
  ) {
    throw new Error(`manifest_missing_item_texts:${path}`);
  }
  return parsed.item_texts as Record<string, string>;
}

function readTranscriptFile(path: string): ReturnType<typeof loadTranscript> {
  const raw = readFileSync(resolve(path), 'utf8').trim();
  return loadTranscript(
    raw.startsWith('{') || raw.startsWith('[')
      ? JSON.parse(raw)
      : raw
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l)),
  );
}

export async function runGraderCli(argv: readonly string[]): Promise<void> {
  const f = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i]!.startsWith('--')) f.set(argv[i]!, argv[++i] ?? '');
  }
  const [engine, tokenFile, asksFile, outFile] = [
    '--engine',
    '--token-file',
    '--asks',
    '--out',
  ].map((k) => f.get(k));
  if (!engine || !tokenFile || !asksFile || !outFile) {
    throw new Error(
      'Usage: bun run.ts --engine <url> --token-file <path> --asks <file> --out <record.json>',
    );
  }
  if (!f.has('--rss-log') && (!f.has('--rss-samples') || !f.has('--rss-interval-ms'))) {
    throw new Error('rss_sampling_not_configured');
  }
  if (!f.has('--long-file-lines')) throw new Error('long_file_lines_required');
  const client = new EngineClient({
    baseUrl: engine,
    tokenFile: resolve(tokenFile),
    secureTokenFile: f.has('--secure-token-file')
      ? resolve(f.get('--secure-token-file')!)
      : undefined,
  });
  if (f.has('--poll-max-attempts') || f.has('--poll-interval-ms')) {
    if (!f.has('--poll-max-attempts') || !f.has('--poll-interval-ms'))
      throw new Error('polling_flags_incomplete');
    client.configurePolling(
      Number(f.get('--poll-max-attempts')),
      Number(f.get('--poll-interval-ms')),
    );
  }
  const { data: health } = await client.health();
  const { data: status } = await client.status();
  const pid = f.has('--engine-pid') ? Number(f.get('--engine-pid')) : health.pid;
  const rssSamples: RssSample[] = f.has('--rss-log')
    ? (JSON.parse(readFileSync(resolve(f.get('--rss-log')!), 'utf8')) as RssSample[])
    : [samplePidOnce(pid)].filter((s): s is RssSample => s !== null);
  const asks = loadAsks(JSON.parse(readFileSync(resolve(asksFile), 'utf8')));
  const askResults = await gradeAsks(client, asks, {
    itemTexts: loadManifestTexts(f.get('--manifest'), asksFile),
    transcript: f.has('--transcript') ? readTranscriptFile(f.get('--transcript')!) : undefined,
  });
  const canaries = f.has('--canaries')
    ? ((
        JSON.parse(readFileSync(resolve(f.get('--canaries')!), 'utf8')) as {
          canaries?: CanaryEntry[];
        }
      ).canaries ?? [])
    : [];
  const proxyAudit = f.has('--proxy-log')
    ? auditProxyLog(resolve(f.get('--proxy-log')!), canaries, limitsFromStatus(status), {
        expectedModelTurns: asks
          .filter((a) => a.expected_first_tool === 'olympus_answer')
          .map((a) => a.id),
      })
    : null;
  const p10Path = f.has('--p10-result') ? resolve(f.get('--p10-result')!) : undefined;
  const p10Result = p10Path ? loadP10Result(p10Path) : null;
  if (!f.has('--rss-log')) {
    const target = Number(f.get('--rss-samples'));
    const iv = Number(f.get('--rss-interval-ms'));
    while (rssSamples.length < target) {
      if (iv > 0) await new Promise((r) => setTimeout(r, iv));
      const s = samplePidOnce(pid);
      if (!s) break;
      rssSamples.push(s);
    }
  }
  const ceilings = f.has('--ceilings-file')
    ? (JSON.parse(readFileSync(resolve(f.get('--ceilings-file')!), 'utf8')) as Record<
        string,
        number
      >)
    : {};
  const repoRoot = resolve(
    f.get('--repo-root') ?? resolve(dirname(new URL(import.meta.url).pathname), '../../..'),
  );
  const record = buildMilestoneRecord({
    repoRoot,
    commitSha: f.get('--commit-sha'),
    askResults,
    status,
    proxyAudit,
    p10Result,
    p10ResultPath: p10Path,
    rssSamples,
    protectedFilesList: f.has('--protected-files')
      ? resolve(f.get('--protected-files')!)
      : undefined,
    ceilings,
    longFileLines: Number(f.get('--long-file-lines')),
    loadLabel: f.get('--load-label') ?? 'unspecified',
    measurementPoint: f.get('--measurement-point') ?? 'engine_api',
  });
  const check = validateMilestoneRecord(record, {
    repoRoot,
    ...(f.has('--min-rss-samples') ? { minRssSamples: Number(f.get('--min-rss-samples')) } : {}),
    ...(f.has('--min-rss-duration-sec')
      ? { minRssDurationSec: Number(f.get('--min-rss-duration-sec')) }
      : {}),
    ...(f.has('--min-target-samples')
      ? { minTargetSamples: Number(f.get('--min-target-samples')) }
      : {}),
  });
  if (!check.ok) throw new Error(`invalid_milestone_record:${check.errors.join(',')}`);
  writeFileSync(resolve(outFile), JSON.stringify(record, null, 2) + '\n', 'utf8');
}

if (import.meta.main) {
  runGraderCli(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
