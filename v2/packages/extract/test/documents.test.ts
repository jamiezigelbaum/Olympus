import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  createBuiltInDocumentReaders,
  createExtractRunner,
  createPdfExtractor,
} from '@olympus/extract';
import { sniffMediaDemuxer } from '../src/audio.ts';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';

function makeMinimalZip(
  files: readonly { readonly name: string; readonly content: string }[],
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.content, 'utf8');
    const comp = deflateRawSync(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const SAMPLE_PDF = [
  '%PDF-1.4',
  '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj',
  '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj',
  '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj',
  '4 0 obj<< /Length 44 >>stream',
  'BT /F1 18 Tf 20 80 Td (Sandboxed PDF Ok) Tj ET',
  'endstream',
  'endobj',
  '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj',
  'xref',
  '0 6',
  '0000000000 65535 f ',
  '0000000009 00000 n ',
  '0000000058 00000 n ',
  '0000000115 00000 n ',
  '0000000241 00000 n ',
  '0000000335 00000 n ',
  'trailer<< /Size 6 /Root 1 0 R >>',
  'startxref',
  '405',
  '%%EOF',
  '',
].join('\n');

const HOST_SEARCH_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];

describe('built-in sandboxed document extractors', () => {
  test('extracts plain text / JSONL and OOXML (.docx) inside Wall 1 sandbox', async () => {
    await withTempDir('olympus-doc-readers-', async (dir) => {
      const scratchRoot = join(dir, 'scratch');
      const inputsDir = join(dir, 'inputs');
      await mkdir(scratchRoot, { recursive: true });
      await mkdir(inputsDir, { recursive: true });

      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot,
        searchPath: HOST_SEARCH_PATH,
        allowedRoot: inputsDir,
        readers: createBuiltInDocumentReaders(),
      });

      const jsonlPath = join(inputsDir, 'events.jsonl');
      const jsonlBody = '{"event":"alpha"}\n{"event":"beta"}\n';
      await writeFile(jsonlPath, jsonlBody, 'utf8');
      expect(runner.supports('application/x-ndjson', 'events.jsonl')).toBe(true);
      const textRes = await runner.extract({
        item_id: 'item-jsonl',
        file_path: jsonlPath,
        filename: 'events.jsonl',
        mime_type: 'application/x-ndjson',
        size_bytes: Buffer.byteLength(jsonlBody),
      });
      expect(textRes.status).toBe('ready');
      if (textRes.status === 'ready') {
        expect(textRes.text).toContain('"event":"alpha"');
        expect(textRes.text).toContain('"event":"beta"');
      }

      const docxPath = join(inputsDir, 'memo.docx');
      const docxBuf = makeMinimalZip([
        {
          name: 'word/document.xml',
          content:
            '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Quarterly &amp; Annual Plan</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:body></w:document>',
        },
      ]);
      await writeFile(docxPath, docxBuf);
      const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      expect(runner.supports(docxMime, 'memo.docx')).toBe(true);
      const docxRes = await runner.extract({
        item_id: 'item-docx',
        file_path: docxPath,
        filename: 'memo.docx',
        mime_type: docxMime,
        size_bytes: docxBuf.length,
      });
      expect(docxRes.status).toBe('ready');
      if (docxRes.status === 'ready') {
        expect(docxRes.text).toContain('Quarterly & Annual Plan');
        expect(docxRes.text).toContain('Second line');
      }
    });
  });

  test('extracts PDF text via pdftotext inside Wall 1 sandbox', async () => {
    await withTempDir('olympus-pdf-reader-', async (dir) => {
      const scratchRoot = join(dir, 'scratch');
      const inputsDir = join(dir, 'inputs');
      await mkdir(scratchRoot, { recursive: true });
      await mkdir(inputsDir, { recursive: true });

      const pdfExtractor = createPdfExtractor({
        limits: DEFAULT_LIMITS,
        scratchRoot,
        searchPath: HOST_SEARCH_PATH,
        allowedRoot: inputsDir,
      });
      if (!pdfExtractor.supports('application/pdf', 'sample.pdf')) {
        return; // pdftotext unavailable on host
      }
      const pdfPath = join(inputsDir, 'sample.pdf');
      await writeFile(pdfPath, SAMPLE_PDF, 'utf8');
      const res = await pdfExtractor.extract({
        item_id: 'item-pdf',
        file_path: pdfPath,
        filename: 'sample.pdf',
        mime_type: 'application/pdf',
        size_bytes: Buffer.byteLength(SAMPLE_PDF),
      });
      expect(res.status).toBe('ready');
      if (res.status === 'ready') {
        expect(res.text).toContain('Sandboxed PDF Ok');
      }
    });
  });

  test('Wave 3: scanned PDF falls back to sandboxed pdftoppm + pageExtractor, OOXML resolves sharedStrings and bad entities, and audio sniffs CAF/padded MP3', async () => {
    await withTempDir('olympus-w3-extract-', async (dir) => {
      const scratchRoot = join(dir, 'scratch');
      const inputsDir = join(dir, 'inputs');
      await mkdir(scratchRoot, { recursive: true });
      await mkdir(inputsDir, { recursive: true });

      // 1. OOXML .xlsx resolves sharedStrings inline per row AND tolerates out-of-range XML entities.
      const runner = createExtractRunner({
        limits: DEFAULT_LIMITS,
        scratchRoot,
        searchPath: HOST_SEARCH_PATH,
        allowedRoot: inputsDir,
        readers: createBuiltInDocumentReaders(),
      });
      const xlsxBytes = makeMinimalZip([
        {
          name: 'xl/sharedStrings.xml',
          content:
            '<?xml version="1.0"?><sst><si><t>Revenue&#99999999;</t></si><si><t>Q4</t></si></sst>',
        },
        {
          name: 'xl/worksheets/sheet1.xml',
          content:
            '<?xml version="1.0"?><worksheet><sheetData>' +
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
            '<row r="2"><c r="A2"><v>42000</v></c></row>' +
            '</sheetData></worksheet>',
        },
      ]);
      const xlsxPath = join(inputsDir, 'sheet.xlsx');
      await writeFile(xlsxPath, xlsxBytes);
      const xlsxRes = await runner.extract({
        item_id: 'item-xlsx',
        file_path: xlsxPath,
        filename: 'sheet.xlsx',
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size_bytes: xlsxBytes.byteLength,
      });
      expect(xlsxRes.status).toBe('ready');
      if (xlsxRes.status === 'ready') {
        expect(xlsxRes.text).toContain('Revenue\tQ4');
        expect(xlsxRes.text).toContain('42000');
      }

      // 2. Scanned PDF (valid 1-page blank/image-only PDF with 0 selectable text) uses pdftoppm + pageExtractor.
      const scannedPdf = [
        '%PDF-1.4',
        '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj',
        '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj',
        '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>endobj',
        'xref',
        '0 4',
        '0000000000 65535 f ',
        '0000000009 00000 n ',
        '0000000058 00000 n ',
        '0000000115 00000 n ',
        'trailer<< /Size 4 /Root 1 0 R >>',
        'startxref',
        '188',
        '%%EOF',
        '',
      ].join('\n');
      const scannedPath = join(inputsDir, 'scan.pdf');
      await writeFile(scannedPath, scannedPdf, 'utf8');
      let pageCalls = 0;
      const pdfExtractor = createPdfExtractor({
        limits: DEFAULT_LIMITS,
        scratchRoot,
        searchPath: HOST_SEARCH_PATH,
        allowedRoot: inputsDir,
        pageExtractor: {
          extract: async (req) => {
            pageCalls += 1;
            expect(req.mime_type).toBe('image/png');
            return {
              status: 'ready',
              text: 'OCR Scanned Page 1',
              partial: false,
              model_used: 'qwen4',
            };
          },
        },
      });
      if (pdfExtractor.supports('application/pdf', 'scan.pdf')) {
        const scanRes = await pdfExtractor.extract({
          item_id: 'item-scan',
          file_path: scannedPath,
          filename: 'scan.pdf',
          mime_type: 'application/pdf',
          size_bytes: Buffer.byteLength(scannedPdf),
        });
        expect(scanRes.status).toBe('ready');
        expect(pageCalls).toBe(1);
        if (scanRes.status === 'ready') {
          expect(scanRes.text).toBe('OCR Scanned Page 1');
          expect(scanRes.model_used).toBe('qwen4');
        }
      }

      // 3. Audio demuxer sniffing supports Apple .caf and leading-zero-padded MP3.
      const cafPath = join(inputsDir, 'memo.caf');
      await writeFile(cafPath, Buffer.concat([Buffer.from('caff', 'ascii'), Buffer.alloc(12)]));
      expect(await sniffMediaDemuxer(cafPath, 'audio')).toBe('caf');

      const paddedMp3Path = join(inputsDir, 'padded.mp3');
      await writeFile(
        paddedMp3Path,
        Buffer.concat([Buffer.alloc(16, 0), Buffer.from([0xff, 0xfb, 0x90, 0x00])]),
      );
      expect(await sniffMediaDemuxer(paddedMp3Path, 'audio')).toBe('mp3');

      // 4. OLE2 binary file misnamed as .docx returns skipped/unsupported_mime instead of child_failed.
      const ole2Path = join(inputsDir, 'legacy.docx');
      await writeFile(
        ole2Path,
        Buffer.concat([
          Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
          Buffer.alloc(64),
        ]),
      );
      const ole2Res = await runner.extract({
        item_id: 'item-ole2',
        file_path: ole2Path,
        filename: 'legacy.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size_bytes: 72,
      });
      expect(ole2Res.status).toBe('skipped');
      if (ole2Res.status === 'skipped') {
        expect(ole2Res.reason).toBe('unsupported_mime');
      }

      // 5. HEIF magic bytes sniff as 'heif'.
      const heicStub = join(inputsDir, 'photo.heic');
      await writeFile(
        heicStub,
        Buffer.concat([
          Buffer.from([0x00, 0x00, 0x00, 0x18]),
          Buffer.from('ftypheic', 'ascii'),
          Buffer.alloc(12),
        ]),
      );
      expect(await sniffMediaDemuxer(heicStub, 'image')).toBe('heif');
    });
  });
});
