// Extractor contract conformance suite (Plan 4.2, R37).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import type { Extractor } from '../src/contracts/extractor.ts';
import { DEFAULT_LIMITS, type Limits } from '../src/limits.ts';

export interface ExtractorFactoryOptions {
  readonly limits: Limits;
}

export interface ExtractorTestHarness {
  readonly extractor: Extractor;
  readonly sampleContent?: Uint8Array | string;
  readonly sampleFilename?: string;
  readonly sampleMimeType?: string;
  /** Optional substring that must appear in the extracted text for the sample fixture. */
  readonly expectedTextSubstring?: string;
}

export type ExtractorFactory = (
  options: ExtractorFactoryOptions,
) => ExtractorTestHarness | Promise<ExtractorTestHarness>;

export function runExtractorConformance(
  makeExtractor: ExtractorFactory,
  label = 'Extractor',
): void {
  const makeOptions = (): ExtractorFactoryOptions => ({
    limits: Object.freeze({ ...DEFAULT_LIMITS }),
  });

  describe(`${label} conformance`, () => {
    test('declares name and supports its advertised MIME types', async () => {
      const { extractor } = await makeExtractor(makeOptions());
      expect(extractor.name.length).toBeGreaterThan(0);
      expect(extractor.supportedMimeTypes.length).toBeGreaterThan(0);
      for (const mime of extractor.supportedMimeTypes) {
        expect(extractor.supports(mime)).toBe(true);
      }
    });

    test('extract returns status ready with extracted text for valid sample fixture (rejects no-op skipped)', async () => {
      await withTempDir('olympus-extract-', async (dir) => {
        const harness = await makeExtractor(makeOptions());
        const filename = harness.sampleFilename ?? 'sample.txt';
        const mimeType =
          harness.sampleMimeType ?? harness.extractor.supportedMimeTypes[0] ?? 'text/plain';
        const content = harness.sampleContent ?? 'Synthetic sample content for extraction.';
        const filePath = join(dir, filename);
        await writeFile(filePath, content);
        const sizeBytes =
          typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;

        const result = await harness.extractor.extract({
          item_id: 'item-extract-1',
          file_path: filePath,
          mime_type: mimeType,
          filename,
          size_bytes: sizeBytes,
        });
        expect(result.status).toBe('ready');
        if (result.status === 'ready') {
          expect(typeof result.text).toBe('string');
          expect(result.text.trim().length).toBeGreaterThan(0);
          expect(typeof result.partial).toBe('boolean');
          if (harness.expectedTextSubstring) {
            expect(result.text).toContain(harness.expectedTextSubstring);
          }
        }
      });
    });

    test('extract reports failed cleanly for a missing file without throwing uncaught', async () => {
      const { extractor } = await makeExtractor(makeOptions());
      const mimeType = extractor.supportedMimeTypes[0] ?? 'text/plain';
      const result = await extractor.extract({
        item_id: 'item-missing',
        file_path: '/nonexistent/olympus-conformance-missing-file',
        mime_type: mimeType,
        size_bytes: 0,
      });
      expect(result.status).toBe('failed');
    });
  });
}
