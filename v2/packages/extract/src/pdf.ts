// Wall 1 sandboxed PDF text extractor via pdftotext (Poppler), with bounded
// scanned-PDF OCR fallback via sandboxed pdftoppm + P9 pageExtractor when pdftotext yields 0 chars.

import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { ExtractRequest, ExtractResult, Extractor } from '@olympus/memory-core';
import { normalizeMime, validateExtractInput } from './boundary.ts';
import type { ExtractLimits } from './runner.ts';
import {
  resolveFileSandbox,
  resolveToolPath,
  runSandboxedChild,
  type SandboxProbe,
  type SandboxResolution,
  withActiveProbeContext,
} from './sandbox.ts';
import { assertAbsolutePath, openScratchDir, withScratchDir } from './scratch.ts';

export const PDF_MIME_TYPES: readonly string[] = ['application/pdf'];
const PDF_OCR_MAX_PAGES = 20; // number-ok: cap scanned-PDF OCR at 20 pages so huge scans never hang
const PDF_OCR_BATCH_PAGES = 4; // number-ok: rasterize 4 pages per pdftoppm call so heavy scans never hit stallMs
const PDF_OCR_DPI = 150; // number-ok: crisp 150 DPI rasterization for scanned document OCR
const PDF_STDERR_CAP = 2048; // number-ok: bounded stderr capture for encrypted-PDF detection
const PDF_ENCRYPTED_EXIT = 3; // number-ok: Poppler pdftotext exit code 3 = permissions/password error
const LINUX_SIGNAL_EXIT_MIN = 128; // number-ok: POSIX/bwrap 128 + signal exit code lower bound
const LINUX_SIGNAL_EXIT_MAX = 192; // number-ok: POSIX/bwrap 128 + signal exit code upper bound

export interface PdfExtractorOptions {
  readonly limits: Pick<ExtractLimits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS'>;
  readonly scratchRoot: string;
  readonly searchPath: readonly string[];
  readonly allowedRoot?: string;
  readonly sandbox?: SandboxProbe;
  readonly pdftotextCommand?: string;
  readonly pdftoppmCommand?: string;
  readonly bwrapCommand?: string;
  /** P9-audited image extractor (e.g. createExtractRunner) used for scanned-PDF page OCR. */
  readonly pageExtractor?: Pick<Extractor, 'extract'>;
  readonly name?: string;
}

export function supportsPdf(mimeType: string, filename?: string): boolean {
  const norm = normalizeMime(mimeType);
  if (norm === 'application/pdf') return true;
  return (
    (!norm || norm === 'application/octet-stream') &&
    Boolean(filename && extname(filename).toLowerCase() === '.pdf')
  );
}

function isSignalExit(signal: NodeJS.Signals | null, exitCode: number | null): boolean {
  return (
    signal !== null ||
    (exitCode !== null && exitCode >= LINUX_SIGNAL_EXIT_MIN && exitCode <= LINUX_SIGNAL_EXIT_MAX)
  );
}

function isEncryptedPdfFailure(exitCode: number | null, stderr: string): boolean {
  if (exitCode === PDF_ENCRYPTED_EXIT) return true;
  const lower = stderr.toLowerCase();
  return (
    lower.includes('incorrect password') ||
    lower.includes('command line error: incorrect password') ||
    lower.includes('encrypted') ||
    lower.includes('password required')
  );
}

export function createPdfExtractor(options: PdfExtractorOptions): Extractor {
  if (!Array.isArray(options.searchPath)) {
    throw new Error('searchPath is required');
  }
  for (const dir of options.searchPath) assertAbsolutePath(dir, 'searchPath entry');
  if (options.allowedRoot !== undefined) assertAbsolutePath(options.allowedRoot, 'allowedRoot');

  const scratch = openScratchDir(options.scratchRoot);
  const probe = options.sandbox ?? resolveFileSandbox;
  const maxFileBytes = options.limits.EXTRACT_MAX_FILE_BYTES;
  const stallMs = options.limits.EXTRACT_CHILD_STALL_MS;
  const pdftotextCmd = resolveToolPath(options.pdftotextCommand ?? 'pdftotext', options.searchPath);
  const pdftoppmCmd = resolveToolPath(options.pdftoppmCommand ?? 'pdftoppm', options.searchPath);
  const bwrapCmd = resolveToolPath(options.bwrapCommand ?? 'bwrap', options.searchPath);
  const probeCtx = { scratch, bwrapBin: bwrapCmd };
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => {
    if (cachedSandbox?.ok) return cachedSandbox;
    const res = withActiveProbeContext(probeCtx, () => probe(process.platform, probeCtx));
    if (res.ok) cachedSandbox = res;
    return res;
  };

  return {
    name: options.name ?? 'pdf-extractor',
    capabilityVersion: 'pdf-extractor:3',
    supportedMimeTypes: pdftotextCmd ? PDF_MIME_TYPES : [],
    doctor() {
      const sandbox = getSandbox();
      return {
        platform: process.platform,
        pdftotextPath: pdftotextCmd,
        pdftoppmPath: pdftoppmCmd,
        bwrapPath: bwrapCmd,
        sandbox: sandbox.ok
          ? { ok: true, backend: sandbox.backend }
          : { ok: false, reason: sandbox.reason },
      };
    },
    supports(mimeType: string, filename?: string): boolean {
      return Boolean(pdftotextCmd) && supportsPdf(mimeType, filename);
    },
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) return { status: 'failed', error: 'aborted', retryable: true };
      if (!pdftotextCmd || !supportsPdf(req.mime_type, req.filename)) {
        return { status: 'skipped', reason: 'unsupported_mime' };
      }
      const checked = await validateExtractInput(req, maxFileBytes, options.allowedRoot);
      if (!checked.ok) return checked.result;
      if (checked.sizeBytes === 0) return { status: 'skipped', reason: 'file_empty' };

      const sandbox = getSandbox();
      if (!sandbox.ok) return { status: 'failed', error: 'sandbox_unavailable', retryable: false };

      return withScratchDir(scratch, async (scratchDir): Promise<ExtractResult> => {
        const outPath = join(scratchDir, 'out.txt');
        let stderrText = '';
        const childRes = await runSandboxedChild({
          sandbox,
          scope: { inputPath: checked.realPath, scratchDir },
          command: pdftotextCmd,
          args: ['-enc', 'UTF-8', '-nopgbrk', checked.realPath, outPath],
          stallMs,
          label: 'pdftotext',
          signal: req.signal,
          onStderrLine: (line) => {
            if (stderrText.length < PDF_STDERR_CAP) {
              stderrText += (stderrText ? '\n' : '') + line;
            }
          },
        });
        if (childRes.aborted) return { status: 'failed', error: 'aborted', retryable: true };
        if (childRes.stalled) return { status: 'failed', error: 'child_stalled', retryable: true };
        if (!childRes.ok) {
          if (isEncryptedPdfFailure(childRes.exitCode, stderrText)) {
            return { status: 'skipped', reason: 'encrypted_pdf' };
          }
          return {
            status: 'failed',
            error: 'child_failed',
            retryable: isSignalExit(childRes.signal, childRes.exitCode),
          };
        }
        let rawText: string;
        try {
          rawText = await readFile(outPath, 'utf8');
        } catch {
          return { status: 'failed', error: 'child_failed', retryable: false };
        }
        const text = rawText.replace(/\0/g, '').trim();
        if (text.length > 0) {
          return { status: 'ready', text, partial: false, model_used: null };
        }

        // Scanned / image-only PDF: pdftotext extracted 0 selectable characters.
        // Fall back to bounded sandboxed rasterization (pdftoppm) routed through the single
        // P9-audited pageExtractor (extractMediaWithModel) when configured.
        if (!options.pageExtractor || !pdftoppmCmd) {
          return { status: 'skipped', reason: 'file_empty' };
        }
        const pagePrefix = join(scratchDir, 'page');
        const seenPages = new Set<string>();
        const entries: string[] = [];
        for (let firstPage = 1; firstPage <= PDF_OCR_MAX_PAGES; firstPage += PDF_OCR_BATCH_PAGES) {
          const lastPage = Math.min(PDF_OCR_MAX_PAGES, firstPage + PDF_OCR_BATCH_PAGES - 1);
          const renderRes = await runSandboxedChild({
            sandbox,
            scope: { inputPath: checked.realPath, scratchDir },
            command: pdftoppmCmd,
            args: [
              '-png',
              '-r',
              String(PDF_OCR_DPI),
              '-f',
              String(firstPage),
              '-l',
              String(lastPage),
              checked.realPath,
              pagePrefix,
            ],
            stallMs,
            label: 'pdftoppm',
            signal: req.signal,
          });
          if (renderRes.aborted) return { status: 'failed', error: 'aborted', retryable: true };
          if (renderRes.stalled) {
            if (entries.length > 0) break;
            return { status: 'failed', error: 'child_stalled', retryable: true };
          }
          if (!renderRes.ok) {
            if (entries.length > 0) break;
            return { status: 'skipped', reason: 'file_empty' };
          }
          const dirEntries = (await readdir(scratchDir).catch(() => []))
            .filter((name) => /^page-\d+\.png$/i.test(name) && !seenPages.has(name))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
          if (dirEntries.length === 0) break;
          for (const name of dirEntries) {
            seenPages.add(name);
            entries.push(name);
          }
          if (dirEntries.length < lastPage - firstPage + 1) break;
        }
        if (entries.length === 0) {
          return { status: 'skipped', reason: 'file_empty' };
        }
        const pageTexts: string[] = [];
        let modelUsed: string | null = null;
        for (const name of entries) {
          if (req.signal?.aborted) {
            return {
              status: 'failed',
              error: 'aborted',
              retryable: true,
              failure_code: 'cancelled',
            };
          }
          const pagePath = join(scratchDir, name);
          const st = await stat(pagePath).catch(() => null);
          if (!st || st.size === 0) continue;
          const pageRes = await options.pageExtractor.extract({
            item_id: req.item_id,
            file_path: pagePath,
            mime_type: 'image/png',
            filename: name,
            size_bytes: st.size,
            signal: req.signal,
          });
          if (pageRes.status === 'ready') {
            if (pageRes.model_used) modelUsed = pageRes.model_used;
            const pageText = pageRes.text.trim();
            if (pageText.length > 0) pageTexts.push(pageText);
          } else if (pageRes.status === 'failed') {
            if (pageTexts.length > 0 && !pageRes.retryable) {
              return {
                status: 'ready',
                text: pageTexts.join('\n\n'),
                partial: true,
                partial_reason: 'partial_read',
                model_used: modelUsed,
              };
            }
            return pageRes;
          }
        }
        const combined = pageTexts.join('\n\n').replace(/\0/g, '').trim();
        if (combined.length === 0) return { status: 'skipped', reason: 'file_empty' };
        return {
          status: 'ready',
          text: combined,
          partial: entries.length >= PDF_OCR_MAX_PAGES,
          ...(entries.length >= PDF_OCR_MAX_PAGES ? { partial_reason: 'partial_read' } : {}),
          model_used: modelUsed,
        };
      });
    },
  };
}
