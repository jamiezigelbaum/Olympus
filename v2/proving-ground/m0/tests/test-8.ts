/**
 * M0 Test 8: The file reader bake-off (offline, zero network).
 *
 * 1. Seeded draw of up to 50 files across 7 formats:
 *    scan_pdf, text_pdf, docx, xlsx, pages, keynote, eml.
 * 2. Runs Xberg (@kreuzberg/node) and direct MIT/permissive readers offline
 *    against v1's stored text: length ratio, shared-word rate, latency,
 *    peak RSS, and failures by code.
 * 3. Scans ALL Pages (.pages) and Keynote (.key) files visible in the copy
 *    to measure the exact share carrying QuickLook/Preview.pdf or index.xml.
 * 4. Emits a structured license table in the validated JSON.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { extractFile } from '@kreuzberg/node';
import ExcelJS from 'exceljs';
import { unzipSync } from 'fflate';
import mammoth from 'mammoth';
import PostalMime from 'postal-mime';
import { extractText as unpdfExtractText, getDocumentProxy } from 'unpdf';
import {
  detectArch,
  detectDataMode,
  detectPlatform,
  localLog,
  makeError,
  writeValidatedResult,
  type ErrorCode,
  type SafeError,
} from '../lib/result-writer.ts';
import { SeededRng } from '../lib/rng.ts';
import type { FILE_FORMATS_8, LICENSES_8, READERS_8 } from '../lib/schemas.ts';
import { minVal, nowMs, peakRssMb, percentile, round, sharedWordRate } from '../lib/stats.ts';
import { discoverAllStoreFiles } from '../lib/v1-discover.ts';
import { openV1ReadOnly, tableExists } from '../lib/v1-sql.ts';

type FileFormat = (typeof FILE_FORMATS_8)[number];
type ReaderId = (typeof READERS_8)[number];
type LicenseId = (typeof LICENSES_8)[number];

const MAX_FILE_BYTES = 64 * 1024 * 1024;

const LICENSE_TABLE: Array<{ reader: ReaderId; license: LicenseId; mit_compatible: boolean }> = [
  { reader: 'xberg', license: 'MIT', mit_compatible: true },
  { reader: 'pdftotext', license: 'GPL-2.0-or-later', mit_compatible: false },
  { reader: 'unpdf', license: 'MIT', mit_compatible: true },
  { reader: 'pure_ts_pdf', license: 'MIT', mit_compatible: true },
  { reader: 'tesseract', license: 'Apache-2.0', mit_compatible: true },
  { reader: 'macos_vision', license: 'OS-builtin', mit_compatible: true },
  { reader: 'mammoth', license: 'BSD-2-Clause', mit_compatible: true },
  { reader: 'pure_ts_docx', license: 'MIT', mit_compatible: true },
  { reader: 'exceljs', license: 'MIT', mit_compatible: true },
  { reader: 'pure_ts_xlsx', license: 'MIT', mit_compatible: true },
  { reader: 'postal_mime', license: 'MIT-0', mit_compatible: true },
  { reader: 'iwork_preview_pdf', license: 'MIT', mit_compatible: true },
  { reader: 'iwork_index_xml', license: 'MIT', mit_compatible: true },
  { reader: 'iwork_iwa_fragments', license: 'MIT', mit_compatible: true },
];

interface CandidateFile {
  format: FileFormat;
  path: string;
  storedText: string;
}

function commandExists(cmd: string): boolean {
  const r = spawnSync('which', [cmd], { encoding: 'utf8' });
  return r.status === 0;
}

function pdfHasTextOperators(bytes: Buffer): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 512 * 1024)).toString('latin1');
  return /\/Font\b/.test(sample) && /\b(Tj|TJ)\b/.test(sample);
}

function detectFormat(filePath: string, mimeType: string): FileFormat | null {
  const ext = extname(filePath).toLowerCase();
  const mime = mimeType.toLowerCase();
  if (ext === '.docx' || mime.includes('wordprocessingml')) return 'docx';
  if (ext === '.xlsx' || mime.includes('spreadsheetml')) return 'xlsx';
  if (ext === '.pages' || mime.includes('apple.pages')) return 'pages';
  if (ext === '.key' || mime.includes('apple.keynote')) return 'keynote';
  if (ext === '.eml' || mime === 'message/rfc822') return 'eml';
  if (ext === '.pdf' || mime === 'application/pdf') {
    try {
      const buf = readFileSync(filePath);
      return pdfHasTextOperators(buf) ? 'text_pdf' : 'scan_pdf';
    } catch {
      return null;
    }
  }
  return null;
}

function stripXml(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function pureTsPdfExtract(buf: Buffer): string {
  const raw = buf.toString('latin1');
  const pieces: string[] = [];
  const collectTextOps = (content: string) => {
    const re = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      pieces.push(m[1]!.replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\'));
    }
  };
  collectTextOps(raw);
  // Also try inflating FlateDecode streams
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let sm: RegExpExecArray | null;
  while ((sm = streamRe.exec(raw)) !== null) {
    const chunk = Buffer.from(sm[1]!, 'latin1');
    try {
      const inflated = inflateSync(chunk).toString('latin1');
      collectTextOps(inflated);
    } catch {
      try {
        const inflated = inflateRawSync(chunk).toString('latin1');
        collectTextOps(inflated);
      } catch {
        // not flate
      }
    }
  }
  return pieces.join('\n').trim();
}

function pureTsDocxExtract(buf: Uint8Array): string {
  const files = unzipSync(buf);
  const parts: string[] = [];
  for (const [name, data] of Object.entries(files)) {
    if (name === 'word/document.xml' || name.startsWith('word/header') || name.startsWith('word/footer')) {
      parts.push(stripXml(Buffer.from(data).toString('utf8')));
    }
  }
  return parts.join('\n').trim();
}

function pureTsXlsxExtract(buf: Uint8Array): string {
  const files = unzipSync(buf);
  const shared: string[] = [];
  if (files['xl/sharedStrings.xml']) {
    const xml = Buffer.from(files['xl/sharedStrings.xml']!).toString('utf8');
    const siRe = /<si[^>]*>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    while ((m = siRe.exec(xml)) !== null) shared.push(stripXml(m[1]!));
  }
  const lines: string[] = [];
  for (const [name, data] of Object.entries(files)) {
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) continue;
    const xml = Buffer.from(data).toString('utf8');
    const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null) {
      const cells: string[] = [];
      const cRe = /<c([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cRe.exec(rm[1]!)) !== null) {
        const attrs = cm[1]!;
        const inner = cm[2]!;
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
        const isMatch = /<is>([\s\S]*?)<\/is>/.exec(inner);
        if (isMatch) {
          cells.push(stripXml(isMatch[1]!));
        } else if (vMatch) {
          if (/t="s"/.test(attrs)) cells.push(shared[Number(vMatch[1]!)] ?? '');
          else cells.push(vMatch[1]!);
        }
      }
      if (cells.length) lines.push(cells.join('\t'));
    }
  }
  return lines.join('\n').trim();
}

function extractIwaFragments(buf: Uint8Array): string {
  const files = unzipSync(buf);
  const fragments: string[] = [];
  for (const [name, data] of Object.entries(files)) {
    if (!name.endsWith('.iwa')) continue;
    const str = Buffer.from(data).toString('utf8');
    const matches = str.match(/[A-Za-z0-9][A-Za-z0-9 ,.;:!?'"()-]{4,}/g);
    if (matches) fragments.push(...matches);
  }
  return fragments.join(' ').replace(/\s+/g, ' ').trim();
}

interface ReaderOutcome {
  ok: boolean;
  text: string;
  errorCode: ErrorCode;
}

const HAS_PDFTOTEXT = commandExists('pdftotext');
const HAS_PDFTOPPM = commandExists('pdftoppm');
const HAS_TESSERACT = commandExists('tesseract');

async function runReader(reader: ReaderId, filePath: string, format: FileFormat): Promise<ReaderOutcome> {
  if (!existsSync(filePath)) return { ok: false, text: '', errorCode: 'file_missing' };
  const st = statSync(filePath);
  if (st.size > MAX_FILE_BYTES) return { ok: false, text: '', errorCode: 'file_too_large' };

  try {
    switch (reader) {
      case 'xberg': {
        // Xberg runs OCR only when given an OCR config; without one an image-only PDF yields no text.
        // Scans get the same engine and language as the tesseract arm.
        const config = format === 'scan_pdf' ? { ocr: { backend: 'tesseract', language: 'eng' } } : null;
        const res = await extractFile(filePath, null, config);
        const text = (res?.content ?? '').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'pdftotext': {
        if (!HAS_PDFTOTEXT) return { ok: false, text: '', errorCode: 'reader_unavailable' };
        const proc = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', '-nopgbrk', filePath, '-'], {
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 32 * 1024 * 1024,
        });
        if (proc.status !== 0) return { ok: false, text: '', errorCode: 'reader_failed' };
        const text = (proc.stdout ?? '').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'unpdf': {
        const bytes = new Uint8Array(readFileSync(filePath));
        const pdf = await getDocumentProxy(bytes);
        const res = await unpdfExtractText(pdf, { mergePages: true });
        const text = (typeof res.text === 'string' ? res.text : '').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'pure_ts_pdf': {
        const text = pureTsPdfExtract(readFileSync(filePath));
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'tesseract': {
        if (!HAS_TESSERACT || !HAS_PDFTOPPM) return { ok: false, text: '', errorCode: 'reader_unavailable' };
        const tmpDir = mkdtempSync(join(tmpdir(), 'm0-8-ocr-'));
        try {
          const prefix = join(tmpDir, 'page');
          const ppm = spawnSync('pdftoppm', ['-png', '-f', '1', '-l', '3', '-scale-to', '2000', filePath, prefix], {
            timeout: 30_000,
          });
          if (ppm.status !== 0) return { ok: false, text: '', errorCode: 'reader_failed' };
          const pages = readdirSync(tmpDir)
            .filter((f) => f.endsWith('.png'))
            .sort()
            .map((f) => join(tmpDir, f));
          if (pages.length === 0) return { ok: false, text: '', errorCode: 'reader_failed' };
          const parts: string[] = [];
          for (const png of pages) {
            const tess = spawnSync('tesseract', [png, 'stdout', '-l', 'eng', '--psm', '3'], {
              encoding: 'utf8',
              timeout: 30_000,
              env: { ...process.env, OMP_THREAD_LIMIT: '1' },
            });
            if (tess.status === 0 && tess.stdout?.trim()) parts.push(tess.stdout.trim());
          }
          const text = parts.join('\n').trim();
          return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }
      case 'macos_vision':
        return { ok: false, text: '', errorCode: 'reader_unavailable' };
      case 'mammoth': {
        const res = await mammoth.extractRawText({ path: filePath });
        const text = (res.value ?? '').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'pure_ts_docx': {
        const text = pureTsDocxExtract(new Uint8Array(readFileSync(filePath)));
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'exceljs': {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.readFile(filePath);
        const lines: string[] = [];
        wb.eachSheet((sheet) => {
          sheet.eachRow((row) => {
            const vals = (row.values as unknown[]).slice(1).map((v) => (v == null ? '' : String(v)));
            if (vals.some(Boolean)) lines.push(vals.join('\t'));
          });
        });
        const text = lines.join('\n').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'pure_ts_xlsx': {
        const text = pureTsXlsxExtract(new Uint8Array(readFileSync(filePath)));
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'postal_mime': {
        const parsed = await PostalMime.parse(readFileSync(filePath));
        const parts = [
          parsed.subject ? `Subject: ${parsed.subject}` : '',
          parsed.from?.address ? `From: ${parsed.from.address}` : '',
          parsed.text ?? '',
        ].filter(Boolean);
        const text = parts.join('\n').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'iwork_preview_pdf': {
        const files = unzipSync(new Uint8Array(readFileSync(filePath)));
        const preview = files['QuickLook/Preview.pdf'];
        if (!preview) return { ok: false, text: '', errorCode: 'unsupported_format' };
        const pdf = await getDocumentProxy(preview);
        const res = await unpdfExtractText(pdf, { mergePages: true });
        const text = (typeof res.text === 'string' ? res.text : '').trim();
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'iwork_index_xml': {
        const files = unzipSync(new Uint8Array(readFileSync(filePath)));
        const idxXml = files['index.xml'];
        if (!idxXml) return { ok: false, text: '', errorCode: 'unsupported_format' };
        const text = stripXml(Buffer.from(idxXml).toString('utf8'));
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
      case 'iwork_iwa_fragments': {
        const text = extractIwaFragments(new Uint8Array(readFileSync(filePath)));
        return text ? { ok: true, text, errorCode: 'none' } : { ok: false, text: '', errorCode: 'empty_output' };
      }
    }
  } catch {
    return { ok: false, text: '', errorCode: 'reader_failed' };
  }
}

const READERS_BY_FORMAT: Record<FileFormat, ReaderId[]> = {
  text_pdf: ['xberg', 'pdftotext', 'unpdf', 'pure_ts_pdf'],
  scan_pdf: ['xberg', 'tesseract'],
  docx: ['xberg', 'mammoth', 'pure_ts_docx'],
  xlsx: ['xberg', 'exceljs', 'pure_ts_xlsx'],
  eml: ['xberg', 'postal_mime'],
  pages: ['xberg', 'iwork_preview_pdf', 'iwork_index_xml', 'iwork_iwa_fragments'],
  keynote: ['xberg', 'iwork_preview_pdf', 'iwork_index_xml', 'iwork_iwa_fragments'],
};

function inspectIworkZip(filePath: string): 'pdf_preview' | 'index_xml' | 'both' | 'iwa_only' | 'unreadable' {
  try {
    if (!existsSync(filePath)) return 'unreadable';
    const st = statSync(filePath);
    if (st.isDirectory()) {
      const hasPdf = existsSync(`${filePath}/QuickLook/Preview.pdf`);
      const hasXml = existsSync(`${filePath}/index.xml`);
      if (hasPdf && hasXml) return 'both';
      if (hasPdf) return 'pdf_preview';
      if (hasXml) return 'index_xml';
      return 'iwa_only';
    }
    const files = unzipSync(new Uint8Array(readFileSync(filePath)));
    const names = Object.keys(files);
    const hasPdf = names.includes('QuickLook/Preview.pdf');
    const hasXml = names.includes('index.xml');
    if (hasPdf && hasXml) return 'both';
    if (hasPdf) return 'pdf_preview';
    if (hasXml) return 'index_xml';
    if (names.some((n) => n.endsWith('.iwa'))) return 'iwa_only';
    return 'unreadable';
  } catch {
    return 'unreadable';
  }
}

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun tests/test-8.ts <data-dir> <out-dir>');
    process.exit(2);
  }
  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const errors: SafeError[] = [];

  const pools: Record<FileFormat, CandidateFile[]> = {
    scan_pdf: [],
    text_pdf: [],
    docx: [],
    xlsx: [],
    pages: [],
    keynote: [],
    eml: [],
  };
  const allPagesPaths = new Set<string>();
  const allKeynotePaths = new Set<string>();
  const seenPaths = new Set<string>();

  for (const sf of discoverAllStoreFiles(dataDir)) {
    try {
      const db = openV1ReadOnly(sf.dbPath);
      try {
        if (!tableExists(db, 'items') || !tableExists(db, 'chunks')) continue;
        const rows = db
          .query(
            `SELECT i.item_pk, i.locator_uri, i.mime_type
             FROM items i
             WHERE i.tombstoned = 0 AND i.locator_uri IS NOT NULL`,
          )
          .all() as Array<{ item_pk: number; locator_uri: string; mime_type: string }>;

        const chunkStmt = db.query(`SELECT bounded_text FROM chunks WHERE item_pk = ? ORDER BY chunk_index ASC`);

        for (const r of rows) {
          const p = r.locator_uri;
          if (!p || p.startsWith('http://') || p.startsWith('https://')) continue;
          const ext = extname(p).toLowerCase();
          if (ext === '.pages') allPagesPaths.add(p);
          if (ext === '.key') allKeynotePaths.add(p);
          if (seenPaths.has(p) || !existsSync(p)) continue;
          const fmt = detectFormat(p, r.mime_type);
          if (!fmt) continue;
          seenPaths.add(p);
          const chunks = chunkStmt.all(r.item_pk) as Array<{ bounded_text: string }>;
          const storedText = chunks.map((c) => c.bounded_text).join('');
          pools[fmt].push({ format: fmt, path: p, storedText });
        }
      } finally {
        db.close();
      }
    } catch (err) {
      localLog(outDir, '8', `store scan error (${sf.source}): ${String(err)}`);
      errors.push(makeError('sqlite_query_failed', 'tests/test-8.ts', 310));
    }
  }

  // Stratified seeded draw up to 50 files (~7 per format, filling remainder from larger pools)
  const sampled: CandidateFile[] = [];
  const formatCounts: Record<FileFormat, number> = {
    scan_pdf: 0,
    text_pdf: 0,
    docx: 0,
    xlsx: 0,
    pages: 0,
    keynote: 0,
    eml: 0,
  };
  const perFmtQuota = 8;
  for (const fmt of Object.keys(pools) as FileFormat[]) {
    const take = rng.sample(pools[fmt], perFmtQuota);
    sampled.push(...take);
  }
  const finalSample = sampled.slice(0, 50);
  for (const s of finalSample) formatCounts[s.format]++;

  // Full iWork inventory across ALL Pages & Keynote files
  const tallyIwork = (paths: Set<string>) => {
    let total = 0;
    let pdf = 0;
    let xml = 0;
    let either = 0;
    let iwaOnly = 0;
    let unreadable = 0;
    for (const p of paths) {
      total++;
      const kind = inspectIworkZip(p);
      if (kind === 'both') { pdf++; xml++; either++; }
      else if (kind === 'pdf_preview') { pdf++; either++; }
      else if (kind === 'index_xml') { xml++; either++; }
      else if (kind === 'iwa_only') iwaOnly++;
      else unreadable++;
    }
    return {
      total,
      pdf,
      xml,
      either,
      iwaOnly,
      unreadable,
      share: total > 0 ? round(either / total, 4) : null,
    };
  };

  const pagesInv = tallyIwork(allPagesPaths);
  const keynoteInv = tallyIwork(allKeynotePaths);

  const write = (final: boolean) =>
    writeValidatedResult(outDir, '8', {
    test_id: '8' as const,
    status: !final ? ('partial' as const) : finalSample.length > 0 ? ('ok' as const) : ('skipped' as const),
    data_mode: detectDataMode(dataDir),
    platform: detectPlatform(),
    arch: detectArch(),
    seed,
    elapsed_ms: round(nowMs() - t0, 2),
    errors,
    sampled_files: finalSample.length,
    format_counts: formatCounts,
    benchmarks,
    iwork_inventory: {
      pages_total: pagesInv.total,
      pages_with_pdf_preview: pagesInv.pdf,
      pages_with_index_xml: pagesInv.xml,
      pages_with_either: pagesInv.either,
      pages_with_iwa_only: pagesInv.iwaOnly,
      pages_unreadable: pagesInv.unreadable,
      pages_preview_or_xml_share: pagesInv.share,
      keynote_total: keynoteInv.total,
      keynote_with_pdf_preview: keynoteInv.pdf,
      keynote_with_index_xml: keynoteInv.xml,
      keynote_with_either: keynoteInv.either,
      keynote_with_iwa_only: keynoteInv.iwaOnly,
      keynote_unreadable: keynoteInv.unreadable,
      keynote_preview_or_xml_share: keynoteInv.share,
    },
    licenses: LICENSE_TABLE,
  });

  const benchmarks: Array<Record<string, unknown>> = [];
  for (const fmt of Object.keys(READERS_BY_FORMAT) as FileFormat[]) {
    const files = finalSample.filter((f) => f.format === fmt);
    if (files.length === 0) continue;
    for (const reader of READERS_BY_FORMAT[fmt]) {
      let success = 0;
      let failure = 0;
      const failuresByCode: Partial<Record<ErrorCode, number>> = {};
      const lenRatios: number[] = [];
      const wordRates: number[] = [];
      const times: number[] = [];

      for (const f of files) {
        const t1 = nowMs();
        const res = await runReader(reader, f.path, fmt);
        const dt = nowMs() - t1;
        times.push(dt);
        if (res.ok) {
          success++;
          if (f.storedText.trim().length > 0) {
            lenRatios.push(round(res.text.length / f.storedText.length, 4));
            wordRates.push(round(sharedWordRate(res.text, f.storedText), 4));
          }
        } else {
          failure++;
          failuresByCode[res.errorCode] = (failuresByCode[res.errorCode] ?? 0) + 1;
        }
      }

      const allUnavailable = failure === files.length && (failuresByCode.reader_unavailable ?? 0) === files.length;
      benchmarks.push({
        format: fmt,
        reader,
        status: allUnavailable ? ('not_available' as const) : success > 0 ? ('ok' as const) : ('failed' as const),
        sample_count: files.length,
        success_count: success,
        failure_count: failure,
        failures_by_code: failuresByCode,
        length_ratio_p50: percentile(lenRatios, 50),
        length_ratio_min: minVal(lenRatios),
        shared_word_rate_p50: percentile(wordRates, 50),
        shared_word_rate_min: minVal(wordRates),
        ms_p50: percentile(times, 50),
        ms_p95: percentile(times, 95),
        peak_rss_mb: peakRssMb(),
      });
      // Each finished reader is written at once, so a kill loses only the running one.
      write(false);
    }
  }

  write(true);
  console.log(
    `Test 8 complete: ${finalSample.length} files across ${Object.values(formatCounts).filter((n) => n > 0).length} formats; ` +
      `Pages preview/xml=${pagesInv.either}/${pagesInv.total}, Keynote preview/xml=${keynoteInv.either}/${keynoteInv.total}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
