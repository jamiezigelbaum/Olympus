// Wall 1 sandboxed PDF text extractor via pdftotext (Poppler).
// Runs pdftotext with zero network access, read-only single-file view, and disposable scratch dir.

import { readFile } from 'node:fs/promises';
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

export interface PdfExtractorOptions {
  readonly limits: Pick<ExtractLimits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS'>;
  readonly scratchRoot: string;
  readonly searchPath: readonly string[];
  readonly allowedRoot?: string;
  readonly sandbox?: SandboxProbe;
  readonly pdftotextCommand?: string;
  readonly bwrapCommand?: string;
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
  const bwrapCmd = resolveToolPath(options.bwrapCommand ?? 'bwrap', options.searchPath);
  const probeCtx = { scratch, bwrapBin: bwrapCmd };
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution =>
    (cachedSandbox ??= withActiveProbeContext(probeCtx, () => probe(process.platform, probeCtx)));

  return {
    name: options.name ?? 'pdf-extractor',
    capabilityVersion: 'pdf-extractor:1',
    supportedMimeTypes: pdftotextCmd ? PDF_MIME_TYPES : [],
    doctor() {
      const sandbox = getSandbox();
      return {
        platform: process.platform,
        pdftotextPath: pdftotextCmd,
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
        const childRes = await runSandboxedChild({
          sandbox,
          scope: { inputPath: checked.realPath, scratchDir },
          command: pdftotextCmd,
          args: ['-enc', 'UTF-8', '-nopgbrk', checked.realPath, outPath],
          stallMs,
          label: 'pdftotext',
          signal: req.signal,
        });
        if (childRes.aborted) return { status: 'failed', error: 'aborted', retryable: true };
        if (childRes.stalled) return { status: 'failed', error: 'child_stalled', retryable: true };
        if (!childRes.ok) {
          return { status: 'failed', error: 'child_failed', retryable: childRes.signal !== null };
        }
        let rawText: string;
        try {
          rawText = await readFile(outPath, 'utf8');
        } catch {
          return { status: 'failed', error: 'child_failed', retryable: false };
        }
        const text = rawText.replace(/\0/g, '').trim();
        if (text.length === 0) return { status: 'skipped', reason: 'file_empty' };
        return { status: 'ready', text, partial: false, model_used: null };
      });
    },
  };
}
